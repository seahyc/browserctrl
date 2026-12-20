#!/usr/bin/env node
// A stand-in for `agent-vault task ...` in login-test's tests. It never holds a real secret: the
// client file is test data {port, origins, user, password, failPassword?}. `call` does what the
// broker's executor does, builds a fill request (version 2) and hands it to the real
// browserctrl-vault driver, so the protected-fill path (origin, element, taint) is the real one.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const flag = name => { const i = argv.indexOf(`--${name}`); return i < 0 ? undefined : argv[i + 1]; };
const [group, verb, ...rest] = argv;
const clientFile = flag('client');
const client = JSON.parse(fs.readFileSync(clientFile, 'utf8'));
const logFile = `${clientFile}.log`;
const log = row => fs.appendFileSync(logFile, JSON.stringify(row) + '\n');
const stateFile = `${clientFile}.state`;
const operation = rest.find(a => !a.startsWith('--') && a !== flag('client') && a !== flag('method') && a !== flag('request-id') && a !== flag('input-json'));
const out = v => process.stdout.write(JSON.stringify(v) + '\n');

if (group !== 'task') { process.stderr.write('unsupported\n'); process.exit(2); }
if (verb === 'cancel') { log({ verb, operation }); fs.rmSync(stateFile, { force: true }); out({ status: 'cancelled' }); }
else if (verb === 'prepare') { log({ verb, operation, method: flag('method') }); fs.writeFileSync(stateFile, '1'); out({ status: 'preparing' }); }
else if (verb === 'preflight') { out({ ready_now: fs.existsSync(stateFile) }); }
else if (verb === 'call') {
  const input = JSON.parse(flag('input-json') || '{}');
  const id = flag('request-id');
  log({ verb, operation, field: input.field, element: input.element, tab_id: input.tab_id, request_id: id });
  const value = input.field === 'username' ? client.user : client.password;
  if (input.field === 'password' && client.failPassword) { out({ status: 'failed', verification: 'not_verified', input_attempted: false, action_may_have_run: false, code: client.failPassword }); process.exit(0); }
  const request = { version: 2, request_id: id, deadline: Date.now() / 1000 + 60,
    destination: { browser: 'dia', origins: client.origins, tab_id: input.tab_id, element: input.element }, field: input.field, value };
  const child = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'browserctrl-vault.mjs')], {
    input: JSON.stringify(request) + '\n', encoding: 'utf8',
    env: { ...process.env, BROWSERCTRL_VAULT_TEST_PORT: String(client.port) },
  });
  out(JSON.parse(child.stdout));
} else { process.stderr.write('unsupported\n'); process.exit(2); }
