import os from 'node:os';
import path from 'node:path';
// End-to-end: drive a throwaway headless browser through the real core.
// These are the tests that would have caught the documented-but-missing
// commands that shipped in v1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { connect } from '../lib/daemon.mjs';
import * as ops from '../lib/ops.mjs';
import { startFixtureServer, startHeadlessBrowser, chromeBinary, scaled, TEST_PORT } from './helpers.mjs';

const haveBrowser = Boolean(chromeBinary());
let fixture;
let browser;
let conn;
let tabId;

before(async () => {
  if (!haveBrowser) return;
  fixture = await startFixtureServer();
  browser = await startHeadlessBrowser(TEST_PORT);
  conn = await connect(TEST_PORT);
  const tab = await ops.newTab(conn, fixture.url);
  tabId = tab.targetId;
  await ops.waitForReady(conn, tabId, { waitUntil: 'load' });
});

after(async () => {
  try {
    conn?.close();
  } catch {}
  browser?.close();
  await fixture?.close();
});

const t = (name, fn) => test(name, { skip: haveBrowser ? false : 'no Chromium-family browser installed' }, fn);

t('tabs lists the fixture tab', async () => {
  const tabs = await ops.tabs(conn);
  assert.ok(tabs.some(x => x.targetId === tabId), 'fixture tab should be listed');
});

t('anonymous tabs use an isolated context that is disposed when closed', async () => {
  const tab = await ops.newTab(conn, fixture.url, { anonymous: true });
  assert.equal(tab.anonymous, true);
  assert.ok(tab.browserContextId, 'anonymous tab should report its isolated context');
  const info = await conn.browser('Target.getTargetInfo', { targetId: tab.targetId });
  assert.equal(info.targetInfo.browserContextId, tab.browserContextId);
  const listed = await ops.tabs(conn);
  assert.equal(listed.find(row => row.targetId === tab.targetId)?.anonymous, true);

  const closed = await ops.closeTab(conn, tab.targetId);
  assert.equal(closed.anonymous, true);
  const contexts = await conn.browser('Target.getBrowserContexts');
  assert.equal(contexts.browserContextIds.includes(tab.browserContextId), false);
});

t('read returns refs, names, test ids and page text', async () => {
  const snap = await ops.readPage(conn, tabId);
  assert.equal(snap.title, 'cdp fixture');
  const go = snap.elements.find(e => e.testid === 'go-button');
  assert.ok(go, 'button with data-testid should be captured');
  assert.equal(go.role, 'button');
  assert.equal(go.name, 'Run it');
  const disabled = snap.elements.find(e => e.name === 'Cannot press');
  assert.equal(disabled.disabled, true);
  const input = snap.elements.find(e => e.tag === 'input' && e.role === 'textbox');
  assert.equal(input.name, 'Your name', 'label[for] should provide the accessible name');
  assert.match(snap.text, /Hello from the fixture/);
});

t('click by ref runs the page handler', async () => {
  const snap = await ops.readPage(conn, tabId);
  const go = snap.elements.find(e => e.testid === 'go-button');
  await ops.click(conn, tabId, { ref: go.ref, token: snap.token });
  await ops.waitFor(conn, tabId, { selector: '#late', timeoutMs: 3000 });
  const visible = await ops.evaluate(conn, tabId, "getComputedStyle(document.getElementById('late')).display");
  assert.equal(visible, 'block');
});

t('wait --gone resolves when the spinner is removed', async () => {
  const res = await ops.waitFor(conn, tabId, { gone: '#spinner', timeoutMs: 3000 });
  assert.equal(res.matched, '#spinner');
});

t('fill fires input events frameworks listen for', async () => {
  await ops.fill(conn, tabId, { selector: '#name', value: 'Ada Lovelace' });
  assert.equal(await ops.evaluate(conn, tabId, 'window.__lastInput'), 'Ada Lovelace');
  assert.equal(await ops.evaluate(conn, tabId, "document.getElementById('name').value"), 'Ada Lovelace');
});

t('read ignores CDP annotation controls and sees controls in open shadow DOM', async () => {
  await ops.evaluate(conn, tabId, `
    document.body.insertAdjacentHTML('beforeend', '<div data-cdp="annotation"><textarea id="cdp-note" aria-label="CDP note"></textarea><button id="cdp-save">Save annotation</button></div><div id="shadow-host"></div>');
    var root = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
    root.innerHTML = '<button id="real-send" aria-label="Send message">Send</button>';
    root.querySelector('button').addEventListener('click', function () { document.body.dataset.sent = 'yes'; });
  `);
  const snap = await ops.readPage(conn, tabId);
  assert.equal(snap.elements.some(e => e.name === 'CDP note' || e.name === 'Save annotation'), false, 'internal annotation controls must never get refs');
  const send = snap.elements.find(e => e.name === 'Send message');
  assert.ok(send, 'controls in open shadow DOM should get refs');
  await ops.click(conn, tabId, { ref: send.ref, token: snap.token });
  assert.equal(await ops.evaluate(conn, tabId, 'document.body.dataset.sent'), 'yes');
  await assert.rejects(() => ops.fill(conn, tabId, { selector: '#cdp-note', value: 'do not touch' }), /annotation UI/);
});

t('key sends a real Enter to the focused element', async () => {
  await ops.click(conn, tabId, { selector: '#name' });
  await ops.key(conn, tabId, 'Enter');
  assert.equal(await ops.evaluate(conn, tabId, 'window.__enterPressed'), true);
});

t('select picks an option by label and fires change', async () => {
  const res = await ops.selectOption(conn, tabId, { selector: '#pick', label: 'Beta' });
  assert.equal(res.value, 'b');
  assert.equal(await ops.evaluate(conn, tabId, 'window.__lastSelect'), 'b');
});

t('select reports the available options when the label is wrong', async () => {
  await assert.rejects(
    () => ops.selectOption(conn, tabId, { selector: '#pick', label: 'Gamma' }),
    /Alpha \| Beta/,
  );
});

t('refs keep naming what their read saw, and stale refs are refused rather than clicking the wrong element', async () => {
  const snap = await ops.readPage(conn, tabId);
  await ops.readPage(conn, tabId); // a newer read (do, --intent) does not change what snap's refs mean
  const r = await ops.click(conn, tabId, { ref: 'ref_1', token: snap.token });
  assert.ok(r.clicked);
  for (let i = 0; i < 8; i++) await ops.readPage(conn, tabId, { maxText: 0 }); // the page keeps the last 8 snapshots
  await assert.rejects(() => ops.click(conn, tabId, { ref: 'ref_1', token: snap.token }), /older snapshot/);
});

t('navigate waits for readiness instead of sleeping', async () => {
  const res = await ops.navigate(conn, tabId, `${fixture.url}slow`, { waitUntil: 'load' });
  assert.match(res.url, /slow/);
  assert.equal(await ops.evaluate(conn, tabId, "document.getElementById('slow').textContent"), 'slow page');
  await ops.navigate(conn, tabId, fixture.url, { waitUntil: 'networkidle' });
});

async function ownedScreenshot(options) {
  // Windows hosted runners need an active rendering target for reliable capture.
  if (process.platform === 'win32') {
    await conn.browser('Target.activateTarget', {targetId: tabId});
    await conn.send(tabId, 'Page.bringToFront');
  }
  return ops.screenshot(conn, tabId, options);
}

t('screenshot writes a real png, and element scope is smaller than the page', async () => {
  const page = await ownedScreenshot({ path: path.join(os.tmpdir(), 'cdp-test-page.png') });
  const header = fs.readFileSync(page.path).subarray(0, 8);
  assert.deepEqual([...header], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG magic bytes');
  const el = await ownedScreenshot({ selector: '#intro', path: path.join(os.tmpdir(), 'cdp-test-el.png') });
  assert.ok(el.bytes < page.bytes, 'element shot should be smaller than the viewport shot');
});

t('full-page screenshot captures below the fold', async () => {
  const viewport = await ownedScreenshot({ path: path.join(os.tmpdir(), 'cdp-test-vp.png') });
  const full = await ownedScreenshot({ fullPage: true, path: path.join(os.tmpdir(), 'cdp-test-full.png') });
  assert.ok(full.bytes > viewport.bytes, 'full page should capture more than the viewport');
});

// Decode a capture in the page and read one pixel (image px), so tests need no PNG library.
async function pixelOf(shot, x, y) {
  return ops.evaluate(conn, tabId, `(async()=>{ const im = new Image(); im.src = 'data:image/png;base64,${shot.base64}';
    await im.decode(); const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
    const g = c.getContext('2d'); g.drawImage(im, 0, 0); const d = g.getImageData(${x}, ${y}, 1, 1).data;
    return { w: im.naturalWidth, h: im.naturalHeight, rgb: [d[0], d[1], d[2]] }; })()`);
}

t('shot --viewport/--scale captures at that size and restores the tab afterwards', async () => {
  await ops.navigate(conn, tabId, fixture.url, { waitUntil: 'load' });
  const before = await ops.evaluate(conn, tabId, '({w: innerWidth, d: devicePixelRatio})');
  const shot = await ownedScreenshot({ viewport: { width: 640, height: 400 }, scale: 2, path: path.join(os.tmpdir(), 'cdp-test-scale.png') });
  const px = await pixelOf(shot, 0, 0);
  assert.deepEqual([px.w, px.h], [1280, 800]);
  assert.deepEqual(await ops.evaluate(conn, tabId, '({w: innerWidth, d: devicePixelRatio})'), before);
});

t('shot crops a centred position:fixed modal on a scroll-locked page, and --mask blurs only during the capture', async () => {
  await ops.navigate(conn, tabId, fixture.url, { waitUntil: 'load' });
  await ops.evaluate(conn, tabId, `(() => { document.body.style.minHeight = '4000px'; scrollTo(0, 1500); document.body.style.overflow = 'hidden';
    const m = document.createElement('div'); m.id = 'fixed-modal';
    m.style.cssText = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:200px;height:120px;background:rgb(255,0,0);z-index:99';  // centred like a real modal
    const s = document.createElement('span'); s.id = 'secret'; s.textContent = 'Budi Santoso';
    s.style.cssText = 'display:block;width:200px;height:60px;background:rgb(0,0,255)'; m.appendChild(s);
    document.body.appendChild(m); })()`);
  const plain = await ownedScreenshot({ selector: '#fixed-modal', path: path.join(os.tmpdir(), 'cdp-test-modal.png') });
  const red = await pixelOf(plain, 100, 100);
  assert.deepEqual([red.w, red.h], [200, 120]);
  assert.deepEqual(red.rgb, [255, 0, 0], 'the crop shows the fixed modal, not the page under it');
  const masked = await ownedScreenshot({ selector: '#fixed-modal', mask: ['#secret'], maskBlur: 20, path: path.join(os.tmpdir(), 'cdp-test-masked.png') });
  assert.deepEqual(masked.masked, { '#secret': 1 });
  const edge = await pixelOf(masked, 100, 58);   // the blue span's bottom edge bleeds into red when blurred
  assert.notDeepEqual(edge.rgb, [0, 0, 255]);
  assert.equal(await ops.evaluate(conn, tabId, "document.querySelectorAll('[data-browserctrl-mask], #browserctrl-shot-mask-style').length"), 0);
  await assert.rejects(ownedScreenshot({ selector: '#fixed-modal', mask: ['#nope'], requireMask: true, path: path.join(os.tmpdir(), 'cdp-test-never.png') }), /matched nothing/);
  await ops.evaluate(conn, tabId, "document.getElementById('fixed-modal').remove(); document.body.style.minHeight = ''; document.body.style.overflow = ''; scrollTo(0, 0)");
});

t('diagnostics buffer console output and failed requests', async () => {
  await ops.navigate(conn, tabId, fixture.url, { waitUntil: 'load' });
  const snap = await ops.readPage(conn, tabId);
  await ops.click(conn, tabId, { ref: snap.elements.find(e => e.testid === 'go-button').ref, token: snap.token });
  await ops.waitFor(conn, tabId, { selector: '#late', timeoutMs: 3000 });
  const diag = await ops.diagnostics(conn, tabId, { limit: 100 });
  assert.ok(diag.console.some(c => /go clicked/.test(c.text)), 'console.log should be buffered');

  await ops.evaluate(conn, tabId, `fetch('${fixture.url}404').catch(() => {})`);
  await new Promise(r => setTimeout(r, 500));
  const failed = await ops.failedRequests(conn, tabId);
  assert.ok(failed.some(r => /404/.test(r.url) && r.status === 404), 'a 404 should show up in failed requests');
});

t('scroll moves the viewport', async () => {
  const before2 = await ops.evaluate(conn, tabId, 'window.scrollY');
  await ops.scroll(conn, tabId, { deltaY: 600 });
  // Chrome scrolls after it acknowledges the wheel event, a frame or more later.
  let after2 = before2;
  for (const end = Date.now() + scaled(5000); after2 <= before2 && Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
    after2 = await ops.evaluate(conn, tabId, 'window.scrollY');
  }
  assert.ok(after2 > before2, `scrollY should increase (${before2} -> ${after2})`);
});

t('resolveTab matches on url substring, not just id', async () => {
  const tab = await ops.resolveTab(conn, '127.0.0.1');
  assert.equal(tab.targetId, tabId);
});

t('a missing element gives an actionable error, not a silent no-op', async () => {
  await assert.rejects(() => ops.click(conn, tabId, { selector: '#nope' }), /No element matches #nope/);
});
