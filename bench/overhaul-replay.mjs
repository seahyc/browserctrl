// Replay 10 real tasks recorded in browserctrl's usage log and agent transcripts (Dec 2026)
// against local fixture pages, through two versions of the CLI, and compare calls, tokens
// (output bytes / 4), wall time and success. Replayable: no network beyond localhost.
//
//   node bench/overhaul-replay.mjs [--before <bin/browserctrl.mjs>] [--after <bin/browserctrl.mjs>] [--json]
//
// Without --before only the given (or this checkout's) CLI runs. The Jev key is placed only
// in ~/.config/jev/jev.env (the jev CLI's folder), as on the ThinkPad and Mac in Dec 2026, and
// BROWSERCTRL_JEV_ENDPOINT points at a local stand-in for Jev, so no real key or network is used.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHeadlessBrowser, chromeBinary, TEST_PORT, loadFactor } from '../test/helpers.mjs';
import { fakeJev } from '../test/fake-jev.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };
const AS_JSON = args.includes('--json');
const afterBin = path.resolve(flag('--after') || path.join(ROOT, 'bin', 'browserctrl.mjs'));
const beforeBin = flag('--before') ? path.resolve(flag('--before')) : null;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-replay-'));
const PAGES = {
  '/fast': `<!doctype html><title>Admin console</title><body><main><h1>Admin console</h1>
    <p>Manage your workspace settings and billing here.</p>
    <button id="settings">Account settings</button><button id="save">Save changes</button>
    <div id="status">Unsaved</div></main>
    <script>document.getElementById('save').onclick=()=>{document.getElementById('status').textContent='Saved';};
    document.getElementById('settings').onclick=()=>{document.getElementById('status').textContent='Settings opened';};</script></body>`,
  '/slow': null, // same page plus a subresource that never finishes, so window load never fires
  '/lines': `<!doctype html><title>Lines</title><h1>Lines</h1><pre>${Array.from({ length: 400 }, (_, i) => `line ${i} lorem ipsum dolor sit amet`).join('\n')}</pre>`,
  '/bigtext': `<!doctype html><title>Weekly report</title><body><main><h1>Weekly report</h1>
    <p>${Array.from({ length: 420 }, (_, i) => `Line ${i + 1}: marketplace listing ${i + 1} has 12 applicants and 3 open positions today.`).join('</p><p>')}</p>
    <button>Export</button></main></body>`,
};
const SLOW_SUFFIX = `<img src="/hang" width="1" height="1" alt="">`;

const openSockets = new Set();
const fixture = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/hang') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.write(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    return; // never ends: keeps document.readyState at 'interactive'
  }
  const html = p === '/slow' ? PAGES['/fast'].replace('</body>', `${SLOW_SUFFIX}</body>`) : PAGES[p];
  if (!html) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});
fixture.on('connection', s => { openSockets.add(s); s.on('close', () => openSockets.delete(s)); });
await new Promise(r => fixture.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${fixture.address().port}`;

const jev = fakeJev({
  choice: (q) => {
    const intent = /for this intent: "([^"]+)"/.exec(q.instructions || '')?.[1] || '';
    const pick = re => Object.keys(q.criteria).find(k => k !== 'none' && re.test(`${q.criteria[k].name || ''} ${q.criteria[k].text || ''}`)) || 'none';
    if (/settings/i.test(intent)) return { choice: pick(/Account settings/i), p: 0.93 };
    if (/save changes/i.test(intent)) return { choice: pick(/Save changes/i), p: 0.93 };
    return 'none';
  },
  noul: (q, id) => ((id === 'expect' || id === 'prev_expect') && /Saved/.test(q.instructions || '') ? 0.95 : 0.04),
});
const jevServer = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  try {
    if (process.env.REPLAY_DEBUG) { try { const b = JSON.parse(body); console.error('[jev]', JSON.stringify(b.questions)); } catch {} }
    const r = await jev.fetchImpl(req.url, { body, headers: req.headers['typesafe-danger-zone-images'] ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {} });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(await r.json()));
  } catch (e) { res.writeHead(500); res.end(String(e.message)); }
});
await new Promise(r => jevServer.listen(0, '127.0.0.1', r));
const JEV_URL = `http://127.0.0.1:${jevServer.address().port}/v1/systemone`;

function envFor(label) {
  const home = path.join(TMP, label, 'home');
  const xdg = path.join(home, '.config');
  fs.mkdirSync(path.join(xdg, 'jev'), { recursive: true });
  // The key lives only in the jev CLI's own config file; browserctrl's config folder has none.
  fs.writeFileSync(path.join(xdg, 'jev', 'jev.env'), 'TYPESAFE_API_KEY=local-fake-key\n');
  const data = path.join(TMP, label, 'data');
  fs.mkdirSync(path.join(data, 'usage'), { recursive: true });
  fs.mkdirSync(path.join(data, 'recipes', '127.0.0.1'), { recursive: true });
  fs.writeFileSync(path.join(data, 'recipes', '127.0.0.1', 'big.json'), JSON.stringify({ description: 'bench big list', kind: 'read', origin: BASE, warm_path: '/', params: {},
    js: "async () => ({ items: Array.from({ length: 120 }, (_, i) => ({ id: i, title: 'Item ' + i + ' ' + 'x'.repeat(40) })), next: null })" }));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, BROWSERCTRL_HOME: data, BROWSERCTRL_AGENT_ID: `replay-${label}`,
    BROWSERCTRL_NOTES: 'on', BROWSERCTRL_NOTIFY: '0', BROWSERCTRL_USE_LOG: '0', BROWSERCTRL_JEV_ENDPOINT: JEV_URL,
    BROWSERCTRL_RECIPES: path.join(data, 'recipes'), BROWSERCTRL_TAPS: path.join(data, 'taps'),
    BROWSERCTRL_USAGE_DIR: path.join(data, 'usage'), BROWSERCTRL_TRACES: path.join(TMP, label, 'traces') };
  delete env.TYPESAFE_API_KEY; delete env.BROWSERCTRL_JEV_ENV; delete env.CDP_JEV_ENV; delete env.BROWSERCTRL_BROWSER; delete env.BROWSERCTRL_PORT; delete env.CDP_AGENT_ID;
  return env;
}

function runner(bin, env) {
  const calls = [];
  const run = (cliArgs, { timeout = 60000, measure = true } = {}) => new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [bin, ...cliArgs, '--port', String(TEST_PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); const ms = Date.now() - started; const r = { code, stdout, stderr, ms }; if (measure) calls.push(r); resolve(r); });
  });
  return { run, calls, env };
}

// The replayable tasks from real usage. Task call count excludes setup/cleanup tabs; bytes
// count stdout and stderr; a bounded command succeeds only when its output is complete or it
// truthfully spills (exit 7, marked preview + path, whole output in that file).
const spillPath = text => (text.match(/saved to (.+?) \(mode 0600\)/) || [])[1];
const readSpill = p => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const TASKS = [
  { id: 'open-id-slow', from: 'open <url> --id on a page whose load never fires (136 slow opens on the ThinkPad)',
    setup: null, async run(r) { const r1 = await r.run(['open', `${BASE}/slow`, '--id']); await r.run(['close', r1.stdout.trim()], { measure: false });
      return { ok: r1.code === 0 && /^[0-9A-F]{8}$/.test(r1.stdout.trim()) }; } },
  { id: 'open-read-slow', from: 'open a slow-loading page, then read it (open without --id waited for load)',
    setup: null, async run(r) { const o = await r.run(['open', `${BASE}/slow`]); let id = null; try { id = JSON.parse(o.stdout).id; } catch {}
      if (!id) return { ok: false }; const t = await r.run(['text', id, '--tail', '5']); await r.run(['close', id], { measure: false });
      return { ok: o.code === 0 && t.code === 0 && /Manage your workspace/.test(t.stdout) && Number(r.calls[0].ms) < 5000 }; } },
  { id: 'click-inexact-name', from: 'click "<inexact name>" needing Jev, key only in ~/.config/jev/jev.env (69 stopped click chains)',
    setup: 'fast', async run(r, tab) { const c = await r.run(['click', tab, 'Settings']); return { ok: c.code === 0 && /"acted": true/.test(c.stdout) }; } },
  { id: 'do-expectation', from: 'do plan with => "Saved": without the key it ran and skipped the check',
    setup: 'fast', async run(r, tab) { const c = await r.run(['do', tab, 'click "Save changes" => "Saved"']);
      const unchecked = /not checked|No TypeSafe key/.test(c.stderr + c.stdout); return { ok: c.code === 0 && !unchecked, detail: unchecked ? 'expectation unchecked' : '' }; } },
  { id: 'text-big-page', from: 'text <tab> with no --max-text on a long page (398 calls, mean 18 KB on the ThinkPad)',
    setup: 'bigtext', async run(r, tab) { const c = await r.run(['text', tab]); const p = spillPath(c.stdout);
      const whole = c.code === 0 && c.stdout.includes('Line 420') && c.stdout.length > 10000;
      const spilled = c.code === 7 && p && c.stdout.length < 1500 && readSpill(p).includes('Line 420') && /exit 7/.test(c.stderr);
      return { ok: whole || spilled, detail: whole || spilled ? '' : `code ${c.code} bytes ${c.stdout.length}` }; } },
  { id: 'find-no-match', from: 'find for text not on the page (61% of Mac finds exit 1, counted as failure)',
    setup: 'fast', async run(r, tab) { const c = await r.run(['find', tab, 'Turn on saved logins for glimmer-local']);
      const u = await r.run(['usage', '--days', '1', '--json'], { measure: false }); let cmd = null; try { cmd = JSON.parse(u.stdout).commands.find(x => x.c === 'find'); } catch {}
      return { ok: c.code === 1 && cmd && cmd.failRate === 0 && cmd.noMatchRate > 0, detail: cmd ? `fail ${Math.round(cmd.failRate * 100)}%` : 'no report' }; } },
  { id: 'help-one-command', from: '<cmd> --help printed the 20 KB manual (157 times on the ThinkPad, 42 on the Mac)',
    setup: null, async run(r) { const c = await r.run(['click', '--help']); return { ok: c.code === 0 && /browserctrl click <tab>/.test(c.stdout) }; } },
  { id: 'eval-big-result', from: 'eval dumping a large JSON result (eval mean 10.1 KB on the ThinkPad, unbounded)',
    setup: 'bigtext', async run(r, tab) { const c = await r.run(['eval', tab, 'JSON.stringify(Array.from({length: 800}, (_, i) => ({ row: i, label: "marketplace listing " + i })))']);
      let whole = false; try { whole = c.code === 0 && JSON.parse(c.stdout).length === 800; } catch {}
      const p = spillPath(c.stdout); let spilled = false; try { spilled = c.code === 7 && c.stdout.length < 1500 && JSON.parse(readSpill(p)).length === 800 && /exit 7/.test(c.stderr); } catch {}
      return { ok: whole || spilled, detail: whole || spilled ? '' : `code ${c.code} bytes ${c.stdout.length}` }; } },
  { id: 'eval-json-pipe', from: 'eval JSON piped to jq: 2.8.0 printed a cut value with exit 0 and invalid JSON',
    setup: 'fast', async run(r, tab) { const c = await r.run(['eval', tab, 'JSON.stringify(Array(4000).fill(1234))']);
      let whole = false; try { whole = c.code === 0 && JSON.parse(c.stdout).length === 4000; } catch {}
      const p = spillPath(c.stdout); let spilled = false; try { const parsed = JSON.parse(readSpill(p)); spilled = c.code === 7 && c.stdout.length < 1500 && parsed.length === 4000 && /exit 7/.test(c.stderr); } catch {}
      return { ok: whole || spilled, detail: whole || spilled ? '' : `code ${c.code} bytes ${c.stdout.length}` }; } },
  { id: 'text-lines-piped', from: 'text --match with over 8 KB of matching lines piped: cut lines + notice on stdout with exit 0 in 2.8.0',
    setup: 'lines', async run(r, tab) { const c = await r.run(['text', tab, '--match', '^line ']);
      const lines = c.stdout.trimEnd().split('\n').filter(Boolean);
      const clean = lines.length > 0 && lines.every(l => /^line \d+ /.test(l));
      const whole = c.code === 0 && clean && lines.length === 400;
      const p = (c.stderr.match(/Full output: (.+?) \(mode 0600/) || [])[1];
      const spilled = c.code === 7 && clean && c.stdout.length <= 1100 && p && readSpill(p).split('\n').filter(l => /^line \d+ /.test(l)).length === 400 && /exit 7/.test(c.stderr);
      return { ok: whole || spilled, detail: whole || spilled ? '' : `code ${c.code} lines ${lines.length} bytes ${c.stdout.length}` }; } },
  { id: 'read-big-page', from: 'read a long page with no --max-text (read mean 10-14 KB, 1,072 outputs over 5 KB)',
    setup: 'bigtext', async run(r, tab) { const c = await r.run(['read', tab]); const p = spillPath(c.stdout);
      const whole = c.code === 0 && c.stdout.includes('Line 420') && c.stdout.length > 20000;
      const spilled = c.code === 7 && p && readSpill(p).includes('Line 420') && /exit 7/.test(c.stderr);
      return { ok: whole || spilled, detail: whole || spilled ? '' : `code ${c.code} bytes ${c.stdout.length}` }; } },
  { id: 'nav-slow', from: 'nav to a page whose load never fires (33 slow navs on the ThinkPad)',
    setup: 'fast', async run(r, tab) { const c = await r.run(['nav', tab, `${BASE}/slow`]); return { ok: c.code === 0 && /\/slow/.test(c.stdout), detail: c.code === 0 ? '' : c.stderr.slice(0, 60) }; } },
  { id: 'recipe-big-json', from: 'recipe --json output over 8 KB (recipe mean 22.8 KB on the ThinkPad)',
    setup: null, async run(r) { const c = await r.run(['recipe', 'run', '127.0.0.1/big', '--json']);
      let whole = false; try { whole = c.code === 0 && JSON.parse(c.stdout).length === 120; } catch {}
      let spilled = false; try { const m = JSON.parse(c.stdout); spilled = c.code === 7 && m.truncated === true && m.count === 120 && JSON.parse(readSpill(m.path)).length === 120; } catch {}
      return { ok: whole || spilled, detail: whole || spilled ? '' : `code ${c.code} bytes ${c.stdout.length} ${c.stderr.replace(/\s+/g, ' ').slice(-160)}` }; } },
];

async function runVersion(label, bin) {
  const env = envFor(label);
  const r = runner(bin, env);
  const rows = [];
  let setupTab = null;
  let setupPage = null;
  const ensureSetup = async page => {
    if (setupTab && setupPage === page) return setupTab;
    if (setupTab) await r.run(['close', setupTab], { measure: false });
    const o = await r.run(['open', `${BASE}/${page}`, '--id'], { measure: false });
    setupTab = o.stdout.trim(); setupPage = page;
    return setupTab;
  };
  for (const task of TASKS) {
    if (task.setup) await ensureSetup(task.setup);
    r.calls.length = 0;
    const res = await task.run(r, setupTab);
    const calls = r.calls;
    const bytes = calls.reduce((n, c) => n + Buffer.byteLength(c.stdout) + Buffer.byteLength(c.stderr), 0);
    // Wall time: the open tasks include two calls where the second (close) is cleanup, so
    // only the measured open counts; other tasks sum their measured calls.
    const wall = task.id === 'open-id-slow' || task.id === 'open-read-slow' ? calls[0].ms : calls.reduce((n, c) => n + c.ms, 0);
    const why = res.ok ? '' : (res.detail || calls.map(c => `c${c.code}:${(c.stderr || c.stdout).replace(/\s+/g, ' ').slice(-120)}`).join(' | '));
    rows.push({ id: task.id, calls: calls.length, bytes, tokens: Math.round(bytes / 4), ms: wall, ok: Boolean(res.ok), detail: why });
  }
  if (setupTab) await r.run(['close', setupTab], { measure: false });
  await r.run(['stop'], { measure: false }).catch(() => {});
  return rows;
}

function table(rows) {
  const lines = ['task                 calls  tokens     ms  ok'];
  for (const r of rows) lines.push(`${r.id.padEnd(20)} ${String(r.calls).padStart(5)} ${String(r.tokens).padStart(7)} ${String(r.ms).padStart(6)}  ${r.ok ? 'yes' : 'no'}${r.detail ? ` (${r.detail})` : ''}`);
  const sum = k => rows.reduce((n, r) => n + r[k], 0);
  lines.push(`${'TOTAL'.padEnd(20)} ${String(sum('calls')).padStart(5)} ${String(sum('tokens')).padStart(7)} ${String(sum('ms')).padStart(6)}  ${rows.filter(r => r.ok).length}/${rows.length} ok`);
  return lines.join('\n');
}

if (!chromeBinary()) { console.error('No Chromium-family browser found; the replay needs headless Chrome.'); process.exit(4); }
const load = `${os.loadavg().map(x => x.toFixed(1)).join(' ')} (load factor ${loadFactor().toFixed(2)})`;
console.error(`# fixture ${BASE}; load avg 1/5/15 min: ${load}`);
const browser = await startHeadlessBrowser(TEST_PORT);
const result = { load, tasks: TASKS.map(t => ({ id: t.id, from: t.from })) };
try {
  if (beforeBin) { const before = await runVersion('before', beforeBin); result.before = before; console.log('== BEFORE ' + beforeBin + '\n' + table(before)); }
  const after = await runVersion('after', afterBin); result.after = after;
  console.log('== AFTER ' + afterBin + '\n' + table(after));
} finally {
  await browser?.close?.().catch?.(() => {});
  for (const s of openSockets) s.destroy();
  fixture.close(); jevServer.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}
if (AS_JSON) console.log(JSON.stringify(result, null, 2));
