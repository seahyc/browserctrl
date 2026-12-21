// login-test: one sign-in attempt for one vault item, classified, without ever seeing a secret.
//
//   browserctrl login-test --operation OP --url URL --client FILE [--origins A,B] [--json]
//
// It opens the URL in a clean (anonymous) tab owned by agent-vault's fill identity, finds the
// username and password fields (opening a "Log in with Email" step first when the page needs
// one), fills each ONLY through `agent-vault task call` (the broker resolves the value, the
// fill driver types it; this code passes a tab id, a ref and a field name), clicks the submit
// button that follows the password field, and reports what the page did:
//
//   signed_in      the password was accepted and the page moved on
//   rejected       the site said the credentials are wrong
//   needs_2fa      the password was accepted and the site wants a second factor (never entered)
//   no_login_form  no username or password field was found (nothing was filled, nothing unlocked)
//   origin_mismatch the page's final origin is not one the operation approves (nothing filled)
//   unclear        none of the above; the page title and a short text head are reported
//
// Rules that came out of testing ~40 items: one attempt per item, never a retry (a second try
// can lock an account); stop at 2FA; decide signed_in before 2FA (a signed-in page often
// mentions "verify"); click the submit that comes AFTER the password field in page order, never
// the site header's "Log in"; click by bare eN ids. Failures after the first fill are reported,
// never retried.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_VAULT_FILL_OWNER, vaultFillOwner } from './vault-owner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_OWNER = DEFAULT_VAULT_FILL_OWNER;
export const OUTCOMES = ['signed_in', 'rejected', 'needs_2fa', 'no_login_form', 'origin_mismatch', 'unclear'];
const FAILURES = ['open_failed', 'unlock_failed', 'unlock_timeout', 'fill_failed', 'fill_indeterminate', 'submit_failed'];

// ------------------------------------------------------------ reading controls --

const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox']);
const CLICK_ROLES = new Set(['button', 'link', 'clickable', 'menuitem']);
const PASSWORD_NAME = /pass(word|code)|kata sandi|mot de passe|contrase|密码/i;
const USER_NAME = /e-?mail|phone|user|login|log in|mobile|account|identifier|member|akun|nomor|邮箱|手机|用户/i;
const SEARCH_NAME = /search|find|cari|搜索/i;
// A visible step that reveals the form: "Log in with Email", "Continue with email". Social
// buttons ("Continue with Google") never match.
const EMAIL_ENTRY = /^(log ?in|sign ?in|continue|use|login) (with|using|via)? ?(an? )?(e-?mail|email address|username)( button)?$|^(use|continue with) (e-?mail|email address)$/i;
const PLAIN_ENTRY = /^(log ?in|sign ?in|login|sign-in|log-in)$/i;
const SUBMIT_NAME = /^(sign ?in|log ?in|login|continue|next|submit|sign-in|log-in|log in to .*|sign in to .*|continue to .*|proceed|go)$/i;

const live = r => r && !r.hidden && !r.disabled;
export const isPasswordField = r => live(r) && (r.password === true || (TEXT_ROLES.has(r.role) && PASSWORD_NAME.test(r.name || '')));
const isUserField = r => live(r) && TEXT_ROLES.has(r.role) && !isPasswordField(r) && (r.tag === undefined || ['input', 'textarea'].includes(r.tag));

// The username and password controls in a read of the page (`read --all --json`'s elements).
export function pickFields(elements = []) {
  const password = elements.find(isPasswordField) || null;
  const candidates = elements.filter(isUserField);
  const named = candidates.filter(r => USER_NAME.test(r.name || '') && !SEARCH_NAME.test(r.name || ''));
  const quiet = candidates.filter(r => !SEARCH_NAME.test(r.name || ''));
  // With a password field on the page, the username is the last text field before it.
  const before = password ? (named.length ? named : quiet).filter(r => elements.indexOf(r) < elements.indexOf(password)) : [];
  const user = before.at(-1) || (named[0] || quiet[0] || null);
  return { user, password };
}

// A button that opens the sign-in form ("Log in with Email", then a bare "Log in").
export function pickEntry(elements = []) {
  const clickable = elements.filter(r => live(r) && CLICK_ROLES.has(r.role));
  const name = r => (r.name || '').trim();
  return clickable.find(r => EMAIL_ENTRY.test(name(r))) || clickable.find(r => PLAIN_ENTRY.test(name(r))) || null;
}

// The control that sends the form: the first submit-looking button AFTER `anchorId` in page
// order (the site header's "Log in" comes before the form and is never taken). null: press Enter.
export function pickSubmit(elements = [], anchorId = null) {
  const at = anchorId ? elements.findIndex(r => r.id === anchorId) : -1;
  const after = elements.filter((r, i) => i > at && live(r) && CLICK_ROLES.has(r.role) && (r.submit || SUBMIT_NAME.test((r.name || '').trim())));
  return after.find(r => r.submit) || after[0] || null;
}

// ------------------------------------------------------------- classification --

const AUTH_PATH = /(^|[/_.-])(login|log-in|signin|sign-in|sign_in|verify|verification|auth|oauth|challenge|checkpoint|two-?factor|2fa|mfa|otp|password)([/_.?-]|$)/i;
const REJECTED = /incorrect|invalid (e-?mail|password|credentials|login|username)|wrong (password|e-?mail)|not recogni[sz]ed|doesn.?t match|do(es)? not match|no account|couldn.?t find|could not find|unable to (log|sign)|try again|failed to (log|sign)|salah|tidak (ditemukan|valid)|错误|不正确/i;
const SECOND_FACTOR = /verification code|verify (it.?s you|your (identity|e-?mail|phone|account|device))|authenticat|2-?step|two-?step|two-?factor|one-?time|\botp\b|passcode|check your (e-?mail|phone|app|inbox)|we (sent|emailed|texted)|notification|new (login|sign-?in|device)|security (code|check)|captcha|robot|human|\bcode\b.*\b(sent|e-?mail|sms)\b/i;

const pathOf = url => { try { const u = new URL(url); return u.pathname + u.search; } catch { return ''; } };

// What the page did after the password and submit. `page` is a read: {url, title, text, elements};
// `startUrl` is the sign-in page's URL once it had loaded.
export function classifyResult(page, startUrl = '') {
  const flat = ' ' + String(page.text || '').replace(/\s+/g, ' ').trim();
  const stillPassword = (page.elements || []).some(isPasswordField);
  const same = (a, b) => String(a).replace(/[/#]+$/, '') === String(b).replace(/[/#]+$/, '');
  // Signed in first: no password field left, and the page left the login or verification path.
  if (!stillPassword && !AUTH_PATH.test(pathOf(page.url)) && !same(page.url, startUrl)) return 'signed_in';
  if (REJECTED.test(flat) && !SECOND_FACTOR.test(flat)) return 'rejected';
  if (SECOND_FACTOR.test(flat)) return 'needs_2fa';
  return 'unclear';
}

// ------------------------------------------------------------------- origins --

export const originOf = url => { try { return new URL(url).origin; } catch { return null; } };

// The origins an operation approves, from the installation's policy (read-only metadata, never
// a credential). null when it cannot be read: pass --origins to check them anyway.
export function approvedOrigins(operation, { installation = path.join(os.homedir(), '.agents', 'vault', 'installation.json'), policy } = {}) {
  try {
    const file = policy || JSON.parse(fs.readFileSync(installation, 'utf8')).policy;
    const origins = JSON.parse(fs.readFileSync(file, 'utf8')).operations?.[operation]?.destination?.origins;
    return Array.isArray(origins) && origins.length ? origins : null;
  } catch { return null; }
}

// A request id the fill contract accepts (16-128 of A-Za-z0-9_-): unique per call.
export function requestId(item, tag) {
  const clean = String(item).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40);
  return `lt-${clean}-${tag}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

// ------------------------------------------------------------------ the runner --

function exec(argv, { env, timeoutMs = 90000, input } = {}) {
  return new Promise(resolve => {
    const child = spawn(argv[0], argv.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', e => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: String(e.message) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(input ?? '');
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const json = text => { try { return JSON.parse(text); } catch { return null; } };

// `options`: operation, url, client (required); origins, policy, unlock ('touchid' | 'none'),
// agentVault (the command), owner, browser, port, keepTab. `deps` replaces the process runner
// in tests. Returns the report; throws only on a usage mistake.
export async function loginTest(options, deps = {}) {
  const { operation, url, client } = options;
  if (!operation || !url || !client) throw Object.assign(new Error('Usage: browserctrl login-test --operation OP --url URL --client FILE [--origins https://a,https://b] [--unlock touchid|none] [--json]'), { exitCode: 2 });
  let start; try { start = new URL(url); } catch { throw Object.assign(new Error(`--url is not a URL: ${url}`), { exitCode: 2 }); }
  if (!/^https?:$/.test(start.protocol)) throw Object.assign(new Error('--url must be http(s)'), { exitCode: 2 });
  const unlock = options.unlock || 'touchid';
  if (!['touchid', 'none'].includes(unlock)) throw Object.assign(new Error('--unlock is touchid or none'), { exitCode: 2 });
  const owner = options.owner || vaultFillOwner({ operation, policy: options.policy, installation: options.installation });
  const item = String(operation).replace(/\./g, '-');
  const origins = options.origins?.length ? options.origins : approvedOrigins(operation, { policy: options.policy });
  const env = { ...process.env, BROWSERCTRL_AGENT_ID: owner, BROWSERCTRL_NOTIFY: '0' };
  const bcBase = [process.execPath, path.join(ROOT, 'bin', 'browserctrl.mjs')];
  const where = [...(options.browser ? ['--browser', String(options.browser)] : []), ...(options.port ? ['--port', String(options.port)] : [])];
  const run = deps.exec || exec;
  const bc = (...args) => run([...bcBase, ...args, ...where], { env });
  const vault = (...args) => run([options.agentVault || 'agent-vault', ...args], { env });

  const report = { operation, url, outcome: null, final_url: null, final_origin: null, redirected: false, approved_origins: origins || null, fills: [], steps: [] };
  const step = s => report.steps.push(s);
  let tab = null, target = null, unlocked = false;

  const read = async () => {
    const r = await bc('read', tab, '--json', '--all', '--max-text', '3000');
    const page = json(r.stdout);
    return page ? { url: page.url || '', title: page.title || '', text: page.text || '', elements: page.elements || [] } : { url: '', title: '', text: '', elements: [] };
  };
  // Wait for a page to have settled: its address stable and some control or text on it.
  const loaded = async (timeoutMs = 20000) => {
    const end = Date.now() + timeoutMs;
    let last = null, stable = 0, page;
    while (Date.now() < end) {
      page = await read();
      if (page.url && page.url === last && (page.elements.length || page.text.trim())) { if (++stable >= 1) return page; } else stable = 0;
      last = page.url;
      await sleep(700);
    }
    return page || { url: '', title: '', text: '', elements: [] };
  };
  const fill = async (field, ref, tag) => {
    const reply = await vault('task', 'call', '--client', client, operation, '--request-id', requestId(item, tag),
      '--input-json', JSON.stringify({ field, element: `@${ref}`, tab_id: target }));
    const r = json(reply.stdout) || { status: 'error', code: String(reply.stdout + reply.stderr).replace(/[^A-Za-z0-9_ .:-]/g, '').slice(0, 80) };
    report.fills.push({ field, status: r.status, ...(r.code ? { code: r.code } : {}) });
    return r;
  };
  const finish = (outcome, extra = {}) => { report.outcome = outcome; Object.assign(report, extra); return report; };
  const submit = async anchorId => {
    const page = await read();
    const btn = pickSubmit(page.elements, anchorId);
    if (btn) { step(`click ${btn.id} "${btn.name}"`); await bc('click', tab, btn.id); } else { step('press Enter'); await bc('key', tab, 'Enter'); }
  };
  // After a click: wait for the page to change (address, or the controls on it), up to `ms`.
  const settle = async (before, ms = 9000) => {
    const end = Date.now() + ms;
    let page = before;
    while (Date.now() < end) {
      await sleep(900);
      page = await read();
      if (page.url !== before.url || page.elements.map(r => r.id + r.name).join() !== before.elements.map(r => r.id + r.name).join() || /\bwrong|incorrect|invalid|error\b/i.test(page.text)) break;
    }
    await sleep(700);
    return await read().catch(() => page);
  };

  try {
    // 1. Open and learn where the page really is (a redirect to another origin is reported now).
    const opened = await bc('open', url, '--id', '--anonymous', '--json');
    const info = json(opened.stdout);
    if (opened.code !== 0 || !info?.targetId) return finish('open_failed', { detail: (opened.stderr || opened.stdout).trim().slice(0, 300) });
    tab = info.id; target = info.targetId;
    let page = await loaded();
    report.final_url = page.url || info.url; report.final_origin = originOf(report.final_url);
    report.redirected = Boolean(report.final_origin) && report.final_origin !== start.origin;
    if (report.redirected) step(`redirected: ${start.origin} -> ${report.final_origin}`);
    if (origins && report.final_origin && !origins.includes(report.final_origin)) {
      return finish('origin_mismatch', { detail: `the page ended at ${report.final_origin}, which the operation does not approve (${origins.join(', ')}); nothing was filled or unlocked. Test the final address, or ask the owner to approve that origin.` });
    }

    // 2. Find the form, opening a "Log in with Email" step when it is not on the page yet.
    let fields = pickFields(page.elements);
    for (let round = 0; round < 3 && !fields.user && !fields.password; round++) {
      const entry = pickEntry(page.elements);
      if (!entry) break;
      step(`click ${entry.id} "${entry.name}"`);
      await bc('click', tab, entry.id);
      await sleep(1500);
      page = await loaded(8000);
      fields = pickFields(page.elements);
    }
    if (!fields.user && !fields.password) return finish('no_login_form', pageDetail(page));
    const startUrl = page.url;

    // 3. Unlock the one item, only now that a form is there to test.
    if (unlock === 'touchid') {
      await vault('task', 'cancel', '--client', client, operation);
      const prep = await vault('task', 'prepare', '--client', client, operation, '--method', 'touchid');
      unlocked = true;
      if (prep.code !== 0 && !json(prep.stdout)) return finish('unlock_failed', { detail: (prep.stderr || prep.stdout).trim().slice(0, 200) });
      let ready = false;
      for (let i = 0; i < 100 && !ready; i++) {
        const pre = json((await vault('task', 'preflight', '--client', client, operation)).stdout);
        if (pre?.ready_now) ready = true; else await sleep(3000);
      }
      if (!ready) return finish('unlock_timeout');
    } else {
      const pre = json((await vault('task', 'preflight', '--client', client, operation)).stdout);
      if (!pre?.ready_now) return finish('unlock_failed', { detail: 'the operation is not unlocked (--unlock none expects `task prepare` to have run)' });
    }

    // 4. Username (when the page asks for one), then the next step if the password is not here yet.
    if (fields.user) {
      step(`fill username into ${fields.user.id}`);
      const r = await fill('username', fields.user.id, 'u');
      if (r.status !== 'completed') return failedFill(finish, r, 'username', report);
      if (!fields.password) {
        await submit(fields.user.id);
        page = await settle(page, 7000);
        fields = pickFields(page.elements);
      }
    }
    if (!fields.password) return finish('no_login_form', { detail: 'no password field appeared after the username step', ...pageDetail(page) });

    // 5. Password, then submit with the button after it, and read the result once.
    step(`fill password into ${fields.password.id}`);
    const pw = await fill('password', fields.password.id, 'p');
    if (pw.status !== 'completed') return failedFill(finish, pw, 'password', report);
    const before = await read();
    await submit(fields.password.id);
    const after = await settle(before, 10000);
    const outcome = classifyResult(after, startUrl);
    report.final_url = after.url || report.final_url; report.final_origin = originOf(report.final_url) || report.final_origin;
    return finish(outcome, outcome === 'signed_in' ? { title: after.title.slice(0, 80) } : pageDetail(after));
  } finally {
    if (tab && !options.keepTab) await bc('close', tab).catch(() => {});
    if (unlocked) await vault('task', 'cancel', '--client', client, operation).catch(() => {});
  }
}

// A page's title and a short text head, for an outcome the caller wants to look at. A signed-in
// page is never quoted: it can hold the account's personal details.
function pageDetail(page) {
  return { title: String(page.title || '').slice(0, 80), final_url: page.url || undefined, text_head: String(page.text || '').replace(/\s+/g, ' ').trim().slice(0, 240) };
}

function failedFill(finish, r, field, report) {
  const code = r.code || r.status;
  if (code === 'origin_mismatch') {
    return finish('origin_mismatch', { detail: `the fill refused the page's origin (${report.final_origin || 'unknown'}) for the ${field}; test the final address or have the owner approve it` });
  }
  return finish(r.status === 'indeterminate' ? 'fill_indeterminate' : 'fill_failed', { detail: `${field}: ${code}` });
}

// Human summary line for the non-JSON output.
export function summarize(report) {
  const bits = [report.outcome, report.operation];
  if (report.redirected) bits.push(`(redirected to ${report.final_origin})`);
  if (report.detail) bits.push(`- ${report.detail}`);
  else if (report.text_head && report.outcome !== 'signed_in') bits.push(`- ${report.title || ''} | ${report.text_head}`);
  return bits.join(' ');
}

export const isClassified = outcome => OUTCOMES.includes(outcome);
export const isFailure = outcome => FAILURES.includes(outcome);
