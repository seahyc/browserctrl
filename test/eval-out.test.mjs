import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evalResultBytes, writeEvalResult } from '../lib/eval-out.mjs';
import { redactCredentials } from '../lib/credentials.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-out-'));
// Shaped like a Rancher kubeconfig token, which the terminal redaction rewrites.
const token = 'kubeconfig-u-7abc9xk2:' + 'Q7vK2mZp9LxR4tWb8NcY3hJd6FgS1aEu5oPq0iTnW8rB';

test('a credential-shaped string is one the terminal would redact', () => {
  assert.ok(redactCredentials(`token: ${token}`).count > 0);
});

test('--out writes the raw string with mode 0600 and reports only the size', () => {
  const file = path.join(dir, 'kc.yaml');
  const text = `users:\n- user:\n    token: ${token}\n`;
  const msg = writeEvalResult(file, text);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!msg.includes(token) && !msg.includes('token:'), 'the message never carries the content');
  assert.match(msg, new RegExp(`Wrote ${Buffer.byteLength(text)} bytes`));
});

test('--out refuses an existing file unless --force, and --force tightens its mode', () => {
  const file = path.join(dir, 'exists.txt');
  fs.writeFileSync(file, 'old', { mode: 0o644 });
  assert.throws(() => writeEvalResult(file, 'new'), /already exists; pass --force/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
  writeEvalResult(file, 'new', { force: true });
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('non-string results are JSON, empty results are an empty file', () => {
  assert.equal(evalResultBytes({ a: 1 }).toString(), '{"a":1}');
  assert.equal(evalResultBytes(42).toString(), '42');
  assert.equal(evalResultBytes(undefined).length, 0);
  assert.equal(evalResultBytes(null).length, 0);
});

test('--out without a file name is a usage error', () => {
  assert.throws(() => writeEvalResult(true, 'x'), /Usage: browserctrl eval/);
  assert.throws(() => writeEvalResult('', 'x'), /Usage: browserctrl eval/);
});

test('printed eval output is bounded and points at --out for the whole value', async () => {
  const { boundEvalOutput, EVAL_PRINT_MAX } = await import('../lib/eval-out.mjs');
  const big = 'x'.repeat(EVAL_PRINT_MAX + 200);
  const cut = boundEvalOutput(big);
  assert.ok(cut.length < big.length);
  assert.match(cut, /^x+\n\[truncated 200 of \d+ characters; --out <file> writes the whole result\]$/);
  assert.equal(boundEvalOutput('short'), 'short');
  const obj = boundEvalOutput({ rows: Array.from({ length: 2000 }, (_, i) => ({ i, label: 'row' })) });
  assert.equal(typeof obj, 'string');
  assert.match(obj, /truncated \d+ of \d+ characters; --out <file>/);
  assert.deepEqual(boundEvalOutput({ a: 1 }), { a: 1 }, 'small results stay structured');
});
