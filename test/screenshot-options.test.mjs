import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {screenshot, parseViewport, parseScale, parseMasks, parseMaskBlur} from '../lib/ops.mjs';

test('shot option parsers accept the documented forms and reject the rest', () => {
  assert.deepEqual(parseViewport('1440x900'), {width: 1440, height: 900});
  assert.deepEqual(parseViewport('390 × 844'), {width: 390, height: 844});
  assert.equal(parseViewport(undefined), null);
  assert.throws(() => parseViewport('1440'), /WIDTHxHEIGHT/);
  assert.throws(() => parseViewport('50x50'), /out of range/);
  assert.equal(parseScale('2'), 2);
  assert.equal(parseScale(undefined), null);
  assert.throws(() => parseScale('9'), /between 0.5 and 4/);
  assert.deepEqual(parseMasks('.name; img.avatar, .photo ;'), ['.name', 'img.avatar, .photo']);
  assert.deepEqual(parseMasks(['.a', '.b;.c']), ['.a', '.b', '.c']);
  assert.deepEqual(parseMasks(undefined), []);
  assert.equal(parseMaskBlur(undefined), 12);
  assert.equal(parseMaskBlur('20'), 20);
  for (const bad of ['-5', '0.1', '0', 'abc', '500']) assert.throws(() => parseMaskBlur(bad), /between 4 and 100/, bad);
});

test('a blur radius that would leave the mask readable refuses before touching the tab', async () => {
  const {conn, calls} = fakeConn();
  await assert.rejects(screenshot(conn, 'T'.repeat(16), {mask: ['.name'], maskBlur: -5}), /between 4 and 100/);
  assert.deepEqual(calls, []);
});

function fakeConn({counts = {'.name': 2}, captureFails = false} = {}) {
  const calls = [];
  const conn = {async send(target, method, params) {
    calls.push({method, params});
    if (method === 'Page.captureScreenshot') {
      if (captureFails) throw new Error('capture failed');
      return {data: Buffer.from('owned test image').toString('base64')};
    }
    if (method === 'Runtime.evaluate') {
      const e = params.expression;
      if (e.includes('data-browserctrl-mask') && e.includes('counts')) return {result: {value: counts}};
      return {result: {value: e.includes('getBoundingClientRect') ? {x: 10, y: 20, width: 100, height: 50} : 1}};
    }
    return {};
  }};
  return {conn, calls};
}

for (const fails of [false, true]) test(`viewport, scale and masks are applied before and removed after a capture that ${fails ? 'fails' : 'succeeds'}`, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-shot-opts-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {conn, calls} = fakeConn({captureFails: fails});
  const pending = screenshot(conn, 'owned-tab', {path: path.join(dir, 's.png'), viewport: {width: 1440, height: 900}, scale: 2, mask: ['.name']});
  if (fails) await assert.rejects(pending, /capture failed/);
  else assert.deepEqual((await pending).masked, {'.name': 2});
  const names = calls.map(c => c.method === 'Runtime.evaluate'
    ? (c.params.expression.includes('removeAttribute') ? 'unmask' : c.params.expression.includes('counts') ? 'mask' : 'eval') : c.method);
  const at = n => names.indexOf(n);
  assert.deepEqual(calls.find(c => c.method === 'Emulation.setDeviceMetricsOverride').params, {width: 1440, height: 900, deviceScaleFactor: 2, mobile: false});
  assert.ok(at('Emulation.setDeviceMetricsOverride') < at('mask') && at('mask') < at('Page.captureScreenshot'), names.join(','));
  assert.ok(at('unmask') > at('Page.captureScreenshot') && at('Emulation.clearDeviceMetricsOverride') > at('Page.captureScreenshot'), names.join(','));
});

test('--require-mask refuses to capture when a mask matches nothing, and still cleans up', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-shot-req-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {conn, calls} = fakeConn({counts: {'.name': 3, '.missing': 0}});
  const file = path.join(dir, 's.png');
  await assert.rejects(screenshot(conn, 'owned-tab', {path: file, mask: ['.name', '.missing'], requireMask: true}), /matched nothing for \.missing; nothing was captured/);
  assert.equal(fs.existsSync(file), false);
  assert.ok(!calls.some(c => c.method === 'Page.captureScreenshot'));
  assert.ok(calls.some(c => c.method === 'Runtime.evaluate' && c.params.expression.includes('removeAttribute')));
});

test('element crops add --pad around the element', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-shot-pad-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {conn, calls} = fakeConn();
  await screenshot(conn, 'owned-tab', {path: path.join(dir, 's.png'), selector: '.modal', pad: 16});
  const cap = calls.find(c => c.method === 'Page.captureScreenshot').params;
  assert.deepEqual(cap.clip, {x: 0, y: 4, width: 126, height: 82, scale: 1});
});

// A capture that stalls the first time, as headless Chrome on Linux does for a background tab.
function stallingConn({commandLine, firstError = 'Page.captureScreenshot timed out after 5000ms'}) {
  const calls = [];
  let captures = 0;
  const conn = {
    async browser(method) {
      calls.push({method});
      if (method === 'SystemInfo.getInfo') return {commandLine};
      return {product: 'Chrome/156.0.0.0', userAgent: 'Mozilla/5.0 Chrome/156.0.0.0'};
    },
    async send(target, method, params, timeout) {
      calls.push({method, timeout});
      if (method === 'Page.captureScreenshot' && captures++ === 0) throw new Error(firstError);
      if (method === 'Page.captureScreenshot') return {data: Buffer.from('owned test image').toString('base64')};
      if (method === 'Runtime.evaluate') return {result: {value: 1}};
      return {};
    },
  };
  return {conn, calls};
}

test('a headless capture that stalls is retried once in front with the full deadline', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-headless-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {conn, calls} = stallingConn({commandLine: '/opt/chrome --headless=new --remote-debugging-port=9333'});
  const shot = await screenshot(conn, 'T'.repeat(16), {path: path.join(dir, 'a.png')});
  assert.ok(fs.statSync(shot.path).size > 0);
  const captureCalls = calls.filter(c => c.method === 'Page.captureScreenshot' || c.method === 'Page.bringToFront');
  assert.deepEqual(captureCalls.map(c => [c.method, c.timeout]), [
    ['Page.captureScreenshot', 5000], ['Page.bringToFront', 5000], ['Page.captureScreenshot', 30000],
  ]);
});

// Given up half way, such a capture leaves the page at the size it was resized to: the mouse
// wheel then never scrolls that tab again.
test('a headless capture beyond the viewport is made once, with the tab already in front', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-beyond-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {conn, calls} = stallingConn({commandLine: 'chrome --headless=new'});
  await assert.rejects(screenshot(conn, 'T'.repeat(16), {region: {x: 0, y: 0, width: 10, height: 10}, path: path.join(dir, 'a.png')}), /timed out/);
  assert.deepEqual(calls.filter(c => c.method.startsWith('Page.')).map(c => [c.method, c.timeout]), [['Page.bringToFront', 5000], ['Page.captureScreenshot', 30000]]);
});

test('a headful capture keeps one full attempt and is never brought to front', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-headful-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {conn, calls} = stallingConn({commandLine: '/Applications/Dia.app/Contents/MacOS/Dia --remote-debugging-port=9223', firstError: 'Page.captureScreenshot timed out after 30000ms'});
  await assert.rejects(screenshot(conn, 'T'.repeat(16), {path: path.join(dir, 'a.png')}), /timed out/);
  assert.deepEqual(calls.filter(c => c.method.startsWith('Page.')).map(c => [c.method, c.timeout]), [['Page.captureScreenshot', 30000]]);
});

test('a headless capture that fails without stalling is not retried', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-fail-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const {conn, calls} = stallingConn({commandLine: 'chrome --headless=new', firstError: 'Target closed'});
  await assert.rejects(screenshot(conn, 'T'.repeat(16), {path: path.join(dir, 'a.png')}), /Target closed/);
  assert.equal(calls.filter(c => c.method === 'Page.bringToFront').length, 0);
});

// A tab that never paints (Dia, a dormant or busy tab on dash.cloudflare.com) once held
// `shot` past two minutes: every call waited its own 30 s. Now the shot has one deadline.
test('a capture that never answers fails within the shot deadline, saying what to try', async () => {
  const sent = [];
  const conn = {
    async send(target, method, params, timeoutMs) {
      sent.push({ method, timeoutMs });
      if (method === 'Page.captureScreenshot') {
        await new Promise(r => setTimeout(r, timeoutMs));
        throw new Error(`CDP Page.captureScreenshot timed out after ${timeoutMs}ms`);
      }
      if (method === 'Runtime.evaluate') return { result: { value: 1 } };
      return {};
    },
  };
  const t0 = Date.now();
  await assert.rejects(screenshot(conn, 'ABCDEF0123456789', { timeoutMs: 1500 }), e => {
    assert.equal(e.code, 'shot_timeout');
    assert.match(e.message, /no picture within 2 s.*browserctrl wake ABCDEF01/);
    return true;
  });
  assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
  assert.ok(sent.find(s => s.method === 'Page.captureScreenshot').timeoutMs <= 1500);
});
