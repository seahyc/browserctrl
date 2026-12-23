// eval --out: write an expression's result to a file instead of the terminal.
//
// Terminal output passes through the credential redaction in lib/credentials.mjs, which is right
// for anything an agent reads but corrupts a value that must be kept intact and never read, such
// as a kubeconfig generated in the page. --out writes the raw result straight to a 0600 file and
// reports only its size, so the value neither reaches the caller nor gets redacted.
import fs from 'node:fs';
import path from 'node:path';

// A string is written as it is (an expression can build any text format, base64 included);
// anything else is written as JSON. undefined and null write an empty file.
export function evalResultBytes(value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

export function writeEvalResult(file, value, { force = false } = {}) {
  if (typeof file !== 'string' || !file || file === 'true') throw new Error('Usage: browserctrl eval <tab> <js> --out <file> [--force]');
  const target = path.resolve(file);
  const data = evalResultBytes(value);
  let fd;
  try {
    // wx refuses to follow or replace an existing file; with --force the file is truncated in place.
    fd = fs.openSync(target, force ? 'w' : 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error(`${target} already exists; pass --force to replace it`);
    throw err;
  }
  try {
    fs.fchmodSync(fd, 0o600); // an existing file replaced with --force keeps no wider mode
    fs.writeSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
  return `Wrote ${data.length} bytes to ${target} (mode 0600; content not printed)`;
}

// eval printed to a terminal is bounded: an expression can stringify megabytes and fill an
// agent's context. --out keeps the full value in a 0600 file instead.
export const EVAL_PRINT_MAX = 8000;

export function boundEvalOutput(value, max = EVAL_PRINT_MAX) {
  if (typeof value === 'string') {
    if (value.length <= max) return value;
    return `${value.slice(0, max)}\n[truncated ${value.length - max} of ${value.length} characters; --out <file> writes the whole result]`;
  }
  let text;
  try { text = JSON.stringify(value, null, 2); } catch { return value; }
  if (typeof text !== 'string' || text.length <= max) return value;
  return `${text.slice(0, max)}\n[truncated ${text.length - max} of ${text.length} characters; --out <file> writes the whole result]`;
}
