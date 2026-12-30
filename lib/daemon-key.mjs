// An optional key for the daemon's socket.
//
// The socket's owner-only mode stops other users, not other processes of the same user. Where
// some of those run in a sandbox that may open unix sockets but not read every file, set
// BROWSERCTRL_DAEMON_KEY_FILE to a file the sandbox cannot read: the daemon then serves only
// connections whose first line carries that key, and answers nothing else, not even `status`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { SOCK } from './env.mjs';
import { setting } from './config.mjs';

const HELLO_MS = 5000;
const HELLO_MAX = 1024;
const KEY = /^[0-9a-f]{64}$/;
export const KEY_REFUSED = 'daemon_key';
/** What a daemon running without a key tells a client that shows one: that client expects a private daemon. */
export const KEYLESS = 'This daemon was started without a key (BROWSERCTRL_DAEMON_KEY_FILE).';

/**
 * The key in force, or null when no key file is set. The file is made on first use. One that
 * is not a private key file is an error: it never falls back to running without a key.
 * @returns {string | null}
 */
export function daemonKey(file = setting('DAEMON_KEY_FILE')) {
  if (!file) return null;
  const wrong = why => new Error(`BROWSERCTRL_DAEMON_KEY_FILE (${file}) ${why}`);
  if (!path.isAbsolute(file)) throw wrong('must be an absolute path');
  for (const create of [true, false]) {
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)); }
    catch (error) {
      if (error.code !== 'ENOENT' || !create) throw wrong(`cannot be opened (${error.code})`);
      try { createKey(file); } catch (e) { throw wrong(`cannot be created (${e.code})`); }
      continue;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw wrong('is not a regular file');
      if (process.platform !== 'win32' && (st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0)) throw wrong('must belong to you and be readable by you alone (mode 0600)');
      const key = st.size <= HELLO_MAX ? fs.readFileSync(fd, 'utf8').trim() : '';
      if (!KEY.test(key)) throw wrong('does not hold a key; remove it and a new one is made');
      return key;
    } finally { fs.closeSync(fd); }
  }
  throw wrong('cannot be opened');
}

// Written in full under another name first, so a second process never reads half a key, and
// linked into place, so of two processes making one at the same time the first wins.
function createKey(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(draft, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(draft, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { fs.rmSync(draft, { force: true }); }
}

/** Every client's way to a daemon's socket: the key, when one is set, goes ahead of anything else. */
export function connectSocket(socketPath) {
  let key;
  try { key = daemonKey(); } catch (error) {
    const socket = new net.Socket();
    process.nextTick(() => socket.destroy(error));
    return socket;
  }
  const socket = net.connect(socketPath);
  if (key) socket.write(JSON.stringify({ op: 'key', key }) + '\n');
  return socket;
}

/** The same, for this port's Chromium daemon. */
export const connectDaemon = port => connectSocket(SOCK(port));

/** Say why, run nothing more from this connection, and close it. */
export function refuseConnection(socket, why) {
  socket.removeAllListeners('data');
  socket.resume(); // read and drop the rest, so the reason reaches the client
  socket.end(JSON.stringify({ refused: KEY_REFUSED, error: `${why} Nothing was run.` }) + '\n');
}

/**
 * The daemon's side: `serve` gets the connection once it has shown the key. Until then nothing
 * it sends is run, and it does not count as a client.
 * @param {string | null} key
 * @param {(socket: import('node:net').Socket) => void} serve
 */
export function requireKey(key, serve) {
  if (!key) return serve;
  const digest = value => crypto.createHash('sha256').update(value).digest();
  const expected = digest(key);
  return socket => {
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => socket.destroy(), HELLO_MS);
    socket.on('error', () => {});
    socket.once('close', () => clearTimeout(timer));
    const onData = chunk => {
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf('\n');
      if (nl === -1 ? head.length > HELLO_MAX : nl > HELLO_MAX) return refuseConnection(socket, 'This daemon needs its key (BROWSERCTRL_DAEMON_KEY_FILE).');
      if (nl === -1) return;
      let hello;
      try { hello = JSON.parse(head.subarray(0, nl).toString('utf8')); } catch {}
      if (hello?.op !== 'key' || typeof hello.key !== 'string' || !crypto.timingSafeEqual(digest(hello.key), expected)) return refuseConnection(socket, 'This daemon needs its key (BROWSERCTRL_DAEMON_KEY_FILE).');
      clearTimeout(timer);
      socket.off('data', onData);
      socket.pause();
      if (head.length > nl + 1) socket.unshift(head.subarray(nl + 1));
      serve(socket);
      socket.resume();
    };
    socket.on('data', onData);
  };
}
