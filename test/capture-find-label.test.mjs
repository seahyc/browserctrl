// CAPTURE_FIND names a selected display element (a span with no form control) by the one
// <label> of its enclosing field, as consoles such as Lark's show an app secret (six levels deep).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { CAPTURE_FIND } from '../lib/vault-fill.mjs';
import { startHeadlessBrowser, TEST_PORT } from './helpers.mjs';

const PAGE = `<!doctype html>
<div class="field" id="f1"><div><label><div><span>App ID</span></div></label></div><div><span class="id">cli_x</span></div></div>
<div class="field" id="f2"><div><label><div><span>App Secret</span></div></label><span class="tip">?</span></div><div><div><div><div><div class="sc"><span class="code">abc</span></div></div></div></div></div></div>
<div id="two"><label>One</label><label>Two</label><span class="both">x</span></div>
<label for="tok">API token</label><input id="tok" readonly value="v">`;

let browser = null;
after(async () => { await browser?.close(); });

async function evaluate(expression) {
  const target = await (await fetch(`http://127.0.0.1:${TEST_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map();
  ws.onmessage = m => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); };
  const send = (method, params) => new Promise(res => { const i = ++id; waiting.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.evaluate', { expression: `document.open(); document.write(${JSON.stringify(PAGE)}); document.close();` });
  const r = await send('Runtime.evaluate', { expression, returnByValue: true });
  ws.close();
  return r.result.result.value;
}
const find = (selector, name) => evaluate(`(() => { const r = ${CAPTURE_FIND(selector, name)}; return typeof r === 'string' ? r : (r.id || r.className); })()`);

test('a display span takes its field label as its name', { skip: false }, async t => {
  browser = await startHeadlessBrowser(TEST_PORT);
  if (!browser) return t.skip('no Chrome');
  assert.equal(await find('.field .code', 'App Secret'), 'code');
  assert.equal(await find('.field .code', 'App ID'), 'element_not_found');
  assert.equal(await find('.field span[class]', 'App Secret'), 'element_ambiguous'); // the tip shares the field
  assert.equal(await find('#two .both', 'One'), 'element_not_found');
  assert.equal(await find(null, 'API token'), 'tok');
  assert.equal(await find('input', 'API token'), 'tok');
});
