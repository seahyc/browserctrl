// Protected fills and captures inside cross-origin iframes: one from the tab's own site (it shares
// the tab's process and is no CDP target) and one from another site (a target of its own).
// Synthetic data, loopback HTTPS and a throwaway Chromium only.
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile, execFileSync} from 'node:child_process';
import {connect} from '../lib/daemon.mjs';
import * as ops from '../lib/ops.mjs';
import {submitVaultFill} from '../lib/vault-fill.mjs';
import {submitVaultCapture} from '../lib/vault-capture.mjs';
import {agentId} from '../lib/env.mjs';
import {chromeBinary, startHeadlessBrowser, TEST_PORT} from './helpers.mjs';

const CODE = '493817', PASSWORD = 'Synth&Pass"word<1>', SEED = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const CLI = path.resolve(import.meta.dirname, '../bin/browserctrl.mjs');
const FILLED = {status: 'completed', verification: 'filled', input_attempted: true, action_may_have_run: false};
const refused = code => ({status: 'failed', verification: 'not_verified', input_attempted: false, action_may_have_run: false, code});

const FRAMES = {
  boxes: `<h1>Verify</h1><div id="group">${Array.from({length: 6}, (_, i) => `<span><input id="b${i}" maxlength="1" aria-label="Digit ${i + 1}"></span>`).join('')}</div><button id="ok">Confirm</button>
    <script>const b=[...document.querySelectorAll('input')];b.forEach((e,i)=>e.addEventListener('input',()=>{if(e.value&&b[i+1])b[i+1].focus();}));
    document.getElementById('ok').onclick=()=>parent.postMessage('confirmed '+b.map(e=>e.value).join('').length,'*');</script>`,
  login: `<form><input id="user" type="email"><input id="pw" type="password" aria-label="Password"><input id="pw2" type="password"></form>`,
  // Navigates itself to an unapproved origin after the second box.
  leaves: `<div>${Array.from({length: 6}, (_, i) => `<input id="b${i}" maxlength="1">`).join('')}</div><script>const b=[...document.querySelectorAll('input')];b.forEach((e,i)=>e.addEventListener('input',()=>{if(i===1)location.href=location.href.replace(/\\/\\/[^:]+/,'//evil.other.localhost');else b[i+1]&&b[i+1].focus();}));</script>`,
  // Hands the focus back to the page around it after the second box.
  blurs: `<div>${Array.from({length: 6}, (_, i) => `<input id="b${i}" maxlength="1">`).join('')}</div><script>const b=[...document.querySelectorAll('input')];b.forEach((e,i)=>e.addEventListener('input',()=>{if(i===1)parent.postMessage('take focus','*');else b[i+1]&&b[i+1].focus();}));</script>`,
  setup: `<p>Your key</p><code class="key">${SEED}</code>`,
};

test('protected fill and capture inside cross-origin iframes', {skip: !chromeBinary(), timeout: 180000}, async t => {
  const dir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'bc-frames-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], {stdio: 'ignore'});
  let port;
  const at = host => `https://${host}.localhost:${port}`;
  const server = https.createServer({key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem'))}, (q, r) => {
    const u = new URL(q.url, 'https://fixture.test'), body = FRAMES[u.pathname.slice(1)];
    r.setHeader('content-type', 'text/html'); r.setHeader('cache-control', 'no-store');
    if (body) return r.end(`<!doctype html>${body}`);
    // ?host=&page= : a page holding one iframe; &via= puts another origin's page in between.
    const [host, page, via, attrs, copies] = ['host', 'page', 'via', 'attrs', 'copies'].map(k => u.searchParams.get(k) || '');
    const src = via ? `${at(via)}/mid?host=${host}&page=${page}` : `${at(host)}/${page}`;
    r.end(`<!doctype html><title>Console</title><h1>Security</h1><input id="own" value=""><p id="said"></p>${`<iframe class="popup" src="${src}" style="width:500px;height:300px" ${attrs}></iframe>`.repeat(Number(copies) || 1)}
      <script>addEventListener('message',e=>{if(e.data==='take focus')document.getElementById('own').focus();else document.getElementById('said').textContent=e.data;});</script>`);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  process.env.BROWSERCTRL_CAPTURE = '0';
  const browser = await startHeadlessBrowser(TEST_PORT);
  let raw, conn;
  t.after(async () => { try { await raw?.stop(); } catch {} raw?.close(); conn?.close(); await browser.close(); await new Promise(r => server.close(r)); fs.rmSync(dir, {recursive: true, force: true}); });
  raw = await connect(TEST_PORT);
  conn = await connect(TEST_PORT, {mediated: true});
  await raw.browser('Security.setIgnoreCertificateErrors', {ignore: true});

  const TOP = at('console.site'), SAME = at('login.site'), OTHER = at('login.other');
  const cli = (...args) => new Promise(resolve => execFile(process.execPath, [CLI, ...args, '--port', String(TEST_PORT)], {env: {...process.env, BROWSERCTRL_AGENT_ID: agentId()}},
    (error, stdout, stderr) => resolve({code: error?.code ?? 0, stdout, stderr})));
  const targets = async () => (await raw.browser('Target.getTargets')).targetInfos;
  async function tab(t, query) {
    const {targetId} = await raw.browser('Target.createTarget', {url: `${TOP}/?${new URLSearchParams(query)}`});
    t.after(() => raw.browser('Target.closeTarget', {targetId}).catch(() => {}));
    let listed;
    for (let i = 0; i < 30; i++) {
      listed = await cli('frame', targetId, '--fields', '--json');
      const frames = JSON.parse(listed.stdout || '[]');
      if (frames.some(f => f.fields.length || f.url.endsWith('/setup'))) return Object.assign(new String(targetId), {id: targetId, frames});
      await new Promise(r => setTimeout(r, 50));
    }
    throw Error(`the frame never loaded: ${listed.stderr || listed.stdout}`);
  }
  const request = (id, element, field, value, origins) => ({version: 2, request_id: crypto.randomUUID(), deadline: Date.now() / 1000 + 60, destination: {browser: 'dia', origins, tab_id: id, element}, field, value});
  const fill = (id, element, field, value, origins) => submitVaultFill(request(id, element, field, value, origins), {port: TEST_PORT});
  const inFrame = async (id, frame, expression) => (await conn.send(id, 'Runtime.evaluate', {expression, returnByValue: true}, 5000, {frame})).result?.value;
  const said = id => ops.evaluate(conn, id, "document.getElementById('said').textContent");

  for (const [where, host, origin] of [['of the same site (in the tab\'s process)', 'login.site', SAME], ['of another site (its own target)', 'login.other', OTHER]]) {
    await t.test(`six code boxes in a frame ${where}: filled, confirmed, never shown`, async t => {
      const {id, frames} = await tab(t, {host, page: 'boxes'});
      assert.equal((await targets()).some(x => x.type === 'iframe' && x.parentId === id), host === 'login.other');
      // The listing gives the exact element string; `read` still says nothing about the frame's fields.
      const box = frames[0].fields.find(f => f.name === 'Digit 1');
      assert.deepEqual([frames[0].origin, box.element, box.maxLength], [origin, `${frames[0].targetId} >>> #b0`, 1]);
      assert.deepEqual(await fill(id, box.element, 'totp', CODE, [TOP, origin]), FILLED);
      assert.equal((await raw.status()).taintedTabs, 1);
      const shown = [await inFrame(id, frames[0].targetId, 'document.documentElement.innerHTML'), await cli('frame', id, '--fields'), await cli('frame', id, '--match', 'boxes', '--text'), await ops.readPage(conn, id)];
      assert.ok(!JSON.stringify(shown).includes(CODE));
      assert.equal(shown[1].stdout.match(/\(filled\)/g)?.length, 6, JSON.stringify(shown[1]));
      const values = await inFrame(id, frames[0].targetId, "[...document.querySelectorAll('input')].map(e=>({value:e.value}))");
      assert.deepEqual(values, Array(6).fill({value: '[redacted]'}));
      // Caller scripts, raw CDP and pictures are refused for the frame as for the tab.
      const refusal = await cli('frame', id, '--match', 'boxes', '--eval', "[...document.querySelectorAll('input')].map(e=>e.value).join('-')");
      assert.equal(refusal.code, 5); assert.match(refusal.stderr, /tab_tainted/);
      await assert.rejects(raw.send(id, 'Runtime.evaluate', {expression: '1'}, 5000, {frame: frames[0].targetId}), /tab_tainted/);
      if (host === 'login.other') {
        const frame = frames[0].targetId;
        await assert.rejects(raw.send(frame, 'Runtime.evaluate', {expression: '1'}), /tab_tainted/);
        await assert.rejects(conn.send(frame, 'Page.captureScreenshot', {}), /tab_tainted/);
        await assert.rejects(conn.events(frame, {limit: 5}), /tab_tainted/);
        await assert.rejects(raw.browser('Target.attachToTarget', {targetId: frame, flatten: true}), /tab_tainted/);
        assert.deepEqual(await ops.evaluate(conn, frame, "[...document.querySelectorAll('input')].map(e=>({value:e.value}))"), Array(6).fill({value: '[redacted]'}));
      }
      const click = await cli('frame', id, '--match', 'boxes', '--selector', '#ok', '--click');
      assert.equal(click.code, 0, click.stderr);
      for (let i = 0; i < 40 && !(await said(id)); i++) await new Promise(r => setTimeout(r, 50));
      assert.equal(await said(id), 'confirmed 6');
    });

    await t.test(`a password in a frame ${where}, by a path of CSS selectors`, async t => {
      const {id, frames} = await tab(t, {host, page: 'login'});
      assert.deepEqual(await fill(id, 'iframe.popup >>> #pw', 'password', PASSWORD, [TOP, origin]), FILLED);
      assert.equal(await inFrame(id, frames[0].targetId, "document.getElementById('pw').value"), '[redacted]');
      assert.equal(await inFrame(id, frames[0].targetId, "document.getElementById('pw').value.length"), PASSWORD.length);
      assert.equal(await ops.evaluate(conn, id, "document.getElementById('own').value"), '');
    });

    await t.test(`gates on a frame ${where}: every origin, one match, right kind, nothing typed`, async t => {
      const {id, frames} = await tab(t, {host, page: 'login'});
      const path = 'iframe.popup >>> #pw', byId = `${frames[0].targetId} >>> #pw`;
      for (const [element, origins, code] of [
        [path, [TOP], 'origin_mismatch'], [byId, [TOP], 'origin_mismatch'], // the frame's own origin is not approved
        [path, [origin], 'origin_mismatch'], [byId, [origin], 'origin_mismatch'], // the page around it is not approved
        ['iframe.popup >>> input[type=password]', [TOP, origin], 'element_not_found'], // two matches
        ['iframe.popup >>> #user', [TOP, origin], 'element_kind_mismatch'],
        ['iframe.none >>> #pw', [TOP, origin], 'frame_not_found'], ['h1 >>> #pw', [TOP, origin], 'frame_not_found'],
        ['[ >>> #pw', [TOP, origin], 'frame_not_found'], [`${'A'.repeat(32)} >>> #pw`, [TOP, origin], 'frame_not_found'],
        [`${id} >>> #pw`, [TOP, origin], 'frame_not_found'], // the tab itself is no frame
        ['iframe.popup >>> @e1', [TOP, origin], 'invalid_element'], [' >>> #pw', [TOP, origin], 'invalid_element'],
        [`iframe >>> ${frames[0].targetId} >>> #pw`, [TOP, origin], 'invalid_element'],
        ['a >>> b >>> c >>> d >>> #pw', [TOP, origin], 'invalid_element'],
        ['#pw', [TOP, origin], 'element_not_found'], // the field is not in the page itself
      ]) assert.deepEqual(await fill(id, element, 'password', PASSWORD, origins), refused(code), element);
      assert.equal(await inFrame(id, frames[0].targetId, "[...document.querySelectorAll('input')].map(e=>e.value).join('')"), '');
      assert.equal((await raw.status()).taintedTabs, 0);
    });

    await t.test(`a frame ${where} that leaves its origin mid-code gets no further key`, async t => {
      const {id} = await tab(t, {host, page: 'leaves'});
      const r = await fill(id, 'iframe.popup >>> #b0', 'totp', CODE, [TOP, origin]);
      assert.equal(r.status, 'indeterminate'); assert.equal(r.verification, 'not_verified');
      assert.ok(!JSON.stringify(r).includes(CODE));
      assert.equal((await raw.status()).taintedTabs, 1);
      // The document it went to is the same form at an origin nobody approved: still empty.
      let left;
      for (let i = 0; i < 40 && left === undefined; i++) { left = await inFrame(id, 'evil.other', "document.querySelectorAll('input').length===6 ? [...document.querySelectorAll('input')].map(e=>e.value).join('') : undefined").catch(() => undefined); await new Promise(r => setTimeout(r, 50)); }
      assert.equal(left, '');
    });

    await t.test(`focus moving from a frame ${where} to the page around it stops the fill`, async t => {
      const {id} = await tab(t, {host, page: 'blurs'});
      const r = await fill(id, 'iframe.popup >>> #b0', 'totp', CODE, [TOP, origin]);
      assert.equal(r.status, 'indeterminate'); assert.equal(r.code, 'fill_focus_lost');
      assert.equal(await ops.evaluate(conn, id, "document.getElementById('own').value.length"), 0);
    });

    await t.test(`capture from a frame ${where}`, async t => {
      const {id} = await tab(t, {host, page: 'setup'});
      await conn.send(id, 'Runtime.evaluate', {expression: '1'}); // claims the tab
      const capture = (frames, selector = '.key', origin = TOP) => submitVaultCapture({version: 3, request_id: crypto.randomUUID(), deadline: Date.now() / 1000 + 60,
        destination: {browser: 'dia', origin, tab_owner: agentId(), element: {selector}, ...(frames ? {frames} : {})},
        shape: {min_length: 16, max_length: 64, charset: 'base32', prefix: ''}}, {port: TEST_PORT});
      const no = code => ({status: 'failed', verification: 'not_verified', code});
      assert.deepEqual(await capture(null), no('element_not_found'));
      assert.deepEqual(await capture([{selector: 'iframe.popup', origin: TOP}]), no('origin_mismatch'));
      assert.deepEqual(await capture([{selector: 'iframe.gone', origin}]), no('frame_not_found'));
      assert.deepEqual(await capture([]), no('invalid_request'));
      assert.equal((await raw.status()).taintedTabs, 0);
      assert.deepEqual(await capture([{selector: 'iframe.popup', origin}]), {status: 'completed', verification: 'captured', value: SEED});
      assert.equal((await raw.status()).taintedTabs, 1);
      assert.ok(!JSON.stringify([await cli('frame', id, '--match', 'setup', '--text'), await inFrame(id, 'setup', 'document.body.innerHTML')]).includes(SEED));
    });
  }

  await t.test('--fill-file types a file into a frame, with the value on no command line or output', async t => {
    const {id} = await tab(t, {host: 'login.other', page: 'login'});
    const file = path.join(dir, 'card'), number = '4242424242424242';
    fs.writeFileSync(file, number + '\n', {mode: 0o600});
    const args = ['frame', id, '--match', 'login', '--selector', '#user'];
    const done = await cli(...args, '--fill-file', file);
    assert.equal(done.code, 0, done.stderr);
    assert.ok(!(done.stdout + done.stderr).includes(number));
    assert.equal(await inFrame(id, (await cli('frame', id, '--list')).stdout.split(/\s+/)[0], "document.getElementById('user').value"), number);
    assert.notEqual((await cli(...args, '--fill', 'x', '--fill-file', file)).code, 0);
    fs.writeFileSync(file, number + '\n123\n');
    const two = await cli(...args, '--fill-file', file);
    assert.notEqual(two.code, 0); assert.ok(!two.stderr.includes(number));
  });

  await t.test('nested frames across processes: every origin on the way is checked', async t => {
    for (const [via, host] of [['mid.site', 'login.other'], ['mid.other', 'login.site'], ['mid.other', 'login.other']]) {
      const {id, frames} = await tab(t, {host, page: 'login', via});
      const inner = frames.find(f => f.url.endsWith('/login')), css = 'iframe.popup >>> iframe.popup >>> #pw', byId = `${inner.targetId} >>> #pw`;
      for (const element of [css, byId]) assert.deepEqual(await fill(id, element, 'password', PASSWORD, [TOP, at(host)]), refused('origin_mismatch'), `${via} ${element}`);
      assert.deepEqual(await fill(id, css, 'password', PASSWORD, [TOP, at(via), at(host)]), FILLED, `${via} > ${host}`);
      assert.deepEqual(await fill(id, byId, 'password', PASSWORD, [TOP, at(via), at(host)]), FILLED, `${via} > ${host} by id`);
      if ((await targets()).some(x => x.targetId === inner.targetId)) await assert.rejects(raw.send(inner.targetId, 'Runtime.evaluate', {expression: '1'}), /tab_tainted/);
    }
  });

  await t.test('two matching frames, a hidden frame and a sandboxed one are refused; an id still names one of two', async t => {
    const two = await tab(t, {host: 'login.site', page: 'login', copies: 2});
    assert.deepEqual(await fill(two.id, 'iframe.popup >>> #pw', 'password', PASSWORD, [TOP, SAME]), refused('frame_ambiguous'));
    assert.deepEqual(await fill(two.id, `${two.frames[1].targetId} >>> #pw`, 'password', PASSWORD, [TOP, SAME]), FILLED);
    assert.equal(await inFrame(two.id, two.frames[0].targetId, "document.getElementById('pw').value.length"), 0);
    for (const host of ['login.site', 'login.other']) {
      const clear = await tab(t, {host, page: 'login'});
      await ops.evaluate(conn, clear.id, "document.querySelector('iframe').style.opacity='0'");
      for (const element of ['iframe.popup >>> #pw', `${clear.frames[0].targetId} >>> #pw`]) assert.deepEqual(await fill(clear.id, element, 'password', PASSWORD, [TOP, at(host)]), refused('frame_not_visible'));
      const boxed = await tab(t, {host, page: 'login', attrs: 'sandbox="allow-scripts"'});
      assert.deepEqual(await fill(boxed.id, 'iframe.popup >>> #pw', 'password', PASSWORD, [TOP, at(host)]), refused('origin_mismatch'));
    }
  });

  await t.test('a frame of an unprotected tab stays open to callers while another tab is tainted', async t => {
    const held = await tab(t, {host: 'login.other', page: 'login'}), free = await tab(t, {host: 'login.other', page: 'login'});
    assert.deepEqual(await fill(held.id, 'iframe.popup >>> #pw', 'password', PASSWORD, [TOP, OTHER]), FILLED);
    assert.equal((await raw.send(free.frames[0].targetId, 'Runtime.evaluate', {expression: '6*7', returnByValue: true})).result.value, 42);
    assert.equal((await cli('frame', free.id, '--match', 'login', '--eval', '6*7')).stdout.trim(), '42');
  });
});
