// Bounded output never cuts silently: eval, text, read, table, items and html over their limit
// save the whole output to a private file, print only a short marked preview and the path,
// repeat the notice on stderr, and exit 7 (valid JSON with truncated/length/path under --json).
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'browserctrl-bounded-'));
const SPILL = path.join(TMP, 'spill');
const BASE_ENV = {
  ...process.env, BROWSERCTRL_AGENT_ID: 'test-bounded', BROWSERCTRL_NOTES: 'off', BROWSERCTRL_NOTIFY: '0', BROWSERCTRL_USAGE_LOG: '0',
  BROWSERCTRL_JEV_ENV: path.join(TMP, 'no-such-jev.env'), BROWSERCTRL_SPILL_DIR: SPILL, BROWSERCTRL_TRACES: path.join(TMP, 'traces'),
};
delete BASE_ENV.TYPESAFE_API_KEY; delete BASE_ENV.BROWSERCTRL_BROWSER; delete BASE_ENV.BROWSERCTRL_PORT; delete BASE_ENV.BROWSERCTRL_REDACT;

function spawnCli(args) {
  const child = spawn(process.execPath, [path.join(ROOT, 'bin/browserctrl.mjs'), ...args, '--port', String(TEST_PORT)], { env: BASE_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  return { child, done: new Promise((resolve, reject) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  }) };
}
const run = args => spawnCli(args).done;

// Pipe the CLI's stdout into a Node consumer and return both results.
function pipeTo(args, consumer) {
  const { child, done } = spawnCli(args);
  const sink = spawn(process.execPath, ['-e', consumer], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.pipe(sink.stdin);
  let out = '', err = '';
  sink.stdout.on('data', d => { out += d; });
  sink.stderr.on('data', d => { err += d; });
  const sinkDone = new Promise(resolve => sink.on('close', code => resolve({ code, out, err })));
  return Promise.all([done, sinkDone]).then(([cli, consumer2]) => ({ cli, consumer: consumer2 }));
}

const spillOf = stdout => (stdout.match(/saved to (.+?) \(mode 0600\)/) || [])[1];
const NAME = /^(eval|text|read|table|items|html)-[a-z0-9]+-[0-9a-f]{8}\.txt$/;

const haveBrowser = Boolean(chromeBinary());
let server, browser, BASE;
const PAGES = {};
before(async () => {
  if (!haveBrowser) return;
  const long = 'alpha beta gamma delta epsilon '.repeat(900); // > 29,000 chars
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i} lorem ipsum dolor sit amet`).join('\n');
  const rows = Array.from({ length: 30 }, (_, i) => `<tr><td>Name ${i}</td><td>Value ${i} ${'detail '.repeat(4)}</td></tr>`).join('');
  const items = Array.from({ length: 40 }, (_, i) => `<li class="card"><a href="/p/${i}">Item ${i} description text here</a></li>`).join('');
  PAGES['/long'] = `<!doctype html><title>Long page</title><h1>Long page</h1><button>Done</button><p>${long}</p>`;
  PAGES['/lines'] = `<!doctype html><title>Lines</title><h1>Lines</h1><pre>${lines}</pre>`;
  PAGES['/table'] = `<!doctype html><title>Table</title><h1>Table</h1><table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody>${rows}</tbody></table>`;
  PAGES['/items'] = `<!doctype html><title>List</title><h1>List</h1><main><h2>Search results</h2><ul>${items}</ul></main>`;
  server = http.createServer((req, res) => {
    const page = PAGES[new URL(req.url, 'http://x').pathname];
    res.writeHead(page ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page || 'not found');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  const recipes = process.env.BROWSERCTRL_RECIPES || path.join(TMP, 'recipes');
  fs.mkdirSync(path.join(recipes, '127.0.0.1'), { recursive: true });
  fs.writeFileSync(path.join(recipes, '127.0.0.1', 'big.json'), JSON.stringify({ description: 'big list for tests', kind: 'read', origin: BASE, warm_path: '/', params: {},
    js: "async () => ({ items: Array.from({ length: 120 }, (_, i) => ({ id: i, title: 'Item ' + i + ' ' + 'x'.repeat(40) })), next: null })" }));
  fs.writeFileSync(path.join(recipes, '127.0.0.1', 'paged.json'), JSON.stringify({ description: 'capped pagination for tests', kind: 'read', origin: BASE, warm_path: '/', params: {},
    paginate: { start: 0, max_pages: 2 },
    js: "async (cursor) => ({ items: [{ id: cursor, title: 'page ' + cursor }], next: cursor + 1 })" }));
  browser = await startHeadlessBrowser(TEST_PORT);
});
after(async () => {
  await browser?.close?.().catch?.(() => {});
  await new Promise(r => server?.close(r));
  fs.rmSync(TMP, { recursive: true, force: true });
});

async function open(page) {
  const r = await run(['open', BASE + page]);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout).id;
}
const t = (name, fn) => test(name, { skip: !haveBrowser && 'no Chromium-family browser' }, fn);

function assertSpill(pathname, { min = 1 } = {}) {
  assert.ok(pathname, 'a spill path is printed');
  assert.ok(NAME.test(path.basename(pathname)), pathname);
  const st = fs.statSync(pathname);
  assert.ok(st.size >= min, `${pathname} is ${st.size} bytes`);
  if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);
}

t('long JSON piped from eval is never passed off as the whole value: exit 7, preview + path, valid --json metadata, full spill file', async () => {
  const tab = await open('/long');
  const expr = 'JSON.stringify(Array(4000).fill(1234))';
  const full = JSON.stringify(Array(4000).fill(1234));
  assert.equal(full.length, 20001);

  const r = await run(['eval', tab, expr]);
  assert.equal(r.code, 7, r.stderr);
  assert.ok(r.stdout.startsWith('[1234,1234,1234'));
  assert.ok(r.stdout.length < 1500, `stdout is a short preview (${r.stdout.length} bytes)`);
  const pathname = spillOf(r.stdout);
  assertSpill(pathname, { min: full.length });
  assert.equal(fs.readFileSync(pathname, 'utf8'), full);
  assert.match(r.stdout, /\[truncated: preview 1000 of 20001 characters/);
  assert.match(r.stderr, /eval: output is 20001 characters, over the 8000-character limit.*exit 7.*Pass --max-text 0/);
  assert.throws(() => JSON.parse(r.stdout), 'the preview is not valid JSON as a whole value');

  // Piped into a JSON consumer: the consumer fails loudly instead of parsing a partial array.
  const piped = await pipeTo(['eval', tab, expr], 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);console.log(v.length)})');
  assert.equal(piped.cli.code, 7);
  assert.notEqual(piped.consumer.code, 0);
  assert.match(piped.consumer.err, /JSON/);

  // --json stays valid JSON with truncated, length, path and preview.
  const j = await run(['eval', tab, expr, '--json']);
  assert.equal(j.code, 7, j.stderr);
  const meta = JSON.parse(j.stdout);
  assert.equal(meta.truncated, true);
  assert.equal(meta.length, 20001);
  assert.equal(meta.preview, full.slice(0, 1000));
  assertSpill(meta.path, { min: full.length });
  assert.deepEqual(JSON.parse(fs.readFileSync(meta.path, 'utf8')), Array(4000).fill(1234));
  assert.match(j.stderr, /exit 7/);

  // --max-text 0 prints everything, exit 0.
  const all = await run(['eval', tab, expr, '--max-text', '0']);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(all.stdout.trim(), full);
  assert.equal(JSON.parse(all.stdout).length, 4000);
  assert.doesNotMatch(all.stderr, /exit 7/);
});

t('long text (plain, piped and --json) is truthful; --max-text 0 prints it all', async () => {
  const tab = await open('/long');
  const r = await run(['text', tab]);
  assert.equal(r.code, 7, r.stderr);
  const pathname = spillOf(r.stdout);
  assertSpill(pathname, { min: 13000 });
  const full = fs.readFileSync(pathname, 'utf8');
  assert.ok(full.startsWith('Long page'));
  assert.ok(full.length > 13000);
  assert.match(r.stdout, /\[truncated: preview 1000 of \d+ characters/);
  assert.match(r.stderr, /text: output is \d+ characters, over the 8000-character limit.*exit 7/);

  // Piped into wc-like consumer: it sees the short preview, the CLI exits 7, the full text is on disk.
  const piped = await pipeTo(['text', tab], 'let n=0;process.stdin.on("data",d=>n+=d.length).on("end",()=>console.log(n))');
  assert.equal(piped.cli.code, 7);
  const seen = Number(piped.consumer.out.trim());
  assert.ok(seen > 1000 && seen < 1500, `consumer saw ${seen} bytes`);
  assert.ok(full.length > seen * 5);

  const j = await run(['text', tab, '--json']);
  assert.equal(j.code, 7, j.stderr);
  const meta = JSON.parse(j.stdout);
  assert.equal(meta.truncated, true);
  assert.equal(meta.length, full.length);
  assert.equal(meta.preview, full.slice(0, 1000));
  assertSpill(meta.path, { min: full.length });
  assert.equal(fs.readFileSync(meta.path, 'utf8'), full);

  const all = await run(['text', tab, '--max-text', '0']);
  assert.equal(all.code, 0, all.stderr);
  assert.ok(all.stdout.length > 13000);
  assert.ok(all.stdout.startsWith('Long page'));
});

t('line-shaped text (--match) prints only complete preview lines on stdout, notice on stderr, exit 7; -q still only tests the condition', async () => {
  const tab = await open('/lines');
  const r = await run(['text', tab, '--match', '^line ']);
  assert.equal(r.code, 7, r.stderr);
  assert.ok(r.stdout.length > 0 && r.stdout.length <= 1000, `${r.stdout.length} bytes`);
  assert.ok(r.stdout.endsWith('\n'));
  assert.ok(r.stdout.trimEnd().split('\n').every(l => /^line \d+ /.test(l)), 'stdout holds only complete matched lines');
  assert.doesNotMatch(r.stdout, /truncated/);
  const pathname = (r.stderr.match(/Full output: (.+?) \(mode 0600/) || [])[1];
  assertSpill(pathname);
  assert.ok(fs.readFileSync(pathname, 'utf8').split('\n').filter(l => /^line \d+/.test(l)).length === 400);
  assert.match(r.stderr, /over the 8000-character limit.*exit 7/);
  const quiet = await run(['text', tab, '--match', '^line ', '-q']);
  assert.equal(quiet.code, 0, 'a quiet condition test is not a printed cut');
  assert.equal(quiet.stdout, '');
  const none = await run(['text', tab, '--match', 'never-matches-xyz', '-q']);
  assert.equal(none.code, 1);
});

t('read over its text limit spills the full snapshot: plain preview, valid --json with refs, --max-text 0 prints all', async () => {
  const tab = await open('/long');
  const r = await run(['read', tab]);
  assert.equal(r.code, 7, r.stderr);
  const pathname = spillOf(r.stdout);
  assertSpill(pathname, { min: 13000 });
  const full = fs.readFileSync(pathname, 'utf8');
  assert.match(full, /--- text ---/);
  assert.ok(full.length > 13000);
  assert.match(r.stdout, /\[truncated: preview 1000 of \d+ characters/);
  assert.match(r.stderr, /read: output is \d+ characters, over the 8000-character page text limit.*exit 7/);

  const j = await run(['read', tab, '--json']);
  assert.equal(j.code, 7, j.stderr);
  const meta = JSON.parse(j.stdout);
  assert.equal(meta.truncated, true);
  assert.ok(meta.length > 13000);
  assert.ok(Array.isArray(meta.elements) && meta.elements.length >= 1, 'refs stay usable');
  assert.equal(meta.text, undefined, 'no partial text under the full field');
  assertSpill(meta.path, { min: meta.length });
  const saved = JSON.parse(fs.readFileSync(meta.path, 'utf8'));
  assert.ok(saved.text.length > 25000, 'the whole text is saved, past the old 20,000 cap');
  assert.equal(JSON.stringify(saved, null, 2).length, meta.length);

  const all = await run(['read', tab, '--max-text', '0']);
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stdout, /--- text ---/);
  assert.ok(all.stdout.length > 13000);
});

t('table over --max spills every row; --json stays valid JSON; --max 0 prints all rows', async () => {
  const tab = await open('/table');
  const r = await run(['table', tab, '--max', '5']);
  assert.equal(r.code, 7, r.stderr);
  const pathname = spillOf(r.stdout);
  assertSpill(pathname);
  const full = fs.readFileSync(pathname, 'utf8').trimEnd().split('\n');
  assert.equal(full.length, 31, 'header + 30 rows saved');
  assert.ok(full.at(-1).includes('Name 29'));
  assert.match(r.stdout, /\[truncated: preview 1000 of \d+ characters/);
  assert.match(r.stderr, /table: output is \d+ characters, over 5 rows \(--max\).*exit 7/);

  const j = await run(['table', tab, '--max', '5', '--json']);
  assert.equal(j.code, 7, j.stderr);
  const meta = JSON.parse(j.stdout);
  assert.equal(meta.truncated, true);
  assert.equal(meta.total, 30);
  assert.deepEqual(meta.columns, ['Name', 'Value']);
  assertSpill(meta.path);
  assert.equal(JSON.parse(fs.readFileSync(meta.path, 'utf8')).rows.length, 30);

  const all = await run(['table', tab, '--max', '0']);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(all.stdout.trimEnd().split('\n').length, 31);
});

t('items over the default item limit spills the whole list; --all prints every item; --json stays valid JSON', async () => {
  const tab = await open('/items');
  const r = await run(['items', tab]);
  assert.equal(r.code, 7, r.stderr);
  const pathname = spillOf(r.stdout);
  assertSpill(pathname);
  const full = fs.readFileSync(pathname, 'utf8');
  assert.ok(full.includes('Item 39'));
  assert.match(r.stdout, /\[truncated: preview 1000 of \d+ characters/);
  assert.match(r.stderr, /items: output is \d+ characters, over .*exit 7/);

  const j = await run(['items', tab, '--json']);
  assert.equal(j.code, 7, j.stderr);
  const meta = JSON.parse(j.stdout);
  assert.equal(meta.truncated, true);
  assert.ok(meta.length > 0 && meta.path && meta.preview);
  const saved = JSON.parse(fs.readFileSync(meta.path, 'utf8'));
  assert.equal(saved.groups[0].items.length, 40);

  const all = await run(['items', tab, '--all']);
  assert.equal(all.code, 0, all.stderr);
  assert.ok(all.stdout.includes('Item 39'));
  assert.ok(all.stdout.includes('Item 0'));
});

t('html over its limit spills the document; --json stays valid JSON; --max-text 0 prints all', async () => {
  const tab = await open('/long');
  const r = await run(['html', tab]);
  assert.equal(r.code, 7, r.stderr);
  const pathname = spillOf(r.stdout);
  assertSpill(pathname, { min: 13000 });
  assert.ok(fs.readFileSync(pathname, 'utf8').startsWith('<html'));
  assert.match(r.stderr, /html: output is \d+ characters, over the 8000-character limit.*exit 7/);

  const j = await run(['html', tab, '--json']);
  assert.equal(j.code, 7, j.stderr);
  const meta = JSON.parse(j.stdout);
  assert.equal(meta.truncated, true);
  assert.ok(meta.length > 13000);
  assertSpill(meta.path, { min: 13000 });

  const all = await run(['html', tab, '--max-text', '0']);
  assert.equal(all.code, 0, all.stderr);
  assert.ok(all.stdout.startsWith('<html'));
  assert.ok(all.stdout.length > 13000);
});

t('recipe output over its limit or a page cap follows the same no-silent-cut rule', async () => {
  const big = await run(['recipe', 'run', '127.0.0.1/big']);
  assert.equal(big.code, 7, big.stderr);
  const pathname = spillOf(big.stdout);
  const full = fs.readFileSync(pathname, 'utf8');
  assert.equal(JSON.parse(full).length, 120);
  assert.match(big.stdout, /\[truncated: preview 1000 of \d+ characters/);
  assert.match(big.stderr, /recipe: output is \d+ characters, over the 8000-character limit.*exit 7.*--max-text 0/);

  const j = await run(['recipe', 'run', '127.0.0.1/big', '--json']);
  assert.equal(j.code, 7, j.stderr);
  const meta = JSON.parse(j.stdout);
  assert.equal(meta.truncated, true);
  assert.equal(meta.recipe, '127.0.0.1/big');
  assert.equal(meta.count, 120);
  assert.equal(meta.length, full.length);
  assert.equal(fs.readFileSync(meta.path, 'utf8'), full);

  const all = await run(['recipe', 'run', '127.0.0.1/big', '--max-text', '0']);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(JSON.parse(all.stdout).length, 120);
  assert.match(all.stderr, /\[127\.0\.0\.1\/big\] 120 items/);

  const paged = await run(['recipe', 'run', '127.0.0.1/paged']);
  assert.equal(paged.code, 7, paged.stderr);
  assert.match(paged.stderr, /stopped at the recipe page limit \(2 calls\) after 2 fetched items; the result is incomplete.*exit 7/);
  const saved = JSON.parse(fs.readFileSync(spillOf(paged.stdout), 'utf8'));
  assert.deepEqual(saved.map(x => x.id), [0, 1]);
  const pagedJson = await run(['recipe', 'run', '127.0.0.1/paged', '--json']);
  assert.equal(pagedJson.code, 7, pagedJson.stderr);
  const pm = JSON.parse(pagedJson.stdout);
  assert.equal(pm.truncated, true);
  assert.equal(pm.calls, 2);
});
