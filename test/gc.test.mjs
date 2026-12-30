import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { plan, dupKey, loadSettings, DEFAULT_KEEP } from '../lib/gc.mjs';
import * as opened from '../lib/opened.mjs';

const H = 3600000, M = 60000, NOW = 1_800_000_000_000;
const settings = { ...loadSettings('chrome', { file: '/nonexistent/gc.json' }) };
const tab = (id, url, extra = {}) => ({ targetId: id.padEnd(32, '0'), url, title: id, browserContextId: 'ctx', ...extra });
const closedIds = r => r.close.map(t => t.id).sort();

test('keep rules, claims, focus, marks and aliases protect tabs whatever their age', () => {
  const tabs = [
    tab('LARK', 'https://example.sg.larksuite.com/next/messenger/'),
    tab('GRAF', 'https://grafana.intern.example.com/d/abc'),
    tab('KIBA', 'https://kibana.intern.example.com/app/discover'),
    tab('META', 'https://metabase.intern.example.com/'),
    tab('GEMI', 'https://gemini.google.com/app'),
    tab('CLAI', 'https://a.example/x', { claimed: true }),
    tab('FOCU', 'https://b.example/x', { focused: true }),
    tab('MARK', 'https://c.example/x', { marked: { note: 'mine' } }),
    tab('ALIA', 'https://d.example/x', { alias: 'inbox' }),
    tab('SPAR', 'https://spare.example/'),
  ];
  const old = { owner: 'agent', session: { pid: 1 }, openedAt: NOW - 10 * H, lastTouched: NOW - 10 * H };
  const ledger = new Map(tabs.map(t => [t.targetId, old]));
  const r = plan({ tabs, opened: ledger, alive: () => false, settings, now: NOW });
  assert.deepEqual(closedIds(r), ['SPAR0000']);
});

test('an agent tab closes after its session ends (with grace) or past the ttl', () => {
  const tabs = [tab('DEAD', 'https://x.example/1'), tab('YOUN', 'https://x.example/2'), tab('IDLE', 'https://x.example/3'), tab('BUSY', 'https://x.example/4'), tab('KEEP', 'about:blank')];
  const row = (idle, pid) => ({ owner: 'a', session: { pid }, openedAt: NOW - idle, lastTouched: NOW - idle });
  const ledger = new Map([
    [tabs[0].targetId, row(40 * M, 10)], // session gone, past 30 min grace
    [tabs[1].targetId, row(5 * M, 10)], // session gone, within grace
    [tabs[2].targetId, row(3 * H, 20)], // session alive, past 2 h ttl
    [tabs[3].targetId, row(1 * H, 20)], // session alive, within ttl
  ]);
  const r = plan({ tabs, opened: ledger, alive: s => s.pid === 20, settings, now: NOW });
  assert.deepEqual(closedIds(r), ['DEAD0000', 'IDLE0000']);
  assert.match(r.close.find(t => t.id === 'DEAD0000').why, /session ended/);
});

test('tabs no agent opened stay unless unowned.close is on, then age out per address', () => {
  const tabs = [tab('OLDU', 'https://u.example/'), tab('NEWU', 'https://v.example/'), tab('LAST', 'about:blank')];
  const seen = new Map([[tabs[0].targetId, NOW - 7 * H], [tabs[1].targetId, NOW - 1 * H]]);
  assert.deepEqual(closedIds(plan({ tabs, seen, settings, now: NOW })), []);
  const on = { ...settings, unowned: { close: true, ttlHours: 6 } };
  assert.deepEqual(closedIds(plan({ tabs, seen, settings: on, now: NOW })), ['OLDU0000']);
});

test('duplicates close down to the most recently used one; sign-in pages match across return addresses', () => {
  const tabs = [
    tab('IL01', 'https://iam.intralinks.com/idp/login/?applicationid=1&r=a'),
    tab('IL02', 'https://iam.intralinks.com/idp/login/?applicationid=1&r=b'),
    tab('IL03', 'https://iam.intralinks.com/idp/login/?applicationid=1&r=c'),
    tab('DOC1', 'https://docs.example/page#one'),
    tab('DOC2', 'https://docs.example/page#two'),
    tab('LRK1', 'https://example.sg.larksuite.com/next/messenger/'),
    tab('LRK2', 'https://example.sg.larksuite.com/next/messenger/'),
  ];
  const touched = t => ({ owner: 'a', session: null, openedAt: NOW - t, lastTouched: NOW - t });
  const ledger = new Map([[tabs[0].targetId, touched(50 * M)], [tabs[1].targetId, touched(10 * M)], [tabs[2].targetId, touched(30 * M)]]);
  const r = plan({ tabs, opened: ledger, settings, now: NOW });
  assert.deepEqual(closedIds(r).filter(id => id.startsWith('IL')), ['IL010000', 'IL030000']); // IL02 was touched last
  assert.equal(r.close.filter(t => t.id.startsWith('DOC')).length, 0); // a person's own duplicates stay
  const on = { ...settings, unowned: { close: true, ttlHours: 24 } };
  assert.equal(plan({ tabs, opened: ledger, settings: on, now: NOW }).close.filter(t => t.id.startsWith('DOC')).length, 1);
  // Kept tabs are not deduplicated unless dedupeKept is set.
  assert.ok(!r.close.some(t => t.id.startsWith('LRK')));
  const both = plan({ tabs, opened: ledger, settings: { ...settings, dedupeKept: true, unowned: { close: true, ttlHours: 24 } }, now: NOW });
  assert.equal(both.close.filter(t => t.id.startsWith('LRK')).length, 1);
  assert.equal(plan({ tabs, opened: ledger, settings: { ...settings, dedupe: false }, now: NOW }).close.length, 0);
});

test('a profile never loses its last tab', () => {
  const tabs = [tab('ONLY', 'https://x.example/', { browserContextId: 'p2' }), tab('A', 'https://y.example/'), tab('B', 'https://z.example/')];
  const stale = { owner: 'a', session: null, openedAt: 0, lastTouched: 0 };
  const r = plan({ tabs, opened: new Map(tabs.map(t => [t.targetId, stale])), settings, now: NOW });
  assert.equal(r.close.length, 1);
  assert.ok(!r.close.some(t => t.id === 'ONLY0000'));
  assert.match(r.kept.find(t => t.id === 'ONLY0000').why, /last tab/);
});

test('dupKey ignores fragments, groups sign-in pages, skips non-web addresses', () => {
  assert.equal(dupKey('https://a.example/p?q=1#x'), dupKey('https://a.example/p?q=1#y'));
  assert.notEqual(dupKey('https://a.example/p?q=1'), dupKey('https://a.example/p?q=2'));
  assert.equal(dupKey('https://claude.ai/login?from=logout'), dupKey('https://claude.ai/login'));
  assert.equal(dupKey('chrome://newtab/'), null);
});

test('gc.json: defaults, extra keep rules, per-browser overrides and CLI overrides', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-gc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'gc.json');
  fs.writeFileSync(file, JSON.stringify({ keep: ['mail.example'], ttlHours: 3, browsers: { chrome: { keep: ['/^https:\\/\\/intra\\./'], unowned: { close: true } } } }));
  const s = loadSettings('chrome', { file, overrides: { orphanGraceMinutes: 5, ttlHours: undefined } });
  assert.deepEqual(s.keep, [...DEFAULT_KEEP, 'mail.example', '/^https:\\/\\/intra\\./']);
  assert.equal(s.ttlHours, 3);
  assert.equal(s.orphanGraceMinutes, 5);
  assert.deepEqual(s.unowned, { close: true, ttlHours: 24 });
  assert.equal(loadSettings('dia', { file }).unowned.close, false);
  const r = plan({ tabs: [tab('INTR', 'https://intra.example/'), tab('X', 'about:blank')], opened: new Map([['INTR'.padEnd(32, '0'), { owner: 'a', openedAt: 0, lastTouched: 0 }]]), settings: s, now: NOW });
  assert.equal(r.close.length, 0);
  fs.writeFileSync(file, '{not json');
  assert.throws(() => loadSettings('chrome', { file }), /Cannot read/);
});

test('session: nearest agent harness, else the outermost shell of a script; liveness checks start time', () => {
  const table = new Map([
    [100, { ppid: 1, start: 'Sun Dec 20 08:00:00 2026', cmd: '/usr/lib/systemd/systemd --user' }],
    [200, { ppid: 100, start: 'Sun Dec 20 09:00:00 2026', cmd: '/home/u/.local/bin/claude --output-format stream-json' }],
    [201, { ppid: 200, start: 'Sun Dec 20 09:01:00 2026', cmd: '/bin/bash -c browserctrl open x' }],
    [300, { ppid: 100, start: 'Sun Dec 20 10:00:00 2026', cmd: '/bin/sh /home/u/.agents/bin/orion-vdr keepalive' }],
    [301, { ppid: 300, start: 'Sun Dec 20 10:00:01 2026', cmd: '/bin/sh /home/u/.agents/bin/orion-vdr keepalive' }],
    [400, { ppid: 100, start: 'Sun Dec 20 11:00:00 2026', cmd: 'node /x/node_modules/@openai/codex/bin/codex.js' }],
  ]);
  assert.equal(opened.sessionOf(table, 201).pid, 200);
  assert.equal(opened.sessionOf(table, 301).pid, 300);
  assert.equal(opened.sessionOf(table, 400).pid, 400);
  assert.equal(opened.sessionAlive({ pid: 200, start: 'Sun Dec 20 09:00:00 2026' }, table), true);
  assert.equal(opened.sessionAlive({ pid: 200, start: 'Mon Dec 21 09:00:00 2026' }, table), false); // reused pid
  assert.equal(opened.sessionAlive({ pid: 999, start: 'x' }, table), false);
  assert.equal(opened.sessionAlive(null, table), null);
  // The real process table (Windows has no ps: sessions are unknown there, and gc keeps such tabs until the ttl).
  if (process.platform === 'win32') assert.equal(opened.sessionOf(), null);
  else assert.ok(opened.sessionOf().pid > 0);
});

test('ledger: record, touch, list, sync drops closed tabs and tracks unowned ones', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-opened-'));
  const prev = process.env.BROWSERCTRL_OPENED_FILE;
  process.env.BROWSERCTRL_OPENED_FILE = path.join(dir, 'opened.json');
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); if (prev === undefined) delete process.env.BROWSERCTRL_OPENED_FILE; else process.env.BROWSERCTRL_OPENED_FILE = prev; });
  opened.record(9, 'AAA', { owner: 'o', label: 'shell', url: 'https://a/', session: null, now: 1000 });
  opened.record(9, 'BBB', { owner: 'o', label: 'shell', url: 'https://b/', session: null, now: 1000 });
  opened.touch(9, 'AAA', 1000 + 30 * 1000); // throttled: under a minute
  assert.equal(opened.get(9, 'AAA').lastTouched, 1000);
  opened.touch(9, 'AAA', 1000 + 90 * 1000);
  assert.equal(opened.get(9, 'AAA').lastTouched, 91000);
  const { seen } = opened.sync(9, [{ targetId: 'AAA', url: 'https://a/' }, { targetId: 'CCC', url: 'https://c/' }], 5000);
  assert.deepEqual(opened.list(9).map(o => o.targetId), ['AAA']);
  assert.equal(seen.get('CCC'), 5000);
  assert.equal(opened.sync(9, [{ targetId: 'AAA', url: 'https://a/' }, { targetId: 'CCC', url: 'https://c/' }], 9000).seen.get('CCC'), 5000);
  assert.equal(opened.sync(9, [{ targetId: 'CCC', url: 'https://c/next' }], 9000).seen.get('CCC'), 9000); // moved: clock restarts
  opened.forget(9, 'AAA');
  assert.equal(opened.get(9, 'AAA'), null);
});
