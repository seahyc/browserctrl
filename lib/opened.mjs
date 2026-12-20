// Tabs an agent opened, kept after the claim lapses, so `browserctrl gc` can close the ones
// left behind. A claim lasts 15 minutes and says who is using a tab now; this ledger says who
// opened it, from which agent session, and when an agent last touched it.
//
// The session is the process whose end means nobody will come back for the tab: the nearest
// Claude Code, Codex, opencode or Gemini CLI process above the caller, or else the outermost
// shell running the calling script. Its start time is stored with its process ID (PID), so a
// reused PID does not keep a dead session alive.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withFileLock } from './file-lock.mjs';
import { statePath } from './config.mjs';

export const OPENED_FILE = () => process.env.BROWSERCTRL_OPENED_FILE || statePath('opened.json');
const TOUCH_EVERY_MS = 60 * 1000;

const HARNESS = /^(claude|codex|codex-[\w-]+|opencode|gemini)$/;
const HARNESS_PATH = /\/(claude-code|@openai\/codex|opencode-ai|@google\/gemini-cli)\//;
const SHELLS = /^-?(sh|bash|dash|zsh|fish|ksh|mksh)$/;

function readAll() {
  try {
    const raw = JSON.parse(fs.readFileSync(OPENED_FILE(), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeAll(all) {
  const file = OPENED_FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
  fs.renameSync(tmp, file);
}

const update = fn => withFileLock(`${OPENED_FILE()}.lock`, () => {
  const all = readAll();
  const result = fn(all);
  if (result !== false) writeAll(all);
  return result;
});

const keyFor = (port, targetId) => `${port}:${targetId}`;

/** Every process: pid -> { ppid, start, cmd }. Empty where ps is missing (Windows). */
export function processTable() {
  if (process.platform === 'win32') return new Map();
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,lstart=,command='], { encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 * 1024 });
  const table = new Map();
  for (const line of (r.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.*)$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), start: m[3].replace(/\s+/g, ' '), cmd: m[4] });
  }
  return table;
}

const exe = cmd => path.basename(String(cmd).split(/\s+/)[0] || '');

/** The session that owns what the caller opens; see the comment at the top. */
export function sessionOf(table = processTable(), from = process.ppid) {
  if (!table.size) return null;
  const chain = [];
  for (let pid = from, n = 0; pid > 1 && table.has(pid) && n < 64; pid = table.get(pid).ppid, n++) chain.push(pid);
  const harness = chain.find(pid => HARNESS.test(exe(table.get(pid).cmd)) || HARNESS_PATH.test(table.get(pid).cmd));
  let pid = harness;
  if (!pid) {
    // No agent harness above: the outermost shell in an unbroken run of shells, so a
    // $(browserctrl open ...) subshell does not count as the session.
    for (const p of chain) {
      if (SHELLS.test(exe(table.get(p).cmd))) pid = p;
      else if (pid) break;
    }
    pid ??= chain[0];
  }
  if (!pid) return null;
  const row = table.get(pid);
  return { pid, start: row.start, cmd: row.cmd.slice(0, 160) };
}

export function sessionAlive(session, table = processTable()) {
  if (!session?.pid) return null; // unknown
  const row = table.get(session.pid);
  if (!table.size) return null;
  return Boolean(row && (!session.start || row.start === session.start));
}

export function record(port, targetId, { owner, label, url = null, session = undefined, now = Date.now() } = {}) {
  const s = session === undefined ? sessionOf() : session;
  return update(all => {
    all[keyFor(port, targetId)] = { owner, label, url, session: s, openedAt: now, lastTouched: now };
    return all[keyFor(port, targetId)];
  });
}

/** An agent used the tab (a claim was taken or refreshed). Cheap when nothing changes. */
export function touch(port, targetId, now = Date.now()) {
  const key = keyFor(port, targetId);
  const row = readAll()[key];
  if (!row || now - (row.lastTouched || 0) < TOUCH_EVERY_MS) return;
  update(all => {
    if (!all[key]) return false;
    all[key].lastTouched = now;
  });
}

export function forget(port, targetId) {
  update(all => {
    if (!all[keyFor(port, targetId)]) return false;
    delete all[keyFor(port, targetId)];
  });
}

export function get(port, targetId) {
  return readAll()[keyFor(port, targetId)] ?? null;
}

export function list(port) {
  return Object.entries(readAll())
    .filter(([k]) => k.startsWith(`${port}:`) && !k.startsWith(`${port}:seen:`))
    .map(([k, v]) => ({ targetId: k.slice(String(port).length + 1), ...v }));
}

/**
 * Drop entries for tabs that no longer exist, and remember when each tab not opened by an
 * agent was first seen at its current address (so an idle one can age out when configured).
 * Returns { seen: Map targetId -> since }.
 */
export function sync(port, liveTabs, now = Date.now()) {
  return update(all => {
    const live = new Map(liveTabs.map(t => [t.targetId, t]));
    const seen = new Map();
    for (const key of Object.keys(all)) {
      if (!key.startsWith(`${port}:`)) continue;
      const rest = key.slice(String(port).length + 1);
      const id = rest.startsWith('seen:') ? rest.slice(5) : rest;
      if (!live.has(id)) delete all[key];
    }
    for (const t of liveTabs) {
      if (all[keyFor(port, t.targetId)]) continue;
      const key = `${port}:seen:${t.targetId}`;
      if (!all[key] || all[key].url !== t.url) all[key] = { url: t.url, since: now };
      seen.set(t.targetId, all[key].since);
    }
    return { seen };
  });
}
