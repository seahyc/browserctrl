import './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { shortHelp, fullHelp, TOPICS, topicHelp, commandHelp, fullSections } from '../lib/help.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'browserctrl.mjs');
const vars = { browsers: ['dia', 'chrome'], maxRepeats: 200, pageCap: { text: 6000, items: 200, rows: 500 }, maxParallel: 4 };
const full = fullHelp(vars);
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: process.env });

test('default help is short: under 1.5 KB, with the core commands and where the rest lives', () => {
  const short = shortHelp();
  assert.ok(Buffer.byteLength(short) < 1500, `${Buffer.byteLength(short)} bytes`);
  for (const needle of ['open <url> --id', 'click <tab>', 'do <tab>', 'help <topic>', 'commands|all', 'no/false', 'BROWSERCTRL_AGENT_ID']) {
    assert.ok(short.includes(needle), needle);
  }
  assert.ok(!short.includes('--for-vault'), 'detailed flags belong to the topics');
});

test('topics answer on demand from the full text', () => {
  assert.ok(full.length > 15000);
  const sections = fullSections(full);
  for (const topic of ['connect', 'captcha', 'recipes', 'read', 'act', 'navigate', 'tabs', 'unix', 'scripting']) {
    assert.ok(sections[topic]?.length, topic);
    assert.ok(topicHelp(full, topic).length > 100, topic);
  }
  assert.ok(topicHelp(full, 'all').length === full.length);
  assert.ok(topicHelp(full, 'commands').split('\n').filter(l => /^    browserctrl /.test(l)).length > 40);
  assert.equal(topicHelp(full, 'no-such-topic'), null);
  assert.ok(TOPICS.includes('commands') && TOPICS.includes('all'));
});

test('command help picks the command\'s lines, not the whole manual', () => {
  const click = commandHelp(full, 'click');
  assert.match(click, /browserctrl click <tab> "Save"/);
  assert.match(click, /--intent/);
  assert.ok(Buffer.byteLength(click) < 2000);
  const d = commandHelp(full, 'do');
  assert.match(d, /--resume/);
  assert.ok(Buffer.byteLength(d) < 4000);
  assert.equal(commandHelp(full, 'no-such-command'), null);
});

test('the CLI prints short help by default, per-topic and per-command help on request', () => {
  const def = cli('help');
  assert.equal(def.status, 0);
  assert.ok(Buffer.byteLength(def.stdout) < 1500);
  const flagHelp = cli('click', '--help');
  assert.equal(flagHelp.status, 0);
  assert.match(flagHelp.stdout, /browserctrl click <tab> "Save"/);
  assert.ok(Buffer.byteLength(flagHelp.stdout) < 2000);
  const topic = cli('help', 'do');
  assert.equal(topic.status, 0);
  assert.match(topic.stdout, /--repeat 'click Next'/);
  const all = cli('help', 'all');
  assert.equal(all.status, 0);
  assert.ok(all.stdout.length > 15000);
  const bad = cli('help', 'no-such-topic');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Unknown help topic "no-such-topic"\. Topics: /);
});

test('help does not need a browser or a daemon', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', env: { ...process.env, BROWSERCTRL_BROWSER: '' } });
  assert.equal(r.status, 0);
  assert.ok(Buffer.byteLength(r.stdout) < 1500);
});
