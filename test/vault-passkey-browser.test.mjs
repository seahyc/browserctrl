// Protected passkey ceremonies (v8) against an isolated HTTPS Chromium and this checkout's test
// daemon, with a synthetic relying party: a registration's credential reaches only the driver's
// caller and signs what the site later verifies; a sign-in works only at the approved origin
// and rpId; the tab is protected while a key is in the browser and the virtual authenticator is
// gone afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {connect} from '../lib/daemon.mjs';
import * as ops from '../lib/ops.mjs';
import {submitVaultPasskey, validateVaultPasskey, rpIdAllowed, p256Key, createPasskeyGate} from '../lib/vault-passkey.mjs';
import {chromeBinary, startHeadlessBrowser, TEST_PORT} from './helpers.mjs';

const OWNER = 'passkey-test-owner';
const failed = code => ({status: 'failed', verification: 'not_verified', code});

// A relying party page. `rp` and `delay` come from the query; the result lands in #out.
const page = `<!doctype html><title>Synthetic relying party</title><h1>Security keys</h1>
<button id="add">Add passkey</button> <button id="signin" aria-label="Sign in with a passkey">Sign in</button>
<button id="other">Something else</button><pre id="out"></pre>
<script>
const q = new URLSearchParams(location.search), rp = q.get('rp') || location.hostname, delay = Number(q.get('delay') || 0);
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b)));
const show = v => { document.querySelector('#out').textContent = JSON.stringify(v); };
const challenge = Uint8Array.from({length: 32}, (_, i) => i + 1);
const wait = ms => new Promise(r => setTimeout(r, ms));
document.querySelector('#add').onclick = async () => { try {
  await wait(delay);
  const c = await navigator.credentials.create({publicKey: {challenge, rp: {name: 'Synthetic RP', id: rp},
    user: {id: Uint8Array.from([7, 7, 7, 7]), name: 'synthetic@example.test', displayName: 'Synthetic User'},
    pubKeyCredParams: [{type: 'public-key', alg: -7}, {type: 'public-key', alg: -257}],
    authenticatorSelection: {residentKey: 'required', userVerification: 'required'}}});
  show({ok: true, id: c.id, authData: b64(c.response.getAuthenticatorData()), spki: b64(c.response.getPublicKey())});
} catch (e) { show({ok: false, error: e.name}); } };
const get = async signal => { try {
  const c = await navigator.credentials.get({signal, publicKey: {challenge, rpId: rp, userVerification: 'required'}});
  show({ok: true, id: c.id, authData: b64(c.response.authenticatorData), client: b64(c.response.clientDataJSON), signature: b64(c.response.signature), userHandle: b64(c.response.userHandle)});
} catch (e) { show({ok: false, error: e.name}); } };
document.querySelector('#signin').onclick = () => get();
window.probe = async () => { const a = new AbortController(); setTimeout(() => a.abort(), 700); await get(a.signal); return document.querySelector('#out').textContent; };
</script>`;

test('request validation and the rpId rule', () => {
  const base = () => ({version: 8, request_id: crypto.randomUUID(), deadline: Date.now() / 1000 + 30,
    destination: {browser: 'dia', origin: 'https://app.fixture.test', tab_owner: OWNER}, passkey: {action: 'register', rp_id: 'app.fixture.test'}});
  assert.ok(validateVaultPasskey(base()));
  assert.ok(validateVaultPasskey({...base(), passkey: {action: 'register', rp_id: 'fixture.test', trigger: {name: 'Add passkey'}}}));
  for (const rp of ['other.test', 'test', 'evilfixture.test', 'APP.fixture.test', 'app.fixture.test.', 'xapp.fixture.test', '', 'sub.app.fixture.test'])
    assert.throws(() => validateVaultPasskey({...base(), passkey: {action: 'register', rp_id: rp}}), /invalid_passkey/, rp);
  assert.equal(rpIdAllowed('fixture.test', 'https://app.fixture.test:8443'), true);
  assert.equal(rpIdAllowed('fixture.test', 'https://notfixture.test'), false);
  assert.throws(() => validateVaultPasskey({...base(), destination: {browser: 'dia', origin: 'http://app.fixture.test', tab_owner: OWNER}}), /invalid_destination/);
  assert.throws(() => validateVaultPasskey({...base(), passkey: {action: 'register', rp_id: 'app.fixture.test', credential: {}}}), /invalid_passkey/);
  assert.throws(() => validateVaultPasskey({...base(), passkey: {action: 'assert', rp_id: 'app.fixture.test'}}), /invalid_passkey/);
  const key = crypto.generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
  const credential = {credential_id: crypto.randomBytes(32).toString('base64url'), private_key: key, sign_count: 3};
  assert.ok(validateVaultPasskey({...base(), passkey: {action: 'assert', rp_id: 'app.fixture.test', credential}}));
  // Only the key type Bitwarden stores is accepted.
  const p384 = crypto.generateKeyPairSync('ec', {namedCurve: 'P-384'}).privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
  assert.equal(p256Key(key), true);
  assert.equal(p256Key(p384), false);
  assert.throws(() => validateVaultPasskey({...base(), passkey: {action: 'assert', rp_id: 'app.fixture.test', credential: {...credential, private_key: p384}}}), /invalid_passkey/);
  assert.throws(() => validateVaultPasskey({...base(), passkey: {action: 'assert', rp_id: 'app.fixture.test', credential: {...credential, sign_count: -1}}}), /invalid_passkey/);
});

// The gate against a scripted browser: what it does when the tab is hidden, and that a failed
// cleanup keeps the tab protected.
test('a hidden tab is selected first, and an unconfirmed cleanup keeps the hold', async () => {
  const held = new Set(), calls = [];
  const fillGate = {transfer: {useRequestId: () => null, owner: () => undefined}, hasOrphan: () => false, tainted: id => held.has(id), held: id => held.has(id), hold: id => held.add(id), release: id => held.delete(id)};
  const scripted = ({visibleAfterReveal = true, disableFails = false} = {}) => {
    let revealed = false, disables = 0;
    const send = async (method, params) => {
      calls.push(method);
      if (method === 'Target.getTargets') return {targetInfos: [{type: 'page', targetId: 'T1', url: 'https://app.fixture.test/keys'}]};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F', url: 'https://app.fixture.test/keys'}}};
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 1};
      if (method === 'Runtime.evaluate') return {result: {value: revealed && visibleAfterReveal}};
      if (method === 'WebAuthn.disable') { if (disableFails && ++disables > 1) throw Error('gone'); return {}; }
      if (method === 'WebAuthn.addVirtualAuthenticator') return {authenticatorId: 'A'};
      if (method === 'WebAuthn.getCredentials') return {credentials: []};
      return {};
    };
    return createPasskeyGate({fillGate, send, sessionFor: async () => 'S', withInput: (t, s, f) => f(), recording: () => false, pollMs: 5, settleMs: 0,
      reveal: async () => { calls.push('reveal'); revealed = true; return async () => { calls.push('restore'); }; }});
  };
  const request = () => ({version: 8, request_id: crypto.randomUUID(), deadline: Date.now() / 1000 + 0.4,
    destination: {browser: 'dia', origin: 'https://app.fixture.test', tab_owner: OWNER}, passkey: {action: 'register', rp_id: 'app.fixture.test'}});
  const hooks = {claimOf: () => OWNER, authorize: () => null};
  assert.deepEqual(await scripted().run(request(), OWNER, hooks), failed('passkey_not_requested'));
  assert.ok(calls.indexOf('reveal') < calls.indexOf('WebAuthn.enable') && calls.at(-1) === 'restore');
  assert.equal(held.size, 0);
  calls.length = 0;
  assert.deepEqual(await scripted({visibleAfterReveal: false}).run({...request(), deadline: Date.now() / 1000 + 30}, OWNER, hooks), failed('tab_not_visible'));
  assert.ok(!calls.includes('WebAuthn.enable') && held.size === 0);
  assert.deepEqual(await scripted({disableFails: true}).run(request(), OWNER, hooks), failed('passkey_not_requested'));
  assert.equal(held.has('T1'), true);
});

test('protected passkey ceremonies v8 in isolated HTTPS Chromium', {skip: !chromeBinary(), timeout: 180000}, async t => {
  const dir = fs.mkdtempSync(path.join((process.platform === 'win32' ? os.tmpdir() : '/tmp'), 'bc-passkey-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,DNS:app.fixture.localhost,DNS:other.localhost', '-days', '1'], {stdio: 'ignore'});
  const server = https.createServer({key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem'))}, (q, r) => {
    r.setHeader('content-type', 'text/html'); r.setHeader('cache-control', 'no-store'); r.end(page);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.BROWSERCTRL_CAPTURE = '0';
  process.env.BROWSERCTRL_AGENT_ID = OWNER;
  const port = TEST_PORT, browser = await startHeadlessBrowser(port);
  let raw, conn;
  t.after(async () => { try { await raw?.stop(); } catch {} raw?.close(); conn?.close(); await browser.close(); await new Promise(r => server.close(r)); fs.rmSync(dir, {recursive: true, force: true}); delete process.env.BROWSERCTRL_AGENT_ID; });
  raw = await connect(port);
  conn = await connect(port, {mediated: true});
  await raw.browser('Security.setIgnoreCertificateErrors', {ignore: true});
  const at = host => `https://${host}:${server.address().port}`;
  const APP = at('app.fixture.localhost'), RP = 'app.fixture.localhost';
  const until = async (tab, expression, want) => {
    for (let i = 0; i < 100; i++) { if (await ops.evaluate(conn, tab, expression).catch(() => null) === want) return; await new Promise(r => setTimeout(r, 50)); }
    throw Error(`timed out waiting for ${expression} === ${want}`);
  };
  // A browserctrl tab, claimed by OWNER through an ordinary mediated read.
  async function tab(url) {
    const {targetId} = await raw.browser('Target.createTarget', {url});
    await until(targetId, "document.readyState==='complete' && !!document.querySelector('#add')", true);
    return targetId;
  }
  const close = id => raw.browser('Target.closeTarget', {targetId: id});
  const out = async id => JSON.parse(await ops.evaluate(conn, id, "document.querySelector('#out').textContent") || 'null');
  // The page's own answer, once its promise has settled.
  const shown = async id => { for (let i = 0; i < 100; i++) { const v = await out(id); if (v) return v; await new Promise(r => setTimeout(r, 50)); } return null; };
  const passkey = (passkey, {origin = APP, owner = OWNER, seconds = 30, request_id = crypto.randomUUID(), ...opts} = {}) => submitVaultPasskey(
    {version: 8, request_id, deadline: Date.now() / 1000 + seconds, destination: {browser: 'dia', origin, tab_owner: owner}, passkey}, {port, ...opts});
  const idle = async () => assert.equal((await raw.status()).taintedTabs, 0);
  let saved, spki;

  await t.test('a registration reaches only the caller, in the format Bitwarden stores', async () => {
    const id = await tab(APP + '/keys');
    const result = await passkey({action: 'register', rp_id: RP, trigger: {selector: '#add'}});
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.verification, 'registered');
    const c = result.credential;
    assert.deepEqual(Object.keys(c).sort(), ['credential_id', 'discoverable', 'private_key', 'rp_id', 'sign_count', 'user_display_name', 'user_handle', 'user_name']);
    assert.equal(c.rp_id, RP);
    assert.equal(c.user_name, 'synthetic@example.test');
    assert.equal(c.user_display_name, 'Synthetic User');
    assert.equal(c.user_handle, Buffer.from([7, 7, 7, 7]).toString('base64url'));
    assert.equal(c.discoverable, true);
    assert.equal(p256Key(c.private_key), true);
    // The site saw the same credential; its public key is this private key's.
    const site = await shown(id);
    assert.equal(site.ok, true);
    assert.equal(site.id, c.credential_id);
    const key = crypto.createPrivateKey({key: Buffer.from(c.private_key, 'base64url'), format: 'der', type: 'pkcs8'});
    assert.equal(crypto.createPublicKey(key).export({format: 'der', type: 'spki'}).toString('base64'), site.spki);
    // Flags as Bitwarden reports them: present, verified, backup-eligible, backed up, attested.
    const authData = Buffer.from(site.authData, 'base64');
    assert.equal(authData[32] & 0x5d, 0x5d);
    assert.equal(authData.readUInt32BE(33), c.sign_count);
    // Nothing is left behind: no hold, no authenticator, and the key in no reply an agent can ask for.
    await idle();
    assert.equal(JSON.parse(await ops.evaluate(conn, id, 'window.probe()')).ok, false);
    assert.ok(!JSON.stringify(await raw.events(id, {limit: 200})).includes(c.private_key.slice(0, 24)));
    assert.ok(!JSON.stringify(await raw.status()).includes(c.private_key.slice(0, 24)));
    saved = c; spki = site.spki;
    await close(id);
  });

  await t.test('the tab is protected while the ceremony runs', async () => {
    const id = await tab(APP + '/keys?delay=1500');
    const pending = passkey({action: 'register', rp_id: RP, trigger: {name: 'Add passkey'}});
    for (let i = 0; i < 60 && !(await raw.status()).taintedTabs; i++) await new Promise(r => setTimeout(r, 25));
    assert.equal((await raw.status()).taintedTabs, 1);
    await assert.rejects(raw.send(id, 'Runtime.evaluate', {expression: '1', returnByValue: true}), /tab_tainted/);
    await assert.rejects(raw.send(id, 'WebAuthn.getCredentials', {authenticatorId: 'x'}), /tab_tainted/);
    await assert.rejects(raw.send(id, 'WebAuthn.enable', {}), /tab_tainted/);
    // Not even a mediated client may talk to the authenticator: its replies hold the key.
    await assert.rejects(conn.send(id, 'WebAuthn.getCredentials', {authenticatorId: 'x'}), /tab_tainted/);
    await assert.rejects(conn.send(id, 'WebAuthn.addVirtualAuthenticator', {options: {}}), /tab_tainted/);
    await assert.rejects(conn.send(id, 'Page.captureScreenshot', {}), /tab_tainted/);
    await assert.rejects(ops.evaluate(conn, id, '1', {caller: true}), /tab_tainted/);
    await assert.rejects(raw.browser('Target.attachToTarget', {targetId: id, flatten: true}), /tab_tainted/);
    assert.equal((await pending).status, 'completed');
    await idle();
    assert.equal(await ops.evaluate(conn, id, '6*7', {caller: true}), 42);
    await close(id);
  });

  await t.test('a registration for another rpId is refused and nothing is returned', async () => {
    // The page may use its parent domain; the plan approved the host itself.
    const id = await tab(APP + '/keys?rp=fixture.localhost');
    assert.deepEqual(await passkey({action: 'register', rp_id: RP, trigger: {selector: '#add'}}), failed('rp_mismatch'));
    await idle();
    // Approved as the parent domain, the same page is accepted.
    const second = await passkey({action: 'register', rp_id: 'fixture.localhost', trigger: {selector: '#add'}});
    assert.equal(second.status, 'completed');
    assert.equal(second.credential.rp_id, 'fixture.localhost');
    await close(id);
  });

  await t.test('fixed refusals before any authenticator exists', async () => {
    const id = await tab(APP + '/keys');
    // Only a tab the approved owner claimed counts; this one belongs to OWNER.
    assert.deepEqual(await passkey({action: 'register', rp_id: RP}, {owner: 'someone-else'}), failed('tab_not_found'));
    assert.deepEqual(await passkey({action: 'register', rp_id: 'localhost'}, {origin: at('localhost')}), failed('tab_not_found'));
    assert.deepEqual(await passkey({action: 'register', rp_id: 'other.localhost'}), failed('invalid_request'));
    assert.deepEqual(await passkey({action: 'register', rp_id: RP, trigger: {selector: '#missing'}}), failed('trigger_not_found'));
    assert.deepEqual(await passkey({action: 'register', rp_id: RP, trigger: {selector: 'button'}}), failed('trigger_ambiguous'));
    const request_id = crypto.randomUUID();
    assert.deepEqual(await passkey({action: 'register', rp_id: RP, trigger: {selector: '#other'}}, {seconds: 2, request_id}), failed('passkey_not_requested'));
    assert.deepEqual(await passkey({action: 'register', rp_id: RP, trigger: {selector: '#add'}}, {request_id}), failed('request_already_used'));
    const twin = await tab(APP + '/keys');
    assert.deepEqual(await passkey({action: 'register', rp_id: RP, trigger: {selector: '#add'}}), failed('tab_ambiguous'));
    await idle();
    await close(twin); await close(id);
  });

  await t.test('a sign-in is signed by the stored key, for this rpId and origin only', async () => {
    const id = await tab(APP + '/signin');
    const credential = {credential_id: saved.credential_id, private_key: saved.private_key, user_handle: saved.user_handle, sign_count: saved.sign_count};
    const result = await passkey({action: 'assert', rp_id: RP, trigger: {name: 'Sign in with a passkey'}, credential});
    assert.deepEqual(result, {status: 'completed', verification: 'asserted', sign_count: saved.sign_count + 1});
    const site = await shown(id);
    assert.equal(site.ok, true);
    assert.equal(site.id, saved.credential_id);
    assert.equal(site.userHandle, Buffer.from([7, 7, 7, 7]).toString('base64'));
    const authData = Buffer.from(site.authData, 'base64'), client = Buffer.from(site.client, 'base64');
    // What a relying party checks: rpId hash, flags, a counter above the stored one, origin, signature.
    assert.deepEqual(authData.subarray(0, 32), crypto.createHash('sha256').update(RP).digest());
    assert.equal(authData[32] & 0x1d, 0x1d);
    assert.equal(authData.readUInt32BE(33), saved.sign_count + 1);
    assert.equal(JSON.parse(client).origin, APP);
    const signed = Buffer.concat([authData, crypto.createHash('sha256').update(client).digest()]);
    const publicKey = crypto.createPublicKey({key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki'});
    assert.equal(crypto.verify('sha256', signed, publicKey, Buffer.from(site.signature, 'base64')), true);
    // The key left the browser with the authenticator.
    await idle();
    assert.equal(JSON.parse(await ops.evaluate(conn, id, 'window.probe()')).ok, false);
    // A page asking for another rpId gets no signature from this credential.
    const parent = await tab(APP + '/signin?rp=fixture.localhost');
    await close(id);
    assert.deepEqual(await passkey({action: 'assert', rp_id: RP, trigger: {selector: '#signin'}, credential}, {seconds: 3}), failed('passkey_not_requested'));
    const refused = await out(parent);
    assert.ok(!refused?.ok && !refused?.signature);
    await close(parent);
    // Another origin's tab is never used, and a credential cannot be approved for an origin its rpId does not cover.
    const other = await tab(at('other.localhost') + '/signin?rp=' + RP);
    assert.deepEqual(await passkey({action: 'assert', rp_id: RP, trigger: {selector: '#signin'}, credential}), failed('tab_not_found'));
    assert.deepEqual(await passkey({action: 'assert', rp_id: RP, trigger: {selector: '#signin'}, credential}, {origin: at('other.localhost')}), failed('invalid_request'));
    await idle();
    await close(other);
  });
});
