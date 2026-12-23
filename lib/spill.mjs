// Bounded output that is never cut silently. When a command's output is over its limit, the
// whole output is written to a private file (0600 in a 0700 folder) and only a short marked
// preview and the path are printed, with exit code 7. The saved files are redacted by the same
// credential-shape net as terminal output, and are cleaned up after SPILL_TTL_MS or when more
// than SPILL_MAX_FILES accumulate.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setting, dataPath } from './config.mjs';
import { redactionOn, redactCredentials } from './credentials.mjs';

export const SPILL_PREVIEW = 1000;
export const SPILL_TTL_MS = 24 * 60 * 60 * 1000;
export const SPILL_MAX_FILES = 200;
const NAME = /^(?:eval|text|read|table|items|html)-[a-z0-9]+-[0-9a-f]{8}\.txt$/;

export function spillDirectory(env = process.env) {
  return setting('SPILL_DIR', env) || dataPath('spill');
}

function prepare(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} is not a folder browserctrl can use`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user; set BROWSERCTRL_SPILL_DIR or BROWSERCTRL_HOME to a folder of your own`);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/** Delete spill files older than maxAgeMs and keep at most maxFiles, newest kept. */
export function pruneSpills({ dir = spillDirectory(), now = Date.now(), maxAgeMs = SPILL_TTL_MS, maxFiles = SPILL_MAX_FILES } = {}) {
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  const kept = [];
  for (const name of names) {
    if (!NAME.test(name)) continue;
    const file = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(file); } catch { continue; }
    if (!st.isFile()) continue;
    if (now - st.mtimeMs > maxAgeMs) {
      try { fs.unlinkSync(file); removed++; } catch { /* another process got it */ }
      continue;
    }
    kept.push({ file, mtimeMs: st.mtimeMs });
  }
  kept.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const old of kept.slice(Math.max(0, maxFiles))) {
    try { fs.unlinkSync(old.file); removed++; } catch { /* another process got it */ }
  }
  return removed;
}

/** Write the whole output to a new 0600 file and return its path, length and redacted preview. */
export function saveSpill(kind, fullText, { dir = spillDirectory(), now = Date.now(), redact = redactionOn(), prune = true } = {}) {
  if (typeof fullText !== 'string') throw new TypeError('spill content must be a string');
  prepare(dir);
  if (prune) pruneSpills({ dir, now });
  const content = redact ? redactCredentials(fullText) : { text: fullText, count: 0 };
  const file = path.join(dir, `${kind}-${now.toString(36)}-${randomBytes(4).toString('hex')}.txt`);
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, content.text);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  return { path: file, length: fullText.length, bytes: Buffer.byteLength(content.text), redacted: content.count > 0, text: content.text, preview: content.text.slice(0, SPILL_PREVIEW) };
}

/** The complete lines that fit in the preview, for line-shaped stdout (jsonl, grep, head/tail). */
export function linePreview(text, max = SPILL_PREVIEW) {
  const head = text.slice(0, max);
  const cut = head.lastIndexOf('\n');
  return cut < 0 ? '' : head.slice(0, cut + 1);
}
