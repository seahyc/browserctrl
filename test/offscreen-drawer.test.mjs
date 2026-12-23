// Elements clipped away off-screen by a transformed off-canvas drawer (employers.glints.sg at
// 600px, Dec 2026) must not be listed or picked by name; scroll-revealable elements (below the
// fold, inside scroll panes, horizontally scrollable tracks) stay listed and clickable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHeadlessBrowser, chromeBinary, TEST_PORT } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-offscreen-'));
const BASE_ENV = {
  ...process.env, BROWSERCTRL_AGENT_ID: 'test-offscreen', BROWSERCTRL_NOTES: 'off', BROWSERCTRL_NOTIFY: '0', BROWSERCTRL_USAGE_LOG: '0',
  BROWSERCTRL_JEV_ENV: path.join(TMP, 'no-such-jev.env'), BROWSERCTRL_TRACES: path.join(TMP, 'traces'),
};
delete BASE_ENV.TYPESAFE_API_KEY; delete BASE_ENV.BROWSERCTRL_BROWSER; delete BASE_ENV.BROWSERCTRL_PORT; delete BASE_ENV.BROWSERCTRL_REDACT;

function run(args, { timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/browserctrl.mjs'), ...args, '--port', String(TEST_PORT)], { env: BASE_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

const PAGE = `<!doctype html><title>Drawer site</title>
<style>
  body { margin: 0; font: 16px sans-serif; }
  header { height: 56px; display: flex; align-items: center; justify-content: space-between; padding: 0 16px; }
  #drawer { position: fixed; top: 56px; right: 0; width: 300px; height: calc(100vh - 56px); overflow: auto; background: #fff;
            transform: translateX(100vw); transition: transform .15s linear; }
  #drawer.open { transform: none; }
  #pane { width: 320px; height: 100px; overflow: auto; border: 1px solid #ccc; }
</style>
<header><button id="menu" onclick="document.getElementById('drawer').classList.add('open')">Open menu</button><span>Site</span></header>
<div id="drawer"><a href="/login">LOGIN</a><a href="/help">JOB SEEKER</a></div>
<main>
  <p>Content</p>
  <div id="pane"><div style="height:260px"></div><button id="deep" onclick="document.getElementById('state').textContent='deep clicked'">Deep action</button><div style="height:300px"></div></div>
  <div style="height:1800px"></div>
  <button id="below" onclick="document.getElementById('state').textContent='below clicked'">Below fold</button>
  <div id="state">initial</div>
</main>`;

const haveBrowser = Boolean(chromeBinary());
let server, browser, BASE;
before(async () => {
  if (!haveBrowser) return;
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(u.pathname === '/login' ? '<title>Login</title><h1>Login page</h1>' : PAGE);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  browser = await startHeadlessBrowser(TEST_PORT);
});
after(async () => {
  await browser?.close?.().catch?.(() => {});
  await new Promise(r => server?.close(r));
  fs.rmSync(TMP, { recursive: true, force: true });
});
const t = (name, fn) => test(name, { skip: !haveBrowser && 'no Chromium-family browser' }, fn);

t('an off-canvas transformed drawer is not listed or picked; its visible opener opens it, and scroll-revealable controls stay usable', async () => {
  const opened = await run(['open', `${BASE}/`]);
  assert.equal(opened.code, 0, opened.stderr);
  const tab = JSON.parse(opened.stdout).id;

  const rd = await run(['read', tab, '--all', '--json']);
  assert.equal(rd.code, 0, rd.stderr);
  const snap = JSON.parse(rd.stdout);
  const names = snap.elements.map(e => e.name);
  assert.ok(names.includes('Open menu'));
  assert.ok(names.includes('Below fold'), 'a control below the fold stays listed');
  assert.ok(names.includes('Deep action'), 'a control in a scroll pane stays listed');
  assert.ok(!names.includes('LOGIN') && !names.includes('JOB SEEKER'), `clipped drawer links are not listed: ${names.join(' | ')}`);
  assert.ok(!snap.elements.some(e => e.box.x >= 600 && /LOGIN|JOB SEEKER/.test(e.name || '')), 'nothing off the viewport edge is listed as a control');

  // Clicking LOGIN by name must not target the clipped drawer copy (the old failure was
  // "covered by div ... (clipping container)"); with no key it stops cleanly.
  const miss = await run(['click', tab, 'LOGIN']);
  assert.equal(miss.code, 3, miss.stdout + miss.stderr);
  assert.doesNotMatch(miss.stdout + miss.stderr, /clipping container/);
  assert.match(miss.stdout, /"acted": false/);

  // The visible opener works, and then the drawer's link is visible and clickable by name.
  const menu = await run(['click', tab, 'Open menu']);
  assert.equal(menu.code, 0, menu.stderr);
  // The drawer slides in: read when the slide is over, however slowly the page draws it.
  const slid = await run(['eval', tab, "Promise.all(document.getElementById('drawer').getAnimations().map(a => a.finished)).then(() => document.getElementById('drawer').getBoundingClientRect().right <= innerWidth)"]);
  assert.equal(slid.stdout.trim(), 'true', slid.stdout + slid.stderr);
  const after = JSON.parse((await run(['read', tab, '--all', '--json'])).stdout);
  const login = after.elements.find(e => e.name === 'Log In' || e.name === 'LOGIN');
  assert.ok(login, 'after opening the menu the link is listed');
  assert.ok(login.box.x >= 0 && login.box.x < 800, `the opened link is inside the viewport (x=${login.box.x})`);
  const click = await run(['click', tab, 'LOGIN']);
  assert.equal(click.code, 0, click.stdout + click.stderr);
  assert.match(click.stdout, /"acted": true/);
  assert.match(click.stdout, /\/login/);

  await run(['close', tab]);
});

t('scroll-revealable controls still click: a scroll-pane button and a below-fold button', async () => {
  const opened = await run(['open', `${BASE}/`]);
  assert.equal(opened.code, 0, opened.stderr);
  const tab = JSON.parse(opened.stdout).id;
  const deep = await run(['click', tab, 'Deep action']);
  assert.equal(deep.code, 0, deep.stdout + deep.stderr);
  assert.match(deep.stdout, /"acted": true/);
  assert.equal((await run(['eval', tab, "document.getElementById('state').textContent"])).stdout.trim(), 'deep clicked');
  const below = await run(['click', tab, 'Below fold']);
  assert.equal(below.code, 0, below.stdout + below.stderr);
  assert.match(below.stdout, /"acted": true/);
  assert.equal((await run(['eval', tab, "document.getElementById('state').textContent"])).stdout.trim(), 'below clicked');
  await run(['close', tab]);
});
