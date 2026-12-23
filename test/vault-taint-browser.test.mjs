// What a tainted tab still gives away: cut and regrouped values in reads, a lift while a frame or a
// closed shadow root shows the value, and an iframe's traffic. Synthetic data, loopback HTTPS and a
// throwaway Chromium only.
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {connect} from '../lib/daemon.mjs';
import * as ops from '../lib/ops.mjs';
import * as recording from '../lib/recording.mjs';
import {createStore} from '../lib/exemplars.mjs';
import {agentId} from '../lib/env.mjs';
import {submitVaultCapture} from '../lib/vault-capture.mjs';
import {submitVaultFill} from '../lib/vault-fill.mjs';
import {chromeBinary, startHeadlessBrowser, TEST_PORT} from './helpers.mjs';

const TOKEN = 'SYNTH_' + Array.from({length: 194}, (_, i) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[(i * 37 + (i * i) % 61) % 62]).join('');
const HEX = '9f86d081884c7d659a2feaa0c55ad015', PASSWORD = 'Synth-Pass-word-77';
const shares = (reply, value, n) => { const text = JSON.stringify(reply) ?? ''; for (let i = 0; i + n <= value.length; i++) if (text.includes(value.slice(i, i + n))) return value.slice(i, i + n); return null; };
// The value is fetched, so no script on the page spells it out.
const LATE = root => `fetch('/token').then(r=>r.text()).then(x=>{${root}.querySelector('b').textContent=x;document.title='shown'})`;
const later = { // pages the tab moves on to
  clean: () => '<title>shown</title><h1>Done</h1>',
  closed: () => `<h1>Done</h1><div id="h"></div><script>const root=document.getElementById('h').attachShadow({mode:'closed'});root.innerHTML='<p>Token <b></b></p>';${LATE('root')}</script>`,
  object: other => `<title>shown</title><h1>Done</h1><object data="${other}/inner" width="400" height="200"></object>`,
  'open-frame': other => `<title>shown</title><h1>Done</h1><div id="h"></div><script>document.getElementById('h').attachShadow({mode:'open'}).innerHTML='<iframe src="${other}/inner"></iframe>'</script>`,
  'closed-frame': other => `<title>shown</title><h1>Done</h1><div id="h"></div><script>document.getElementById('h').attachShadow({mode:'closed'}).innerHTML='<iframe src="${other}/inner"></iframe>'</script>`,
};

test('a tainted tab gives nothing away', {skip: !chromeBinary(), timeout: 180000}, async t => {
  const dir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'bc-taint-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], {stdio: 'ignore'});
  let port;
  const at = host => `https://${host}.localhost:${port}`;
  const server = https.createServer({key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem'))}, (q, r) => {
    const name = new URL(q.url, 'https://fixture.test').pathname.slice(1);
    r.setHeader('content-type', 'text/html'); r.setHeader('cache-control', 'no-store');
    if (name === 'token') return r.end(TOKEN);
    if (name === 'post') { q.resume(); r.setHeader('content-type', 'application/json'); return r.end('{"ok":true}'); }
    if (later[name]) return r.end(`<!doctype html>${later[name](at('b.other'))}`);
    r.end(`<!doctype html>${{
      long: `<h1>New token</h1><input id="value" readonly aria-label="API token" value="${TOKEN}" size="100"><p>Text <code>${TOKEN}</code></p><a href="/use?t=${TOKEN}">Use ${TOKEN}</a><button>Copy ${TOKEN}</button>`,
      hex: `<input id="value" readonly value="${HEX}"><p>${HEX.match(/.{4}/g).join(' ')}</p>`,
      inner: `<p>Token ${TOKEN}</p>`,
      login: '<input id="pw" type="password">',
      host: `<iframe class="popup" src="${at('b.other')}/login" width="400" height="200"></iframe>`,
    }[name] || ''}`);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  // The last test switches capture on as a user would; the environment setting would win.
  delete process.env.BROWSERCTRL_CAPTURE;
  const browser = await startHeadlessBrowser(TEST_PORT);
  let raw, conn;
  t.after(async () => { try { await raw?.stop(); } catch {} raw?.close(); conn?.close(); await browser.close(); server.closeAllConnections?.(); await new Promise(r => server.close(r)); fs.rmSync(dir, {recursive: true, force: true}); });
  raw = await connect(TEST_PORT);
  conn = await connect(TEST_PORT, {mediated: true});
  await raw.browser('Security.setIgnoreCertificateErrors', {ignore: true});
  const origin = at('a.site');
  const until = async (what, check) => { for (let i = 0; i < 200; i++) { const v = await check().catch(() => null); if (v) return v; await new Promise(r => setTimeout(r, 50)); } throw Error(`timed out: ${what}`); };
  const iframe = url => until(`iframe ${url}`, async () => (await raw.browser('Target.getTargets')).targetInfos.find(x => x.type === 'iframe' && x.url.endsWith(url)));
  async function tab(t, name) {
    const {targetId} = await raw.browser('Target.createTarget', {url: `${origin}/${name}`});
    t.after(() => raw.browser('Target.closeTarget', {targetId}).catch(() => {}));
    await until('the page', () => ops.evaluate(conn, targetId, `document.readyState==='complete'&&location.pathname==='/${name}'`));
    return targetId;
  }
  async function captured(t, name, length, charset) {
    const id = await tab(t, name);
    const done = await submitVaultCapture({version: 3, request_id: crypto.randomUUID(), deadline: Date.now() / 1000 + 60, destination: {browser: 'dia', origin, tab_owner: agentId(), element: {selector: '#value'}},
      shape: {min_length: length, max_length: length, charset, prefix: ''}}, {port: TEST_PORT});
    assert.equal(done.status, 'completed', done.code);
    return id;
  }

  await t.test('a read that cuts the value short shows none of it', async t => {
    const id = await captured(t, 'long', TOKEN.length, 'base64url');
    for (const maxText of [30, 60, 150, 300, 8000]) assert.equal(shares(await ops.readPage(conn, id, {maxText}), TOKEN, 12), null, `maxText ${maxText}`);
  });

  await t.test('a key the page also shows in groups is masked', async t => {
    const id = await captured(t, 'hex', HEX.length, 'hex');
    assert.equal((await ops.readPage(conn, id)).text.trim(), '[redacted]');
  });

  for (const name of Object.keys(later)) await t.test(`the taint ${name === 'clean' ? 'lifts on a clean page' : `stays while a page shows the value: ${name}`}`, async t => {
    const id = await captured(t, 'long', TOKEN.length, 'base64url');
    await conn.send(id, 'Page.navigate', {url: `${origin}/${name}`});
    await until('the next page', () => ops.evaluate(conn, id, "document.title==='shown'"));
    if (name === 'object' || name.endsWith('-frame')) await iframe('/inner');
    if (name === 'clean') return until('the lift', () => conn.send(id, 'Page.captureScreenshot', {}));
    // Longer than the pause between two scans of one page.
    for (let i = 0; i < 6; i++) { await assert.rejects(conn.send(id, 'Page.captureScreenshot', {}), /tab_tainted/); await new Promise(r => setTimeout(r, 500)); }
  });

  await t.test('traffic of a filled iframe is never stored, even when capture is switched on later', async t => {
    const id = await tab(t, 'host'), frame = await iframe('/login');
    // Attached before the fill, with its network events on.
    await until('the frame', () => ops.evaluate(conn, frame.targetId, "!!document.getElementById('pw')"));
    const filled = await submitVaultFill({version: 2, request_id: crypto.randomUUID(), deadline: Date.now() / 1000 + 60, destination: {browser: 'dia', origins: [origin, at('b.other')], tab_id: id, element: 'iframe.popup >>> #pw'}, field: 'password', value: PASSWORD}, {port: TEST_PORT});
    assert.equal(filled.status, 'completed', filled.code);
    recording.set('capture', true);
    t.after(() => recording.set('capture', false));
    const open = await tab(t, 'clean');
    // The daemon reads the switch every two seconds: an untainted tab's request shows when it is on.
    // A request counts as finished only once its answer has been read.
    const stored = () => { const s = createStore(); return s.hosts().map(h => s.exemplars(h.replace('_', ':'))); };
    await until('capture', async () => { await ops.evaluate(conn, open, "fetch('/post',{method:'POST',body:'open tab'}).then(r=>r.text()).then(()=>1)"); return JSON.stringify(stored()).includes('open tab'); });
    await ops.evaluate(conn, frame.targetId, "fetch('/post',{method:'POST',body:document.getElementById('pw').value}).then(r=>r.text()).then(()=>1)");
    await ops.evaluate(conn, open, "fetch('/post?last',{method:'POST',body:'after it'}).then(r=>r.text()).then(()=>1)");
    await until('the last request', async () => JSON.stringify(stored()).includes('after it'));
    assert.equal(shares(stored(), PASSWORD, 8), null);
  });
});
