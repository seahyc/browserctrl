// Captchas on a tab: detect, try the kinds that are a plain drag, else hand
// the tab to the human and wait for it to clear.
//
// Alibaba's "drag to the far right" slider (the nc_ widget on Taobao and Tmall
// login and verification pages) is attempted once with a trusted mouse drag.
// Other kinds can be tried by optional solver plugins (below), which nothing loads unless
// the user installs one. Everything else, and every failed attempt, goes to the human: the tab comes to the front, a
// sound and notification name the site, an optional phone ping runs, and the
// agent resumes as soon as the challenge is gone.
//
// Every challenge seen starts a cool-down for its site (lib/cooldown.mjs);
// seeing it gone ends the cool-down.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { setting, flag, configPath } from './config.mjs';
import { agentId, runtimePath } from './env.mjs';
import { browserBundle, postNotice, clearNotice } from './notify.mjs';
import * as ops from './ops.mjs';
import * as cooldown from './cooldown.mjs';

// Solver plugins: .mjs modules in <config>/plugins/ or listed (comma-separated paths) in
// BROWSERCTRL_CAPTCHA_PLUGINS. browserctrl ships none. A plugin exports:
//   name                      a short id ("jigsaw")
//   detectSource(api)         optional: an in-page expression returning { kind, ... } or null,
//                             tried after the built-in kinds that are not a plain drag
//   kinds                     the kinds it can attempt
//   solve(conn, targetId, found, { url, focus, api })   one attempt; returns { attempted, ... }
//   cli(args, api)            optional: `browserctrl captcha <name> …`
// Plugins get what they need through api rather than importing browserctrl's files, so they
// can live anywhere. A plugin decides itself whether a site is opted in.
const API = { ops, cooldown, setting, configPath, sleep: ms => new Promise(r => setTimeout(r, ms)) };
let loaded = null;
export async function plugins() {
  if (loaded) return loaded;
  const files = [];
  try { for (const f of fs.readdirSync(configPath('plugins')).sort()) if (/\.m?js$/.test(f)) files.push(path.join(configPath('plugins'), f)); } catch {}
  for (const f of String(setting('CAPTCHA_PLUGINS') || '').split(',').map(s => s.trim()).filter(Boolean)) files.push(path.resolve(f));
  loaded = [];
  for (const file of files) {
    try {
      const m = await import(pathToFileURL(file).href);
      if (m.name && typeof m.solve === 'function') loaded.push({ file, name: m.name, kinds: m.kinds || [], detectSource: m.detectSource, solve: m.solve, cli: m.cli });
    } catch (e) { loaded.push({ file, error: e.message }); }
  }
  return loaded;
}
export const pluginApi = API;

// What a page's address says it is: 'bot-check' (…/captcha, …/verify/human, …/challenge),
// 'account-step' (the owner proving who they are: …/signin/challenge/pk, …/login/challenge/totp)
// or null. Sign-in flows call their password, passkey and two-step screens "challenges" too, and
// those are not a sign that the site distrusts the browser. Only a known way of proving identity
// under a sign-in address counts as one, so an unfamiliar challenge (…/signin/challenge/recaptcha)
// is still a check. Self-contained: detectSource also runs it in the page.
export function addressKind(pathname) {
  const p = String(pathname || '').toLowerCase();
  if (/\/(captcha|bot-?check|security-check)(\/|$)|\/verify\/(captcha|traffic|human|bot)/.test(p)) return 'bot-check';
  if (!/\/challenge(\/|$)/.test(p)) return null;
  // Google's short names: pk passkey, sk security key, az and dp device prompt, ipp and ipe a code
  // by phone or email, iap phone number, bc backup code, ootp and skotp offline codes, kpp and kpe known phone/email.
  const step = /\/(sign-?in|log-?in|account|accounts|auth|authn|sso|mfa|2fa|two-?factor|session|sessions)\/(.*\/)?challenge\/(pk|sk|az|dp|ipp|ipe|iap|bc|ootp|skotp|kpp|kpe|pwd|password|passkey|passkeys|webauthn|fido2?|security-?key|selection|select|totp|otp|mfa|2fa|two-?factor|sms|email|phone|push|authenticator|backup-?codes?|recovery-?codes?)(\/|$)/;
  return step.test(p) && !/captcha|robot|puzzle/.test(p) ? 'account-step' : 'bot-check';
}

// Runs in the page. Looks in the main frame and same-origin frames, returning
// page coordinates for the slider handle and its track when there is one.
const detectSource = extraSources => `(() => {
  const SLIDER = '#nc_1_n1z, .nc_iconfont.btn_slide, .btn_slide';
  const TRACK = '#nc_1__scale_text, .nc_scale, .nc-lang-cnt';
  const WORDS = /拖动到最右边|请按住滑块|滑动验证|拖动滑块完成拼图|slide to verify|slide to complete|complete the puzzle|drag the slider|verify you are human|security check|performing security verification|checking (if the site connection is secure|your browser)|verifying you are human/i;
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const frames = [{ doc: document, dx: 0, dy: 0 }];
  for (const f of document.querySelectorAll('iframe')) {
    try { const r = f.getBoundingClientRect(); if (f.contentDocument) frames.push({ doc: f.contentDocument, dx: r.left, dy: r.top }); } catch {}
  }
  for (const { doc, dx, dy } of frames) {
    const handle = [...doc.querySelectorAll(SLIDER)].find(visible);
    if (!handle) continue;
    const track = handle.closest(TRACK) || handle.parentElement;
    const h = handle.getBoundingClientRect(), t = track.getBoundingClientRect();
    return { kind: 'alibaba-slider', handle: { x: dx + h.left + h.width / 2, y: dy + h.top + h.height / 2 }, trackEnd: dx + t.right };
  }
  for (const extra of [${extraSources.join(', ')}]) if (extra) return extra;
  // Many sites embed an invisible hCaptcha/reCAPTCHA frame (0x0, or visibility:hidden);
  // only a frame a person can actually see is a challenge.
  const shown = f => { const r = f.getBoundingClientRect(), cs = getComputedStyle(f); return r.width >= 100 && r.height >= 60 && cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.1 && r.bottom > 0 && r.top < innerHeight; };
  // A page whose address says it is a check (…/captcha, …/challenge, …/verify/captcha) is one,
  // unless it is a step of signing in: its address names one, or a bare …/challenge asks for a
  // password or a one-time code. A captcha picture in view makes it a check all the same; the
  // rules below (a captcha frame, the words of a check) apply to sign-in steps as to any page.
  const address = (${addressKind})(location.pathname);
  if (address) {
    const asksOwner = () => /\\/challenge(\\/|$)/i.test(location.pathname) && !/captcha|bot-?check|security-check|\\/verify\\/(traffic|human|bot)|robot|puzzle/i.test(location.pathname) &&
      [...document.querySelectorAll('input[type=password], input[autocomplete~="one-time-code"]')].some(visible);
    const picture = () => [...document.querySelectorAll('img[src*="captcha" i], img[id*="captcha" i]')].some(shown);
    if ((address === 'bot-check' && !asksOwner()) || picture()) return { kind: 'verification-page' };
  }
  if ([...document.querySelectorAll('iframe')].some(f => /captcha|punish|verify|baxia/i.test(f.src) && shown(f))) return { kind: 'framed-challenge' };
  const text = (document.body && document.body.innerText || '').slice(0, 5000);
  // A managed check page (Cloudflare's "Just a moment…"): it often clears by itself or on a reload.
  if (/^(just a moment|attention required)/i.test(document.title) || /performing security verification|checking (if the site connection is secure|your browser)/i.test(text)) return { kind: 'interstitial' };
  if (WORDS.test(text)) return { kind: 'unknown-challenge' };
  return null;
})()`;

export async function detect(conn, targetId) {
  const extra = (await plugins()).filter(p => typeof p.detectSource === 'function').map(p => { try { return `(() => { try { return ${p.detectSource(API)}; } catch (e) { return null; } })()`; } catch { return 'null'; } });
  return ops.evaluate(conn, targetId, detectSource(extra), { timeoutMs: 8000 });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const easeOut = t => 1 - (1 - t) ** 3;

// One drag from the handle to just past the track end, decelerating like a hand.
async function dragSlider(conn, targetId, { handle, trackEnd }, rand = Math.random) {
  const send = (type, x, y) => conn.send(targetId, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, buttons: type === 'mouseReleased' ? 0 : 1 });
  const endX = trackEnd + 4;
  await conn.send(targetId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: handle.x - 30, y: handle.y + 8 });
  await sleep(120 + rand() * 120);
  await conn.send(targetId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: handle.x, y: handle.y });
  await send('mousePressed', handle.x, handle.y);
  const steps = 28 + Math.floor(rand() * 10);
  for (let i = 1; i <= steps; i++) {
    const x = handle.x + (endX - handle.x) * easeOut(i / steps);
    const y = handle.y + (rand() - 0.5) * 3;
    await send('mouseMoved', Math.round(x), Math.round(y));
    await sleep(12 + rand() * 18);
  }
  await sleep(80 + rand() * 120);
  await send('mouseReleased', endX, handle.y);
}

const LABEL = {
  'alibaba-slider': 'slider check', 'jigsaw-slider': 'puzzle slider', 'verification-page': 'verification page',
  'framed-challenge': 'verification challenge', 'unknown-challenge': 'verification challenge', interstitial: 'bot check page',
  blocked: 'block for unusual traffic',
};
const label = kind => LABEL[kind] || 'verification challenge';

// One line for read and text: what is in the way and the one command that deals with it, so
// an agent does not re-read a bot check page until its time runs out.
export async function notice(conn, targetId, tab) {
  const found = await detect(conn, targetId).catch(() => null);
  if (!found) return null;
  const trouble = await pageUrl(conn, targetId).then(u => (u ? ops.siteTrouble(u) : null)).catch(() => null);
  return `⚠ This page is a ${label(found.kind)}, not the site. Run: browserctrl captcha ${tab} (waits for it to clear and hands it to a person if needed). If it comes back after that, the site is refusing automated browsers: report that instead of retrying.${trouble ? ` ${trouble}` : ''}`;
}

const pageUrl = (conn, targetId) => ops.evaluate(conn, targetId, 'location.href', { timeoutMs: 5000 }).catch(() => null);

// Is `name` an executable on PATH? Checked in-process so a missing notifier costs nothing.
function onPath(name, { platform = process.platform, env = process.env } = {}) {
  const win = platform === 'win32';
  const dirs = String(env.PATH || env.Path || '').split(win ? ';' : ':').filter(Boolean);
  const exts = win ? ['', ...String(env.PATHEXT || '.EXE;.CMD').split(';')] : [''];
  return dirs.some(d => exts.some(x => { try { return fs.statSync(path.join(d, name + x)).isFile(); } catch { return false; } }));
}

// The commands that make a sound and show a desktop notification, per system, as
// [command, args, env] triples. Nothing is run here, so each system's choice can be tested.
// BROWSERCTRL_NOTIFY=0 silences everything; BROWSERCTRL_NOTIFY_SOUND picks a sound file, or 0 for none.
// On macOS, with agent-notify installed (now kaypoh, https://github.com/seahyc/kaypoh; the shared notification
// layer for every agent tool), a handoff posts one urgent notice under a stable key: it replaces
// an earlier notice for the same tab instead of stacking, `click` = { argv, activate } opens the
// tab when clicked, and withdrawCommands() removes it once the handoff ends. The notice carries
// its own sound. `extra` adds agent-notify options (kind, buttons). Without agent-notify an
// AppleScript notification and afplay are used.
// The notifier command: kaypoh, or agent-notify (its name before the rename), or null.
export const noticeProgram = has => ['kaypoh', 'agent-notify'].find(n => has(n)) || null;

export function alertCommands(message, { platform = process.platform, env = process.env, has = n => onPath(n, { platform, env }), click = null, title = 'Needs you', key = null, extra = [] } = {}) {
  if (!flag('NOTIFY', true, env)) return [];
  const sound = setting('NOTIFY_SOUND', env);
  const out = [];
  if (platform === 'darwin') {
    const plain = ['osascript', ['-e', `display notification ${JSON.stringify(message)} with title "browserctrl"`]];
    const chime = sound !== '0' ? ['afplay', [sound ?? '/System/Library/Sounds/Glass.aiff']] : null;
    const program = noticeProgram(has);
    if (program) {
      const action = click ? [...(click.activate ? ['--activate', click.activate] : []), '--run', ...click.argv] : [];
      const keyed = key ? ['--key', key] : [];
      out.push([program, ['post', '--source', 'browserctrl', '--title', title, '--message', message, '--urgency', 'urgent', ...keyed, ...action, ...extra], null, plain]);
      return out;
    }
    out.push(plain);
    if (chime) out.push(chime);
  } else if (platform === 'win32') {
    // A balloon from a short-lived hidden PowerShell: it never blocks the agent. The text goes in
    // through the environment, so quotes in it cannot break the script.
    const play = sound && sound !== '0' ? '(New-Object System.Media.SoundPlayer $env:BROWSERCTRL_ALERT_SOUND).PlaySync()' : sound === '0' ? '' : '[console]::beep(880,300)';
    const script = "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;" +
      "$n=New-Object System.Windows.Forms.NotifyIcon;$n.Icon=[System.Drawing.SystemIcons]::Information;$n.Visible=$true;" +
      "$n.ShowBalloonTip(10000,'browserctrl',$env:BROWSERCTRL_ALERT_TEXT,'Info');" + play + ";Start-Sleep -Seconds 10;$n.Dispose()";
    out.push(['powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { BROWSERCTRL_ALERT_TEXT: message, BROWSERCTRL_ALERT_SOUND: sound ?? '' }]);
  } else {
    if (has('notify-send')) out.push(['notify-send', ['--app-name=browserctrl', 'browserctrl', message]]);
    // Linux has no standard alert sound, so one plays only when a file is named.
    if (sound && sound !== '0') {
      const player = ['paplay', 'aplay', 'afplay'].find(has);
      if (player) out.push([player, [sound]]);
    }
  }
  return out;
}

// What a click on the handoff notification does: select this tab (as the same agent, so its
// claim allows it) and bring the browser forward. Absolute paths: a click runs outside any shell.
export function focusClick(port, targetId, { node = process.execPath, owner = agentId(), bin = fileURLToPath(new URL('../bin/browserctrl.mjs', import.meta.url)) } = {}) {
  if (!Number.isInteger(port) || !targetId) return null;
  return {
    argv: ['/usr/bin/env', `BROWSERCTRL_AGENT_ID=${owner}`, node, bin, 'focus', targetId, '--port', String(port)],
    activate: browserBundle(port),
  };
}

function run([cmd, args, extraEnv, fallback]) {
  try {
    const child = execFile(cmd, args, { env: extraEnv ? { ...process.env, ...extraEnv } : process.env, windowsHide: true },
      error => { if (error && fallback) run(fallback); });
    child.on('error', () => {});
  } catch { if (fallback) run(fallback); }
}

// Withdraw a keyed notice once its handoff is over (solved, reloaded away, or given up).
export function withdrawCommands(key, { platform = process.platform, env = process.env, has = n => onPath(n, { platform, env }) } = {}) {
  const program = noticeProgram(has);
  if (!key || platform !== 'darwin' || !flag('NOTIFY', true, env) || !program) return [];
  return [[program, ['clear', '--source', 'browserctrl', '--key', key]]];
}

function alertHuman(message, options = {}) {
  for (const command of alertCommands(message, options)) run(command);
}

function withdrawAlert(key) {
  for (const command of withdrawCommands(key)) run(command);
}

// Optional phone ping: BROWSERCTRL_NOTIFY_CMD runs through the shell with the
// message as its last argument ("$1"), so it may carry its own arguments.
// browserctrl never sends anything itself.
export function ping(message, cmd = setting('NOTIFY_CMD')) {
  if (!cmd) return Promise.resolve(null);
  return new Promise(resolve => {
    const child = process.platform === 'win32'
      ? execFile(cmd, [message], { shell: true, timeout: 30000 }, e => resolve(e ? `failed: ${e.message}` : 'sent'))
      : execFile('/bin/sh', ['-c', `${cmd} "$1"`, 'browserctrl-notify', message], { timeout: 30000 }, e => resolve(e ? `failed: ${e.message}` : 'sent'));
    child.on('error', e => resolve(`failed: ${e.message}`));
  });
}

// Hand the tab to the human: bring it to the front, sound, notify, ping, then
// poll until the challenge is gone. Resolves with how long the human took;
// throws when the wait runs out.
export async function handoff(conn, targetId, { found, url, timeoutMs = 300000, pollMs = 1000, focus = true, reloadOnTimeout = true } = {}) {
  url ||= await pageUrl(conn, targetId);
  found ||= await detect(conn, targetId);
  if (!found) { cooldown.clear(url); return { captcha: null }; }
  const site = cooldown.siteOf(url) || 'the page';
  const message = `${site} shows a ${label(found.kind)}. The tab is in front: solve it and the agent carries on (waiting up to ${Math.round(timeoutMs / 60000) || 1} min).`;
  if (focus) await ops.focus(conn, targetId).catch(() => {});
  const key = flagKey(url);
  const kind = label(found.kind);
  alertHuman(message, { click: focusClick(conn?.port, targetId), title: `🧩 ${site} needs a human check`, key,
    extra: ['--kind', 'browser-handoff', ...TAB_BUTTONS] });
  const pinged = ping(message);
  const started = Date.now();
  const deadline = started + timeoutMs;
  // Withdrawn only once cleared: a handoff that runs out of time leaves the notice, because
  // the site still needs the person.
  const result = await waitForHuman();
  withdrawAlert(key);
  return result;
  async function waitForHuman() {
  try {
    while (Date.now() < deadline) {
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      const still = await detect(conn, targetId).catch(() => found);
      if (!still) {
        cooldown.clear(url);
        return { captcha: found.kind, solvedBy: 'human', waitedMs: Date.now() - started };
      }
    }
  } finally {
    await Promise.race([pinged, sleep(3000)]);
  }
  // Not cleared in time: a managed check page (Cloudflare's "Just a moment…") often passes on
  // a fresh load, so try one reload, as a person would. A puzzle is not reloaded: that only
  // serves a new puzzle and looks more like a bot.
  const reloads = reloadOnTimeout && found.kind === 'interstitial';
  if (reloads) {
    await ops.reload(conn, targetId, { timeoutMs: 30000 }).catch(() => {});
    for (const end = Date.now() + 5000; Date.now() < end;) {
      if (!(await detect(conn, targetId).catch(() => found))) { cooldown.clear(url); return { captcha: found.kind, solvedBy: 'reload', waitedMs: Date.now() - started }; }
      await sleep(Math.min(pollMs, 500));
    }
  }
  const cool = cooldown.active(url);
  throw Object.assign(new Error(`The ${found.kind} on ${site} (tab ${targetId.slice(0, 8)}) was not cleared within ${Math.round(timeoutMs / 1000)}s.` +
    (reloads ? ' A reload did not clear it either.' : '') +
    (cool ? ` ${site} is cooling down until ${new Date(cool.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}; do not retry into the challenge.` : '')), { challenge: found });
  }
}

// Wait up to a few seconds for an attempted challenge to go away.
async function clearedSoon(conn, targetId, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    await sleep(300);
    if (!(await detect(conn, targetId).catch(() => true))) return true;
  }
  return false;
}

// Look at a tab after a load: record a challenge (starting the site's
// cool-down) or, when there is none, end any cool-down for the site.
// A page that refuses the visit because the traffic looks automated or unusual (not a puzzle a
// person can solve here). Only a heading, the title or a short page counts, so an article that
// mentions "access denied" does not. The agent's own flow is unchanged: `do` stops at a hard
// block (search-outcome.mjs); this only tells the person.
const BLOCK_EXPR = `(() => {
  const text = (document.body && document.body.innerText || '').replace(/\\s+/g, ' ').trim();
  const heads = [document.title, ...[...document.querySelectorAll('h1,h2,[role=heading]')].map(e => e.innerText)].join(' ');
  const re = /unusual traffic|automated (queries|requests|access)|(you have been|you are|you've been) blocked|access (to this page )?(has been |is )?denied|request (was |has been )?(blocked|denied)|access (has been |is )?restricted|press (&|and) hold|suspicious activity|too many requests|unusual activity/i;
  const m = heads.match(re) || (text.length < 3500 && text.match(re));
  if (m) return { message: m[0] };
  const status = performance.getEntriesByType('navigation')[0]?.responseStatus;
  return status === 403 || status === 429 ? { message: 'HTTP ' + status } : null;
})()`;
export const detectBlock = (conn, targetId) => ops.evaluate(conn, targetId, BLOCK_EXPR, { timeoutMs: 5000 });

// Sites with a flag notice showing, so a clean load withdraws it without a process per load.
const FLAGGED = () => runtimePath('flag-notices.json');
function flagged() { try { return JSON.parse(fs.readFileSync(FLAGGED(), 'utf8')); } catch { return {}; } }
function setFlagged(key, on) {
  const all = flagged();
  if (on) all[key] = Date.now(); else delete all[key];
  try { fs.mkdirSync(path.dirname(FLAGGED()), { recursive: true }); fs.writeFileSync(FLAGGED(), JSON.stringify(all)); } catch {}
}

// A site that starts flagging the browser (a challenge, or a block for unusual traffic) also
// tells the person once, with a click that opens the tab; the notice goes when the site clears.
export async function observe(conn, targetId, { notify = flagNotice, unnotify = withdrawFlagNotice } = {}) {
  const [found, url] = await Promise.all([detect(conn, targetId).catch(() => null), pageUrl(conn, targetId)]);
  if (!url || !/^https?:/.test(url)) return null;
  if (!found) {
    const block = await detectBlock(conn, targetId).catch(() => null);
    if (block) { notify(conn?.port, targetId, url, 'blocked'); return null; }
    if (cooldown.clear(url) | (flagKey(url) in flagged())) unnotify(url);
    return null;
  }
  const isNew = !cooldown.active(url);
  const entry = cooldown.record(url, { kind: found.kind });
  if (isNew) notify(conn?.port, targetId, url, found.kind);
  return { ...found, url, cooldown: entry };
}

// One notice per site, shared with the handoff notice so the two replace each other.
export const flagKey = url => `challenge-${(cooldown.siteOf(url) || 'page').replace(/[^a-z0-9.-]/gi, '_')}`;

// Buttons on a notice that points at a tab: open it, or be reminded in 10 minutes.
const TAB_BUTTONS = ['--button', 'go=🧭 Open the tab', '--button', 'snooze'];

export function flagNotice(port, targetId, url, kind, { post = postNotice, mark = setFlagged } = {}) {
  const site = cooldown.siteOf(url) || 'A site';
  const click = focusClick(port, targetId);
  const action = click ? [...(click.activate ? ['--activate', click.activate] : []), '--run', ...click.argv] : [];
  const blocked = kind === 'blocked';
  const title = blocked ? `🚧 ${site} blocked the browser` : `🧩 ${site} needs a human check`;
  const message = blocked ? 'It flagged the browser as unusual traffic. An agent may need you to step in.'
    : `It's showing a ${label(kind)}. An agent may need you to step in.`;
  const posted = post(['--title', title, '--message', message, '--urgency', 'urgent', '--key', flagKey(url), '--if-new',
    '--kind', 'browser-handoff', ...action, ...TAB_BUTTONS]);
  if (posted) mark(flagKey(url), true);
  return posted;
}

export function withdrawFlagNotice(url, { clear = clearNotice, mark = setFlagged } = {}) {
  mark(flagKey(url), false);
  return clear(flagKey(url));
}

// Detect and clear a captcha on the tab. Returns how it cleared, or throws when
// it was not cleared in time (or at once, with handoff: false).
export async function solve(conn, targetId, { timeoutMs = 300000, attempt = true, pollMs = 1000, handoff: handOff = true, focus = true } = {}) {
  const found = await detect(conn, targetId);
  const url = await pageUrl(conn, targetId);
  if (!found) { cooldown.clear(url); return { captcha: null }; }
  cooldown.record(url, { kind: found.kind });
  const extra = {};
  if (attempt && found.kind === 'alibaba-slider') {
    await dragSlider(conn, targetId, found);
    for (let i = 0; i < 10; i++) {
      await sleep(300);
      if (!(await detect(conn, targetId))) { cooldown.clear(url); return { captcha: found.kind, solvedBy: 'auto' }; }
    }
  }
  const plugin = (await plugins()).find(p => p.kinds?.includes(found.kind));
  if (plugin) {
    if (!attempt) extra.solver = 'not attempted';
    else {
      try {
        const r = await plugin.solve(conn, targetId, found, { url, focus, api: API });
        if (r?.attempted && await clearedSoon(conn, targetId)) { cooldown.clear(url); return { captcha: found.kind, solvedBy: plugin.name, solver: r }; }
        extra.solver = r?.attempted ? { plugin: plugin.name, ...r, failed: true } : { plugin: plugin.name, ...r };
      } catch (e) { extra.solver = { plugin: plugin.name, failed: true, error: e.message }; }
    }
  }
  if (!handOff) {
    const cool = cooldown.active(url);
    throw Object.assign(new Error(`A ${found.kind} blocks tab ${targetId.slice(0, 8)} on ${cooldown.siteOf(url)}; handoff was skipped.` +
      (cool ? ` The site is cooling down until ${new Date(cool.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : '') +
      ` Hand it to the human with: browserctrl captcha ${targetId.slice(0, 8)}`), { challenge: found });
  }
  try {
    return { ...(await handoff(conn, targetId, { found, url, timeoutMs, pollMs, focus })), ...extra };
  } catch (e) { throw Object.assign(e, extra); }
}
