import './isolated-home.mjs';
// With a key file set, a process that can open the daemon's socket but not read the file gets
// nothing from it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { connect } from '../lib/daemon.mjs';
import { connectDaemon, daemonKey, requireKey } from '../lib/daemon-key.mjs';
import { diagnose } from '../lib/diagnostics.mjs';
import { SOCK } from '../lib/env.mjs';
import { startDaemon } from '../lib/bidi/daemon.mjs';
import { daemonRequest } from '../lib/bidi/cli.mjs';
import { startHeadlessBrowser, chromeBinary, stopLoggedDaemons } from './helpers.mjs';

const exec = promisify(execFile);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const posix = { skip: process.platform === 'win32' };
const folder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Everything the daemon says to a raw connection that sends `text`.
const say = (address, text) => new Promise((resolve, reject) => {
  const socket = net.connect(address);
  let out = '';
  socket.on('data', chunk => { out += chunk; });
  socket.on('error', reject);
  socket.on('close', () => resolve(out));
  socket.setTimeout(20000, () => { socket.destroy(); reject(new Error('the connection was left open')); });
  if (text) socket.write(text);
});

test('the key file is made private, once, and kept', posix, t => {
  const file = path.join(folder(t), 'sub', 'key');
  const key = daemonKey(file);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(daemonKey(file), key);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['key']);
});

test('a file that is not a private key is refused, never ignored', posix, t => {
  const dir = folder(t), file = path.join(dir, 'key');
  const key = daemonKey(file);
  fs.chmodSync(file, 0o640);
  assert.throws(() => daemonKey(file), /mode 0600/);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, '');
  assert.throws(() => daemonKey(file), /does not hold a key/);
  fs.writeFileSync(file, key);
  fs.symlinkSync(file, path.join(dir, 'link'));
  assert.throws(() => daemonKey(path.join(dir, 'link')), /cannot be opened/);
  assert.throws(() => daemonKey('key'), /absolute/);
  assert.equal(daemonKey(undefined), null);
});

test('only a connection that starts with the key is served', posix, async t => {
  const key = 'a'.repeat(64), address = path.join(folder(t), 's');
  const served = [];
  const server = net.createServer(requireKey(key, socket => {
    socket.on('data', chunk => { served.push(String(chunk)); socket.end('served'); });
  }));
  await new Promise(resolve => server.listen(address, resolve));
  t.after(() => server.close());
  const hello = value => JSON.stringify({ op: 'key', key: value }) + '\n';
  const stop = '{"reqId":1,"op":"stop"}\n';
  for (const text of [stop, hello('b'.repeat(64)) + stop, hello('') + stop, hello(null) + stop, stop + hello(key), 'x'.repeat(5000), '\n' + hello(key)]) {
    assert.match(await say(address, text), /^\{"refused":"daemon_key"/);
  }
  assert.equal(await say(address, ''), '', 'a silent connection is closed');
  assert.deepEqual(served, []);
  assert.equal(await say(address, hello(key) + stop), 'served');
  assert.deepEqual(served, [stop]);
});

test('a daemon with a key serves its clients and nobody else', { skip: !chromeBinary() || process.platform === 'win32', timeout: 600000 }, async t => {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const dir = folder(t), file = path.join(dir, 'key');
  process.env.BROWSERCTRL_DAEMON_KEY_FILE = file;
  const browser = await startHeadlessBrowser(port);
  t.after(async () => { delete process.env.BROWSERCTRL_DAEMON_KEY_FILE; stopLoggedDaemons({ port }); await browser.close(); });

  const client = await connect(port);
  const { pid } = await client.health();
  client.close();
  assert.equal((await diagnose({ port })).daemonPid, pid);

  for (const op of ['status', 'health', 'stop', 'browser']) {
    assert.match(await say(SOCK(port), JSON.stringify({ reqId: 1, op, method: 'Target.getTargets' }) + '\n'), /^\{"refused":"daemon_key"/);
  }
  // A browserctrl without the key, or with another, says so, and leaves the daemon running.
  const cli = path.join(ROOT, 'bin', 'browserctrl.mjs');
  for (const other of ['', path.join(dir, 'other')]) {
    await assert.rejects(exec(process.execPath, [cli, 'list'], { env: { ...process.env, BROWSERCTRL_PORT: String(port), BROWSERCTRL_DAEMON_KEY_FILE: other } }),
      error => /needs its key/.test(error.stderr));
  }
  const again = await connect(port);
  assert.equal((await again.health()).pid, pid, 'the same daemon still runs');
  again.close();
});

test('a client with a key refuses a daemon that runs without one', { skip: !chromeBinary() || process.platform === 'win32', timeout: 600000 }, async t => {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const browser = await startHeadlessBrowser(port);
  t.after(async () => { delete process.env.BROWSERCTRL_DAEMON_KEY_FILE; stopLoggedDaemons({ port }); await browser.close(); });
  const client = await connect(port);
  const { pid } = await client.health();
  client.close();
  process.env.BROWSERCTRL_DAEMON_KEY_FILE = path.join(folder(t), 'key');
  await assert.rejects(connect(port), /started without a key/);
  delete process.env.BROWSERCTRL_DAEMON_KEY_FILE;
  const again = await connect(port);
  assert.equal((await again.health()).pid, pid);
  again.close();
});

test('a client whose key file cannot be used fails as a connection error', posix, async t => {
  const file = path.join(folder(t), 'key');
  fs.writeFileSync(file, 'short', { mode: 0o600 });
  process.env.BROWSERCTRL_DAEMON_KEY_FILE = file;
  t.after(() => { delete process.env.BROWSERCTRL_DAEMON_KEY_FILE; });
  const error = await new Promise(resolve => connectDaemon(1).once('error', resolve));
  assert.match(error.message, /does not hold a key/);
});

test('the Firefox and Camoufox daemon asks for the key too', posix, async t => {
  const dir = folder(t), before = process.env.BROWSERCTRL_DAEMON_KEY_FILE;
  t.after(() => { if (before === undefined) delete process.env.BROWSERCTRL_DAEMON_KEY_FILE; else process.env.BROWSERCTRL_DAEMON_KEY_FILE = before; });
  let opened = 0;
  const start = async name => {
    const d = await startDaemon({ port: 1, key: 'firefox', socketPath: path.join(dir, name), exit: () => {}, open: async () => { opened++; throw new Error('no browser here'); } });
    t.after(() => d.shutdown(0));
    return d.socketPath;
  };
  const call = { op: 'call', cmd: 'status', positional: [], flags: {}, key: 'firefox' };
  const ask = socketPath => daemonRequest(1, call, { start: false, socketPath });

  delete process.env.BROWSERCTRL_DAEMON_KEY_FILE;
  const open = await start('open.sock');
  process.env.BROWSERCTRL_DAEMON_KEY_FILE = path.join(dir, 'key');
  const keyed = await start('keyed.sock');

  assert.match(await say(keyed, JSON.stringify(call) + '\n'), /"refused":"daemon_key"/);
  await assert.rejects(ask(open), /started without a key/);
  assert.equal(opened, 0, 'neither reached the browser');
  await assert.rejects(ask(keyed), /no browser here/);
  assert.equal(opened, 1);
  delete process.env.BROWSERCTRL_DAEMON_KEY_FILE;
  await assert.rejects(ask(keyed), /needs its key/);
  assert.equal(opened, 1);
});
