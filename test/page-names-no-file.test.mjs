// A page can send the daemon whatever it likes over the binding. It may add to a recording or leave an annotation, and
// never choose which file on this machine is written or removed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-page-names-'));
process.env.BROWSERCTRL_HOME = home;
const store = await import('../lib/recstore.mjs');
const annotations = await import('../lib/annotations.mjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const row = t => [{ t, type: 'input', value: '$(touch owned)' }];

test('events reach a real recording and nothing outside the recordings folder', () => {
  fs.mkdirSync(store.dir('rec_20261229120000'), { recursive: true });
  assert.equal(store.appendEvents('rec_20261229120000', row(1)), 1);
  assert.equal(store.readJsonl(store.eventsPath('rec_20261229120000')).length, 1);

  const theirs = path.join(home, 'theirs');
  fs.mkdirSync(theirs);
  const up = path.relative(store.ROOT, theirs);
  for (const id of [up, `rec_x/../${up}`, `rec_20261229120000/../${up}`, '.', '..', '', null, undefined, ['rec_a'], 'rec_\0']) {
    assert.equal(store.appendEvents(id, row(2)), 0, String(id));
  }
  assert.deepEqual(fs.readdirSync(theirs), []);
  assert.equal(store.appendEvents('rec_20261229120000', 'text'), 0);
});

test('a link in place of the events file or the recording is not followed', { skip: process.platform === 'win32' }, () => {
  const target = path.join(home, 'bashrc');
  fs.writeFileSync(target, 'mine\n');
  fs.mkdirSync(store.dir('rec_link'), { recursive: true });
  fs.symlinkSync(target, store.eventsPath('rec_link'));
  assert.throws(() => store.appendEvents('rec_link', row(3)));
  const elsewhere = path.join(home, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, store.dir('rec_folder'));
  assert.equal(store.appendEvents('rec_folder', row(4)), 0);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.readFileSync(target, 'utf8'), 'mine\n');
});

test('an annotation cannot name its own id or screenshot', () => {
  const target = path.join(home, 'keep.png');
  fs.writeFileSync(target, 'keep');
  const added = annotations.add({ note: 'hi', id: '../../keep', screenshot: target, consumed: true });
  assert.match(added.id, /^an_[a-z0-9]+$/);
  assert.equal(added.screenshot, null);
  assert.equal(added.consumed, false);
  annotations.update(added.id, { screenshot: target }); // as an older version would have stored it
  assert.equal(annotations.remove(added.id), true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  const second = annotations.add({ note: 'shot' });
  fs.writeFileSync(annotations.shotPath(second.id), 'png');
  annotations.update(second.id, { screenshot: annotations.shotPath(second.id) });
  annotations.remove(second.id);
  assert.equal(fs.existsSync(annotations.shotPath(second.id)), false);
});
