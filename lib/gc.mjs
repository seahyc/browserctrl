// browserctrl gc: close the tabs agents left behind, and duplicate tabs of one address.
//
// A tab is never closed when it
//   - matches a keep rule (defaults below, plus "keep" in gc.json),
//   - is claimed now (an agent is using it), marked, or aliased,
//   - is the tab the person has in front of them (focused and visible),
//   - is the last page tab of its profile (closing it could close the window or browser).
// Otherwise a tab an agent opened (lib/opened.mjs) is closed when
//   - its session ended and nobody touched it for orphanGraceMinutes (default 30), or
//   - nobody touched it for ttlHours (default 2), session alive or not.
// A tab no agent opened is closed only when gc.json sets unowned.close for that browser, after
// it has stayed on one address for unowned.ttlHours. Duplicates (same address, or the same
// sign-in page) are closed down to the one most recently used, kept tabs excluded unless
// dedupeKept is set; a duplicate no agent opened closes only when unowned.close is on.
//
// Settings: <config>/gc.json (browserctrl where), with per-browser overrides:
//   { "keep": ["grafana.example.com", "/^https://mail\\./"], "ttlHours": 2,
//     "orphanGraceMinutes": 30, "dedupe": true, "dedupeKept": false,
//     "unowned": { "close": false, "ttlHours": 24 },
//     "browsers": { "chrome": { "unowned": { "close": true, "ttlHours": 6 } } } }
import fs from 'node:fs';
import { configPath } from './config.mjs';

export const DEFAULT_KEEP = [
  'larksuite.com/next/messenger',
  'larksuite.com/messenger',
  'grafana',
  'kibana',
  'metabase',
  'gemini.google.com',
];

export const DEFAULTS = {
  keep: [],
  keepDefaults: true,
  ttlHours: 2,
  orphanGraceMinutes: 30,
  dedupe: true,
  dedupeKept: false,
  unowned: { close: false, ttlHours: 24 },
};

export const GC_FILE = () => process.env.BROWSERCTRL_GC_FILE || configPath('gc.json');

export function loadSettings(browser, { file = GC_FILE(), overrides = {} } = {}) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${e.message}`);
  }
  const per = (browser && raw.browsers?.[browser]) || {};
  const s = { ...DEFAULTS, ...raw, ...per, unowned: { ...DEFAULTS.unowned, ...raw.unowned, ...per.unowned } };
  delete s.browsers;
  s.keep = [...(s.keepDefaults === false ? [] : DEFAULT_KEEP), ...(raw.keep || []), ...(per.keep || [])];
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) continue;
    if (k === 'unownedTtlHours') s.unowned = { ...s.unowned, ttlHours: v, close: true };
    else s[k] = v;
  }
  return { ...s, file };
}

function matcher(rule) {
  const m = /^\/(.*)\/([a-z]*)$/.exec(rule);
  if (m) { const re = new RegExp(m[1], m[2] || 'i'); return url => re.test(url); }
  const needle = rule.toLowerCase();
  return url => url.toLowerCase().includes(needle);
}

const SIGN_IN = /(^|[/._-])(login|log-in|signin|sign-in|sign_in|sso|idp|oauth2?|auth)([/._?-]|$)/i;

/** Two tabs are duplicates when they show the same address (fragment ignored), or the same
 *  sign-in page with a different return address. */
export function dupKey(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (SIGN_IN.test(u.pathname) || SIGN_IN.test(u.hostname.split('.')[0])) return `signin ${u.host}${u.pathname}`;
    u.hash = '';
    return u.href;
  } catch { return null; }
}

const fmt = ms => (ms >= 3600000 ? `${(ms / 3600000).toFixed(1)}h` : `${Math.round(ms / 60000)}m`);

/**
 * Pure: which tabs to close and why.
 * tabs: [{ targetId, url, title, browserContextId, claimed, marked, alias, focused }]
 * opened: Map targetId -> ledger row ({ owner, label, session, openedAt, lastTouched })
 * alive: (session) => true | false | null
 * seen: Map targetId -> since (first seen at its current address), for tabs no agent opened
 */
export function plan({ tabs, opened = new Map(), alive = () => null, seen = new Map(), settings, now = Date.now() }) {
  const keepers = settings.keep.map(matcher);
  const ttl = settings.ttlHours * 3600000;
  const grace = settings.orphanGraceMinutes * 60000;
  const unownedTtl = settings.unowned.ttlHours * 3600000;
  const rows = tabs.map(t => {
    const o = opened.get(t.targetId) || null;
    const kept = keepers.some(m => m(t.url));
    const last = o ? Math.max(o.lastTouched || 0, o.openedAt || 0) : null;
    const row = { ...t, opened: o, kept, idleMs: o ? now - last : null, protect: null, close: null };
    if (t.claimed) row.protect = 'claimed by an agent now';
    else if (t.focused) row.protect = 'in front of the person';
    else if (t.marked) row.protect = 'marked';
    else if (t.alias) row.protect = `alias ${t.alias}`;
    else if (kept) row.protect = 'keep rule';
    return row;
  });

  for (const r of rows) {
    if (r.protect) continue;
    if (r.opened) {
      const ses = alive(r.opened.session);
      if (ses === false && r.idleMs >= grace) r.close = `opened by ${r.opened.owner}, whose session ended; idle ${fmt(r.idleMs)}`;
      else if (r.idleMs >= ttl) r.close = `opened by ${r.opened.owner}; idle ${fmt(r.idleMs)} (ttl ${fmt(ttl)})`;
    } else if (settings.unowned.close) {
      const since = seen.get(r.targetId);
      if (since !== undefined && now - since >= unownedTtl) r.close = `not opened by an agent; on this address ${fmt(now - since)}`;
    }
  }

  if (settings.dedupe) {
    const groups = new Map();
    for (const r of rows) {
      if (r.close || (r.kept && !settings.dedupeKept)) continue;
      const k = dupKey(r.url);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      // Keep a protected one if any; else the most recently used (or newest) one. With
      // dedupeKept a keep rule yields to deduplication: one tab of the address stays.
      const hard = r => Boolean(r.protect) && r.protect !== 'keep rule';
      const score = r => (hard(r) ? 1e15 : 0) + (r.opened ? Math.max(r.opened.lastTouched || 0, r.opened.openedAt || 0) : (seen.get(r.targetId) || 0));
      const [winner] = [...group].sort((a, b) => score(b) - score(a));
      // A person's own duplicate tabs stay unless unowned.close is on for this browser.
      for (const r of group) if (r !== winner && !hard(r) && (r.opened || settings.unowned.close)) r.close = `duplicate of ${winner.targetId.slice(0, 8)} (${dupKey(r.url)})`;
    }
  }

  // Never close a profile's last page tab: in a browser with one window, that closes the browser.
  const byContext = new Map();
  for (const r of rows) byContext.set(r.browserContextId, (byContext.get(r.browserContextId) || 0) + 1);
  for (const r of rows) {
    if (!r.close) continue;
    const left = byContext.get(r.browserContextId);
    if (left <= 1) { r.protect = 'last tab of its profile'; r.close = null; continue; }
    byContext.set(r.browserContextId, left - 1);
  }

  return {
    close: rows.filter(r => r.close).map(r => ({ id: r.targetId.slice(0, 8), targetId: r.targetId, title: r.title, url: r.url, why: r.close })),
    kept: rows.filter(r => !r.close).map(r => ({ id: r.targetId.slice(0, 8), title: r.title, url: r.url, why: r.protect || (r.opened ? `opened by ${r.opened.owner}; idle ${fmt(r.idleMs)}` : 'not opened by an agent') })),
  };
}
