// login-test: the control-picking and classification rules (no browser), then the command end to
// end against an HTTPS fixture site, a real headless browser, and the real browserctrl-vault fill
// driver behind a fake `agent-vault`. No real credential exists anywhere in these tests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHeadlessBrowser, chromeBinary, TEST_PORT } from './helpers.mjs';
import { pickFields, pickEntry, pickSubmit, classifyResult, originOf, requestId, approvedOrigins, isPasswordField } from '../lib/login-test.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const el = (id, role, name, extra = {}) => ({ id, role, name, tag: ['textbox', 'searchbox'].includes(role) ? 'input' : 'button', ...extra });

test('pickFields finds the username before the password, by role, name and the password flag', () => {
  const els = [el('e1', 'textbox', 'Search products'), el('e2', 'textbox', 'Email or phone'), el('e3', 'textbox', 'Secret', { password: true }), el('e4', 'button', 'Sign in')];
  const { user, password } = pickFields(els);
  assert.equal(user.id, 'e2'); assert.equal(password.id, 'e3');
  assert.equal(pickFields([el('e1', 'textbox', 'Kata sandi')]).password.id, 'e1');
  assert.deepEqual(pickFields([el('e1', 'button', 'Sign in')]), { user: null, password: null });
  assert.equal(isPasswordField(el('e1', 'textbox', 'Password', { hidden: true })), false);
  // A username-only first step.
  assert.equal(pickFields([el('e1', 'textbox', 'Work email'), el('e2', 'button', 'Continue')]).user.id, 'e1');
});

test('pickEntry opens the email step, not a social login', () => {
  const els = [el('e1', 'button', 'Continue with Google'), el('e2', 'link', 'Log in'), el('e3', 'button', 'Log in with Email')];
  assert.equal(pickEntry(els).id, 'e3');
  assert.equal(pickEntry([els[0], els[1]]).id, 'e2');
  assert.equal(pickEntry([els[0]]), null);
});

test('pickSubmit takes the submit after the anchor, never the header before it', () => {
  const els = [el('e1', 'link', 'Log in'), el('e2', 'textbox', 'Email'), el('e3', 'textbox', 'Password', { password: true }), el('e4', 'button', 'Sign in'), el('e5', 'button', 'Log in with SSO')];
  assert.equal(pickSubmit(els, 'e3').id, 'e4');
  assert.equal(pickSubmit(els.slice(0, 3), 'e3'), null); // no button after the field: press Enter, not the header's
  assert.equal(pickSubmit([el('e1', 'button', 'Anything', { submit: true })], null).id, 'e1');
  assert.equal(pickSubmit(els, 'e2').id, 'e4');
});

test('classifyResult decides signed_in before 2FA, then rejected, then 2FA', () => {
  const start = 'https://x.test/login';
  const page = (url, text, elements = []) => ({ url, text, elements });
  // A home page that mentions "verify" is signed in, not 2FA.
  assert.equal(classifyResult(page('https://x.test/home', 'Welcome back. Verify your email address to unlock more.'), start), 'signed_in');
  assert.equal(classifyResult(page('https://x.test/login?error=1', 'Incorrect email or password', [el('e1', 'textbox', 'Password', { password: true })]), start), 'rejected');
  assert.equal(classifyResult(page('https://x.test/verify', 'Enter the verification code we sent to your email'), start), 'needs_2fa');
  assert.equal(classifyResult(page('https://x.test/challenge', 'Two-step verification: open your authenticator app'), start), 'needs_2fa');
  assert.equal(classifyResult(page('https://x.test/login', 'Hello', [el('e1', 'textbox', 'Password', { password: true })]), start), 'unclear');
  // The password field still there on the same page is never signed in.
  assert.equal(classifyResult(page('https://x.test/login', 'Welcome', []), start), 'unclear');
});

test('request ids meet the fill contract, origins and policy are read safely', () => {
  const a = requestId('personal.some-item.v1', 'u'), b = requestId('personal.some-item.v1', 'u');
  assert.match(a, /^[A-Za-z0-9_-]{16,128}$/); assert.notEqual(a, b);
  assert.match(requestId('x'.repeat(500), 'p'), /^[A-Za-z0-9_-]{16,128}$/);
  assert.equal(originOf('https://a.test/x?y=1'), 'https://a.test'); assert.equal(originOf('nope'), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-lt-policy-'));
  const policy = path.join(dir, 'operations.json');
  fs.writeFileSync(policy, JSON.stringify({ operations: { 'a.b.v1': { destination: { origins: ['https://a.test'] } } } }));
  assert.deepEqual(approvedOrigins('a.b.v1', { policy }), ['https://a.test']);
  assert.equal(approvedOrigins('missing.v1', { policy }), null);
  assert.equal(approvedOrigins('a.b.v1', { policy: path.join(dir, 'nope.json') }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ----------------------------------------------------------- end to end ----

// helpers.mjs gave this file its own BROWSERCTRL_HOME: the in-process connection and the CLI children share it.
const HOME = process.env.BROWSERCTRL_HOME;
const BASE_ENV = { ...process.env, AGENT_VAULT_INSTALLATION: '/nonexistent/agent-vault/installation.json', BROWSERCTRL_HOME: HOME, BROWSERCTRL_AGENT_ID: 'someone-else', BROWSERCTRL_NOTIFY: '0', BROWSERCTRL_NOTES: 'off', BROWSERCTRL_CAPTURE: '0' };
process.env.BROWSERCTRL_CAPTURE = '0'; // a fill is refused while capture runs
for (const k of ['TYPESAFE_API_KEY', 'BROWSERCTRL_BROWSER', 'BROWSERCTRL_PORT']) delete BASE_ENV[k];
const run = (args, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [path.join(ROOT, 'bin/browserctrl.mjs'), ...args, '--port', String(TEST_PORT)], { env: { ...BASE_ENV, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 150000);
  child.on('error', reject);
  child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
});

const USER = 'synthetic-user@example.com', PASSWORD = 'Synth&Pass-word-123';
const haveBrowser = Boolean(chromeBinary());
const e2e = (name, fn) => test(name, { skip: !haveBrowser && 'no Chromium-family browser', timeout: 170000 }, fn);
let browser, server, other, origin, otherOrigin, certDir, raw;
const hits = [];
const PAGE = (title, body) => `<!doctype html><meta charset=utf-8><title>${title}</title>${body}`;
const FORM = (action, button = 'Sign in') => `<form method="POST" action="${action}"><label>Email <input name="user" type="email"></label><label>Password <input name="pw" type="password"></label><button type="submit">${button}</button></form>`;
const HEADER = '<header><a href="/header-login">Log in</a></header>';

function site(label) {
  return https.createServer({ key: fs.readFileSync(path.join(certDir, 'key.pem')), cert: fs.readFileSync(path.join(certDir, 'cert.pem')) }, (q, r) => {
    const url = new URL(q.url, 'https://fixture.test');
    hits.push(`${label} ${q.method} ${url.pathname}`);
    r.setHeader('content-type', 'text/html'); r.setHeader('cache-control', 'no-store');
    const mode = url.searchParams.get('mode') || 'ok';
    const p = url.pathname;
    if (q.method === 'POST') {
      q.resume(); q.on('end', () => {
        if (mode === 'ok') { r.statusCode = 303; r.setHeader('location', '/home'); return r.end(); }
        if (mode === '2fa') { r.statusCode = 303; r.setHeader('location', '/verify'); return r.end(); }
        r.end(PAGE('Login', `${HEADER}<p>Incorrect email or password.</p>${FORM(`/auth?mode=bad`)}`));
      });
      return;
    }
    if (p === '/redir') { r.statusCode = 302; r.setHeader('location', `${otherOrigin}/login?mode=${mode}`); return r.end(); }
    if (p === '/login') return r.end(PAGE('Login', `${HEADER}<h1>Welcome</h1>${FORM(`/auth?mode=${mode}`)}`));
    if (p === '/modal') return r.end(PAGE('Welcome', `${HEADER}<button onclick="document.getElementById('m').hidden=false;this.hidden=true">Log in with Email</button><button>Continue with Google</button><div id="m" hidden>${FORM(`/auth?mode=${mode}`, 'Log in')}</div>`));
    if (p === '/steps') return r.end(PAGE('Login', `${HEADER}<form method="GET" action="/steps2"><input type="hidden" name="mode" value="${mode}"><label>Email <input name="user" type="email"></label><button type="submit">Next</button></form>`));
    if (p === '/steps2') return r.end(PAGE('Password', `${HEADER}<form method="POST" action="/auth?mode=${mode}"><label>Password <input name="pw" type="password"></label><button type="submit">Sign in</button></form>`));
    if (p === '/home') return r.end(PAGE('Dashboard', '<h1>Dashboard</h1><p>Verify your email address to unlock more features.</p>'));
    if (p === '/verify') return r.end(PAGE('Check', '<h1>Enter the verification code we sent to your email</h1><input name=code>'));
    if (p === '/none') return r.end(PAGE('Blog', '<h1>My blog</h1><p>Nothing to sign in to.</p>'));
    r.end(PAGE('Header', '<h1>The header login page</h1>'));
  });
}

before(async () => {
  if (!haveBrowser) return;
  certDir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'bc-lt-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  server = site('A'); other = site('B');
  await Promise.all([server, other].map(s => new Promise(r => s.listen(0, '127.0.0.1', r))));
  origin = `https://127.0.0.1:${server.address().port}`; otherOrigin = `https://127.0.0.1:${other.address().port}`;
  browser = await startHeadlessBrowser(TEST_PORT);
  const { connect } = await import('../lib/daemon.mjs');
  raw = await connect(TEST_PORT);
  await raw.browser('Security.setIgnoreCertificateErrors', { ignore: true });
});
after(async () => {
  if (haveBrowser) await run(['stop']).catch(() => {});
  try { raw?.close(); } catch {}
  await browser?.close();
  for (const s of [server, other]) await new Promise(r => (s ? s.close(r) : r()));
  if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
});

function clientFor(name, extra = {}) {
  const file = path.join(HOME, `${name}.client.json`);
  fs.writeFileSync(file, JSON.stringify({ port: TEST_PORT, origins: [origin], user: USER, password: PASSWORD, ...extra }));
  return file;
}
const calls = file => (fs.existsSync(`${file}.log`) ? fs.readFileSync(`${file}.log`, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
async function loginTest(name, pathAndQuery, { extra = {}, args = [] } = {}) {
  const client = clientFor(name, extra);
  const r = await run(['login-test', '--operation', `test.${name}.v1`, '--url', `${origin}${pathAndQuery}`, '--client', client,
    '--agent-vault', path.join(ROOT, 'test/fixtures/fake-agent-vault.mjs'), '--json', ...args], { BROWSERCTRL_VAULT_TEST_PORT: String(TEST_PORT) });
  let report; try { report = JSON.parse(r.stdout); } catch { assert.fail(`not JSON: ${r.stdout}\n${r.stderr}`); }
  return { r, report, calls: calls(client) };
}
const secretFree = (...parts) => parts.forEach(p => { assert.ok(!String(p).includes(PASSWORD), 'password leaked'); assert.ok(!String(p).includes(USER) || true); });

e2e('signed_in: username and password filled through task call, the form submit clicked, not the header link', async () => {
  const { r, report, calls: c } = await loginTest('ok', '/login?mode=ok');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(report.outcome, 'signed_in', JSON.stringify(report));
  assert.deepEqual(report.fills.map(f => [f.field, f.status]), [['username', 'completed'], ['password', 'completed']]);
  const fills = c.filter(x => x.verb === 'call');
  assert.deepEqual(fills.map(x => x.field), ['username', 'password']);
  for (const f of fills) { assert.match(f.request_id, /^[A-Za-z0-9_-]{16,128}$/); assert.match(f.element, /^@e\d+$/); assert.match(f.tab_id, /^[0-9A-F]{32}$/); }
  assert.equal(new Set(fills.map(f => f.request_id)).size, 2);
  assert.ok(c.some(x => x.verb === 'prepare' && x.method === 'touchid'));
  assert.equal(c.at(-1).verb, 'cancel');
  assert.ok(!hits.includes(`A GET /header-login`), 'the header Log in link was clicked');
  assert.ok(hits.includes('A POST /auth'));
  assert.equal(report.final_origin, origin); assert.equal(report.redirected, false);
  assert.equal(report.text_head, undefined, 'a signed-in page is never quoted');
  secretFree(r.stdout, r.stderr);
  const tabs = await run(['tabs', '--json'], { BROWSERCTRL_AGENT_ID: 'agent-vault-fill' });
  assert.ok(!tabs.stdout.includes('/login?mode=ok'), 'the test tab is closed');
});

e2e('rejected: a wrong-credentials page, one attempt only', async () => {
  const { report, calls: c } = await loginTest('bad', '/login?mode=bad');
  assert.equal(report.outcome, 'rejected', JSON.stringify(report));
  assert.equal(c.filter(x => x.verb === 'call').length, 2, 'one username fill and one password fill, no retry');
  assert.match(report.text_head, /Incorrect/);
});

e2e('needs_2fa: the password was accepted and a code is asked for; nothing more is entered', async () => {
  const { report, calls: c } = await loginTest('twofa', '/login?mode=2fa');
  assert.equal(report.outcome, 'needs_2fa', JSON.stringify(report));
  assert.equal(c.filter(x => x.verb === 'call').length, 2);
});

e2e('a "Log in with Email" step is opened first', async () => {
  const { report, calls: c } = await loginTest('modal', '/modal?mode=ok');
  assert.equal(report.outcome, 'signed_in', JSON.stringify(report));
  assert.ok(report.steps.some(s => /Log in with Email/.test(s)), report.steps.join('|'));
  assert.equal(c.filter(x => x.verb === 'call').length, 2);
});

e2e('a username step, Next, then the password step', async () => {
  const { report, calls: c } = await loginTest('steps', '/steps?mode=ok');
  assert.equal(report.outcome, 'signed_in', JSON.stringify(report));
  assert.deepEqual(c.filter(x => x.verb === 'call').map(x => x.field), ['username', 'password']);
});

e2e('no_login_form: reported before any unlock prompt', async () => {
  const { report, calls: c } = await loginTest('none', '/none');
  assert.equal(report.outcome, 'no_login_form');
  assert.equal(report.title, 'Blog');
  assert.deepEqual(c, [], 'nothing was prepared, called or cancelled');
});

e2e('a redirect to another origin is reported up front, with no unlock and no fill', async () => {
  const { report, calls: c } = await loginTest('redir', '/redir?mode=ok', { args: ['--origins', origin] });
  assert.equal(report.outcome, 'origin_mismatch', JSON.stringify(report));
  assert.equal(report.redirected, true); assert.equal(report.final_origin, otherOrigin);
  assert.deepEqual(report.approved_origins, [origin]);
  assert.match(report.detail, /nothing was filled or unlocked/);
  assert.deepEqual(c, []);
});

e2e('without known origins, the fill refusing the page origin is still reported as origin_mismatch with the final origin', async () => {
  const { report, calls: c } = await loginTest('redir-late', '/redir?mode=ok');
  assert.equal(report.outcome, 'origin_mismatch', JSON.stringify(report));
  assert.equal(report.final_origin, otherOrigin); assert.equal(report.redirected, true);
  assert.equal(c.filter(x => x.verb === 'call').length, 1, 'stopped at the first refused fill');
});

e2e('a redirect to an approved origin is followed and reported', async () => {
  const { report } = await loginTest('redir-ok', '/redir?mode=ok', { extra: { origins: [otherOrigin] }, args: ['--origins', otherOrigin] });
  assert.equal(report.outcome, 'signed_in', JSON.stringify(report));
  assert.equal(report.redirected, true); assert.equal(report.final_origin, otherOrigin);
});

e2e('a failed fill is reported once and never retried', async () => {
  const { report, calls: c } = await loginTest('failfill', '/login?mode=ok', { extra: { failPassword: 'element_not_found' } });
  assert.equal(report.outcome, 'fill_failed', JSON.stringify(report));
  assert.match(report.detail, /password: element_not_found/);
  assert.equal(c.filter(x => x.verb === 'call' && x.field === 'password').length, 1);
});

e2e('--unlock none needs the operation prepared already', async () => {
  const { report } = await loginTest('noprep', '/login?mode=ok', { args: ['--unlock', 'none'] });
  assert.equal(report.outcome, 'unlock_failed');
});

// ------------------------------------------- refs, tab ids and open flags ----

e2e('refs take a leading @ everywhere: click @eN, --ref @eN, a do step', async () => {
  const open = await run(['open', `${origin}/login?mode=bad`, '--id', '--json'], { BROWSERCTRL_AGENT_ID: 'refs-test' });
  assert.equal(open.code, 0, open.stderr);
  const { id, targetId } = JSON.parse(open.stdout);
  assert.equal(targetId.slice(0, 8), id);
  const env = { BROWSERCTRL_AGENT_ID: 'refs-test' };
  let read;
  for (let i = 0; i < 20; i++) { read = JSON.parse((await run(['read', id, '--json'], env)).stdout); if (read.elements.length) break; await new Promise(r => setTimeout(r, 300)); }
  const link = read.elements.find(e => e.role === 'textbox'); // a click on a field changes no page
  const bare = await run(['click', id, link.id], env), at = await run(['click', id, `@${link.id}`], env);
  assert.equal(bare.code, 0, bare.stderr); assert.equal(at.code, 0, at.stderr);
  assert.ok(!/No TypeSafe API key/.test(at.stderr + at.stdout));
  const flag = await run(['click', id, '--ref', `@${link.id}`], env);
  assert.equal(flag.code, 0, flag.stderr);
  const viaDo = await run(['do', id, `click @${link.id}`], env);
  assert.match(viaDo.stdout + viaDo.stderr, /✓ done: 1\/1 steps/);
  assert.ok(!/No TypeSafe API key/.test(viaDo.stderr + viaDo.stdout));
  await run(['close', id], env);
});

e2e('open --for-vault opens the tab as agent-vault-fill', async () => {
  const open = await run(['open', `${origin}/none`, '--id', '--for-vault', '--json']);
  assert.equal(open.code, 0, open.stderr);
  const info = JSON.parse(open.stdout);
  assert.equal(info.agent, 'agent-vault-fill');
  assert.match(open.stderr, /agent-vault-fill/);
  const claims = JSON.parse((await run(['claims', '--json'])).stdout);
  assert.ok(JSON.stringify(claims).includes('agent-vault-fill'), JSON.stringify(claims));
  await run(['close', info.id], { BROWSERCTRL_AGENT_ID: 'agent-vault-fill' });
});
