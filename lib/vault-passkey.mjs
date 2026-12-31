// Protected passkey ceremony (contract v8): a Chrome DevTools Protocol (CDP) WebAuthn virtual
// authenticator answers one passkey registration or one passkey sign-in in one tab, for the
// trusted vault caller.
//
//   register  the site's navigator.credentials.create() is answered by a fresh authenticator.
//             The new credential (with its private key) goes to the driver's caller over private
//             IPC/stdio, exactly like a protected capture's value, and to nobody else.
//   assert    the caller hands in one stored credential; the authenticator holds it only while
//             the site's navigator.credentials.get() is answered, then it is removed.
//
// The browser itself binds a signature to the page's origin and relying party ID (rpId), as
// it does for a hardware key. On top of that the request fixes the exact top-level origin, the
// tab owner and the rpId, the rpId must be the origin's host or a parent domain of it, and a
// registration made for any other rpId is refused. While key material is in the browser the tab
// is held like a tainted tab (no eval, screenshots, raw CDP or event reads through the daemon),
// and the authenticator is removed before the reply, whatever happened.
import { connectDaemon } from './daemon-key.mjs';
import crypto from 'node:crypto';
import { BROWSERS, SOCK } from './env.mjs';
import { daemonTrusted, testPort } from './vault-fill.mjs';

const object = v => v && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const no = code => ({ status: 'failed', verification: 'not_verified', code });
const controlFree = s => typeof s === 'string' && ![...s].some(c => c.charCodeAt(0) < 32);
const b64url = (s, min, max) => typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s) && s.length >= min && s.length <= max;
const toStandard = s => Buffer.from(s, 'base64url').toString('base64');
const toUrl = s => Buffer.from(String(s ?? ''), 'base64').toString('base64url');
const originOf = url => { try { return new URL(url).origin; } catch { return null; } };

// What Bitwarden's own authenticator reports: a platform passkey with user verification that
// is backup-eligible and backed up. A site that records those flags at registration sees the
// same ones when the Bitwarden app or extension later signs with the stored credential.
export const AUTHENTICATOR = Object.freeze({
  protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
  isUserVerified: true, automaticPresenceSimulation: true, defaultBackupEligibility: true, defaultBackupState: true,
});
// The one key type Bitwarden stores: an ECDSA P-256 private key in PKCS#8, 138 bytes.
const P256_PKCS8 = Buffer.from('308187020100301306072a8648ce3d020106082a8648ce3d030107046d306b0201010420', 'hex');
export const p256Key = b64 => { try { const der = Buffer.from(b64, 'base64url'); return der.length === 138 && der.subarray(0, P256_PKCS8.length).equals(P256_PKCS8); } catch { return false; } };
const CEREMONY_MS = 45000;
// A request the browser refused is reported once the page has had this long to ask again.
const REFUSAL_GRACE_MS = 3000;
// The authenticator's counter moves a moment before the browser hands the page its answer.
// The authenticator stays that long, so removing it can never cut the answer off.
const SETTLE_MS = 400;

// An rpId a page at `origin` may use: its host, or a parent domain of it on a label boundary.
// The browser applies the stricter registrable-domain rule itself.
export function rpIdAllowed(rpId, origin) {
  if (typeof rpId !== 'string' || rpId.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(rpId)) return false;
  let host; try { host = new URL(origin).hostname; } catch { return false; }
  return host === rpId || (rpId.includes('.') && host.endsWith('.' + rpId));
}

export function validateVaultPasskey(r, now = Date.now() / 1000) {
  if (!exact(r, ['version', 'request_id', 'deadline', 'destination', 'passkey']) || r.version !== 8 || typeof r.request_id !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(r.request_id) ||
      !Number.isFinite(r.deadline) || r.deadline <= now || r.deadline > now + 120) throw Error('invalid_request');
  const d = r.destination;
  if (!exact(d, ['browser', 'origin', 'tab_owner']) || typeof d.browser !== 'string' || !Object.hasOwn(BROWSERS, d.browser) ||
      typeof d.tab_owner !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(d.tab_owner)) throw Error('invalid_destination');
  let u; try { u = new URL(d.origin); } catch { throw Error('invalid_destination'); }
  if (typeof d.origin !== 'string' || u.protocol !== 'https:' || u.origin !== d.origin || u.username || u.password) throw Error('invalid_destination');
  const p = r.passkey, assert = p?.action === 'assert';
  const keys = ['action', 'rp_id', ...(object(p) && Object.hasOwn(p, 'trigger') ? ['trigger'] : []), ...(assert ? ['credential'] : [])];
  if (!exact(p, keys) || !['register', 'assert'].includes(p.action) || !rpIdAllowed(p.rp_id, d.origin)) throw Error('invalid_passkey');
  if (Object.hasOwn(p, 'trigger')) {
    const t = p.trigger, names = object(t) ? Object.keys(t) : [];
    if (!names.length || names.some(k => !['selector', 'name'].includes(k))) throw Error('invalid_passkey');
    for (const [k, limit] of [['selector', 512], ['name', 256]]) if (Object.hasOwn(t, k) && (!controlFree(t[k]) || !t[k].trim() || t[k].length > limit)) throw Error('invalid_passkey');
  }
  if (assert) {
    const c = p.credential, optional = object(c) && Object.hasOwn(c, 'user_handle') ? ['user_handle'] : [];
    if (!exact(c, ['credential_id', 'private_key', 'sign_count', ...optional]) || !b64url(c.credential_id, 22, 1366) || !p256Key(c.private_key) ||
        !Number.isInteger(c.sign_count) || c.sign_count < 0 || c.sign_count >= 0xffffffff || (optional.length && !b64url(c.user_handle, 1, 86))) throw Error('invalid_passkey');
  }
  return r;
}

// The approved control that starts the site's ceremony: the selector's matches (or every button,
// link and button-like input when only a name is approved), narrowed to those whose accessible
// name equals the approved one. Runs in the isolated vault world.
const TRIGGER_FIND = (selector, name) => `(() => { try {
  const norm = s => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const label = el => {
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = norm(by.split(/\\s+/).map(id => document.getElementById(id)).filter(Boolean).map(e => e.textContent).join(' ')); if (t) return t; }
    return norm(el.getAttribute('aria-label')) || norm(el.localName === 'input' ? el.value : el.textContent) || norm(el.getAttribute('title'));
  };
  const selector = ${JSON.stringify(selector ?? null)}, name = ${JSON.stringify(name ?? null)};
  let nodes = [...document.querySelectorAll(selector === null ? 'button,a[href],[role="button"],input[type="button"],input[type="submit"]' : selector)];
  if (name !== null) nodes = nodes.filter(e => label(e) === norm(name));
  return nodes.length === 1 ? nodes[0] : nodes.length ? 'trigger_ambiguous' : 'trigger_not_found';
} catch { return 'trigger_not_found'; } })()`;
// Re-checks the page and the control in the same turn that reports where to click.
const TRIGGER_CHECK = `function (a) {
  const el = this;
  try {
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    if (!el.isConnected || !view || view !== window || window !== window.top) return { code: 'trigger_not_found' };
    if (location.origin !== a.origin) return { code: 'origin_mismatch' };
    if (el.disabled || el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return { code: 'trigger_not_visible' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect(), s = view.getComputedStyle(el);
    if (!el.getClientRects().length || !r.width || !r.height || s.visibility === 'hidden' || s.display === 'none') return { code: 'trigger_not_visible' };
    const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
    if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) return { code: 'trigger_not_visible' };
    return { ok: true, x, y };
  } catch (e) { return { code: 'trigger_not_found' }; }
}`;
const VISIBLE = `(() => { try { return window === window.top && document.visibilityState === 'visible'; } catch { return false; } })()`;

// Why a ceremony got no answer. For the length of the call a pass-through wrapper in the page's
// own world notes each navigator.credentials call that asks for a passkey and how the browser
// answered it; arguments and results pass untouched. The page can read and forge that note, so
// it only ever chooses between the fixed failure codes below. Whether a passkey was made or
// used is read from the authenticator alone.
//
// The one change it makes: the vault stores only P-256 (ES256, -7) passkeys, and the browser
// makes the first type the site lists that the authenticator supports (PyPI lists EdDSA first).
// A creation request that offers ES256 among others is passed on as a copy offering ES256 only.
// Without that, the site registers a key the vault then refuses, leaving a dead passkey behind.
const OBSERVE = name => `(() => { try {
  const P = window.CredentialsContainer && CredentialsContainer.prototype, name = ${JSON.stringify(name)};
  if (!P || Object.prototype.hasOwnProperty.call(window, name)) return;
  const seen = [], original = { create: P.create, get: P.get }, mine = {};
  const es256 = options => {
    try {
      const key = options.publicKey, all = Array.from(key.pubKeyCredParams), only = all.filter(p => p.alg === -7);
      if (only.length && only.length < all.length) return { ...options, publicKey: { ...key, pubKeyCredParams: only } };
    } catch {}
    return options;
  };
  const watch = kind => function (...args) {
    if (kind === 'create' && args.length) args[0] = es256(args[0]);
    const answer = original[kind].apply(this, args);
    try {
      if (args[0] && 'publicKey' in Object(args[0])) {
        const row = { kind, state: 'pending' };
        seen.push(row); if (seen.length > 16) seen.shift();
        answer.then(() => { row.state = 'answered'; }, e => { row.state = 'refused'; row.name = String(e && e.name).slice(0, 40); row.message = String(e && e.message).slice(0, 160); });
      }
    } catch {}
    return answer;
  };
  for (const kind of ['create', 'get']) P[kind] = mine[kind] = watch(kind);
  Object.defineProperty(window, name, { configurable: true, value: remove => {
    if (remove) { for (const kind of ['create', 'get']) if (P[kind] === mine[kind]) P[kind] = original[kind]; delete window[name]; }
    return JSON.stringify(seen);
  } });
} catch {} })()`;
const OBSERVED = (name, remove) => `(() => { try { const read = window[${JSON.stringify(name)}]; return typeof read === 'function' ? String(read(${remove ? 'true' : 'false'})) : ''; } catch { return ''; } })()`;
const REFUSALS = new Map([['SecurityError', 'rp_refused'], ['AbortError', 'request_aborted']]);
// The failure code for a ceremony that got no answer, from the page's last passkey request of
// the ceremony's kind. `text` is page-controlled: anything unexpected means "not requested".
//   passkey_not_requested  the page made no passkey request during the call
//   request_unanswered     it asked and the browser has not answered (an autofill request, say)
//   tab_not_focused        the browser refused because the tab was not the one showing
//   request_pending        the browser refused because an earlier request is still open
//   request_aborted        the page cancelled its own request
//   rp_refused             the browser refused the relying party ID or the frame
//   request_refused        any other refusal (no key type both sides support, the page's own
//                          timeout, a denied permission)
export function unansweredCode(text, assert) {
  let rows;
  try { rows = typeof text === 'string' && text.length <= 8192 ? JSON.parse(text) : null; } catch { rows = null; }
  const last = Array.isArray(rows) ? rows.filter(r => object(r) && r.kind === (assert ? 'get' : 'create')).at(-1) : null;
  if (!last) return 'passkey_not_requested';
  if (last.state === 'pending') return 'request_unanswered';
  if (last.state !== 'refused') return 'passkey_failed';
  const message = typeof last.message === 'string' ? last.message : '';
  // Chrome words these two; their error names have changed between versions.
  if (/already pending/i.test(message)) return 'request_pending';
  if (last.name === 'NotAllowedError' && /does not have focus/i.test(message)) return 'tab_not_focused';
  return REFUSALS.get(last.name) || 'request_refused';
}
const REFUSED = new Set(['tab_not_focused', 'request_pending', 'request_aborted', 'rp_refused', 'request_refused']);

// `fillGate` supplies the request journal and the hold that protects the tab; `reveal(targetId,
// url)` selects a hidden tab (Chrome refuses a passkey ceremony in one) and returns a function
// that puts the previous tab back; `resume(targetId, sessionId)` turns focus emulation back on
// for a tab the daemon keeps rendering.
export function createPasskeyGate({ fillGate, send, sessionFor, withInput, recording, reveal = async () => async () => {}, resume = async () => {}, now = () => Date.now() / 1000, pollMs = 120, settleMs = SETTLE_MS, graceMs = REFUSAL_GRACE_MS }) {
  const primitives = fillGate.transfer;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  return {
    // `claimOf(targetId)` returns the claiming owner; `authorize(targetId)` holds the tab.
    async run(request, owner, { claimOf, authorize }) {
      try { validateVaultPasskey(request, now()); } catch { return no('invalid_request'); }
      const d = request.destination, p = request.passkey, assert = p.action === 'assert';
      if (owner !== d.tab_owner) return no('tab_not_owned');
      if (recording()) return no('capture_or_action_active');
      let targetInfos;
      try { ({ targetInfos } = await send('Target.getTargets', {}, undefined, 5000)); } catch { return no('browser_unavailable'); }
      const candidates = targetInfos.filter(t => t.type === 'page' && claimOf(t.targetId) === owner && originOf(t.url) === d.origin);
      if (!candidates.length) return no('tab_not_found');
      if (candidates.length > 1) return no('tab_ambiguous');
      const targetId = candidates[0].targetId;
      // A tab another owner's protected value sits in, or one orphaned by a restart, is refused.
      if (fillGate.hasOrphan(targetId) || fillGate.held(targetId) || (fillGate.tainted(targetId) && primitives.owner(targetId) !== owner)) return no('tab_tainted');
      let denied, used;
      try { denied = authorize(targetId); } catch { denied = 'tab_not_owned'; }
      if (denied) return no(denied);
      try { used = primitives.useRequestId(request.request_id); } catch { used = 'journal_unavailable'; }
      if (used) return no(used);
      let sid, authenticatorId, restore, script, cleaned = false, armed = false, unmasked = false, observed = false;
      const watcher = '__browserctrl_' + crypto.randomBytes(8).toString('hex');
      // What the page's own request came to, as a failure code.
      const unanswered = async () => {
        try { return unansweredCode((await send('Runtime.evaluate', { expression: OBSERVED(watcher, false), returnByValue: true }, sid, 5000)).result?.value, assert); }
        catch { return 'passkey_not_requested'; }
      };
      const evaluate = async (frameId, expression, byValue = true) => {
        const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName: 'browserctrl-vault' }, sid, 5000);
        return send('Runtime.evaluate', { expression, contextId: executionContextId, returnByValue: byValue }, sid, 5000);
      };
      const top = async () => (await send('Page.getFrameTree', {}, sid, 5000)).frameTree.frame;
      // The hold starts before anything secret can reach the browser and ends only once the
      // authenticator is known to be gone.
      fillGate.hold(targetId);
      const ceremony = async () => {
        sid = await sessionFor(targetId);
        let frame = await top();
        if (originOf(frame.url) !== d.origin) return no('origin_mismatch');
        // Focus emulation (browserctrl wake, or input a moment ago) makes a hidden page call
        // itself visible, and Chrome still refuses a passkey request there. It is off while
        // the gate looks.
        unmasked = true;
        await send('Emulation.setFocusEmulationEnabled', { enabled: false }, sid, 5000).catch(() => {});
        if ((await evaluate(frame.id, VISIBLE)).result?.value !== true) {
          restore = await reveal(targetId, candidates[0].url);
          for (let i = 0; i < 40 && (await evaluate(frame.id, VISIBLE)).result?.value !== true; i++) await sleep(75);
          if ((await evaluate(frame.id, VISIBLE)).result?.value !== true) return no('tab_not_visible');
        }
        // A fresh environment: any virtual authenticator someone left on this tab goes first.
        await send('WebAuthn.disable', {}, sid, 5000).catch(() => {});
        await send('WebAuthn.enable', { enableUI: false }, sid, 5000);
        ({ authenticatorId } = await send('WebAuthn.addVirtualAuthenticator', { options: AUTHENTICATOR }, sid, 5000));
        if (assert) {
          const c = p.credential;
          await send('WebAuthn.addCredential', { authenticatorId, credential: {
            credentialId: toStandard(c.credential_id), isResidentCredential: true, rpId: p.rp_id, privateKey: toStandard(c.private_key),
            ...(c.user_handle ? { userHandle: toStandard(c.user_handle) } : {}), signCount: c.sign_count, backupEligibility: true, backupState: true,
          } }, sid, 5000).finally(() => { armed = true; });
        }
        // Best effort: without the note every unanswered ceremony reads "not requested".
        const observe = OBSERVE(watcher);
        observed = true;
        try { ({ identifier: script } = await send('Page.addScriptToEvaluateOnNewDocument', { source: observe }, sid, 5000)); } catch {}
        await send('Runtime.evaluate', { expression: observe }, sid, 5000).catch(() => {});
        if (now() >= request.deadline) return no('deadline_passed');
        if (claimOf(targetId) !== owner) return no('tab_not_owned');
        if (p.trigger) {
          frame = await top();
          if (originOf(frame.url) !== d.origin) return no('origin_mismatch');
          const found = await evaluate(frame.id, TRIGGER_FIND(p.trigger.selector, p.trigger.name), false);
          if (found.result?.subtype !== 'node') return no(found.result?.value === 'trigger_ambiguous' ? 'trigger_ambiguous' : 'trigger_not_found');
          const objectId = found.result.objectId;
          try {
            const clicked = await withInput(targetId, sid, async () => {
              const checked = await send('Runtime.callFunctionOn', { functionDeclaration: TRIGGER_CHECK, objectId, arguments: [{ value: { origin: d.origin } }], returnByValue: true }, sid, 5000);
              const at = checked.exceptionDetails ? null : checked.result?.value;
              if (!at?.ok) return ['origin_mismatch', 'trigger_not_visible'].includes(at?.code) ? at.code : 'trigger_not_found';
              const point = { x: at.x, y: at.y, button: 'left', clickCount: 1 };
              await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y }, sid, 5000);
              await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point }, sid, 5000);
              await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point }, sid, 5000);
              return null;
            });
            if (clicked) return no(clicked);
          } finally { send('Runtime.releaseObject', { objectId }, sid, 5000).catch(() => {}); }
        }
        // Wait for the page's ceremony: a credential appears (register) or its use counter moves.
        const until = Math.min(request.deadline, now() + CEREMONY_MS / 1000);
        let credential = null, refusal = null, refusedAt = 0, polls = 0;
        for (;;) {
          const { credentials } = await send('WebAuthn.getCredentials', { authenticatorId }, sid, 5000);
          if (!assert && credentials.length > 1) return no('passkey_ambiguous');
          if (!assert && credentials.length === 1) { credential = credentials[0]; break; }
          if (assert && credentials.length === 1 && credentials[0].signCount > p.credential.sign_count) { credential = credentials[0]; break; }
          if (assert && credentials.length !== 1) return no('passkey_failed');
          if (now() >= until) return no(await unanswered());
          if (claimOf(targetId) !== owner) return no('tab_not_owned');
          // A refusal the page has not followed with another request ends the wait early.
          if (++polls % 4 === 0) {
            const code = await unanswered();
            if (!REFUSED.has(code)) refusal = null;
            else if (code !== refusal) { refusal = code; refusedAt = now(); }
            else if ((now() - refusedAt) * 1000 >= graceMs) return no(code);
          }
          await sleep(pollMs);
        }
        if (assert) {
          // No further signature: stop answering, let the page receive the one in flight, then
          // read the counter the site last saw.
          await send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: false }, sid, 5000);
          await sleep(settleMs);
          const { credentials } = await send('WebAuthn.getCredentials', { authenticatorId }, sid, 5000);
          if (credentials.length !== 1 || !(credentials[0].signCount >= credential.signCount)) return no('passkey_failed');
          return { status: 'completed', verification: 'asserted', sign_count: credentials[0].signCount };
        }
        await sleep(settleMs);
        // A page may ask for any rpId its origin is allowed. Only the approved one is saved.
        if (credential.rpId !== p.rp_id) return no('rp_mismatch');
        const made = {
          credential_id: toUrl(credential.credentialId), private_key: toUrl(credential.privateKey), rp_id: credential.rpId,
          user_handle: credential.userHandle ? toUrl(credential.userHandle) : null, sign_count: credential.signCount,
          user_name: typeof credential.userName === 'string' ? credential.userName.slice(0, 256) : null,
          user_display_name: typeof credential.userDisplayName === 'string' ? credential.userDisplayName.slice(0, 256) : null,
          discoverable: credential.isResidentCredential === true,
        };
        if (!p256Key(made.private_key)) return no('passkey_key_unsupported');
        return { status: 'completed', verification: 'registered', credential: made };
      };
      try {
        let result;
        try { result = await ceremony(); } catch { result = no('passkey_failed'); }
        if (armed && result.status !== 'completed') {
          // The stored key was in the browser while this call was failing. What the site saw
          // wins: a refusal is reported only once the counter is known not to have moved.
          try {
            await send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: false }, sid, 5000);
            const { credentials } = await send('WebAuthn.getCredentials', { authenticatorId }, sid, 5000);
            const seen = credentials.length === 1 ? credentials[0].signCount : null;
            if (!Number.isInteger(seen) || seen < p.credential.sign_count) result = no('passkey_failed');
            else if (seen > p.credential.sign_count) result = { status: 'completed', verification: 'asserted', sign_count: seen };
          } catch { result = no('passkey_failed'); }
        }
        return result;
      } finally {
        // Disabling the domain drops every virtual authenticator of the tab with its credentials.
        if (sid) {
          if (script) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script }, sid, 5000).catch(() => {});
          if (observed) await send('Runtime.evaluate', { expression: OBSERVED(watcher, true) }, sid, 5000).catch(() => {});
          if (authenticatorId) await send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }, sid, 5000).catch(() => {});
          try { await send('WebAuthn.disable', {}, sid, 5000); cleaned = true; } catch {}
        } else cleaned = true;
        // If the browser never confirmed, the tab stays held until it closes.
        if (cleaned) fillGate.release(targetId);
        if (restore) await restore().catch(() => {});
        if (unmasked) await resume(targetId, sid).catch(() => {});
      }
    },
  };
}

// ------------------------------------------------------------------- driver --

const REGISTERED = ['credential_id', 'discoverable', 'private_key', 'rp_id', 'sign_count', 'user_display_name', 'user_handle', 'user_name'];
function registered(c, rpId) {
  const text = v => v === null || (typeof v === 'string' && v.length <= 256);
  return object(c) && Object.keys(c).sort().join() === REGISTERED.join() && b64url(c.credential_id, 22, 1366) && p256Key(c.private_key) && c.rp_id === rpId &&
    (c.user_handle === null || b64url(c.user_handle, 1, 86)) && Number.isInteger(c.sign_count) && c.sign_count >= 0 && c.sign_count < 0xffffffff &&
    text(c.user_name) && text(c.user_display_name) && typeof c.discoverable === 'boolean';
}

// `port` and `trusted` are for tests; the installed driver derives the port from the browser.
export async function submitVaultPasskey(request, { trusted = daemonTrusted, port } = {}) {
  try { validateVaultPasskey(request); } catch { return no('invalid_request'); }
  port ??= testPort() ?? BROWSERS[request.destination.browser].port;
  const sock = SOCK(port), assert = request.passkey.action === 'assert';
  // No ensureDaemon(): a missing or old daemon is never started or replaced from here.
  return new Promise(resolve => {
    const socket = connectDaemon(port);
    let buf = '', finished = false;
    const done = result => { if (finished) return; finished = true; buf = ''; socket.destroy(); resolve(result); };
    socket.setTimeout(Math.max(5000, Math.min(CEREMONY_MS + 20000, (request.deadline - Date.now() / 1000) * 1000 + 5000)), () => done(no('adapter_timeout')));
    socket.on('connect', async () => {
      let ok = false;
      try { ok = await trusted(sock, port); } catch {}
      if (finished) return;
      if (!ok) return done(no('daemon_untrusted'));
      // The daemon checks the claim against this owner, which the approved plan fixes.
      socket.write(JSON.stringify({ reqId: 1, op: 'vault-passkey', owner: request.destination.tab_owner, label: 'vault-passkey', request }) + '\n');
    });
    socket.on('data', chunk => {
      buf += chunk;
      if (buf.length > 65536) return done(no('adapter_response_invalid'));
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const row = JSON.parse(buf.slice(0, nl)), v = row.result;
        // An error reply comes only before a ceremony starts (an old, busy or blocked daemon).
        if (row.error !== undefined && v === undefined) return done(no(/unknown op|Unknown op|unsupported/i.test(String(row.error)) ? 'daemon_outdated' : 'daemon_refused'));
        if (!object(v)) return done(no('adapter_unavailable'));
        const keys = Object.keys(v).sort().join();
        if (v.status === 'completed' && assert) {
          if (keys !== 'sign_count,status,verification' || v.verification !== 'asserted' || !Number.isInteger(v.sign_count) || v.sign_count <= request.passkey.credential.sign_count) return done(no('adapter_unavailable'));
          return done({ status: 'completed', verification: 'asserted', sign_count: v.sign_count });
        }
        if (v.status === 'completed') {
          if (keys !== 'credential,status,verification' || v.verification !== 'registered' || !registered(v.credential, request.passkey.rp_id)) return done(no('adapter_unavailable'));
          return done({ status: 'completed', verification: 'registered', credential: v.credential });
        }
        if (keys !== 'code,status,verification' || v.status !== 'failed' || v.verification !== 'not_verified' || typeof v.code !== 'string' || !/^[a-z_]{1,64}$/.test(v.code)) return done(no('adapter_unavailable'));
        // This driver already validated the request, so a daemon that calls it invalid is
        // running older code than the driver.
        done(no(v.code === 'invalid_request' && request.deadline > Date.now() / 1000 ? 'daemon_outdated' : v.code));
      } catch { done(no('adapter_response_invalid')); }
    });
    socket.on('error', () => done(no('adapter_unavailable')));
    socket.on('end', () => done(no('adapter_disconnected')));
  });
}
