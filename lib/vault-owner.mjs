// The browserctrl identity agent-vault's browser.fill executor runs as. A fill only works in a tab
// that identity owns (anything else is tab_not_owned), so `open --for-vault` and `login-test` must
// open tabs as the same name the host's executor was provisioned with. Hosts differ: the default is
// agent-vault-fill, but an installation can pin another name (its executor's BROWSERCTRL_AGENT_ID,
// mirrored as installation.json browser_entry_executors.<family>.owner).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_VAULT_FILL_OWNER = 'agent-vault-fill';

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const valid = name => typeof name === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(name) ? name : null;

export function defaultInstallationPath(env = process.env) {
  return env.AGENT_VAULT_INSTALLATION || path.join(os.homedir(), '.agents', 'vault', 'installation.json');
}

// operation: when known, the owner comes from that operation's executor in the policy (exact).
// Otherwise the installation's Chromium browser-entry owner, then the default.
export function vaultFillOwner({ operation, installation, policy, env = process.env } = {}) {
  const inst = readJson(installation || defaultInstallationPath(env));
  if (operation) {
    const pol = readJson(policy || inst?.policy || '');
    const op = pol?.operations?.[operation];
    const fromExecutor = valid(pol?.executors?.[op?.executor]?.env?.BROWSERCTRL_AGENT_ID);
    if (fromExecutor) return fromExecutor;
  }
  return valid(inst?.browser_entry_executors?.chromium?.owner) || DEFAULT_VAULT_FILL_OWNER;
}
