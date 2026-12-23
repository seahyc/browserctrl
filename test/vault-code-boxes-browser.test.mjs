import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {connect} from '../lib/daemon.mjs';
import * as ops from '../lib/ops.mjs';
import {submitVaultFill} from '../lib/vault-fill.mjs';
import {chromeBinary, startHeadlessBrowser, TEST_PORT} from './helpers.mjs';

// style: how the boxes are built. maxlength: one char declared, advance on input.
// keydown: no maxlength, narrow boxes, the script sets the value itself on keydown.
// keyup: each box in its own wrapper, advance on keyup.
const fixture = (style, n, extra) => `<!doctype html><title>Verify</title><h1>Enter code</h1><div id="group">${
  Array.from({length: n}, (_, i) => `<span><input id="b${i}" type="text" inputmode="numeric" ${style === 'keydown' ? 'style="width:32px;height:40px"' : 'maxlength="1"'} aria-label="Digit ${i + 1}"></span>`).join('')
}</div><button id="ok">Confirm</button>
<script>
const boxes=[...document.querySelectorAll('input')], next=i=>boxes[i+1]&&boxes[i+1].focus();
boxes.forEach((b,i)=>{
  ${style === 'maxlength' ? "b.addEventListener('input',()=>{if(b.value)next(i);});" : ''}
  ${style === 'keydown' ? "b.addEventListener('keydown',e=>{if(e.key.length===1){e.preventDefault();b.value=e.key;next(i);}});" : ''}
  ${style === 'keyup' ? "b.addEventListener('keyup',()=>{if(b.value)next(i);});" : ''}
  ${extra}
});
</script>`;

test('split one-time-code boxes take a protected fill', {skip: !chromeBinary(), timeout: 120000}, async t => {
  const dir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'bc-boxes-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], {stdio: 'ignore'});
  const extras = {
    escape: "if(i===2)b.addEventListener('input',()=>document.getElementById('ok').focus());",
    move: "if(i===1)b.addEventListener('input',()=>history.replaceState(0,'','/x')),b.addEventListener('input',()=>{b.remove();});",
  };
  const server = https.createServer({key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem'))}, (q, r) => {
    const u = new URL(q.url, 'https://fixture.test');
    r.setHeader('content-type', 'text/html');
    r.end(fixture(u.searchParams.get('style') || 'maxlength', Number(u.searchParams.get('n') || 6), extras[u.searchParams.get('extra')] || ''));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.BROWSERCTRL_CAPTURE = '0';
  const port = TEST_PORT, browser = await startHeadlessBrowser(port);
  let raw, conn;
  t.after(async () => { try { await raw?.stop(); } catch {} raw?.close(); conn?.close(); await browser.close(); await new Promise(r => server.close(r)); fs.rmSync(dir, {recursive: true, force: true}); });
  raw = await connect(port);
  conn = await connect(port, {mediated: true});
  await raw.browser('Security.setIgnoreCertificateErrors', {ignore: true});
  const origin = `https://127.0.0.1:${server.address().port}`;
  async function tab(query) {
    const {targetId} = await raw.browser('Target.createTarget', {url: `${origin}/?${query}`});
    for (let i = 0; i < 100; i++) { if (await ops.evaluate(conn, targetId, "document.readyState==='complete' && !!document.querySelector('input')").catch(() => false)) break; await new Promise(r => setTimeout(r, 50)); }
    return targetId;
  }
  const fill = (tab_id, element, value, origins = [origin]) => submitVaultFill(
    {version: 2, request_id: crypto.randomUUID(), deadline: Date.now() / 1000 + 60, destination: {browser: 'dia', origins, tab_id, element}, field: 'totp', value}, {port});
  const filled = {status: 'completed', verification: 'filled', input_attempted: true, action_may_have_run: false};

  for (const [style, code] of [['maxlength', '493817'], ['keydown', '4938'], ['keyup', '49381726'], ['maxlength', '000111']]) {
    await t.test(`${style} boxes, ${code.length} long (${code}): filled, and no read returns the characters`, async t => {
      const id = await tab(`style=${style}&n=${code.length}`);
      t.after(() => raw.browser('Target.closeTarget', {targetId: id}).catch(() => {}));
      assert.deepEqual(await fill(id, '#b0', code), filled);
      const snap = await ops.readPage(conn, id);
      const reads = [snap, await ops.readPage(conn, id, {all: true})];
      for (const name of ['find', 'fields', 'items', 'pageText', 'text']) {
        if (typeof ops[name] !== 'function') continue;
        try { reads.push(await (name === 'find' ? ops[name](conn, id, 'Digit') : ops[name](conn, id))); } catch {}
      }
      const out = JSON.stringify(reads);
      assert.match(out, /Digit 1/);
      assert.equal(snap.elements.filter(e => e.value === '[redacted]').length, code.length);
      assert.doesNotMatch(out, /(value|name|text|label)\\?":\s?\\?"\d\\?"/);
      assert.ok(!out.includes(code));
    });
  }

  await t.test('any box of the group may be named; the fill starts at the first', async t => {
    const id = await tab('n=6');
    t.after(() => raw.browser('Target.closeTarget', {targetId: id}).catch(() => {}));
    assert.deepEqual(await fill(id, '#b3', '123456'), filled);
  });

  await t.test('a box count that differs from the code length types nothing', async t => {
    const id = await tab('n=6');
    t.after(() => raw.browser('Target.closeTarget', {targetId: id}).catch(() => {}));
    for (const code of ['1234', '12345678']) assert.equal((await fill(id, '#b0', code)).code, 'fill_boxes_mismatch');
    assert.deepEqual((await ops.readPage(conn, id)).elements.filter(e => e.value), []);
  });

  await t.test('focus leaving the group stops the fill', async t => {
    const id = await tab('n=6&extra=escape');
    t.after(() => raw.browser('Target.closeTarget', {targetId: id}).catch(() => {}));
    const r = await fill(id, '#b0', '493817');
    assert.equal(r.status, 'indeterminate');
    assert.equal(r.code, 'fill_focus_lost');
    assert.ok(!JSON.stringify(r).includes('493817'));
  });

  await t.test('a box that goes away mid-code stops the fill', async t => {
    const id = await tab('n=6&extra=move');
    t.after(() => raw.browser('Target.closeTarget', {targetId: id}).catch(() => {}));
    const r = await fill(id, '#b0', '493817');
    assert.equal(r.status, 'indeterminate');
    assert.equal(r.code, 'element_not_found');
  });

  await t.test('another origin types nothing', async t => {
    const id = await tab('n=6');
    t.after(() => raw.browser('Target.closeTarget', {targetId: id}).catch(() => {}));
    assert.equal((await fill(id, '#b0', '493817', ['https://example.com'])).code, 'origin_mismatch');
  });
});
