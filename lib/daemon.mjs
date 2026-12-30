// Per-port master daemon.
//
// Why a daemon at all: Chrome shows "Allow remote debugging?" on EVERY new
// debugging connection. One long-lived connection per port means the popup
// fires once. It also gives us somewhere to buffer console/network events
// between CLI invocations, which a one-shot process cannot do.
//
// The daemon owns: the browser WebSocket, per-target attached sessions, and
// the event ring buffers. It exits on SIGTERM; when the browser goes away for good; when
// its socket is removed or taken over (nobody can reach it any more); or once no client has
// been connected for the idle timeout (idleExitMs, never while a recording runs).
import net from 'net';
import { createVaultGate, secretFreeDocumentExpression } from './vault-entry.mjs';
import { createFillGate, resolveFillTab } from './vault-fill.mjs';
import { createTransferGate } from './vault-transfer.mjs';
import { createPasskeyGate } from './vault-passkey.mjs';
import { safeTransferReceipt } from './vault-transfer-profiles.mjs';
import { stopManagedRecording, recoverClosedRecording, recoverUnusedRecording } from './recording-lifecycle.mjs';
import { captureEnabled } from './exemplars.mjs';
import {extensionReads, extensionScoped, affectedExtensionTabs, assertExtensionClaims} from './extension-access.mjs';
import {planNativeGroup,groupNativeTabs} from './tab-control.mjs';
import {getNativeTabAdapter} from './adapters/index.mjs';
import { createTelemetry } from './telemetry.mjs';
import { createActivityMonitor } from './activity.mjs';
import { runQueuedInput } from './input-queue.mjs';
import { acquireFileLock, releaseFileLock } from './file-lock.mjs';
import { createProtocolTrace } from './protocol-trace.mjs';
import fs from 'fs';
import { spawn, execFile } from 'child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'url';
import path from 'path';
import { connectDaemon, daemonKey, refuseConnection, requireKey, KEY_REFUSED } from './daemon-key.mjs';
import { SOCK, idleExitMs, DEFAULT_TIMEOUT_MS, PORT_TO_KEY, runtimePath } from './env.mjs';
import { legacyDaemonAddress } from './platform.mjs';
import { browserWsUrl } from './discovery.mjs';
import { setting, number, dirs } from './config.mjs';
import { noticeWhileWaiting, debugPromptNotice, DEBUG_PROMPT_NOTICE_MS } from './notify.mjs';
import * as claims from './claims.mjs';
import * as currentTab from './current-tab.mjs';
import * as anonymousContexts from './anonymous.mjs';
import { createSwapTracker, SWAP_NOTE } from './target-swap.mjs';
import { listFrames, pickFrame } from './frame.mjs';
import { agentId, agentLabel } from './env.mjs';
import * as annotations from './annotations.mjs';
import * as state from './state.mjs';
import { appendEvents, readActive } from './recstore.mjs';
import * as rec from './rec.mjs';
import * as world from './world.mjs';
import * as sessions from './sessions.mjs';
import { createCapture } from './exemplars.mjs';
import * as timing from './client-timing.mjs';

// A daemon started before a code change keeps running the old logic, which
// looks exactly like a mysterious bug. Clients compare this and restart a
// stale daemon rather than debugging a ghost.
export function codeVersion() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  let newest = 0;
  for (const f of fs.readdirSync(dir, {recursive:true})) {
    if (!f.endsWith('.mjs')) continue;
    const m = fs.statSync(path.join(dir, f)).mtimeMs;
    if (m > newest) newest = m;
  }
  // Tests stand in for a code change with a stamp file instead of touching lib/.
  let stamp = '';
  if (process.env.BROWSERCTRL_TEST_CODE_STAMP) { try { stamp = `+${fs.readFileSync(process.env.BROWSERCTRL_TEST_CODE_STAMP, 'utf8').trim()}`; } catch {} }
  return String(Math.round(newest)) + stamp;
}

// Protected state may contain secrets only in memory. An idle exit would turn
// a recoverable in-memory fill into an orphan whose target must be closed.
export function shouldIdleShutdown({ openClients, runningRequests, elapsedMs, idleMs, recording, protectedEntry, protectedFill }) {
  return openClients === 0 && runningRequests === 0 && elapsedMs > idleMs &&
    !recording && !protectedEntry && !protectedFill;
}

const RING = 500;
// Reconnect fast, then back off: a browser relaunch is the common case and it
// is usually back within a second or two.
const RECONNECT_DELAYS_MS = [200, 500, 1000, 2000, 4000, 8000];
const WAIT_FOR_RECONNECT_MS = 10000;
// Both read when used, so a test can shorten them (BROWSERCTRL_HEALTH_TIMEOUT_MS, BROWSERCTRL_IPC_LIVENESS_MS).
const healthTimeoutMs = () => Number(process.env.BROWSERCTRL_HEALTH_TIMEOUT_MS) || 30000;
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
const ipcLivenessMs = () => Number(process.env.BROWSERCTRL_IPC_LIVENESS_MS) || 30000;
// How often a daemon checks that its socket is still its own.
const SOCKET_CHECK_MS = 5000;
// How often a daemon checks whether it should retire for newer code, and how long a connected
// client must be quiet before that (a command can make several requests in a row).
const UPGRADE_CHECK_MS = Number(process.env.BROWSERCTRL_UPGRADE_CHECK_MS) || 2000;
const IDLE_FOR_UPGRADE_MS = Number(process.env.BROWSERCTRL_IDLE_FOR_UPGRADE_MS) || 10000;
const IPC_TIMEOUT_GRACE_MS = 2000;
const TAB_INITIALIZATION_ALLOWANCE_MS = 60000;
// Commands that need the page's event loop running to complete.
const THAW_BEFORE = /^(Runtime\.(evaluate|callFunctionOn|awaitPromise)|Input\.|Page\.(navigate|reload|captureScreenshot)|DOM\.)/;

function ringPush(arr, item) {
  arr.push(item);
  if (arr.length > RING) arr.splice(0, arr.length - RING);
}

const MY_CODE = codeVersion();
const exec = promisify(execFile);
const ownerFile = port => process.platform === 'win32' ? runtimePath(`daemon-${port}.owner.json`) : `${SOCK(port)}.owner.json`;
// Why the last daemon on this port could not start. The client reads it so a
// refused connection fails in seconds instead of after the approval timeout.
const failureFile = port => runtimePath(`daemon-${port}.failure.json`);

export function startupFailureMessage(failure) {
  if (failure.reason === 'refused') {
    return 'The browser refused the debugging connection without asking. Chrome does this when no browser window ' +
      'is open (only the "Who\'s using Chrome?" profile picker) or after its Allow prompt was dismissed: open a ' +
      'browser window, check chrome://inspect/#remote-debugging is on, then retry and click Allow.';
  }
  if (failure.reason === 'timeout') return 'The browser did not accept the debugging connection in time. Allow the browser debugging prompt if shown, then retry.';
  return `The browser daemon could not start: ${failure.message}`;
}

// A daemon can be left holding this port's lock after its socket and owner file are gone:
// shutdown removed them and then never reached exit, or a cleanup deleted them while its
// event loop was blocked. Its own socket watchdog and SIGTERM handler need that event loop,
// so it never leaves, keeps its browser connection, and every new daemon skips on the lock
// while clients wait out the approval timeout. Seen on macOS Dia, which stopped taking
// keyboard input until the orphan was killed. A process is retired only when it holds the
// lock, runs this port's daemon-run.mjs, is older than any startup, and the socket and
// owner file are still missing just before the signal.
const ORPHAN_MIN_AGE_MS = Number(process.env.BROWSERCTRL_TEST_ORPHAN_MIN_AGE_MS) || 30000;
const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'];

function elapsedMs(etime) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return 0;
  const [, d = 0, h = 0, min, s] = m;
  return (((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s)) * 1000;
}

const ownerlessLock = port => {
  for (const file of [SOCK(port), ownerFile(port)]) {
    try { fs.statSync(file); return false; } catch (error) { if (error.code !== 'ENOENT') return false; }
  }
  return true;
};

// A process blocked in a system call can only be diagnosed from outside, at the time it is
// stuck: a native stack sample on macOS, the kernel wait state on Linux. Saved under the data
// folder so the next occurrence explains itself. Bounded; a failure here never blocks retiring.
export async function captureStuckDaemon(pid, port, { directory = path.join(dirs.data, 'diagnostics') } = {}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `stuck-daemon-${port}-${pid}-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sample')) {
    await exec('/usr/bin/sample', [String(pid), '1', '-mayDie', '-file', file], { timeout: 20000 });
  } else if (process.platform === 'linux') {
    const read = name => { try { return fs.readFileSync(`/proc/${pid}/${name}`, 'utf8'); } catch (error) { return `(${error.code})\n`; } };
    fs.writeFileSync(file, ['status', 'wchan', 'syscall', 'stack'].map(name => `== ${name}\n${read(name)}`).join('\n'), { mode: 0o600 });
  } else return null;
  return fs.existsSync(file) ? file : null;
}

// Processes holding a file open: lsof where installed, else on Linux the /proc/<pid>/fd links
// (this user's processes are readable without lsof, which minimal Linux images lack).
export async function lockHolders(file, { lsofPaths = LSOF, procRoot = '/proc' } = {}) {
  const lsof = lsofPaths.find(candidate => fs.existsSync(candidate));
  const valid = pids => [...new Set(pids)].filter(pid => Number.isInteger(pid) && pid > 1);
  if (lsof) {
    try {
      const { stdout } = await exec(lsof, ['-t', '--', file], { timeout: 5000 });
      return { pids: valid(stdout.split('\n').map(Number)) };
    } catch (error) {
      if (error.code === 1) return { pids: [] };
      return { pids: [], unverifiable: `lsof failed: ${error.message}` };
    }
  }
  if (process.platform !== 'linux') return { pids: [], unverifiable: 'lsof is not installed, so the process holding the daemon lock cannot be identified' };
  const target = fs.realpathSync(file);
  const pids = [];
  for (const entry of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    let fds;
    try { fds = fs.readdirSync(path.join(procRoot, entry, 'fd')); } catch { continue; } // gone, or another user's
    for (const fd of fds) {
      try { if (fs.readlinkSync(path.join(procRoot, entry, 'fd', fd)) === target) { pids.push(Number(entry)); break; } } catch {}
    }
  }
  return { pids: valid(pids) };
}

export async function retireOrphanedDaemon(port, { telemetry = () => {}, minAgeMs = ORPHAN_MIN_AGE_MS } = {}) {
  if (process.platform === 'win32' || !ownerlessLock(port)) return { retired: [] };
  const found = await lockHolders(`${SOCK(port)}.lock`);
  if (found.unverifiable) return { retired: [], unverifiable: found.unverifiable };
  const holders = found.pids.filter(pid => pid !== process.pid);
  const retired = [];
  const young = [];
  const unknown = [];
  for (const pid of holders) {
    let command;
    let age;
    try {
      ({ stdout: command } = await exec('/bin/ps', ['-p', String(pid), '-o', 'command='], { timeout: 5000 }));
      ({ stdout: age } = await exec('/bin/ps', ['-p', String(pid), '-o', 'etime='], { timeout: 5000 }));
    } catch { continue; } // Already gone.
    if (!command.trim().endsWith(`/lib/daemon-run.mjs ${port}`)) { unknown.push(pid); continue; }
    if (elapsedMs(age) < minAgeMs) { young.push(pid); continue; }
    if (!ownerlessLock(port)) return { retired };
    const diagnostic = await captureStuckDaemon(pid, port).catch(() => null);
    try { process.kill(pid, 'SIGTERM'); } catch { continue; }
    telemetry('orphan_retire', { pid, diagnostic: Boolean(diagnostic) });
    process.stderr.write(`retiring stuck daemon ${pid} on port ${port}${diagnostic ? `; stack sample: ${diagnostic}` : ''}\n`);
    const gone = async ms => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
        try { process.kill(pid, 0); } catch { return true; }
      }
      return false;
    };
    if (!(await gone(2000))) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
      await gone(3000);
    }
    retired.push(pid);
  }
  if (!retired.length && unknown.length && !young.length) {
    return { retired, unverifiable: `process ${unknown.join(', ')} holds ${SOCK(port)}.lock but is not this port's browser daemon` };
  }
  return { retired };
}

function openBrowserSocket(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let settled = false;
    const fail = message => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.onopen = () => socket.close();
      socket.close();
      reject(new Error(message));
    };
    const timer = setTimeout(() => fail('browser WS connect timeout'), timeoutMs);
    socket.onopen = () => { settled = true; clearTimeout(timer); resolve(socket); };
    socket.onerror = () => fail('browser WS connect failed');
  });
}

async function bindDaemonSocket(server, port) {
  const listen = () => new Promise((resolve, reject) => {
    const onError = error => { server.off('listening', onListen); reject(error); };
    const onListen = () => { server.off('error', onError); resolve(true); };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(SOCK(port));
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await listen(); } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
    if (process.platform === 'win32') {
      try { const owner = await sockConnect(port); owner.destroy(); return false; }
      catch (error) {
        if (!['ENOENT', 'ECONNREFUSED', 'EPIPE'].includes(error.code)) throw error;
        continue;
      }
    }
    let identity;
    try { identity = fs.statSync(SOCK(port)); } catch { continue; }
    try {
      const owner = await sockConnect(port);
      owner.destroy();
      return false;
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
    }
    try {
      if (fs.statSync(SOCK(port)).ino === identity.ino) fs.unlinkSync(SOCK(port));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new Error('Could not acquire daemon socket ownership');
}

// An earlier version's daemon for this port (on its old socket), asked to exit. Only
// `browserctrl migrate --apply` does this: while both versions run, each keeps its own.
export function retireLegacyDaemon(port) {
  if (process.platform === 'win32') return;
  const sock = net.connect(legacyDaemonAddress(port));
  sock.on('connect', () => sock.write(JSON.stringify({ reqId: 0, op: 'stop', owner: 'upgrade', label: 'upgrade' }) + '\n'));
  sock.on('error', () => {});
  sock.setTimeout(2000, () => sock.destroy());
}

export async function runDaemon(port) {
  const telemetry = createTelemetry(port);
  const activity = createActivityMonitor(port);
  // A connection the browser holds for its "Allow remote debugging" prompt waits silently for
  // up to the approval timeout: after a few seconds, tell the person and take them there.
  const openWithPromptNotice = url => {
    const notice = debugPromptNotice(port);
    return noticeWhileWaiting(() => openBrowserSocket(url, APPROVAL_TIMEOUT_MS),
      { delayMs: DEBUG_PROMPT_NOTICE_MS, key: notice.key, post: notice.post, clear: notice.clear });
  };
  const key = daemonKey(); // before anything else starts: a bad key file stops the daemon here
  telemetry('daemon_start', { codeVersion: MY_CODE });
  let lock = acquireFileLock(`${SOCK(port)}.lock`, { timeoutSeconds: 0 });
  if (lock === null) {
    const orphan = await retireOrphanedDaemon(port, { telemetry });
    if (orphan.retired.length) lock = acquireFileLock(`${SOCK(port)}.lock`, { timeoutSeconds: 0 });
    else if (orphan.unverifiable) {
      // Tell the waiting client now rather than after the approval timeout.
      try {
        fs.mkdirSync(path.dirname(failureFile(port)), { recursive: true, mode: 0o700 });
        fs.writeFileSync(failureFile(port), JSON.stringify({ pid: process.pid, at: Date.now(), reason: 'orphaned_lock',
          message: `the daemon lock is held but its socket is gone, and ${orphan.unverifiable}. Stop that process, then retry.` }), { mode: 0o600 });
      } catch {}
    }
    if (lock === null) { telemetry('lock_skipped'); return; }
  }
  const trace = createProtocolTrace(setting('DIAGNOSTIC_LOG'), port);
  let ws = null;
  let nextId = 1;
  const pending = new Map();
  const sessions = new Map(); // targetId -> sessionId
  const activeTargets = new Map();
  const activeBrowserOwners = new Map();
  let activeGlobal = null;
  const targetTypes = new Map();
  // Tabs kept rendering in the background (see renderSession). A hidden tab runs
  // no requestAnimationFrame or IntersectionObserver, so lazy pages (Shopee)
  // stay skeletons, and macOS demotes its renderer to background priority,
  // where load starves it. Focus emulation makes the page visible to itself and
  // restores normal priority without selecting the tab or taking OS focus.
  const rendering = new Set(); // targetIds
  const renderedSessions = new Map(); // targetId -> sessionId the emulation is on
  const inputQueues = new Map();
  const buffers = new Map(); // targetId -> {console:[], errors:[], network:[]}
  // What makes a tab stop answering: a JavaScript dialog waiting for an answer (its
  // scripts block until then) or a crashed renderer. Reported with `events` so a command
  // that timed out can say why and what to run next.
  const dialogs = new Map(); // targetId -> {type, message, defaultPrompt, url, at}
  const crashed = new Map(); // targetId -> at
  // A file picker the page opened while interception was on (upload through a button): its
  // hidden input, for DOM.setFileInputFiles.
  const fileChoosers = new Map(); // targetId -> {backendNodeId, mode, at}
  const dialogWaiters = new Map(); // targetId -> Set of resolvers for inputs in flight
  // Fetch/XHR exemplars from attached tabs, for `browserctrl recipe endpoints`.
  const capture = createCapture({ getBody: (requestId, sessionId) => send('Network.getResponseBody', { requestId }, sessionId, 5000) });
  let runningRequests = 0;
  let recordingTransition = false;
  let recorderInstrumentation = 0;
  const vaultDocuments = new Map();
  const vaultGate = createVaultGate(port, {
    recording: () => captureEnabled() || readActive()?.port === port || Object.values(rec.all()).some(r => r.port === port),
    busy: () => runningRequests > 1 || activeTargets.size > 0 || activeGlobal !== null || activeBrowserOwners.size > 0 || extensionMutationActive || pending.size > 0,
    reset: () => { buffers.clear(); dialogs.clear(); fileChoosers.clear(); },
    finishTarget: async (targetId,meta) => {
      await new Promise(resolve=>setTimeout(resolve,3000));
      const sid=await sessionFor(targetId);
      const before=await send('Page.getFrameTree',{},sid,5000);
      if((!meta.cleanupPath && before.frameTree.childFrames?.length) || new URL(before.frameTree.frame.url).origin!==meta.origin)return false;
      if(meta.cleanupPath)await send('Page.navigate',{url:meta.origin+meta.cleanupPath},sid,5000);
      else await send('Page.reload',{ignoreCache:true},sid,5000);
      const until=Date.now()+6000;
      do {
        const tree=await send('Page.getFrameTree',{},sid,5000),frame=tree.frameTree.frame;
        if(tree.frameTree.childFrames?.length || new URL(frame.url).origin!==meta.origin)return false;
        if(frame.loaderId && frame.loaderId!==before.frameTree.frame.loaderId) {
          const {executionContextId}=await send('Page.createIsolatedWorld',{frameId:frame.id,worldName:'browserctrl-vault'},sid,5000);
          const scan=await send('Runtime.evaluate',{expression:secretFreeDocumentExpression(meta.origin,meta.forbidden),contextId:executionContextId,returnByValue:true},sid,5000);
          if(!scan.exceptionDetails && scan.result?.value?.ok===true) {
            const current=await send('Page.getFrameTree',{},sid,5000);
            if(current.frameTree.frame.loaderId!==frame.loaderId)return false;
            await send('Page.resetNavigationHistory',{},sid,5000);
            const history=await send('Page.getNavigationHistory',{},sid,5000);
            if(history.entries?.length!==1 || history.currentIndex!==0 || history.entries[0].url!==frame.url)return false;
            vaultDocuments.delete(targetId);
            return true;
          }
        }
        await new Promise(resolve=>setTimeout(resolve,50));
      }while(Date.now()<until);
      return false;
    },
    evaluate: async (targetId, expression, meta) => {
      const sid = await sessionFor(targetId);
      let tree = await send('Page.getFrameTree', {}, sid, 15000);
      if (tree.frameTree.childFrames?.length && meta.workflowAction!=='status') throw Error('frames_not_supported');
      let frame = tree.frameTree.frame;
      if (!meta.cleanup && !meta.continuation) {
        // History reset is permitted only for an owned, fresh auth tab. Never
        // discard navigation history that predates this approved action.
        const history=await send('Page.getNavigationHistory',{},sid,5000);
        if(history.entries.length!==1 || history.currentIndex!==0 || history.entries[0].url!==frame.url) return {ok:false,attempted:false};
        vaultDocuments.set(targetId,{id:frame.id,loaderId:frame.loaderId});
      }
      const original = vaultDocuments.get(targetId);
      if (meta.cleanup && original) {
        // Submission may acknowledge before navigation commits. Observe only;
        // never repeat input while waiting for the original JS context to go.
        const until=Date.now()+2500;
        do {
          tree=await send('Page.getFrameTree',{},sid,5000);frame=tree.frameTree.frame;
          if(tree.frameTree.childFrames?.length) throw Error('frames_not_supported');
          if(frame.id===original.id && frame.loaderId && frame.loaderId!==original.loaderId) {
            const parsed=new URL(frame.url);
            if(parsed.origin!==meta.origin || meta.forbidden.some(value=>frame.url.includes(value)||frame.url.includes(encodeURIComponent(value)))) throw Error('navigation_cleanup_unverified');
            const {executionContextId}=await send('Page.createIsolatedWorld',{frameId:frame.id,worldName:'browserctrl-vault'},sid,5000);
            const scan=await send('Runtime.evaluate',{expression:secretFreeDocumentExpression(meta.origin,meta.forbidden),contextId:executionContextId,returnByValue:true},sid,5000);
            if(!scan.exceptionDetails && scan.result?.value?.ok===true) {
              const current=await send('Page.getFrameTree',{},sid,5000);
              if(current.frameTree.frame.loaderId!==frame.loaderId) throw Error('navigation_cleanup_unverified');
              // Chromium restores visible form values through history even when
              // the old JS context is gone. Only this action's fresh-tab history
              // can be discarded; an unsupported reset keeps observation blocked.
              await send('Page.resetNavigationHistory',{},sid,5000);
              const history=await send('Page.getNavigationHistory',{},sid,5000);
              const currentEntry=history.entries?.[0];
              if(history.entries?.length!==1 || history.currentIndex!==0 || !currentEntry || currentEntry.url!==frame.url || new URL(currentEntry.url).origin!==meta.origin || meta.forbidden.some(value=>currentEntry.url.includes(value)||currentEntry.url.includes(encodeURIComponent(value)))) throw Error('navigation_history_cleanup_unverified');
              return {ok:true,document_replaced:true};
            }
          }
          if(Date.now()>=until) break;
          await new Promise(resolve=>setTimeout(resolve,50));
        } while(true);
        // Clear known inputs as a best effort, but the old JS/React state can
        // retain values. Same-document cleanup must never release observation.
        if(frame.loaderId!==original.loaderId) return {ok:false,document_replaced:false};
      }
      if (!meta.cleanup) meta.authorize();
      const {executionContextId} = await send('Page.createIsolatedWorld', {frameId:tree.frameTree.frame.id,worldName:'browserctrl-vault'}, sid, 15000);
      // Never retry a mutating evaluation after context/transport failure.
      if (!meta.cleanup) meta.authorize();
      const result = await send('Runtime.evaluate', {expression,contextId:executionContextId,awaitPromise:true,returnByValue:true}, sid, 25000);
      if (result.exceptionDetails || !result.result?.value) throw Error('entry_failed');
      return meta.cleanup ? {ok:false,document_replaced:false} : result.result.value;
    },
  });
  const withVaultInput = (targetId, sessionId, action) => runQueuedInput(inputQueues, targetId, () => {}, async () => {
      if (sessions.get(targetId) !== sessionId) throw new Error('Tab session changed before input.');
      await send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId, 3000);
      try { return await action(); } finally {
        if (!rendering.has(targetId)) send('Emulation.setFocusEmulationEnabled', { enabled: false }, sessionId, 3000).catch(() => {});
      }
    });
  const fillGate = createFillGate(port, {
    recording: () => captureEnabled() || readActive()?.port === port || Object.values(rec.all()).some(r => r.port === port),
    send: (...args) => send(...args),
    sessionFor: (targetId, options) => sessionFor(targetId, options),
    // Serialized with other input on the tab, with the page told it has focus.
    withInput: withVaultInput,
    onLift: targetId => { buffers.delete(targetId); },
  });
  const exactTransferResult = raw => raw && Object.keys(raw).length === 1 && Object.hasOwn(raw,'result') && safeTransferReceipt(raw.result);
  const transferGate = createTransferGate({fillGate, send: (...args) => send(...args), sessionFor: id => sessionFor(id),
    recording: () => captureEnabled() || readActive()?.port === port || Object.values(rec.all()).some(r => r.port === port),
    withInput: withVaultInput,
  });
  // Chrome answers a passkey ceremony only in a selected tab. Selecting it takes no OS focus.
  // Where the browser can say which tab was selected before (Dia), that one is selected again.
  const revealTab = async (targetId, url) => {
    let previous = null;
    try {
      const windows = await getNativeTabAdapter(PORT_TO_KEY[port]).listTabs();
      const mine = windows.filter(w => w.tabs.some(t => t.url === url));
      const active = mine.length === 1 ? mine[0].tabs.find(t => t.id === mine[0].activeTabId) : null;
      if (active && active.url !== url) previous = active;
    } catch { /* No native inventory: the tab stays selected afterwards. */ }
    await send('Target.activateTarget', { targetId }, undefined, 5000);
    return async () => {
      if (!previous) return;
      const { targetInfos } = await send('Target.getTargets', {}, undefined, 5000);
      const hits = targetInfos.filter(t => t.type === 'page' && t.url === previous.url && t.title === previous.title);
      if (hits.length === 1) await send('Target.activateTarget', { targetId: hits[0].targetId }, undefined, 5000);
    };
  };
  const passkeyGate = createPasskeyGate({fillGate, send: (...args) => send(...args), sessionFor: id => sessionFor(id),
    recording: () => captureEnabled() || readActive()?.port === port || Object.values(rec.all()).some(r => r.port === port),
    withInput: withVaultInput, reveal: revealTab,
    // The gate turns focus emulation off to see whether the tab really shows; a tab kept
    // rendering (wake) gets it back.
    resume: async (targetId, sessionId) => { renderedSessions.delete(targetId); await renderSession(targetId, sessionId); },
  });
  // A tab whose page target was replaced (a prerendered page activated) is followed to its
  // new target: requests naming the old id go to the new one, and everything keyed by the id
  // (session, claim, current tab, alias, mark, recording, vault taint) moves with it.
  const swaps = createSwapTracker({
    getTargets: () => send('Target.getTargets', {}, undefined, 5000),
    getTargetInfo: targetId => send('Target.getTargetInfo', { targetId }, undefined, 5000),
    onSwap: (from, to) => followSwap(from, to),
    // Which tab became the prerendered page is unclear: nothing moves, but the new page
    // inherits every candidate's protection.
    onAmbiguous: (from, to) => { fillGate.replaced(from, to); vaultGate.replaced(from, to); },
  });
  async function followSwap(from, to) {
    // Taint first: nothing may reach the new target unprotected.
    fillGate.replaced(from, to);
    vaultGate.replaced(from, to);
    trace('event', { method: 'browserctrl.targetSwapped', params: { from, to } });
    telemetry('target_swapped', { reason: 'prerender' });
    const oldSession = sessions.get(from);
    sessions.delete(from);
    enabled.delete(from);
    renderedSessions.delete(from);
    buffers.delete(from);
    dialogs.delete(from);
    crashed.delete(from);
    fileChoosers.delete(from);
    targetTypes.delete(from);
    targetTypes.set(to, 'page');
    if (rendering.delete(from)) rendering.add(to);
    // The old session never answers again and is never detached: fail what waits on it.
    if (oldSession) {
      for (const [id, p] of pending) {
        if (p.sessionId !== oldSession) continue;
        pending.delete(id);
        p.reject(new Error(`The tab's target changed (prerendered page activated) during this call; its outcome is uncertain and it was not replayed. Continuing on ${to.slice(0, 8)}.`));
      }
    }
    const moves = [
      () => { const held = claims.get(port, from); if (held) { claims.claim(port, to, { owner: held.owner, label: held.label, steal: true }); claims.release(port, from, { steal: true }); } },
      () => currentTab.retarget(port, from, to),
      () => state.retarget(port, from, to),
      () => anonymousContexts.retarget(port, from, to),
      () => { const row = rec.get(from); if (row) { rec.update(to, row); rec.update(from, null); } },
    ];
    for (const move of moves) { try { move(); } catch { /* the rest still move */ } }
    // A recording (or a kept-awake tab) needs its script and emulation on the new session.
    if (rec.get(to) || rendering.has(to)) await sessionFor(to).then(sid => renderSession(to, sid)).catch(() => {});
    else instrumentNewTarget(to).catch(() => {});
  }
  let lastActivity = Date.now();
  let stopping = false;
  let connected = false;
  let initialized = false;
  let socketIdentity = null;
  let healthProbe = null;
  let retiring = false;
  // Why this daemon should give way to one on newer code (a client asked while it was busy, or
  // the code on disk changed), or null. It retires itself once nothing is in flight.
  let upgradeWanted = null;
  let replySequence = 0;

  const bufFor = targetId => {
    if (!buffers.has(targetId)) buffers.set(targetId, { console: [], errors: [], network: [] });
    return buffers.get(targetId);
  };
  const targetOf = sessionId => {
    for (const [t, s] of sessions) if (s === sessionId) return t;
    return null;
  };

  // Exits unconditionally: every step is synchronous, bounded and guarded, nothing waits on
  // the browser or a client, and no state can refuse it. Durable state (claims, vault
  // protection markers, recordings) is already on disk and is left there; only this daemon's
  // own socket and owner file go, released first so a successor can start at once.
  const shutdown = (reason = 'requested') => {
    if (stopping) process.exit(0);
    stopping = true;
    try { telemetry('shutdown', { reason, pendingCount: pending.size }); } catch {}
    try {
      if (process.platform === 'win32') {
        const owner = readOwner(port);
        if (owner?.pid === process.pid && owner?.processStart === socketIdentity?.processStart) fs.unlinkSync(ownerFile(port));
      } else if (socketIdentity?.ino === fs.statSync(SOCK(port)).ino) {
        fs.unlinkSync(SOCK(port));
        fs.unlinkSync(ownerFile(port));
      }
    } catch {}
    // Unsaved capture goes to disk, unless the data folder is gone (a removed test home or
    // worktree): flushing would recreate it.
    try { if (fs.existsSync(dirs.data)) capture.store.flush(); } catch {}
    process.exit(0);
  };

  function wire(socket) {
    socket.onmessage = e => {
      if (socket !== ws || stopping) return;
      const d = JSON.parse(e.data);
      // WebAuthn events carry a virtual authenticator's credential, private key included. The
      // passkey gate reads what it needs with its own calls; an event is never traced or kept.
      if (!d.id && d.method?.startsWith('WebAuthn.')) return;
      if (d.id) { replySequence++; trace('reply', {id:d.id, result:d.result, errorCode:d.error?.code}); }
      else if (d.method?.startsWith('Target.')) trace('event', d);
      if (d.id && pending.has(d.id)) {
        const { resolve, reject } = pending.get(d.id);
        pending.delete(d.id);
        return d.error ? reject(new Error(d.error.message)) : resolve(d.result);
      }
      if (!d.method) return;
      const targetId = d.sessionId ? targetOf(d.sessionId) : null;
      if (d.method.startsWith('Target.')) swaps.onEvent(d);
      if (d.method === 'Target.targetCreated' && d.params?.targetInfo) targetTypes.set(d.params.targetInfo.targetId, d.params.targetInfo.type);
      if (d.method === 'Target.targetCreated' && d.params?.targetInfo?.type === 'page') {
        // A prerendered page is instrumented once it is activated into a tab. Attaching to
        // it now would cancel the prerender.
        if (d.params.targetInfo.subtype === 'prerender') return;
        // A tab that appears mid-recording has to be instrumented now, not when
        // a poll gets round to it: the interesting click is usually the first
        // thing that happens in a tab someone just opened.
        instrumentNewTarget(d.params.targetInfo.targetId).catch(() => {});
        return;
      }
      if (d.method === 'Target.detachedFromTarget' || d.method === 'Target.targetDestroyed') {
        const gone = d.params?.targetId ?? targetId;
        if (gone) {
          sessions.delete(gone);
          enabled.delete(gone);
          renderedSessions.delete(gone);
          if (d.method === 'Target.targetDestroyed') rendering.delete(gone);
          buffers.delete(gone);
          targetTypes.delete(gone);
          dialogs.delete(gone);
          crashed.delete(gone);
          if (d.method === 'Target.targetDestroyed') {
            fillGate.closed(gone);
            try {
              if (claims.get(port, gone)) claims.release(port, gone, { steal: true });
            } catch { /* A claims error is reported on the next caller operation. */ }
          }
        }
        return;
      }
      if (vaultGate.suppressed(targetId)) return;
      // A tab holding a protected fill keeps no console, network, recorder or annotation rows.
      const quiet = targetId && fillGate.quiet(targetId, targetTypes.get(targetId));
      if (d.method === 'Runtime.bindingCalled' && d.params?.name === '__cdpSend') {
        // The overlay hands annotations back through a CDP binding rather than
        // HTTP: current Chromium blocks an HTTPS page from reaching loopback.
        if (!quiet) collectFromPage(targetId, d.params.payload, d.params.executionContextId).catch(() => {});
        return;
      }
      if (!targetId) return;
      if (d.method === 'Page.javascriptDialogOpening') {
        dialogs.set(targetId, { type: d.params.type, message: String(d.params.message || '').slice(0, 300), defaultPrompt: d.params.defaultPrompt, url: d.params.url, at: Date.now() });
        for (const res of dialogWaiters.get(targetId) || []) res({ dialogOpened: dialogs.get(targetId) });
        return;
      }
      if (d.method === 'Page.javascriptDialogClosed') { dialogs.delete(targetId); return; }
      if (d.method === 'Page.fileChooserOpened') { fileChoosers.set(targetId, { backendNodeId: d.params.backendNodeId, mode: d.params.mode, at: Date.now() }); return; }
      if (d.method === 'Inspector.targetCrashed') { crashed.set(targetId, Date.now()); return; }
      if (d.method === 'Page.frameNavigated' && !d.params?.frame?.parentId) { crashed.delete(targetId); dialogs.delete(targetId); }
      if (quiet) return;
      const buf = bufFor(targetId);
      // Exemplar capture is a side channel: a bad event must never take the daemon down.
      if (d.method.startsWith('Network.')) { try { capture.onEvent(d.method, d.params, d.sessionId); } catch {} }
      if (d.method === 'Runtime.consoleAPICalled') {
        ringPush(buf.console, {
          ts: Date.now(),
          level: d.params.type,
          text: (d.params.args || []).map(a => a.value ?? a.description ?? a.type).join(' '),
        });
      } else if (d.method === 'Log.entryAdded') {
        ringPush(buf.console, {
          ts: Date.now(),
          level: d.params.entry.level,
          text: d.params.entry.text,
          url: d.params.entry.url,
        });
      } else if (d.method === 'Runtime.exceptionThrown') {
        const ex = d.params.exceptionDetails;
        ringPush(buf.errors, {
          ts: Date.now(),
          text: ex.exception?.description || ex.text,
          url: ex.url,
          line: ex.lineNumber,
        });
      } else if (d.method === 'Network.requestWillBeSent') {
        ringPush(buf.network, {
          ts: Date.now(),
          requestId: d.params.requestId,
          method: d.params.request.method,
          url: d.params.request.url,
          status: null,
        });
      } else if (d.method === 'Network.responseReceived') {
        const row = buf.network.findLast(r => r.requestId === d.params.requestId);
        if (row) {
          row.status = d.params.response.status;
          row.mimeType = d.params.response.mimeType;
          row.doneTs = Date.now();
        }
      } else if (d.method === 'Network.loadingFailed') {
        const row = buf.network.findLast(r => r.requestId === d.params.requestId);
        if (row) {
          row.failed = true;
          row.errorText = d.params.errorText;
          row.doneTs = Date.now();
        }
      }
    };
    socket.onclose = async () => {
      trace('disconnected');
      if (stopping || socket !== ws) return;
      telemetry('browser_disconnected', { pendingCount: pending.size });
      connected = false;
      sessions.clear();
      enabled.clear();
      buffers.clear();
      targetTypes.clear();
      attaching.clear();
      // Anything in flight is gone with the socket: fail it now rather than
      // letting callers sit until their timeout.
      for (const [id, p] of pending) {
        pending.delete(id);
        p.reject(
          new Error(
            'Browser connection dropped mid-request. Its outcome is uncertain; it was not replayed. ' +
              'Observe current browser state before deciding whether to retry.',
          ),
        );
      }
      // The browser may just be restarting, e.g. `cdp launch dia`.
      let attempt = 0;
      for (const delay of RECONNECT_DELAYS_MS) {
        await new Promise(r => setTimeout(r, delay));
        if (stopping) return;
        telemetry('reconnect_attempt', { attempt: ++attempt });
        try {
          const url = await browserWsUrl(port);
          const next = await openWithPromptNotice(url);
          ws = next;
          connected = true;
          wire(next);
          telemetry('reconnected', { attempt });
          armTargetDiscovery().catch(() => {});
          return;
        } catch {
          telemetry('reconnect_failed', { attempt });
        }
      }
      telemetry('reconnect_exhausted');
      shutdown('reconnect_exhausted');
    };
  }

  // An annotation arriving from the page. The page knows which element and
  // what note; only we can add the tab identity and a cropped screenshot.
  async function collectFromPage(targetId, raw, contextId) {
    if (vaultGate.suppressed(targetId) || fillGate.tainted(targetId)) return;
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      return;
    }
    if (envelope.kind === 'events') {
      try { appendEvents(envelope.id, envelope.rows || []); } catch { /* a recording must never take the daemon down */ }
      return;
    }
    if (envelope.kind === 'rr') {
      try { rec.appendFromPage(targetId, envelope); } catch { /* a recording must never take the daemon down */ }
      return;
    }
    // A CDP binding is one-way, so an answer goes back as an evaluate.
    if (envelope.kind === 'pins-request' || envelope.kind === 'resolve') {
      if (envelope.kind === 'resolve') annotations.remove(envelope.id);
      const rows = annotations.forPage(envelope.url);
      const payload = JSON.stringify({ pins: rows, sessions: sessions.live() });
      const sessionId = await sessionFor(targetId);
      await send(
        'Runtime.evaluate',
        {
          expression: `window.__cdpOverlay && window.__cdpOverlay.setPins(${JSON.stringify(rows)}, ${JSON.stringify(sessions.live())})`,
          // The overlay lives in the isolated world; the call came from that context.
          contextId,
          returnByValue: true,
        },
        sessionId,
        5000,
      ).catch(() => {});
      void payload;
      return;
    }
    if (envelope.kind !== 'annotation') return;
    const payload = envelope.payload || {};
    const row = annotations.add({
      ...payload,
      tab: { targetId, port, alias: state.getAlias(port, targetId) },
    });
    const box = payload.element?.box;
    const scroll = payload.element?.scroll || { x: 0, y: 0 };
    if (box) {
      try {
        const pad = 8;
        const sessionId = await sessionFor(targetId);
        const shot = await send(
          'Page.captureScreenshot',
          {
            format: 'png',
            captureBeyondViewport: true,
            clip: {
              x: Math.max(0, box.x + scroll.x - pad),
              y: Math.max(0, box.y + scroll.y - pad),
              width: box.w + pad * 2,
              height: box.h + pad * 2,
              scale: 1,
            },
          },
          sessionId,
          20000,
        );
        fs.writeFileSync(annotations.shotPath(row.id), Buffer.from(shot.data, 'base64'));
        annotations.update(row.id, { screenshot: annotations.shotPath(row.id) });
      } catch {
        /* a screenshot is a nicety; the annotation itself already landed */
      }
    }
    // Annotating a tab is itself a handover, so mark it for the agent.
    state.mark(port, targetId, { note: payload.note, url: payload.page?.url, title: payload.page?.title });
  }

  // Requests that arrive while we are between browsers wait briefly for the
  // reconnect instead of being written into a dead socket.
  async function ensureConnected() {
    if (retiring) throw new Error('Browser transport is retiring. No new request was sent or replayed.');
    if (connected) return;
    const deadline = Date.now() + WAIT_FOR_RECONNECT_MS;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 100));
      if (connected) return;
    }
    throw new Error(
      `The browser on port ${port} is not connected. It may have quit. Check with: cdp browsers`,
    );
  }

  const send = async (method, params = {}, sessionId, timeoutMs = DEFAULT_TIMEOUT_MS, probe = false) => {
    await ensureConnected();
    return new Promise((resolve, reject) => {
      const id = nextId++;
      trace('send', {id, method, sessionId, params});
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          trace('timeout', {id, method, sessionId});
          telemetry('protocol_timeout', { method, durationMs: timeoutMs, pendingCount: pending.size });
          reject(
            new Error(
              `${method} timed out after ${timeoutMs}ms. Its outcome is uncertain; it was not replayed. ` +
                `The tab may be suspended, busy, or waiting on a modal.`,
            ),
          );
          if (!probe) void checkTransport();
        }
      }, timeoutMs);
      pending.set(id, {
        sessionId,
        resolve: v => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: e => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      } catch {
        pending.get(id)?.reject(new Error('Browser transport write failed. Its outcome is uncertain; it was not replayed.'));
        pending.delete(id);
        if (!probe) void checkTransport();
      }
    });
  };

  async function checkTransport() {
    if (!connected) return { ok: false, recovering: true, code: MY_CODE, pid: process.pid };
    if (retiring) return { ok: false, retiring: true, code: MY_CODE, pid: process.pid };
    if (healthProbe) return healthProbe;
    const transport = ws;
    const repliesBeforeProbe = replySequence;
    healthProbe = (async () => {
      try {
        const v = await send('Browser.getVersion', {}, undefined, healthTimeoutMs(), true);
        telemetry('health', { reason: 'healthy' });
        return { ok: true, connected, browser: v.product, code: MY_CODE, pid: process.pid };
      } catch (e) {
        if (!connected || ws !== transport) return { ok: false, recovering: true, code: MY_CODE, pid: process.pid };
        if (replySequence !== repliesBeforeProbe) {
          telemetry('health', { reason: 'busy' });
          return { ok: false, busy: true, connected: true, code: MY_CODE, pid: process.pid };
        }
        retiring = true;
        // Retire only after a browser-level probe fails, not for a stalled page.
        telemetry('health', { reason: 'unhealthy_transport' });
        setTimeout(() => shutdown('unhealthy_transport'), 50);
        return { ok: false, connected: false, reason: e.message, code: MY_CODE, pid: process.pid };
      }
    })();
    try { return await healthProbe; } finally { healthProbe = null; }
  }

  const enabled = new Set();
  const attaching = new Map();
  // Emulation lives on the session, so a fresh session needs it again.
  async function renderSession(targetId, sessionId) {
    if (!rendering.has(targetId) || renderedSessions.get(targetId) === sessionId) return;
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId, 5000);
    renderedSessions.set(targetId, sessionId);
  }
  async function sessionFor(targetId, { light = false, attachTimeoutMs } = {}) {
    if (attaching.has(targetId)) {
      await attaching.get(targetId);
      return sessionFor(targetId, { light, attachTimeoutMs });
    }
    if (sessions.has(targetId) && (light || enabled.has(targetId))) return sessions.get(targetId);
    const transport = ws;
    const task = (async () => {
      let sessionId = sessions.get(targetId);
      if (!sessionId) {
        ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }, undefined, attachTimeoutMs));
        if (ws !== transport) throw new Error('Browser changed during attachment; observe again.');
        sessions.set(targetId, sessionId);
      }
      if (!light) await enableDomains(targetId, sessionId);
      return sessionId;
    })();
    attaching.set(targetId, task);
    try { return await task; } finally {
      if (attaching.get(targetId) === task) attaching.delete(targetId);
    }
  }

  // An iframe of another site is its own target; one of the tab's site lives in the tab's session.
  const framesOf = tabTargetId => listFrames(tabTargetId, {
    targets: async () => (await send('Target.getTargets')).targetInfos,
    tree: async targetId => (await send('Page.getFrameTree', {}, await sessionFor(targetId, { light: true }), 5000)).frameTree,
  });

  // The tab an iframe target belongs to; null when the target is no iframe. Climbs by target, and
  // where the parent is a frame inside another target's process, asks the targets that have frames.
  async function tabOfFrame(targetId) {
    const { targetInfos } = await send('Target.getTargets', {}, undefined, 5000);
    const target = targetInfos.find(t => t.targetId === targetId);
    if (!target) throw new Error('No such target.');
    if (target.type !== 'iframe') return null;
    const seen = new Set();
    for (let t = target; t && !seen.has(t.targetId); t = targetInfos.find(x => x.targetId === t.parentId) || targetInfos.find(x => x.targetId === t.parentFrameId)) {
      if (t.type === 'page') return t.targetId;
      seen.add(t.targetId);
    }
    for (const page of targetInfos.filter(t => t.type === 'page' && fillGate.tainted(t.targetId))) {
      if ((await framesOf(page.targetId)).some(f => f.targetId === targetId)) return page.targetId;
    }
    throw new Error('The iframe belongs to no known tab.');
  }

  // The session to use for a frame of the claimed tab (never a matching iframe in another tab),
  // so Runtime.evaluate and Input.* run in the iframe. A frame inside its parent's process has no
  // session of its own: scripts go to an isolated world of that frame, input to the tab.
  async function frameSessionFor(spec, tabTargetId) {
    const target = pickFrame(await framesOf(tabTargetId), spec);
    const sessionId = await sessionFor(target.targetId, { light: true });
    const own = target.frameId === target.targetId;
    if (own) return { sessionId, target };
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: target.frameId, worldName: 'browserctrl-frame' }, sessionId, 5000);
    return { sessionId, target, contextId: executionContextId };
  }

  async function extensionSession(targetInfos) {
    const workers = targetInfos.filter(t => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
    try {
      return await Promise.any(workers.map(async worker => {
        const sid = await sessionFor(worker.targetId, {light:true,attachTimeoutMs:10000});
        const marker = await send('Runtime.evaluate', {expression:'Boolean(globalThis.__cdpAgentBrowser)',returnByValue:true}, sid,15000);
        if (!marker.result?.value) throw Error('Not the handoff extension');
        return sid;
      }));
    } catch (error) { throw Error(`The browserctrl handoff extension is not loaded or responding: ${error.errors?.map(e => e.message).join('; ') || error.message}`); }
  }

  async function resolveExtensionClaims(targetInfos) {
    const destroyed = new Set();
    for (const claim of claims.list(port)) {
      if (targetInfos.some(t => t.targetId === claim.targetId)) continue;
      try {
        const {targetInfo} = await send('Target.getTargetInfo', {targetId:claim.targetId}, undefined,5000);
        targetInfos.push(targetInfo);
      } catch (error) {
        if (!/No target with given id found/.test(error.message)) throw error;
        destroyed.add(claim.targetId);
      }
    }
    return destroyed;
  }

  // Target.targetCreated only arrives if discovery is on, and it has to be
  // re-armed after a browser restart or a mid-recording tab goes unseen again.
  async function armTargetDiscovery() {
    await send('Target.setDiscoverTargets', { discover: true }, undefined, 5000).catch(() => {});
  }

  // Instrument a just-created tab if a recording is in progress on this port.
  // addScriptToEvaluateOnNewDocument lands before the first document runs, so
  // the tab is covered from its first paint rather than from the next poll.
  async function instrumentNewTarget(targetId) {
    const active = readActive();
    if (!active || active.port !== port || !active.script) return;
    const sessionId = await sessionFor(targetId).catch(() => null);
    if (!sessionId) return;
    const toTarget = (m, p, t) => send(m, p, sessionId, t);
    await world.addScript(toTarget, active.script, 5000).catch(() => {});
    await world.evaluateInWorld(toTarget, `${port}:${targetId}`, active.script).catch(() => {});
  }

  // An exclusive barrier covers recorder installation, teardown and protected input.
  // Legacy recorder rows remain blocking because their setup did not take this barrier.
  function beginRecordingTransition() {
    if (recordingTransition || recorderInstrumentation || runningRequests > 1 || pending.size ||
        activeTargets.size || activeGlobal || activeBrowserOwners.size || extensionMutationActive) {
      throw Error('recording_transition_busy');
    }
    recordingTransition = true;
  }
  async function recordedTargetAbsent(id) {
    const current = swaps.resolve(id);
    const {targetInfos} = await send('Target.getTargets');
    if (targetInfos.some(t => t.targetId === id || t.targetId === current)) return false;
    for (const candidate of new Set([id, current])) {
      try { await send('Target.getTargetInfo', {targetId: candidate}); return false; }
      catch (error) { if (!/No target with given id found/i.test(error.message)) throw error; }
    }
    return true;
  }
  async function stopManaged(targetId, row, reason) {
    const lock = rec.lockRecording(targetId);
    try {
      const current = rec.get(targetId);
      if (!current || current.recordingId !== row.recordingId) throw Error('recording_changed');
      if (Object.values(rec.all()).some(child => child.rootDir === row.dir)) throw Error('recording_has_child_tracks');
      if (current.startPhase === 'reserved') {
        return recoverUnusedRecording({targetId, row: current, remove: rec.removeIfSame, finish: rec.finish});
      }
      if (await recordedTargetAbsent(targetId)) {
        return recoverClosedRecording({targetId, row: current, absent: async () => true, remove: rec.removeIfSame, finish: rec.finish});
      }
      const sid = await sessionFor(targetId);
      const bound = (method, params, timeout = 5000) => send(method, params, sid, timeout);
      return await stopManagedRecording({targetId, row: current, send: bound, patch: rec.patchIfSame, remove: rec.removeIfSame, finish: rec.finish, reason, isTainted: fillGate.tainted});
    } finally { rec.unlockRecording(lock); }
  }
  // Enable the domains we buffer. Failures are non-fatal: a target that
  // refuses one domain should not make the tab undriveable.
  async function enableDomains(targetId, sessionId) {
    // The overlay's and recorders' transport, exposed to the isolated world only:
    // the page's own scripts cannot see it, so they cannot forge what it carries.
    await send('Runtime.addBinding', { name: '__cdpSend', executionContextName: world.WORLD }, sessionId, 5000).catch(() => {});
    // A tab recorded by `rec start` under an earlier session keeps recording.
    if (!recordingTransition && rec.get(targetId)?.scriptId) {
      recorderInstrumentation++;
      try {
        await rec.reinstrument(targetId, (method, params) => send(method, params, sessionId, 5000), `${port}:${targetId}`);
      }
      catch { /* A failed re-instrumentation retains the recording row. */ }
      finally { recorderInstrumentation--; }
    }
    for (const [domain, params] of [
      ['Runtime', {}],
      ['Log', {}],
      ['Page', {}],
      ['Network', {}],
      ['Inspector', {}],
    ]) {
      await send(`${domain}.enable`, params, sessionId, 5000).catch(() => {});
    }
    if (sessions.get(targetId) === sessionId) enabled.add(targetId);
  }

  function identity(req) {
    if (typeof req.owner !== 'string' || !req.owner.trim() || req.owner.length > 256) {
      throw new Error('This client has no agent identity. Use the updated CLI.');
    }
    return { owner: req.owner, label: typeof req.label === 'string' ? req.label : req.owner };
  }

  function assertRunningRequest(req) {
    const cleanup = req.op === 'cdp' && req.method === 'Emulation.setFocusEmulationEnabled' && req.params?.enabled === false;
    if (!cleanup) activity.assertRunning(identity(req).owner);
  }

  function authorizeTarget(req, targetId, held) {
    const who = assertGlobalAvailable(req);
    const active = activeTargets.get(targetId);
    if (active && active.owner !== who.owner) throw new Error(`Tab ${targetId.slice(0, 8)} is busy with another agent's in-flight action.`);
    if (req.light) claims.assertAccess(port, targetId, who);
    else claims.claim(port, targetId, who);
    if (active) active.count++;
    else activeTargets.set(targetId, { owner: who.owner, count: 1 });
    held.push(targetId);
  }

  function assertGlobalAvailable(req) {
    const who = identity(req);
    assertRunningRequest(req);
    if (activeGlobal && activeGlobal.owner !== who.owner) throw new Error('Browser-wide control is blocked by another agent’s in-flight action.');
    return who;
  }

  function authorizeGlobal(req) {
    const who = assertGlobalAvailable(req);
    if ([...activeTargets.values()].some(active => active.owner !== who.owner) ||
        [...activeBrowserOwners.keys()].some(owner => owner !== who.owner)) {
      throw new Error('Browser-wide control is blocked by another agent’s in-flight action.');
    }
    const other = claims.list(port).find(claim => claim.owner !== who.owner);
    if (other) throw new Error(`Browser-wide control is blocked while a tab is claimed by ${other.label} (${other.owner}). Use your own tab.`);
    if (activeGlobal) activeGlobal.count++;
    else activeGlobal = { owner: who.owner, count: 1 };
  }

  let extensionMutationActive = false;

  // Why a stop or cooperative upgrade cannot proceed right now, as a short phrase naming the
  // blocker (and the tab for a vault taint), or null when the daemon is idle enough to retire.
  // `own`: requests the asker itself has in flight (1 for an IPC request, 0 for the daemon's own check).
  // `capture`: whether capture on counts (a stop keeps it; a self-upgrade flushes it to disk on
  // shutdown and the next daemon captures again, so it need not wait).
  const stopBlocker = (own = 1, { capture = true } = {}) => {
    if (runningRequests > own) return 'a command is running';
    if (pending.size) return 'a CDP request is in flight';
    if (activeTargets.size) return 'a tab action is in flight';
    if (activeGlobal) return 'a browser-wide action is in flight';
    if (activeBrowserOwners.size) return 'a browser command is in flight';
    if (vaultGate.blocked()) return 'a protected vault entry is active';
    if (fillGate.active()) { const b = fillGate.blockers().find(x => x.kind === 'taint'); return `a vault taint is held on tab ${b?.targetId ?? '?'}`; }
    if (capture && captureEnabled()) return 'capture is on';
    if (readActive()?.port === port) return 'a read session is active';
    if (Object.values(rec.all()).some(r => r.port === port)) return 'a recording is active';
    return null;
  };

  const transportStatus = () => ({ port, pid: process.pid, code: MY_CODE,
    ok: connected && !retiring, starting: !initialized,
    recovering: initialized && !connected, retiring,
    attached: [...sessions.keys()], rendering: [...rendering], since: lastActivity,
    cooperativeUpgrade: 1, vaultEntry: 1, vaultFill: 1, requestsInFlight: runningRequests,
    cdpPending: pending.size, sensitivePhaseBlocked: vaultGate.blocked(), authWorkflow: vaultGate.progress(), taintedTabs: fillGate.taintedCount(),
    recordingActive: captureEnabled() || readActive()?.port === port || Object.values(rec.all()).some(r => r.port === port) });

  let nextClientId = 1;
  let nextTelemetryRequestId = 1;
  let openClients = 0;
  const server = net.createServer(requireKey(key, sock => {
    const clientId = nextClientId++;
    openClients++;
    lastActivity = Date.now();
    telemetry('ipc_connected', { clientId });
    sock.once('close', () => { openClients--; lastActivity = Date.now(); telemetry('ipc_disconnected', { clientId }); });
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        // Only a daemon running without a key gets here with one: its client expects a private daemon.
        if (req?.op === 'key') return refuseConnection(sock, 'This daemon was started without a key (BROWSERCTRL_DAEMON_KEY_FILE).');
        void (async () => {
          const startedAt = Date.now();
          // For a cdp request: how long the daemon spent before sending the method to the
          // browser (tab attach, input queue, focus, thaw). The rest is the browser's.
          let prepMs;
          const requestId = nextTelemetryRequestId++;
          telemetry('request_started', { requestId, clientId, op: req.op, method: req.method,
            owner: req.owner, pendingCount: pending.size });
          const warnings = [];
          const observe = targetId => warnings.push(...activity.observe({ ...identity(req), targetId, method: req.method || req.op }));
          const reply = (raw, { captured = false } = {}) => {
            // Private capture fields and closed fixed fill receipts reach the trusted driver.
            // Every general read, arbitrary error and warning still passes the redactor.
            const privateCapture = captured && ['vault-capture','vault-card-capture','vault-transfer-capture','vault-passkey'].includes(req.op);
            const privateReceipt = ['vault-card-fill','vault-transfer-fill'].includes(req.op) && exactTransferResult(raw);
            const obj = privateCapture || privateReceipt ? raw : fillGate.redact(raw, fillGate.targetOf(req));
            if (req.op === 'health') telemetry('health', { clientId, reason:
              obj.result?.ok ? 'healthy' : obj.result?.starting ? 'starting' :
              obj.result?.recovering ? 'recovering' : obj.result?.busy ? 'busy' : obj.result?.retiring ? 'retiring' : 'failed' });
            telemetry(obj.error ? 'request_failed' : 'request_complete', {
              requestId, clientId, op: req.op, method: req.method, owner: req.owner,
              durationMs: Date.now() - startedAt, prepMs, pendingCount: pending.size,
            });
            try {
              sock.write(JSON.stringify({ reqId: req.reqId, ...obj, ...(warnings.length ? { warnings: fillGate.redact(warnings) } : {}), ...(req.timing && prepMs !== undefined ? { prepMs } : {}) }) + '\n');
            } catch {}
          };
          lastActivity = Date.now();
          if (!initialized) {
            reply(['health', 'status'].includes(req.op)
              ? { result: { ok: false, starting: true, code: MY_CODE, pid: process.pid } }
              : { error: 'Browser connection is starting. No request was sent; retry after approval.' });
            return;
          }
          // A request naming a tab whose page target was replaced acts on the replacement.
          if (['cdp', 'events', 'render', 'detach', 'browser'].includes(req.op)) {
            await swaps.settled();
            const follow = id => {
              const to = typeof id === 'string' ? swaps.resolve(id) : id;
              if (to !== id && !warnings.includes(SWAP_NOTE(to))) warnings.push(SWAP_NOTE(to));
              return to;
            };
            if (req.targetId) req.targetId = follow(req.targetId);
            if (req.op === 'browser' && req.params?.targetId) req.params = { ...req.params, targetId: follow(req.params.targetId) };
          }
          let countedRequest = false;
          const held = [];
          let globalHeld = false;
          let browserHeld = false;
          let extensionMutationHeld = false;
          try {
            if (retiring && !['ping','health','status','heal'].includes(req.op)) throw Error('daemon_retiring');
            if (recordingTransition && !['ping','health','status','heal'].includes(req.op)) throw Error('recording_transition_busy');
            // `heal` (and the lifecycle stop/upgrade) must run precisely when a sensitive gate
            // is stuck, so they are never refused by it.
            if (vaultGate.blocked() && !['ping','health','status','heal','stop','upgrade','vault-recover','vault-continue','vault-workflow'].includes(req.op)) throw Error('sensitive_phase_blocked');
            // A fill may name its tab by a unique prefix of the target id (what `open --id` prints):
            // the full id is settled here so the taint checks below look at the right tab.
            if (req.op === 'vault-fill' && typeof req.request?.destination?.tab_id === 'string') {
              try {
                const { targetInfos } = await send('Target.getTargets', {}, undefined, 5000);
                const hit = resolveFillTab(targetInfos, req.request.destination.tab_id);
                if (hit.targetId) req.request.destination.tab_id = hit.targetId;
              } catch {}
            }
            const fillTarget = fillGate.targetOf(req);
            if (fillTarget && fillGate.tainted(fillTarget)) await fillGate.settle(fillTarget);
            await fillGate.locate(req, tabOfFrame);
            const refused = fillGate.refusal(req);
            if (refused) throw Error(refused);
            if (!['ping','health','status','heal'].includes(req.op)) { runningRequests++; countedRequest = true; }
            if (!['ping', 'health', 'status', 'heal', 'activity'].includes(req.op)) {
              assertRunningRequest(req);
              const owner = identity(req).owner;
              if (Object.values(rec.all()).some(row => row.port === port && row.managed && row.owner === owner)) rec.touchOwner(port, owner, Date.now());
            }
            if (['browser', 'cdp', 'detach', 'render'].includes(req.op)) assertGlobalAvailable(req);
            if (req.op === 'vault-recover') {
              const verifyAbsent = async targetId => {
                const {targetInfos}=await send('Target.getTargets');
                const current=swaps.resolve(targetId);
                return !targetInfos.some(t=>t.targetId===targetId || t.targetId===current);
              };
              const gate = fillGate.hasOrphan(req.request?.destination?.tab_id) ? fillGate : vaultGate;
              reply({result:await gate.recover(req.request,identity(req).owner,verifyAbsent)});
            }
            else if (req.op === 'rec-start' || req.op === 'rec-stop' || req.op === 'rec-recover') {
              const who = identity(req), targetId = req.targetId;
              if (typeof targetId !== 'string' || !targetId) throw Error('invalid_recording_target');
              beginRecordingTransition();
              try {
                if (req.op === 'rec-start' && (fillGate.taintedCount() || vaultGate.blocked())) throw Error('sensitive_phase_blocked');
                if (req.op !== 'rec-recover') authorizeTarget(req, targetId, held);
                if (req.op === 'rec-recover') {
                  if (!/^[A-Fa-f0-9]{32}$/.test(targetId)) throw Error('recording_exact_target_required');
                  const lock = rec.lockRecording(targetId);
                  try {
                    const row = rec.get(targetId);
                    if (!row || row.owner !== who.owner || row.port !== port) throw Error('recording_not_owned');
                    if (Object.values(rec.all()).some(child => child.rootDir === row.dir)) throw Error('recording_has_child_tracks');
                    reply({result: await recoverClosedRecording({targetId, row, absent: recordedTargetAbsent, remove: rec.removeIfSame, finish: rec.finish})});
                  } finally { rec.unlockRecording(lock); }
                } else if (req.op === 'rec-start') {
                  if (req.options && (typeof req.options !== 'object' || Array.isArray(req.options) ||
                      Object.keys(req.options).some(k => !['out', 'label'].includes(k)) ||
                      Object.values(req.options).some(v => v != null && typeof v !== 'string'))) throw Error('invalid_recording_options');
                  const local = {port, send: async (target, method, params, timeout) =>
                    send(method, params, await sessionFor(target), timeout)};
                  reply({result: await rec.start(local, targetId, {...req.options, owner: who.owner, managed: true})});
                } else {
                  const row = rec.get(targetId);
                  if (!row || row.owner !== who.owner || row.port !== port) throw Error('recording_not_owned');
                  const result = await stopManaged(targetId, row, 'requested');
                  reply({result});
                }
              } finally { recordingTransition = false; }
            }
            else if (['vault-card-capture','vault-card-fill','vault-transfer-capture','vault-transfer-fill'].includes(req.op)) {
              const who = identity(req), capture = ['vault-card-capture','vault-transfer-capture'].includes(req.op);
              const hooks = {claimOf: target => claims.get(port,target)?.owner, authorize: target => {
                const claim = claims.get(port,target), active = activeTargets.get(target);
                if ((activeGlobal && activeGlobal.owner !== who.owner) || [...activeBrowserOwners.keys()].some(owner => owner !== who.owner)) return 'action_active';
                if ((capture && !claim) || (claim && claim.owner !== who.owner)) return 'tab_not_owned';
                if (active && active.owner !== who.owner) return 'action_active';
                claims.claim(port,target,who);
                if (active) active.count++; else activeTargets.set(target,{owner:who.owner,count:1});
                held.push(target); return null;
              }};
              reply({result:await transferGate[req.op.startsWith('vault-card-') ? capture ? 'captureCard' : 'fillCard' : capture ? 'capture' : 'fill'](req.request,who.owner,hooks)}, {captured:capture});
            }
            else if (req.op === 'vault-fill') {
              const who = identity(req);
              reply({result:await fillGate.run(req.request, who.owner, target => {
                const claim = claims.get(port, target), active = activeTargets.get(target);
                if (claim && claim.owner !== who.owner) return 'tab_not_owned';
                if (active && active.owner !== who.owner) return 'action_active';
                claims.claim(port, target, who);
                if (active) active.count++;
                else activeTargets.set(target, { owner: who.owner, count: 1 });
                held.push(target);
                return null;
              }, { limits: req.limits === true })});
            }
            else if (req.op === 'vault-capture') {
              const who = identity(req);
              reply({result:await fillGate.capture(req.request, who.owner, {
                claimOf: target => claims.get(port, target)?.owner,
                authorize: target => {
                  const claim = claims.get(port, target), active = activeTargets.get(target);
                  if (!claim || claim.owner !== who.owner) return 'tab_not_owned';
                  if (active && active.owner !== who.owner) return 'action_active';
                  if (active) active.count++;
                  else activeTargets.set(target, { owner: who.owner, count: 1 });
                  held.push(target);
                  return null;
                },
              })}, { captured: true });
            }
            else if (req.op === 'vault-passkey') {
              // A new credential (private key included) is private to the trusted driver, like a
              // captured value; an assertion's receipt carries only the new use counter.
              const who = identity(req);
              reply({result:await passkeyGate.run(req.request, who.owner, {
                claimOf: target => claims.get(port, target)?.owner,
                authorize: target => {
                  const claim = claims.get(port, target), active = activeTargets.get(target);
                  if ((activeGlobal && activeGlobal.owner !== who.owner) || [...activeBrowserOwners.keys()].some(owner => owner !== who.owner)) return 'action_active';
                  if (!claim || claim.owner !== who.owner) return 'tab_not_owned';
                  if (active && active.owner !== who.owner) return 'action_active';
                  if (active) active.count++;
                  else activeTargets.set(target, { owner: who.owner, count: 1 });
                  held.push(target);
                  return null;
                },
              })}, { captured: true });
            }
            else if(req.op==='vault-workflow') {
              const target=req.request?.destination?.tab_id,owner=identity(req).owner;
              if(!target || activeTargets.size || activeGlobal || activeBrowserOwners.size)reply({result:{status:'failed',verification:'not_verified',input_attempted:false,action_may_have_run:false,code:'action_active'}});
              else {
                const authorize=renew=>{
                  const claim=claims.get(port,target);
                  if(claim && claim.owner!==owner)throw Error('protected_target_not_owned');
                  if(!claim && !renew)throw Error('protected_target_not_owned');
                  if(renew)claims.claim(port,target,{owner,label:'protected-auth-workflow'});
                };
                reply({result:await vaultGate.workflow(req.request,authorize,owner)});
              }
            }
            else if (req.op === 'vault-entry' || req.op === 'vault-continue') {
              const target = req.request?.destination?.tab_id;
              if (!target || activeTargets.size || activeGlobal || activeBrowserOwners.size) reply({result:{status:'failed',verification:'not_verified',input_attempted:false,action_may_have_run:false,code:'action_active'}});
              else {
                const owner=identity(req).owner;
                const authorize=()=>{
                  const claim=claims.get(port,target);
                  if(!claim || claim.owner!==owner) throw Error('protected_target_not_owned');
                };
                authorize();
                reply({result:await (req.op==='vault-continue'?vaultGate.continue(req.request,authorize,owner):vaultGate.run(req.request,authorize,owner))});
              }
            }
            else if (req.op === 'ping') reply({ result: 'pong' });
            else if (req.op === 'health') {
              reply({ result: Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
                ? await checkTransport() : { ...transportStatus(), unchecked: true } });
            } else if (req.op === 'activity') {
              const who = identity(req);
              if (req.action === 'describe' && req.activityOwner && req.activityOwner !== who.owner) throw new Error('Describe only your own agent activity.');
              const result = activity.control(req.action || 'list', { owner: req.activityOwner || who.owner, label: who.label, intent: req.intent, completed: req.completed, total: req.total });
              reply({ result: req.action === 'list' || !req.action ? activity.snapshot(claims.list(port)) : result });
            } else if (req.op === 'status') {
              reply({ result: transportStatus() });
            } else if (req.op === 'replaced') {
              reply({ result: swaps.list() });
            } else if (req.op === 'stop' || req.op === 'upgrade') {
              // A taint on a tab that has since closed must not defer a stop or upgrade: drop
              // stale taints against the live tab set first, then judge whether anything real
              // is in flight. This is what used to force a manual `kill` to recover.
              try { const { targetInfos } = await send('Target.getTargets', {}, undefined, 5000); fillGate.prune(new Set(targetInfos.map(t => t.targetId))); } catch {}
              const blocker = stopBlocker();
              if (blocker) {
                // An upgrade answers with the named blocker so the requesting client can say
                // exactly what deferred it (and which tab), rather than a generic sentence.
                if (req.op === 'upgrade') {
                  // Not refused: remembered. This daemon retires by itself once the blocker
                  // clears, and the asking client goes on with this one meanwhile.
                  if (!upgradeWanted) { upgradeWanted = 'requested'; telemetry('upgrade_deferred', { blocker }); }
                  reply({ result: { deferred: true, blocker, retiresWhenFree: true } }); return;
                }
                throw Error('daemon_busy_or_recording');
              }
              retiring = true;
              reply({ result: 'stopping' });
              setTimeout(shutdown, 50);
            } else if (req.op === 'heal') {
              // The sanctioned equivalent of hand-deleting the taint marker: prune taints and
              // orphan marks for tabs that have closed (or outlived their TTL) so a stuck
              // sensitive-entry gate releases. Live recordings/captures are left untouched.
              let live = null;
              try { const { targetInfos } = await send('Target.getTargets', {}, undefined, 5000); live = new Set(targetInfos.map(t => t.targetId)); } catch {}
              const dropped = fillGate.prune(live);
              reply({ result: {
                prunedTaints: dropped.taints, prunedOrphans: dropped.orphans,
                taintedTabs: fillGate.taintedCount(), blockedBy: stopBlocker(),
                capture: captureEnabled(), recordings: Object.values(rec.all()).filter(r => r.port === port).length,
              } });
            } else if (req.op === 'extension') {
              const who = assertGlobalAvailable(req);
              if (!Array.isArray(req.args) || (!extensionReads.has(req.method) && !extensionScoped.has(req.method))) throw Error('Unsupported structured extension operation');
              if (extensionScoped.has(req.method)) {
                if (extensionMutationActive) throw Error('Another scoped extension mutation is in flight; inspect again before retrying');
                extensionMutationActive = extensionMutationHeld = true;
                activeBrowserOwners.set(who.owner, (activeBrowserOwners.get(who.owner) || 0) + 1);
                browserHeld = true;
              }
              const {targetInfos} = await send('Target.getTargets');
              const workerSession = await extensionSession(targetInfos);
              const evaluate = async expression => {
                assertRunningRequest(req);
                const r = await send('Runtime.evaluate', {expression,awaitPromise:true,returnByValue:true}, workerSession,15000);
                if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
                return r.result?.value;
              };
              if (extensionScoped.has(req.method)) {
                const tabs = await evaluate('chrome.tabs.query({})');
                const affected = affectedExtensionTabs(req.method, req.args, tabs);
                const destroyed = await resolveExtensionClaims(targetInfos);
                assertExtensionClaims(affected, targetInfos, claims.list(port), who.owner, destroyed);
                // Hold the matching page leases through mutation; unrelated pages remain available.
                for (const target of targetInfos.filter(t => t.type === 'page' && affected.some(tab => tab.url === t.url))) authorizeTarget(req, target.targetId, held);
                // Recheck after authorization, before sending the mutation.
                assertExtensionClaims(affected, targetInfos, claims.list(port), who.owner, destroyed);
              }
              const expression = req.method === 'outline'
                ? 'Promise.all([chrome.tabs.query({}),chrome.tabGroups.query({})]).then(([tabs,groups])=>tabs.map(t=>({...t,group:groups.find(g=>g.id===t.groupId)?.title??null,groupCollapsed:groups.find(g=>g.id===t.groupId)?.collapsed??null})))'
                : `chrome.${req.method}(...${JSON.stringify(req.args)})`;
              const result = await evaluate(expression);
              if (req.method === 'tabs.remove') {
                for (const targetId of held) claims.release(port, targetId, who);
              }
              reply({result});
            } else if (['native-group', 'dia-group'].includes(req.op)) {
              const adapter = getNativeTabAdapter(PORT_TO_KEY[port]);
              const who = assertGlobalAvailable(req);
              if (extensionMutationActive) throw Error('Another scoped extension mutation is in flight; inspect again before retrying');
              extensionMutationActive = extensionMutationHeld = true;
              activeBrowserOwners.set(who.owner, (activeBrowserOwners.get(who.owner) || 0) + 1);
              browserHeld = true;
              const {targetInfos} = await send('Target.getTargets');
              const workerSession = await extensionSession(targetInfos);
              const evaluate = async expression => {
                assertRunningRequest(req);
                const r = await send('Runtime.evaluate', {expression,awaitPromise:true,returnByValue:true}, workerSession,15000);
                if(r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
                return r.result?.value;
              };
              const windows = await adapter.listTabs();
              const plan = planNativeGroup(windows, req.ids, req.groupId);
              const extensionTabs = await evaluate('chrome.tabs.query({})');
              const affected = [...plan.tabs, ...extensionTabs.filter(t => t.groupId === req.groupId)];
              if (req.allowFocus === true) {
                const restoreTab = windows.flatMap(w => w.tabs).find(t => t.id === plan.restoreId);
                if (restoreTab) affected.push(restoreTab);
              }
              const destroyed = await resolveExtensionClaims(targetInfos);
              assertExtensionClaims(affected, targetInfos, claims.list(port), who.owner, destroyed);
              for (const target of targetInfos.filter(t => t.type === 'page' && affected.some(tab => tab.url === t.url))) authorizeTarget(req, target.targetId, held);
              assertExtensionClaims(affected, targetInfos, claims.list(port), who.owner, destroyed);
              const authorize = async () => {
                const {targetInfos:currentTargets} = await send('Target.getTargets');
                const currentTabs = await evaluate('chrome.tabs.query({})');
                const currentAffected = [...affected, ...currentTabs.filter(t => t.groupId === req.groupId)];
                const gone = await resolveExtensionClaims(currentTargets);
                assertExtensionClaims(currentAffected, currentTargets, claims.list(port), who.owner, gone);
                for (const target of currentTargets.filter(t => t.type === 'page' && currentAffected.some(tab => tab.url === t.url))) {
                  if (!held.includes(target.targetId)) authorizeTarget(req, target.targetId, held);
                }
                assertExtensionClaims(currentAffected, currentTargets, claims.list(port), who.owner, gone);
              };
              reply({result:await groupNativeTabs(req.ids,req.groupId,{evaluate, authorize, list:adapter.listTabs, focus:adapter.focusTab, allowFocus:req.allowFocus === true})});
            } else if (['native-focus', 'dia-focus'].includes(req.op)) {
              const adapter = getNativeTabAdapter(PORT_TO_KEY[port]);
              authorizeGlobal(req);
              globalHeld = true;
              observe(req.nativeId);
              reply({result: await adapter.focusTab(req.nativeId)});
            } else if (req.op === 'browser') {
              // SystemInfo.getInfo: the browser's command line, read by ops.headlessBrowser.
              const reads = ['Browser.getVersion', 'SystemInfo.getInfo', 'Target.getTargets', 'Target.getTargetInfo', 'Target.getBrowserContexts'];
              if (!reads.includes(req.method)) {
                activeBrowserOwners.set(req.owner, (activeBrowserOwners.get(req.owner) || 0) + 1);
                browserHeld = true;
              }
              if (['Target.closeTarget', 'Target.activateTarget', 'Target.attachToTarget'].includes(req.method)) {
                authorizeTarget(req, req.params?.targetId, held);
              } else if (req.method === 'Target.disposeBrowserContext') {
                const { targetInfos } = await send('Target.getTargets');
                for (const target of targetInfos.filter(t => t.browserContextId === req.params?.browserContextId)) {
                  authorizeTarget(req, target.targetId, held);
                }
              } else if (!reads.includes(req.method) && !['Target.createTarget', 'Target.createBrowserContext'].includes(req.method)) {
                authorizeGlobal(req);
                globalHeld = true;
              }
              if (req.method === 'Target.createTarget') identity(req);
              assertRunningRequest(req);
              observe(req.params?.targetId);
              const result = await send(req.method, req.params, undefined, req.timeoutMs);
              if (req.method === 'Target.createTarget') {
                claims.claim(port, result.targetId, identity(req));
                targetTypes.set(result.targetId, 'page');
                fillGate.created(result.targetId);
              }
              if (req.method === 'Target.closeTarget' && result.success) claims.release(port, req.params.targetId, identity(req));
              reply({ result });
            } else if (req.op === 'cdp') {
              if (!req.targetId) throw new Error('Target-scoped commands require a tab id.');
              if (!targetTypes.has(req.targetId)) {
                const { targetInfo } = await send('Target.getTargetInfo', { targetId: req.targetId });
                targetTypes.set(req.targetId, targetInfo.type);
              }
              if (targetTypes.get(req.targetId) !== 'page' || /^(Browser|Target|Storage|Tracing)\./.test(req.method)) {
                authorizeGlobal(req);
                globalHeld = true;
              }
              authorizeTarget(req, req.targetId, held);
              const parentSessionId = req.targetId ? await sessionFor(req.targetId, { light: Boolean(req.light) }) : undefined;
              let sessionId = parentSessionId;
              claims.assertAccess(port, req.targetId, identity(req));
              assertRunningRequest(req);
              await renderSession(req.targetId, parentSessionId).catch(() => {});
              // Dia and Chrome freeze background tabs. A frozen page still answers a
              // synchronous evaluate, but never settles a fetch, timer or awaited
              // promise, so the command hangs until it times out. Thaw it first.
              if (targetTypes.get(req.targetId) === 'page' && THAW_BEFORE.test(req.method)) {
                await send('Page.setWebLifecycleState', { state: 'active' }, parentSessionId, 5000).catch(() => {});
              }
              if (req.frame) {
                const framed = await frameSessionFor(req.frame, req.targetId);
                sessionId = framed.sessionId;
                if (framed.contextId && req.method === 'Runtime.evaluate') req.params = { ...req.params, contextId: framed.contextId };
              }
              if (req.method.startsWith('Input.')) {
                const assertAllowed = () => {
                  claims.assertAccess(port, req.targetId, identity(req));
                  assertRunningRequest(req);
                };
                const result = await runQueuedInput(inputQueues, req.targetId, assertAllowed, async () => {
                  if (!req.frame && sessions.get(req.targetId) !== sessionId) throw new Error('Tab session changed before input. No input was sent or replayed.');
                  // A page held by a JavaScript dialog answers nothing until the dialog is
                  // answered; focus emulation must not wait out a 30 s timeout on it.
                  await send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId, 3000).catch(e => { if (!req.frame && !dialogs.has(req.targetId)) throw e; });
                  try {
                    assertRunningRequest(req);
                    observe(req.targetId);
                    // An input that opens an alert/confirm/prompt is acknowledged only once the
                    // dialog is answered: report the dialog as soon as it opens instead.
                    prepMs = Date.now() - startedAt;
                    const sent = send(req.method, req.params, sessionId, req.timeoutMs);
                    sent.catch(() => {});
                    let unwait;
                    const opened = new Promise(res => {
                      const waiters = dialogWaiters.get(req.targetId) || new Set();
                      waiters.add(res);
                      dialogWaiters.set(req.targetId, waiters);
                      unwait = () => waiters.delete(res);
                    });
                    try { return await Promise.race([sent, opened]); } finally { unwait(); }
                  } finally {
                    if (!rendering.has(req.targetId)) send('Emulation.setFocusEmulationEnabled', { enabled: false }, sessionId, 3000).catch(() => {});
                  }
                });
                reply({ result });
              } else if (req.method === 'Emulation.setFocusEmulationEnabled' && req.params?.enabled === false && rendering.has(req.targetId)) {
                // A temporary emulation's cleanup (shot --emulate-focus) must not stop a rendering tab.
                reply({ result: {} });
              } else {
                observe(req.targetId);
                prepMs = Date.now() - startedAt;
                reply({ result: await send(req.method, req.params, sessionId, req.timeoutMs) });
              }
            } else if (req.op === 'events') {
              claims.assertAccess(port, req.targetId, identity(req));
              const b = bufFor(req.targetId);
              const out = {
                console: b.console.slice(-(req.limit ?? 100)),
                errors: b.errors.slice(-(req.limit ?? 100)),
                network: b.network.slice(-(req.limit ?? 100)),
                ...(dialogs.has(req.targetId) ? { dialog: dialogs.get(req.targetId) } : {}),
                ...(crashed.has(req.targetId) ? { crashed: crashed.get(req.targetId) } : {}),
                ...(fileChoosers.has(req.targetId) ? { fileChooser: fileChoosers.get(req.targetId) } : {}),
              };
              if (req.clearFileChooser) fileChoosers.delete(req.targetId);
              if (req.clear) buffers.set(req.targetId, { console: [], errors: [], network: [] });
              reply({ result: out });
            } else if (req.op === 'render') {
              // Background rendering without selecting the tab: `wake`.
              if (!req.targetId) throw new Error('render requires a tab id.');
              authorizeTarget(req, req.targetId, held);
              const sessionId = await sessionFor(req.targetId);
              observe(req.targetId);
              if (req.enabled === false) {
                rendering.delete(req.targetId);
                renderedSessions.delete(req.targetId);
                await send('Emulation.setFocusEmulationEnabled', { enabled: false }, sessionId, 5000);
              } else {
                rendering.add(req.targetId);
                await send('Page.setWebLifecycleState', { state: 'active' }, sessionId, 5000).catch(() => {});
                renderedSessions.delete(req.targetId);
                await renderSession(req.targetId, sessionId);
              }
              const page = await send('Runtime.evaluate', { expression: '({visibilityState: document.visibilityState, focused: document.hasFocus()})', returnByValue: true }, sessionId, req.timeoutMs);
              reply({ result: { rendering: req.enabled !== false, tab: req.targetId.slice(0, 8), ...page.result?.value } });
            } else if (req.op === 'detach') {
              authorizeTarget(req, req.targetId, held);
              const sessionId = sessions.get(req.targetId);
              if (sessionId) {
                await send('Target.detachFromTarget', { sessionId }).catch(() => {});
                sessions.delete(req.targetId);
                renderedSessions.delete(req.targetId);
              }
              enabled.delete(req.targetId);
              reply({ result: 'detached' });
            } else reply({ error: `unknown op ${req.op}` });
          } catch (e) {
            reply({ error: e.message });
          } finally {
            if (countedRequest) runningRequests--;
            if (extensionMutationHeld) extensionMutationActive = false;
            if (globalHeld && activeGlobal && --activeGlobal.count === 0) activeGlobal = null;
            if (browserHeld) {
              const count = activeBrowserOwners.get(req.owner) - 1;
              if (count) activeBrowserOwners.set(req.owner, count);
              else activeBrowserOwners.delete(req.owner);
            }
            for (const targetId of held) {
              const active = activeTargets.get(targetId);
              if (active && --active.count === 0) activeTargets.delete(targetId);
            }
          }
        })().catch(() => sock.destroy());
      }
    });
    sock.on('error', () => {});
  }));
  // Registered before the socket exists, so a SIGTERM at any point exits cleanly. A second
  // signal exits at once (shutdown is idempotent).
  process.on('SIGTERM', () => shutdown('sigterm'));
  process.on('SIGINT', () => shutdown('sigint'));
  if (!(await bindDaemonSocket(server, port))) { telemetry('lock_skipped', { reason: 'socket_owned' }); releaseFileLock(lock); return; }
  telemetry('listening');
  let processStart;
  if (process.platform === 'win32') processStart = await windowsProcessStart(process.pid);
  else {
    socketIdentity = fs.statSync(SOCK(port));
    fs.chmodSync(SOCK(port), 0o600);
    ({ stdout: processStart } = await exec('/bin/ps', ['-p', String(process.pid), '-o', 'lstart=']));
  }
  socketIdentity = { ...(socketIdentity || {}), processStart };
  fs.mkdirSync(path.dirname(ownerFile(port)), { recursive: true });
  fs.writeFileSync(ownerFile(port), JSON.stringify({ pid: process.pid, ino: socketIdentity.ino, processStart }), { mode: 0o600 });
  // A daemon nobody can reach must not live on: its socket was removed (a test's throwaway
  // home deleted, a cleanup) or replaced by another daemon's. Left running it would keep its
  // browser connection and, on a reused debugging port, reattach to whatever browser starts
  // there next.
  setInterval(() => {
    if (stopping) return;
    try {
      const mine = process.platform === 'win32' ? readOwner(port)?.pid === process.pid
        : fs.statSync(SOCK(port)).ino === socketIdentity.ino;
      if (!mine) shutdown('socket_lost');
    } catch (error) { if (error.code === 'ENOENT') shutdown('socket_lost'); }
  }, SOCKET_CHECK_MS).unref?.();
  // An old daemon never outlives new code. Once the code on disk changes (or a client asked for
  // an upgrade that had to wait), it retires as soon as that is safe: nothing in flight (no
  // command, CDP call, protected entry, vault taint, capture, read session or recording), and
  // no client mid-command (none connected, or none active for IDLE_FOR_UPGRADE_MS). The next
  // command starts a daemon on the new code.
  let lastCodeCheck = 0, lastTaintPrune = 0;
  setInterval(() => {
    if (stopping || retiring || !initialized) return;
    if (!upgradeWanted && Date.now() - lastCodeCheck >= SOCKET_CHECK_MS) {
      lastCodeCheck = Date.now();
      try { if (codeVersion() !== MY_CODE) upgradeWanted = 'code_changed'; } catch {}
    }
    if (!upgradeWanted) return;
    // A taint left on a tab that has since closed protects nothing: drop it, as the stop path does.
    if (fillGate.active() && Date.now() - lastTaintPrune > 30000) {
      lastTaintPrune = Date.now();
      send('Target.getTargets', {}, undefined, 5000).then(({ targetInfos }) => fillGate.prune(new Set(targetInfos.map(t => t.targetId)))).catch(() => {});
    }
    if (runningRequests > 0 || stopBlocker(0, { capture: false })) return;
    if (openClients > 0 && Date.now() - lastActivity < IDLE_FOR_UPGRADE_MS) return;
    telemetry('auto_upgrade', { reason: upgradeWanted });
    retiring = true;
    setTimeout(() => shutdown('upgrade'), 50);
  }, UPGRADE_CHECK_MS).unref?.();
  telemetry('browser_connect_attempt', { attempt: 1 });
  const attemptStarted = Date.now();
  try {
    const url = await browserWsUrl(port);
    ws = await openWithPromptNotice(url);
    connected = true;
    wire(ws);
    initialized = true;
    telemetry('browser_connected');
  } catch (error) {
    telemetry('browser_connect_failed');
    // A prompt the human never answers times out; an outright refusal fails at once.
    const reason = /timeout/.test(error.message) ? 'timeout'
      : /connect failed/.test(error.message) && Date.now() - attemptStarted < APPROVAL_TIMEOUT_MS / 2 ? 'refused' : 'error';
    try {
      fs.mkdirSync(path.dirname(failureFile(port)), { recursive: true, mode: 0o700 });
      fs.writeFileSync(failureFile(port), JSON.stringify({ pid: process.pid, at: Date.now(), reason, message: error.message }), { mode: 0o600 });
    } catch {}
    shutdown('startup_failed');
  }
  // Discovery has to be on before any tab is created, not when the first
  // recording starts, because the daemon outlives individual recordings.
  armTargetDiscovery().catch(() => {});

  // Reap only daemon-managed recordings whose own owner has been idle. Legacy
  // rows remain blocking until their original client or owner stops them.
  const recIdleMs = Math.max(60000, number('REC_IDLE_MIN', 15) * 60000);
  setInterval(async () => {
    if (runningRequests || recorderInstrumentation || recordingTransition || pending.size ||
        activeTargets.size || activeGlobal || activeBrowserOwners.size || extensionMutationActive ||
        vaultGate.blocked()) return;
    try {
      const rows = rec.all();
      const expired = rec.idleRecordings(rows, {port, now: Date.now(), timeoutMs: recIdleMs});
      if (!expired.length) return;
      beginRecordingTransition();
      try {
        for (const targetId of expired) {
          const row = rec.get(targetId);
          if (!row || !rec.idleRecordings({[targetId]: row}, {port, now: Date.now(), timeoutMs: recIdleMs}).length) continue;
          try { await stopManaged(targetId, row, 'owner_idle'); telemetry('recording_stopped', {reason: 'owner_idle'}); }
          catch { telemetry('recording_stop_failed', {reason: 'owner_idle'}); }
        }
      } finally { recordingTransition = false; }
    } catch { telemetry('recording_stop_failed', {reason: 'state_unavailable'}); }
  }, Math.min(60000, recIdleMs)).unref?.();

  // Idle: no client connected and none for idleExitMs. The daemon's own browser traffic
  // (reconnects, health probes) does not count.
  const idleMs = idleExitMs(port);
  setInterval(() => {
    if (openClients > 0 || runningRequests > 0 || Date.now() - lastActivity <= idleMs) return;
    // Recordings and protected entries still own live state between requests.
    const recording = readActive()?.port === port || Object.values(rec.all()).some(r => r.port === port);
    if (shouldIdleShutdown({
      openClients, runningRequests, elapsedMs: Date.now() - lastActivity, idleMs, recording,
      protectedEntry: vaultGate.blocked(), protectedFill: fillGate.active(),
    })) shutdown('idle');
  }, Math.min(60000, Math.max(1000, idleMs / 4))).unref?.();
}

// ------------------------------------------------------------------ client --

function sockConnect(port) {
  return new Promise((resolve, reject) => {
    const sock = connectDaemon(port);
    sock.on('connect', () => resolve(sock));
    sock.on('error', reject);
  });
}

// A one-shot request against an already-open daemon socket, used for the
// health probe before we decide to reuse a daemon.
function askOnce(sock, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const finish = value => {
      sock.removeListener('data', onData);
      sock.removeListener('close', onClose);
      sock.removeListener('error', onClose);
      clearTimeout(timer);
      resolve(value);
    };
    // A daemon that exits mid-request will never answer; do not wait out the timeout.
    const onClose = () => finish(null);
    const onData = chunk => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      try {
        const row = JSON.parse(buf.slice(0, nl));
        // Not an unresponsive daemon to replace: one started with another key.
        if (row.refused === KEY_REFUSED) reject(new Error(`${row.error} Use the setting it was started with, or stop it and run the command again.`));
        finish(row.result ?? null);
      } catch {
        finish(null);
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on('data', onData);
    sock.once('close', onClose);
    sock.once('error', onClose);
    sock.write(JSON.stringify({ reqId: 0, ...payload }) + '\n');
  });
}

function readOwner(port) {
  try { return JSON.parse(fs.readFileSync(ownerFile(port), 'utf8')); } catch { return null; }
}

async function windowsProcessStart(pid) {
  const command = `(Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}").CreationDate.ToUniversalTime().ToString('o')`;
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
  const start = stdout.trim();
  if (!start) throw new Error('Cannot verify Windows process creation time');
  return start;
}

async function terminateWindowsProcess(pid, processStart) {
  const expected = processStart.replaceAll("'", "''");
  const command = `$p=Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}"; if($p -and $p.CreationDate.ToUniversalTime().ToString('o') -ceq '${expected}') { Invoke-CimMethod -InputObject $p -MethodName Terminate | Out-Null }`;
  await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
}

async function retireUnresponsiveDaemon(port, owner) {
  if (!owner) return false;
  const stillOwned = async () => {
    try {
      if (!Number.isInteger(owner.pid) || owner.pid <= 1) return false;
      const current = JSON.parse(fs.readFileSync(ownerFile(port), 'utf8'));
      if (current.pid !== owner.pid || current.processStart !== owner.processStart) return false;
      if (process.platform === 'win32') return await windowsProcessStart(owner.pid) === owner.processStart;
      if (fs.statSync(SOCK(port)).ino !== owner.ino) return false;
      const { stdout } = await exec('/bin/ps', ['-p', String(owner.pid), '-o', 'lstart=']);
      return stdout === owner.processStart && fs.statSync(SOCK(port)).ino === owner.ino;
    } catch { return false; }
  };
  if (!(await stillOwned())) return true; // Another client may already have replaced this owner.
  if (process.platform === 'win32') {
    if (!(await stillOwned())) return true;
    await terminateWindowsProcess(owner.pid, owner.processStart).catch(() => {});
    return true;
  }
  try { process.kill(owner.pid, 'SIGTERM'); } catch { return true; }
  await new Promise(resolve => setTimeout(resolve, 500));
  if (await stillOwned()) {
    try { process.kill(owner.pid, 'SIGKILL'); } catch {}
  }
  return true;
}

async function ensureDaemon(port, { owner, label, lifecycle = false }) {
  const deadline = Date.now() + APPROVAL_TIMEOUT_MS + 5000;
  let spawned = false;
  let spawnedAt = 0;
  let stoppingPid = null;
  while (Date.now() < deadline) {
    if (spawnedAt) {
      let failure = null;
      try { failure = JSON.parse(fs.readFileSync(failureFile(port), 'utf8')); } catch {}
      if (failure && failure.at >= spawnedAt) throw new Error(startupFailureMessage(failure));
    }
    const daemonOwner = readOwner(port);
    let existing;
    let reused = false;
    const probeStarted = performance.now();
    try {
      existing = await sockConnect(port);
      const health = await askOnce(existing, { op: 'status' }, ipcLivenessMs());
      timing.daemonProbe(performance.now() - probeStarted, { upgrade: Boolean(health?.ok && health.code !== codeVersion()) });
      if (health && !health.ok && !health.starting && !health.recovering) spawned = false;
      if (health?.ok && health.code === codeVersion()) { reused = true; return existing; }
      // Explicit compatibility mode keeps the daemon's existing protected-entry,
      // claim and redaction gates in charge. Never ask it to stop in this path.
      if (process.env.BROWSERCTRL_DEFER_UPGRADE === '1' && health?.ok &&
          health.cooperativeUpgrade === 1 && health.vaultEntry === 1 && health.vaultFill === 1) {
        reused = true; return existing;
      }
      const legacy = health?.pid === daemonOwner?.pid && health?.pid && health.code == null && !health.starting;
      // Lifecycle commands (stop, status, doctor --fix, restart) must reach a running daemon
      // whatever its code version: recovery must never depend on a cooperative upgrade that a
      // stuck gate would defer. Reuse the existing daemon instead of trying to upgrade it.
      if (lifecycle && (health?.ok || legacy)) { reused = true; return existing; }
      if ((health?.ok || legacy) && stoppingPid !== health.pid) {
        if (health.cooperativeUpgrade === 1) {
          process.stderr.write('(requesting an idle daemon upgrade)\n');
          const response = await askOnce(existing, {op:'upgrade',owner,label}, ipcLivenessMs());
          if (response !== 'stopping') {
            const why = response && response.deferred && response.blocker ? response.blocker : 'a command, capture, recording or sensitive entry is active';
            // A daemon that retires by itself when free, with the same protected-entry, claim and
            // redaction gates, serves this command meanwhile: a busy moment is not a failure.
            if (response?.retiresWhenFree && health.vaultEntry === 1 && health.vaultFill === 1) {
              process.stderr.write(`(daemon upgrade waits: ${why}. This command uses the running daemon, which restarts on the new code by itself once that clears)\n`);
              reused = true; return existing;
            }
            throw Error(`Daemon upgrade deferred while ${why}. Recover with \`browserctrl doctor --fix\` or \`browserctrl stop\` (both bypass this gate); neither needs a manual kill.`);
          }
        } else {
          throw Error('The running daemon does not support a safe cooperative upgrade. Coordinate an idle window and stop that exact daemon before retrying; browser tabs and on-disk claims are preserved.');
        }
        stoppingPid = health.pid;
      }
      // A starting daemon owns the approval handshake; never open a second one.
      // An unhealthy daemon retires itself after its shared transport probe.
      if (!health) spawned = false;
      if (!health && !existing.destroyed && !(await retireUnresponsiveDaemon(port, daemonOwner))) {
        throw new Error('Daemon IPC is unresponsive and its owner could not be verified; no requests were replayed.');
      }
    } catch (error) {
      if (existing) throw error;
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      if (!spawned) {
        await browserWsUrl(port);
        const self = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon-run.mjs');
        spawnedAt = Date.now();
        // The daemon's stderr goes to a small log (restarted past 1 MB) so a crash leaves a trace.
        let errFd = 'ignore';
        try {
          const errLog = runtimePath(`daemon-${port}.stderr.log`);
          fs.mkdirSync(path.dirname(errLog), { recursive: true, mode: 0o700 });
          errFd = fs.openSync(errLog, (fs.statSync(errLog, { throwIfNoEntry: false })?.size || 0) > 1 << 20 ? 'w' : 'a', 0o600);
        } catch {}
        const child = spawn(process.execPath, [self, String(port)], { detached: true, stdio: ['ignore', 'ignore', errFd] });
        if (typeof errFd === 'number') fs.closeSync(errFd);
        child.unref();
        timing.daemonProbe(performance.now() - probeStarted, { spawned: true });
        // The test harness stops exactly the daemons its processes started (test/helpers.mjs).
        const spawnLog = process.env.BROWSERCTRL_TEST_DAEMON_LOG;
        if (spawnLog && child.pid) try { fs.appendFileSync(spawnLog, JSON.stringify({ pid: child.pid, port, at: spawnedAt }) + '\n'); } catch {}
        spawned = true;
      }
    } finally {
      // Successful reuse returns above; keep that client's IPC stream open.
      if (existing && !reused) existing.destroy();
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Daemon failed to become ready within 5 minutes. Allow the browser debugging prompt if shown.');
}

// `mediated` marks a frontend whose commands are browserctrl's own structured reads and
// actions (the CLI, batch, workflow). Other connections are raw CDP passthrough, which a
// tab holding a protected vault fill refuses.
export async function connect(port, { owner = agentId(), label = agentLabel(), mediated = false, lifecycle = false } = {}) {
  timing.mark('connect_start');
  let sock = await ensureDaemon(port, { owner, label, lifecycle });
  timing.mark('connect_done');
  let buf = '';
  let nextReq = 1;
  const pending = new Map();
  const warningQueue = [];
  let disconnected = false;
  let reconnecting = null;

  const rejectPending = message => {
    for (const [reqId, request] of pending) {
      pending.delete(reqId);
      clearTimeout(request.timer);
      request.reject(new Error(message));
    }
  };

  const onDisconnect = () => {
    if (disconnected) return;
    disconnected = true;
    rejectPending(
      'Daemon connection closed before the request completed. Its outcome is uncertain; it was not replayed. ' +
        'Call reconnect() before a new observation.',
    );
  };

  const onData = chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        rejectPending(
          'Daemon returned malformed IPC data. The outcome of pending requests is uncertain; none were replayed.',
        );
        continue;
      }
      if (!d || typeof d !== 'object' || Array.isArray(d)) {
        rejectPending(
          'Daemon returned malformed IPC data. The outcome of pending requests is uncertain; none were replayed.',
        );
        continue;
      }
      if (Array.isArray(d.warnings)) {
        warningQueue.push(...d.warnings.filter(w => typeof w === 'string' && !warningQueue.includes(w)));
        if (warningQueue.length > 32) warningQueue.splice(0, warningQueue.length - 32);
      }
      const p = pending.get(d.reqId);
      if (p) {
        pending.delete(d.reqId);
        clearTimeout(p.timer);
        if (timing.enabled) timing.ipc(p.op, p.method, performance.now() - p.sentAt, d.prepMs);
        d.error ? p.reject(new Error(d.error)) : p.resolve(d.result);
      }
    }
  };

  const wireClient = next => {
    buf = '';
    disconnected = false;
    next.on('data', chunk => {
      if (next === sock) onData(chunk);
    });
    const disconnect = () => {
      if (next === sock) onDisconnect();
    };
    next.once('end', disconnect);
    next.once('close', disconnect);
    next.once('error', disconnect);
  };
  wireClient(sock);

  const request = obj =>
    new Promise((resolve, reject) => {
      if (disconnected || sock.destroyed) {
        reject(
          new Error(
            'Daemon connection is closed. No request was sent or replayed; call reconnect() before a new observation.',
          ),
        );
        return;
      }
      const reqId = nextReq++;
      const timeoutMs = (Number.isFinite(obj.timeoutMs) && obj.timeoutMs > 0 ? obj.timeoutMs : DEFAULT_TIMEOUT_MS) +
        IPC_TIMEOUT_GRACE_MS + (['cdp', 'render'].includes(obj.op) ? TAB_INITIALIZATION_ALLOWANCE_MS : 0);
      const timer = setTimeout(() => {
        if (!pending.delete(reqId)) return;
        reject(
          new Error(
            `Daemon IPC request timed out after ${timeoutMs}ms. Its outcome is uncertain; it was not replayed.`,
          ),
        );
        onDisconnect();
        sock.destroy();
      }, timeoutMs);
      pending.set(reqId, { resolve, reject, timer, op: obj.op, method: obj.method, sentAt: performance.now() });
      sock.write(JSON.stringify({ reqId, ...obj, ...(mediated && obj.op === 'cdp' ? { mediated: true } : {}), ...(timing.enabled ? { timing: true } : {}), timeoutMs: Number.isFinite(obj.timeoutMs) && obj.timeoutMs > 0 ? obj.timeoutMs : DEFAULT_TIMEOUT_MS, owner, label }) + '\n', error => {
        if (!error || !pending.delete(reqId)) return;
        clearTimeout(timer);
        reject(
          new Error(
            'Daemon IPC write failed before completion. Its outcome is uncertain; the request was not replayed.',
          ),
        );
      });
    });

  const reconnect = async () => {
    if (reconnecting) return reconnecting;
    reconnecting = (async () => {
      rejectPending(
        'Daemon connection was explicitly replaced before the request completed. Its outcome is uncertain; it was not replayed.',
      );
      disconnected = true;
      sock.destroy();
      const next = await ensureDaemon(port, { owner, label });
      sock = next;
      wireClient(next);
    })();
    try {
      await reconnecting;
    } finally {
      reconnecting = null;
    }
  };

  return {
    port,
    activity: (action = 'list', {owner: activityOwner, ...details} = {}) => request({op: 'activity', action, activityOwner, ...details}),
    recording: (action, targetId, options = {}) => request({op: `rec-${action}`, targetId, options, timeoutMs: 60000}),
    takeWarnings: () => warningQueue.splice(0),
    warn: warning => { if (!warningQueue.includes(warning)) warningQueue.push(warning); },
    browser: (method, params = {}, timeoutMs) => request({ op: 'browser', method, params, timeoutMs }),
    send: (targetId, method, params = {}, timeoutMs, opts = {}) =>
      request({ op: 'cdp', targetId, method, params, timeoutMs, light: opts.light, ...(opts.frame ? { frame: opts.frame } : {}), ...(opts.caller ? { caller: true } : {}) }),
    events: (targetId, opts = {}) => request({ op: 'events', targetId, ...opts }),
    detach: targetId => request({ op: 'detach', targetId }),
    render: (targetId, { enabled = true, timeoutMs } = {}) => request({ op: 'render', targetId, enabled, timeoutMs }),
    extension: (method, args = []) => request({op:'extension',method,args,timeoutMs:60000}),
    groupNativeTabs: (ids, groupId, {allowFocus = false} = {}) => request({op:'native-group',ids,groupId,allowFocus,timeoutMs:Math.min(600000,30000 + ids.length*20000)}),
    focusNativeTab: nativeId => request({op: 'native-focus', nativeId, timeoutMs: 12000}),
    health: () => request({ op: 'health', timeoutMs: healthTimeoutMs() + 1000 }),
    status: () => request({ op: 'status' }),
    replaced: () => request({ op: 'replaced' }),
    stop: () => request({ op: 'stop' }),
    heal: () => request({ op: 'heal' }),
    reconnect,
    close: () => {
      disconnected = true;
      rejectPending('Daemon client closed before the request completed. Its outcome is uncertain; it was not replayed.');
      sock.end();
    },
  };
}
