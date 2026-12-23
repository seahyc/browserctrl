// Test rig: a throwaway headless Chrome on its own port and user-data-dir, plus
// a local static server for the fixture page. Never touches a real profile.
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

// Ownership tests must not inherit the invoking agent's identity.
delete process.env.BROWSERCTRL_AGENT_ID;
delete process.env.CDP_AGENT_ID;

// Notes are off by default; the suite turns them on, since tests exercise them.
process.env.BROWSERCTRL_NOTES ??= 'on';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Every test process gets its own throwaway home for notes, recordings, state, sockets and
// claims, so tests never touch (or migrate) the real one. It is under /tmp, not os.tmpdir(),
// because a unix socket path may hold only about 100 bytes. Import this file before any lib/ file.
// Test files run side by side (npm test runs several at once): a file's process, started by the
// node --test runner (NODE_TEST_CONTEXT), gets its own home and debugging port instead of
// sharing the runner's, so files never meet on a daemon, socket, claim or browser.
const IN_RUNNER = Boolean(process.env.NODE_TEST_CONTEXT);
if (IN_RUNNER && process.env.BROWSERCTRL_HOME && process.env.BROWSERCTRL_HOME === process.env.BROWSERCTRL_TEST_RUNNER_HOME) {
  delete process.env.BROWSERCTRL_HOME;
}
let ownHome = null;
if (!process.env.BROWSERCTRL_HOME) {
  ownHome = process.env.BROWSERCTRL_HOME = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'bc-test-'));
  if (!IN_RUNNER) process.env.BROWSERCTRL_TEST_RUNNER_HOME = ownHome;
}
// Every daemon this process (or a child it runs) starts is logged here by lib/daemon.mjs, and
// stopped when this process exits: by exact PID, after checking the PID still runs
// daemon-run.mjs and started after the log line, never by matching a pattern.
const daemonLog = process.env.BROWSERCTRL_TEST_DAEMON_LOG = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-daemons-')) + '/spawned.jsonl';
// What the daemons did (connected, lost the browser, shut down and why) is kept until the file's
// tests end, and printed when one failed: a daemon that left shows up in the test only as
// "Daemon connection is closed".
const daemonEvents = path.join(path.dirname(daemonLog), 'telemetry');
if (!process.env.BROWSERCTRL_TELEMETRY && !process.env.BROWSERCTRL_TELEMETRY_DIR) {
  process.env.BROWSERCTRL_TELEMETRY = '1';
  process.env.BROWSERCTRL_TELEMETRY_DIR = daemonEvents;
}
function daemonStory() {
  let rows = [];
  try {
    rows = fs.readdirSync(daemonEvents).flatMap(f => fs.readFileSync(path.join(daemonEvents, f), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)));
  } catch { return ''; }
  return rows.filter(r => !/^(ipc_|request_)/.test(r.event) && r.reason !== 'healthy').sort((x, y) => x.time.localeCompare(y.time)).slice(-60)
    .map(r => `#   ${r.time} port ${r.port} pid ${r.pid} ${r.event}${['reason', 'method', 'attempt', 'durationMs', 'pendingCount'].filter(k => r[k] !== undefined).map(k => ` ${k}=${r[k]}`).join('')}`).join('\n');
}
process.on('exit', code => {
  const story = (code || process.exitCode) && daemonStory();
  if (story) console.error(`# What this file's daemons did:\n${story}`);
  // For test/daemon-leak.test.mjs, which runs test files in a child and checks afterwards
  // that every daemon they started is gone: the spawn log goes to that file first.
  const audit = process.env.BROWSERCTRL_TEST_DAEMON_AUDIT;
  if (audit) try { fs.appendFileSync(audit, fs.readFileSync(daemonLog, 'utf8')); } catch {}
  stopLoggedDaemons();
  try { fs.rmSync(path.dirname(daemonLog), { recursive: true, force: true }); } catch {}
  if (ownHome) try { fs.rmSync(ownHome, { recursive: true, force: true }); } catch {}
});

// Synchronous, for an exit handler. `port` limits it to one debugging port's daemons.
// Returns the PIDs it had to stop.
export function stopLoggedDaemons({ port = null, log = daemonLog } = {}) {
  let rows = [];
  try { rows = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; }
  const live = rows.filter(row => (port === null || row.port === port) && daemonStartedFor(row));
  const signal = (pid, sig) => { try { process.kill(pid, sig); return true; } catch { return false; } };
  // A daemon this process spawned stays a zombie until Node reaps it, which this synchronous
  // loop prevents; a zombie has exited.
  const alive = pid => signal(pid, 0) && (process.platform === 'win32' || !zombie(pid));
  const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  for (const { pid } of live) {
    if (process.platform === 'win32') { try { execFileSync('taskkill.exe', ['/PID', String(pid), '/F'], { stdio: 'ignore' }); } catch {} continue; }
    signal(pid, 'SIGCONT'); // a test may have frozen it; a stopped process ignores SIGTERM
    signal(pid, 'SIGTERM');
  }
  const deadline = Date.now() + 3000;
  while (live.some(({ pid }) => alive(pid)) && Date.now() < deadline) pause(25);
  for (const { pid } of live) if (alive(pid)) signal(pid, 'SIGKILL');
  return live.map(row => row.pid);
}

function zombie(pid) {
  try { return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).trim().startsWith('Z'); } catch { return true; }
}

// The logged PID still runs lib/daemon-run.mjs for the logged port and started no earlier
// than the spawn was logged (ps start times have one-second resolution), so a reused PID
// is never signalled.
function daemonStartedFor({ pid, port, at }) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === 'win32') {
    try { return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`], { encoding: 'utf8' }).trim().replaceAll('\\', '/').endsWith(`/lib/daemon-run.mjs ${port}`); } catch { return false; }
  }
  let out = '';
  try { out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=,command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim(); } catch { return false; }
  const m = out.match(/^(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/);
  return !!m && m[2].endsWith(`/lib/daemon-run.mjs ${port}`) && Date.parse(m[1]) >= Math.floor(at / 1000) * 1000 - 1000;
}
// A test file that loaded lib/config.mjs before this file worked out its folders from the
// real home: stop before any test writes to, or deletes in, the user's folders.
{
  const { dirs } = await import('../lib/config.mjs');
  const home = path.resolve(process.env.BROWSERCTRL_HOME);
  if (!['data', 'config', 'state', 'runtime'].every(k => path.resolve(dirs[k]).startsWith(home))) {
    throw new Error(`browserctrl's folders were set before the test home (${dirs.data}). Run tests with: node --import ./test/helpers.mjs --test <file>, or npm test.`);
  }
}
// Tests read these two back from the environment, so name them (they are the defaults under the home).
process.env.BROWSERCTRL_EXEMPLARS ||= path.join(process.env.BROWSERCTRL_HOME, 'exemplars');
process.env.BROWSERCTRL_RECIPES ||= path.join(process.env.BROWSERCTRL_HOME, 'recipes');
// Capture and traces are off by default; the suite turns them on, since tests exercise both.
process.env.BROWSERCTRL_CAPTURE ??= '1';
process.env.BROWSERCTRL_TRACE ??= '1';
// The debugging port this process's tests use. Run alone, BROWSERCTRL_TEST_PORT or 9333. Under the
// test runner, each file locks its own pair (TEST_PORT and TEST_PORT + 1) from a range starting
// there (19300 by default), so files running at once never share a browser; the lock goes when the
// process exits.
export const TEST_PORT = testPort();
function testPort() {
  const fixed = Number(process.env.BROWSERCTRL_TEST_PORT) || null;
  if (!IN_RUNNER || process.env.BROWSERCTRL_TEST_PORT_LOCKED) return fixed || 9333;
  const base = fixed || 19300;
  const dir = path.join(os.tmpdir(), 'bc-test-ports');
  fs.mkdirSync(dir, { recursive: true });
  // A block of two per file: some files also start a second browser on TEST_PORT + 1.
  for (let port = base; port < base + 400; port += 2) {
    const lock = path.join(dir, `${port}.lock`);
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    } catch {
      // Held by a process that is gone: take it.
      let holder = 0;
      try { holder = Number(fs.readFileSync(lock, 'utf8')); } catch {}
      let alive = false;
      try { process.kill(holder, 0); alive = holder > 0; } catch {}
      if (alive) continue;
      try { fs.unlinkSync(lock); fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch { continue; }
    }
    process.on('exit', () => { try { if (fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock); } catch {} });
    // Processes this one starts (a nested runner, a CLI) keep this port.
    process.env.BROWSERCTRL_TEST_PORT = String(port);
    process.env.BROWSERCTRL_TEST_PORT_LOCKED = '1';
    return port;
  }
  throw new Error(`no free test port in ${base}-${base + 399}`);
}

// Machine load: loadFactor(), scaled(ms) for duration bounds, and browserctrl's own waits
// stretched to match, here and in every node process a test starts (see test/load.mjs).
import { loadFactor, scaled, describeLoad, LOAD_IMPORT } from './load.mjs';
export { loadFactor, scaled, describeLoad } from './load.mjs';
// A test run never posts real desktop notices (agent-notify); notice tests inject their runner.
process.env.BROWSERCTRL_NOTIFY ??= '0';
if (!(process.env.NODE_OPTIONS || '').includes(LOAD_IMPORT)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} ${LOAD_IMPORT}`.trim();
if (loadFactor() > 1) console.log(`# test timing stretched by ${describeLoad()}`);

// Where tests leave sample transcripts for a person to read afterwards (formatSteps output and
// the like): BROWSERCTRL_TEST_SAMPLES, else codex-bc under /tmp (os.tmpdir() on Windows).
// The folder is created on first use, so a fresh CI machine has it too.
export function sampleFile(name) {
  const dir = process.env.BROWSERCTRL_TEST_SAMPLES || path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'codex-bc');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

const CHROME_CANDIDATES = [
  ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(root => [
    path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ]),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function chromeBinary() {
  const configured = process.env.CHROME_BIN;
  if (configured && path.isAbsolute(configured) && fs.existsSync(configured) && fs.statSync(configured).isFile()) {
    return configured;
  }
  return CHROME_CANDIDATES.find(p => fs.existsSync(p) && fs.statSync(p).isFile()) || null;
}

export async function startFixtureServer() {
  const html = fs.readFileSync(path.join(HERE, 'fixtures', 'page.html'), 'utf8');
  const hits = new Map();
  const server = http.createServer((req, res) => {
    // A JSON answer after ?ms=N milliseconds: a slow search API.
    if (req.url.startsWith('/delay')) {
      const ms = Math.min(20000, Number(new URL(req.url, 'http://x').searchParams.get('ms') || 1000));
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }, ms);
      return;
    }
    if (req.url.startsWith('/slow')) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><h1 id="slow">slow page</h1></body></html>');
      }, 400);
      return;
    }
    // A small first-party API: a page that embeds a csrf token and calls a
    // paginated JSON endpoint on load, as a site frontend would.
    if (req.url.startsWith('/shop')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body><h1>shop</h1><script type="application/json" id="boot">{"App":{"csrfToken":"tok-123"}}</script>
<script>fetch('/api/orders/48213?offset=0&limit=2', {headers: {'x-csrf': 'tok-123'}}).then(r => r.json()).then(j => { document.body.dataset.loaded = j.data.orders.length; });</script></body></html>`);
      return;
    }
    // An Alibaba-style "drag to the far right" slider. It passes only after a
    // gradual drag that reaches the end of the track, not a single jump.
    if (req.url.startsWith('/captcha-slider')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><head><meta charset="utf-8"></head><body style="margin:40px"><p id="msg">请按住滑块，拖动到最右边</p>
<div id="nc_1__scale_text" class="nc_scale" style="position:relative;width:300px;height:34px;background:#eee">
<span id="nc_1_n1z" class="nc_iconfont btn_slide" style="position:absolute;left:0;top:0;width:40px;height:34px;background:#888"></span></div>
<script>
const h = document.getElementById('nc_1_n1z'), track = h.parentElement; let down = false, start = 0, moves = 0;
h.addEventListener('mousedown', e => { down = true; start = e.clientX; moves = 0; });
document.addEventListener('mousemove', e => { if (!down) return; moves++; h.style.left = Math.max(0, Math.min(260, e.clientX - start)) + 'px'; });
document.addEventListener('mouseup', () => { if (!down) return; down = false;
  if (parseFloat(h.style.left) >= 258 && moves >= 10) { track.remove(); document.getElementById('msg').textContent = '验证通过'; } else h.style.left = '0px'; });
</script></body></html>`);
      return;
    }
    if (req.url.startsWith('/verify/captcha')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><canvas width="280" height="160"></canvas><p>Drag the piece into place</p></body></html>');
      return;
    }
    // A chat page whose session key arrives only in a WebSocket LOGI frame, as
    // with Sendbird; the messages API wants it back as a header.
    if (req.url.startsWith('/chat')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><body><h1>chat</h1><script>const ws = new WebSocket('ws://' + location.host + '/ws'); ws.onmessage = e => { document.body.dataset.logi = '1'; };</script></body></html>`);
      return;
    }
    if (req.url.startsWith('/api/chat-messages')) {
      if (req.headers['session-key'] !== wsKey) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"session"}'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ messages: [{ id: 1, text: 'Yup still possible' }, { id: 2, text: 'Deal' }] }));
      return;
    }
    if (req.url.startsWith('/api/orders/')) {
      if (req.headers['x-csrf'] !== 'tok-123') { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"error":"csrf"}'); return; }
      const q = new URL(req.url, 'http://x').searchParams;
      const offset = Number(q.get('offset')), limit = Number(q.get('limit'));
      const all = Array.from({ length: 5 }, (_, i) => ({ id: 100 + i, title: `Item ${i}`, price: { cents: 250 * (i + 1) } }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { orders: all.slice(offset, offset + limit) } }));
      return;
    }
    // Never answers the first request for each ?k=, then answers normally:
    // a stalled call that a read recipe may retry. /api/hits?k= counts them.
    if (req.url.startsWith('/api/hang-once')) {
      const k = new URL(req.url, 'http://x').searchParams.get('k');
      hits.set(k, (hits.get(k) || 0) + 1);
      if (hits.get(k) === 1) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [{ id: 1 }, { id: 2 }] }));
      return;
    }
    if (req.url.startsWith('/api/hits')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(hits.get(new URL(req.url, 'http://x').searchParams.get('k')) || 0));
      return;
    }
    // Static pages for snapshot tests: /fixtures/items-market.html and the like.
    if (req.url.startsWith('/fixtures/')) {
      const file = path.join(HERE, 'fixtures', path.basename(new URL(req.url, 'http://x').pathname));
      if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
      // The CSV is a download (cli-panes.html's "Download CSV"); served as HTML, Chrome may save it as downloads.html.
      res.writeHead(200, { 'Content-Type': file.endsWith('.csv') ? 'text/csv; charset=utf-8' : file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(file));
      return;
    }
    if (req.url.startsWith('/404')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('nope');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  });
  // Minimal WebSocket endpoint: handshake, then one text frame with the key.
  const wsKey = `k-${crypto.randomUUID()}`;
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    if (!req.url.startsWith('/ws')) return socket.destroy();
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const payload = Buffer.from(`LOGI{"user_id":"1","key":"${wsKey}"}`);
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const close = () => { for (const s of sockets) s.destroy(); return new Promise(r => server.close(r)); };
  return { server, url: `http://127.0.0.1:${port}/`, wsKey, close };
}

// Closes a tab as its person would, outside browserctrl. Chrome answers "Target is closing"
// before the tab is gone, so this waits until Chrome no longer lists it.
export async function closeTarget(port, targetId) {
  await (await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`)).text();
  for (const end = Date.now() + scaled(10000); Date.now() < end; await new Promise(r => setTimeout(r, 25))) {
    const open = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    if (!open.some(t => t.id === targetId)) return;
  }
  throw new Error(`tab ${targetId} is still open after Chrome was told to close it`);
}

export async function startHeadlessBrowser(port = TEST_PORT) {
  const bin = chromeBinary();
  if (!bin) return null;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-test-profile-'));
  const child = spawn(
    bin,
    [
      '--headless=new',
      ...(process.platform === 'win32' ? ['--disable-gpu'] : []),
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      // Tabs open in the background; newer Chrome defers loading them otherwise.
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-extensions',
      ...(process.env.CHROME_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { stdio: ['ignore','ignore','pipe'], detached: process.platform !== 'win32' },
  );
  // If this test process dies without closing the browser (a timeout kill, a crash, a
  // SIGKILL), a detached watchdog kills the browser's group and removes its profile.
  if (process.platform !== 'win32' && child.pid) {
    spawn('/bin/sh', ['-c', 'while kill -0 "$1" 2>/dev/null; do sleep 2; done; kill -9 -"$2" 2>/dev/null; rm -rf "$3"', 'watchdog', String(process.pid), String(child.pid), userDataDir],
      { stdio: 'ignore', detached: true }).unref();
  }
  let startupErrors = '';
  child.stderr.on('data', chunk => { startupErrors = (startupErrors + chunk.toString()).slice(-8192); });
  // A browser that dies during a test shows up there only as "No browser is debuggable" or a
  // closed daemon connection: say here that it died, how, and what it last wrote.
  let closing = false;
  const startedAt = Date.now();
  child.once('exit', (code, signal) => {
    if (closing || !endpointReady) return;
    console.error(`# Chrome on port ${port} exited on its own after ${Math.round((Date.now() - startedAt) / 1000)} s (${signal || `exit ${code}`}); its last output:\n${startupErrors.trim().split('\n').slice(-25).map(l => `#   ${l}`).join('\n')}`);
  });
  let endpointReady = false;
  const signalBrowserGroup = signal => {
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, signal);
      else execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {stdio: 'ignore', windowsHide: true});
    } catch {
      // The process group may already have exited.
    }
  };
  const close = async () => {
    closing = true;
    if (child.exitCode === null && child.signalCode === null) {
      signalBrowserGroup('SIGTERM');
      await Promise.race([
        new Promise(resolve => child.once('exit', resolve)),
        new Promise(resolve => setTimeout(resolve, 800)),
      ]);
      // Chrome owns helper subprocesses; terminate the complete private group
      // even when the browser parent exits before those helpers do.
      signalBrowserGroup('SIGKILL');
      if (child.exitCode === null && child.signalCode === null) {
        await Promise.race([
          new Promise(resolve => child.once('exit', resolve)),
          new Promise(resolve => setTimeout(resolve, 500)),
        ]);
      }
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  };
  // Wait for the debug endpoint to answer.
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    const ok = await new Promise(resolve => {
      const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 500 }, r => {
        r.resume();
        resolve(r.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
    if (ok) { endpointReady = true; break; }
    await new Promise(r => setTimeout(r, 200));
  }
  if (!endpointReady) {
    const exit = child.exitCode === null ? '' : ` (exit ${child.exitCode})`;
    await close();
    throw new Error(`Chrome was found at ${bin} but its debugging endpoint on port ${port} did not become ready${exit}: ${startupErrors.trim()}`);
  }
  let version;
  try {
    version = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 5000 }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => {
          try { resolve(JSON.parse(body).Browser || null); } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('Chrome version discovery timed out')));
    });
  } catch (error) {
    await close();
    throw error;
  }

  return {
    child,
    port,
    userDataDir,
    binary: bin,
    version,
    close,
  };
}

// Arm the simulated human only after focus is delivered. A navigation-time timer
// can expire during readiness checks, before the handoff has started waiting.
export async function clearAfterFocus(conn, run, expression, delayMs) {
  const original = conn.browser;
  let clear;
  conn.browser = async (...args) => {
    const result = await original.apply(conn, args);
    if (!clear && args[0] === 'Target.activateTarget') {
      clear = new Promise(resolve => setTimeout(resolve, 0)).then(async () => {
        const { evaluate } = await import('../lib/ops.mjs');
        await evaluate(conn, args[1].targetId, `setTimeout(() => { ${expression} }, ${delayMs}), 1`);
      });
    }
    return result;
  };
  try { return await run(); }
  finally { conn.browser = original; await clear; }
}
