import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveSpill, pruneSpills, linePreview, SPILL_PREVIEW, SPILL_TTL_MS } from '../lib/spill.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bc-spill-'));

test('saveSpill writes the whole text to a 0600 file in a 0700 folder and returns a short preview', () => {
  const dir = path.join(tmp(), 'spill');
  const full = 'abcdefghij'.repeat(300); // 3,000 chars
  const r = saveSpill('eval', full, { dir });
  assert.equal(r.length, 3000);
  assert.equal(r.preview.length, SPILL_PREVIEW);
  assert.equal(r.preview, full.slice(0, SPILL_PREVIEW));
  assert.equal(r.redacted, false);
  assert.ok(r.path.startsWith(dir));
  assert.equal(fs.readFileSync(r.path, 'utf8'), full);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(r.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
  assert.equal(fs.readdirSync(dir).length, 1);
});

test('spill files carry the same credential-shape redaction as terminal output, and length stays the original', () => {
  const dir = path.join(tmp(), 'spill');
  const fakePat = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const full = `{"items":["${fakePat}","keep"]} ${'x'.repeat(1500)}`;
  const r = saveSpill('eval', full, { dir });
  assert.equal(r.redacted, true);
  assert.equal(r.length, full.length);
  assert.ok(!r.text.includes(fakePat));
  assert.match(r.text, /\[redacted credential\]/);
  assert.equal(fs.readFileSync(r.path, 'utf8'), r.text);
  assert.ok(r.text.startsWith('{"items":["[redacted credential]","keep"]} '));
  // BROWSERCTRL_REDACT=0 turns redaction off, as for the terminal.
  const raw = saveSpill('eval', full, { dir, redact: false });
  assert.equal(raw.redacted, false);
  assert.ok(fs.readFileSync(raw.path, 'utf8').includes(fakePat));
});

test('old spill files and excess files are cleaned up, other files are left alone', () => {
  const dir = path.join(tmp(), 'spill');
  const now = Date.now();
  const write = (name, mtime) => { const f = path.join(dir, name); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, 'x'); fs.utimesSync(f, new Date(mtime), new Date(mtime)); return f; };
  const old = write('eval-old1-aaaaaaaa.txt', now - SPILL_TTL_MS - 1000);
  const keepOld = write('notes.txt', now - SPILL_TTL_MS - 1000);
  const files = Array.from({ length: 6 }, (_, i) => write(`text-k${i}-0000000${i}.txt`, now - (10 - i) * 1000));
  const removed = pruneSpills({ dir, now, maxFiles: 3 });
  assert.equal(removed, 4, 'one stale file and three over the cap');
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(keepOld), 'unrelated files are never touched');
  const left = fs.readdirSync(dir).filter(n => n.startsWith('text-')).sort();
  assert.deepEqual(left, ['text-k3-00000003.txt', 'text-k4-00000004.txt', 'text-k5-00000005.txt'], 'the newest stay');
  assert.ok(files.length === 6);
  // saveSpill prunes as it writes
  const dir2 = path.join(tmp(), 'spill');
  const stale = path.join(dir2, 'read-old-aaaaaaaa.txt');
  fs.mkdirSync(dir2, { recursive: true });
  fs.writeFileSync(stale, 'old');
  fs.utimesSync(stale, new Date(now - 2 * SPILL_TTL_MS), new Date(now - 2 * SPILL_TTL_MS));
  saveSpill('eval', 'fresh', { dir: dir2, now });
  assert.ok(!fs.existsSync(stale));
});

test('linePreview keeps only complete lines inside the preview budget', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i} ${'y'.repeat(30)}`).join('\n') + '\n';
  const p = linePreview(lines, 200);
  assert.ok(p.length <= 200 && p.endsWith('\n'));
  assert.ok(p.split('\n').every(l => l === '' || /^line \d+ /.test(l)));
  assert.equal(linePreview('x'.repeat(200)), '', 'a first line longer than the budget prints nothing');
  assert.equal(linePreview('a\nb\n', 100), 'a\nb\n');
});
