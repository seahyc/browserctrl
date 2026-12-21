import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vaultFillOwner, DEFAULT_VAULT_FILL_OWNER } from '../lib/vault-owner.mjs';
import { resolve as parseCli } from '../lib/cli-flags.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-vault-owner-'));
const write = (name, obj) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(obj)); return f; };
const policy = write('policy.json', {
  executors: { 'exec-a': { env: { BROWSERCTRL_AGENT_ID: 'iris-sso' } }, 'exec-b': { env: {} } },
  operations: { 'op.a': { executor: 'exec-a' }, 'op.b': { executor: 'exec-b' } },
});
const inst = write('installation.json', { policy, browser_entry_executors: { chromium: { executor: 'exec-a', owner: 'iris-sso' } } });
const bare = write('bare.json', { policy });

test('no installation falls back to the default owner', () => {
  assert.equal(vaultFillOwner({ installation: path.join(dir, 'missing.json') }), DEFAULT_VAULT_FILL_OWNER);
});

test('the installation pins the Chromium browser-entry owner', () => {
  assert.equal(vaultFillOwner({ installation: inst }), 'iris-sso');
});

test("an operation's executor owner wins when known", () => {
  assert.equal(vaultFillOwner({ installation: bare, operation: 'op.a' }), 'iris-sso');
  assert.equal(vaultFillOwner({ installation: bare, operation: 'op.b' }), DEFAULT_VAULT_FILL_OWNER);
});

test('an invalid owner name is ignored', () => {
  const bad = write('bad.json', { browser_entry_executors: { chromium: { owner: 'a b;rm' } } });
  assert.equal(vaultFillOwner({ installation: bad }), DEFAULT_VAULT_FILL_OWNER);
});

test('open --for-vault takes the installation owner', () => {
  const env = { AGENT_VAULT_INSTALLATION: inst };
  parseCli(['open', 'https://example.com', '--for-vault'], env);
  assert.equal(env.BROWSERCTRL_AGENT_ID, 'iris-sso');
  const env2 = { AGENT_VAULT_INSTALLATION: path.join(dir, 'missing.json') };
  parseCli(['open', 'https://example.com', '--for-vault'], env2);
  assert.equal(env2.BROWSERCTRL_AGENT_ID, DEFAULT_VAULT_FILL_OWNER);
});
