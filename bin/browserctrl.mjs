#!/usr/bin/env node
// CLI frontend. Thin: parse args, call lib/ops, print. No protocol logic here.
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { connect } from '../lib/daemon.mjs';
import * as timing from '../lib/client-timing.mjs';
import { listBrowsers, requireBrowser, httpGetJson } from '../lib/discovery.mjs';
import { relaunchWithDebugPort, planLaunch, planDirectLaunch, startDetached, realProfileLaunchDecision } from '../lib/launch.mjs';
import { safariCLI } from '../lib/safari-frontend.mjs';
import { BROWSERS, PORT_TO_KEY } from '../lib/env.mjs';
import * as gc from '../lib/gc.mjs';
import * as opened from '../lib/opened.mjs';
import { diagnose } from '../lib/diagnostics.mjs';
import { captureConnections } from '../lib/connection-capture.mjs';
import * as ops from '../lib/ops.mjs';
import { waitForBackgroundReady } from '../lib/readiness.mjs';
import * as ext from '../lib/ext.mjs';
import {planNativeGroup} from '../lib/tab-control.mjs';
import {getNativeTabAdapter} from '../lib/adapters/index.mjs';
import * as claims from '../lib/claims.mjs';
import * as currentTab from '../lib/current-tab.mjs';
import * as state from '../lib/state.mjs';
import * as annotations from '../lib/annotations.mjs';
import { ensureRunning, bridgeFetch, bridgeToken, BRIDGE_PORT } from '../lib/bridge.mjs';
import { listRecipes, loadRecipe, runRecipe, findRecipes, listTaps, tapAdd, tapUpdate, tapRemove } from '../lib/recipes.mjs';
import { createStore } from '../lib/exemplars.mjs';
import * as captcha from '../lib/captcha.mjs';
import * as cooldown from '../lib/cooldown.mjs';
import * as profiles from '../lib/profiles.mjs';
import * as jev from '../lib/jev.mjs';
import { setting, number, dirs, configPath, migrateLegacy, legacyMoves, requireNode } from '../lib/config.mjs';
import { agentId } from '../lib/env.mjs';
import { itemsExpression, formatItems } from '../lib/items.mjs';
import { formatRead, deepTextExpression } from '../lib/refs.mjs';
import { runSteps, formatSteps, PAGE_PARAMS, formatParams, mainLinks } from '../lib/steps.mjs';
import { resumeLines } from '../lib/do/resume.mjs';
import { norm } from '../lib/do/context.mjs';
import { commits } from '../lib/commit.mjs';
import * as prefetch from '../lib/prefetch.mjs';
import { visit, formatVisits } from '../lib/visit.mjs';
import * as show from '../lib/show.mjs';
import * as trace from '../lib/trace.mjs';
import * as notes from '../lib/notes.mjs';
import * as site from '../lib/site.mjs';
import * as rec from '../lib/rec.mjs';
import * as readtokens from '../lib/readtokens.mjs';
import * as finder from '../lib/find.mjs';
import * as usageLog from '../lib/usage-log.mjs';
import * as recording from '../lib/recording.mjs';
import { page } from '../lib/page/index.mjs';
import { EXIT, exitCodeFor, exitError, safariResultCode } from '../lib/exit-codes.mjs';
import { guardStream, redactionOn } from '../lib/credentials.mjs';
import { writeEvalResult } from '../lib/eval-out.mjs';

// Credential-shaped strings never reach the caller's terminal (lib/credentials.mjs): a page
// that shows a new API token once would otherwise put it into read, text, eval and do output.
if (redactionOn()) {
  let noted = false;
  const onRedact = () => {
    if (noted) return;
    noted = true;
    process.stderr.write('note: redacted credential-shaped text in this output. To keep a secret a page shows once, use agent-vault protected capture (references/vault-fill.md); to keep an eval result intact without printing it, use eval --out <file>; BROWSERCTRL_REDACT=0 turns this off.\n');
  };
  guardStream(process.stdout, { onRedact });
  guardStream(process.stderr, { onRedact });
}
import { MAX_REPEATS } from '../lib/steps.mjs';
import { PAGE_CAP } from '../lib/collect.mjs';
import { isRef, refName } from '../lib/ref-syntax.mjs';
import { resolve as resolveArgs, checkFlags, THEN_FLAGS, ACTION_FLAGS, MAX_PAUSE_MS } from '../lib/cli-flags.mjs';

// Commands that act on a page take a still when their tab is being recorded; reads
// only when the page moved on since the last one.
const STILL_ACT = new Set(['nav', 'back', 'forward', 'reload', 'refresh', 'click', 'hover', 'drag', 'type', 'key', 'fill', 'select', 'upload', 'scroll', 'scroll-to', 'act', 'captcha']);
const STILL_READ = new Set(['read', 'items', 'text', 'check']);

// Commands that take a target as a ref, a stable id or a CSS selector.
const TARGET_CMDS = new Set(['click', 'hover', 'fill', 'select', 'scroll-to', 'upload']);
// "#id", ".class", "[attr]", "tag#id", "div > a", "input[name=q]": not words.
const looksLikeSelector = p => /^[#.\[*]/.test(p) ||
  /^(a|button|input|select|textarea|div|span|li|ul|ol|label|form|img|svg|nav|section|main|header|footer|p|h[1-6]|table|tr|td|th|option|summary|details|dialog)([#.\[:]|\s*[>~+])/.test(p);

// Anything the page's own querySelectorAll accepts and that reads as a selector: CSS punctuation,
// a custom element (its name always has a hyphen), or a tag name that matches something. Plain
// words ("Submit") are valid selectors too, but match nothing and have no selector syntax.
async function selectorOnPage(conn, targetId, p) {
  const syntax = /[#.\[\]:>~+*=()]/.test(p) || /(^|[\s>~+])[a-z][a-z0-9]*-[a-z0-9-]*/.test(p);
  const count = await ops.evaluate(conn, targetId, `(() => { try { return document.querySelectorAll(${JSON.stringify(p)}).length; } catch { return -1; } })()`).catch(() => -1);
  if (count < 0) return false;
  return syntax || (count > 0 && /^[a-z][a-z0-9]*$/.test(p));
}

// Before a read: wait for skeletons and spinners to clear (up to 8 s) so the page is read
// finished, not mid-load. --no-wait skips; BROWSERCTRL_READ_WAIT_MS changes the limit.
async function waitToRead(conn, targetId, flags, { quiet = false } = {}) {
  if (flags['no-wait'] || flags.wait === false) return null;
  const st = await ops.settle(conn, targetId, { timeoutMs: number('READ_WAIT_MS', 8000) });
  const note = ops.describeSettle(st);
  if (note && !quiet) console.error(`(${note})`);
  return st;
}

// --recover: a read of a page that stopped responding recovers it (stops its script and
// reloads; failing that restarts its renderer; failing that replaces the tab) and reads it
// once more. Without the flag the error says why it stopped and what to run.
async function recovering(conn, targetId, flags, read) {
  try { return await read(targetId); }
  catch (e) {
    if (!flags.recover || e.code !== 'timeout' || !['hung', 'crashed'].includes(e.diagnosis?.kind)) throw e;
    const rc = await recoverTab(conn, targetId);
    const r = await read(rc.targetId || targetId);
    const note = `the page had stopped responding (${e.diagnosis.kind}); --recover ${recoveryNote(rc)}`;
    if (r && typeof r === 'object' && !Array.isArray(r)) { r.recovered = note; if (rc.replaced) r.recoveredTab = rc.tab; }
    else console.error(`(${note})`);
    return r;
  }
}

// ops.recoverTab, plus what the CLI keeps per tab: a recording of a tab that had to be
// replaced is closed off, with the command to continue it on the new tab.
async function recoverTab(conn, targetId, opts) {
  const recording = rec.get(targetId);
  const rc = await ops.recoverTab(conn, targetId, opts);
  if (rc.replaced && recording) {
    rec.update(targetId, null);
    try { rec.finish(recording.dir); } catch {}
    rc.recording = `recording ${recording.dir} stopped with the old tab; continue it: browserctrl rec start ${rc.tab} --out ${recording.dir}`;
  }
  return rc;
}
function recoveryNote(rc) {
  return rc.replaced
    ? `replaced the tab: ${rc.oldTab} is closed and the page is open in tab ${rc.tab}; use ${rc.tab} from now on (old refs are gone)${rc.recording ? `. ${rc.recording}` : ''}`
    : `${rc.recovered} it`;
}

// The action line a recording shows for a command: what was done, to what.
function actionLabel(cmd, positional, flags) {
  // `click <tab> ref_9` and `fill <tab> ref_9 "text"` name their target positionally.
  const posTarget = TARGET_CMDS.has(cmd) && !flags.intent && !flags.ref && !flags.selector && positional[2] !== undefined &&
    (isRef(positional[2]) || looksLikeSelector(String(positional[2]))) ? String(positional[2]) : '';
  const what = flags.intent ? `"${flags.intent}"` : flags.ref || flags.selector || posTarget || (flags.x !== undefined ? `(${flags.x}, ${flags.y})` : '');
  const value = flags.value ?? (['fill', 'type'].includes(cmd) ? positional.slice(posTarget ? 3 : 2).join(' ') : '');
  const rest = ['nav', 'key'].includes(cmd) ? positional[2] : cmd === 'act' ? (flags.steps ?? positional.slice(2).join(' ')) : '';
  return [cmd, what, rest, value !== '' && value !== undefined ? `= "${String(value).slice(0, 80)}"` : ''].filter(Boolean).join(' ');
}

const MUTATING = new Set([
  'nav', 'back', 'forward', 'reload', 'refresh', 'focus', 'wake', 'click', 'hover', 'drag', 'type', 'key', 'fill', 'select', 'upload', 'scroll', 'scroll-to', 'close', 'act', 'captcha', 'do',
]);

// --grep/--head/--tail given to a look that has none of its own (read, tabs, find, console…):
// applied to the lines it prints, as a pipe would, with grep's exit 1 when no line matches.
// lib/cli-flags.mjs inferIntent sets them; JSON output is left whole.
function shapeLines(text) {
  const want = flags['output-lines'];
  if (!want || typeof want !== 'object') return text;
  let lines = String(text).split('\n');
  if (want.grep !== undefined) {
    let re;
    try { re = new RegExp(String(want.grep), 'i'); } catch (e) { throw Object.assign(new Error(`Invalid --grep regex: ${e.message}`), { exitCode: EXIT.USAGE }); }
    lines = lines.filter(l => re.test(l));
    if (!lines.length && (!process.exitCode || process.exitCode === EXIT.OK)) process.exitCode = EXIT.NO;
  }
  if (want.head !== undefined) lines = lines.slice(0, Number(want.head));
  if (want.tail !== undefined) lines = lines.slice(-Number(want.tail));
  return lines.join('\n');
}
const out = v => {
  if (typeof v !== 'string' && flags['output-lines']) console.error('(--grep/--head/--tail shape text output; the JSON is printed whole)');
  const s = typeof v === 'string' ? shapeLines(v) : JSON.stringify(v, null, 2);
  if (s !== '' || typeof v !== 'string' || !flags['output-lines']) console.log(s);
};
// One JSON object per line (--jsonl); nothing at all for an empty list.
const outLines = rows => { if (rows.length) process.stdout.write(rows.map(r => JSON.stringify(r)).join('\n') + '\n'); };
// A negative answer (exit 1): the message goes to stderr, so stdout holds only data.
function no(message) {
  process.exitCode = EXIT.NO;
  if (message) console.error(message);
}
// A word for the shell: quoted unless it is plain.
const shellWord = w => /^[\w@%+=:,./-]+$/.test(w) ? w : `'${String(w).replace(/'/g, `'"'"'`)}'`;

// What browserctrl knows about the site the agent is about to drive: recipes (faster than
// the UI), then flow notes. Hints go to stderr so stdout stays parseable.
function hint(url, flags = {}) {
  for (const l of site.hintBlock(url, { notes: !flags['no-notes'] })) console.error(`hint: ${l}`);
}

// After a page load: a challenge starts the site's cool-down; say so on stderr.
async function observe(conn, targetId, res) {
  const found = await captcha.observe(conn, targetId).catch(() => null);
  if (!found) return res;
  console.error(`challenge: ${found.kind} on tab ${targetId.slice(0, 8)}. Cool-down: ${cooldown.describe(found.cooldown)}. ` +
    `Do not reload or retry; hand it to the human with: browserctrl captcha ${targetId.slice(0, 8)}`);
  return { ...res, challenge: found.kind, cooldownUntil: new Date(found.cooldown.until).toISOString() };
}

function cooldownLines() {
  return cooldown.list().map(e => `cool-down: ${cooldown.describe(e)}`);
}

function activityOutput(report, flags) {
  if (flags.json) return out(report);
  return out(report.agents.map(a => {
    const progress = a.total === null ? '' : ` ${a.completed ?? 0}/${a.total}`;
    const tabs = a.tabIds.length ? ` tabs: ${a.tabIds.map(id => id.slice(0, 8)).join(', ')}` : '';
    return `${a.owner} [${a.paused ? 'paused' : 'enabled'}] ${a.intent || '(task not described)'}${progress}${tabs}` +
      a.warnings.map(w => `\n  Warning: ${w}`).join('');
  }).join('\n') || '(no agent activity)');
}

function activityDetails(flags) {
  return {owner: flags.owner, intent: flags.intent,
    ...(flags.completed === undefined ? {} : {completed: Number(flags.completed)}),
    ...(flags.total === undefined ? {} : {total: Number(flags.total)})};
}

function usage() {
  return `browserctrl — browser control

  Pick a browser first. There is no default:
    browserctrl browsers                                 what is debuggable right now
    browserctrl migrate [--apply]                       move an earlier version's folders to this OS's (shows the plan first)
    browserctrl where                                    the install folder and the data, config, state and runtime folders
    browserctrl launch <browser> [--user-data-dir D]     relaunch with its debug port; waits until ready (D = separate instance)
    browserctrl launch <browser> --headless[=virtual|new] [--port N] [--user-data-dir D] [--foreground] [--no-sandbox]
                       [--vnc [--vnc-info FILE]]    share the virtual display over VNC on 127.0.0.1 for a human handoff
    browserctrl launch <browser> --stop [--user-data-dir D]   stop a server browser that launch started (detached)
                                             a separate server browser: virtual = full browser on its own Xvfb display (Linux
                                             default), new = Chromium headless mode; --foreground stays attached (systemd)
    browserctrl tabs --browser dia [--json|--jsonl|--ids]  tabs, with who has claimed them (--ids: one id per line, for xargs)
    browserctrl native-tabs --browser dia                all Dia tabs, including dormant tabs
    browserctrl native-focus <native UUID> --browser dia  select and wake a native Dia tab
    browserctrl native-group --ids UUIDs --group-id N --browser dia [--dry-run] [--allow-focus]
    browserctrl doctor --browser dia                     read-only connection diagnosis (JSON)
    browserctrl login-test --operation OP --url URL --client FILE [--origins A,B] [--unlock touchid|none] [--json]
                       one sign-in attempt for a vault item, filled only through agent-vault task call: signed_in | rejected | needs_2fa | no_login_form | origin_mismatch | unclear
    browserctrl usage [--days 7] [--json]                summary of the local usage log: calls, chains, stops, latency (references/usage-log.md)
    browserctrl doctor --browser dia --watch-seconds 20   passive OS connection capture
    browserctrl doctor --fix --browser dia               self-heal: prune stale vault taints on closed tabs, release a stuck gate
    browserctrl restart --browser dia                    stop the daemon (bypassing any deferred upgrade) and start a fresh one

  Captchas: browserctrl captcha <tab> --browser dia [--timeout ms] [--no-attempt] [--no-focus]
    tries a drag-to-end slider once (or an installed solver plugin), otherwise brings the tab to the front,
    sounds, notifies (and runs $BROWSERCTRL_NOTIFY_CMD "<message>" if set) and resumes once it clears
    browserctrl captcha plugins                          optional solver plugins installed (none ship)
    browserctrl captcha <plugin> …                       a plugin's own commands
    browserctrl cooldown [clear <site>]                   sites cooling down after a challenge
    A challenge starts a cool-down for its site (20 min, doubling within a day, max 2 h): open, nav,
    do with nav and recipe run refuse that site until it ends or clears; --force overrides.

  Recordings: small, watch-later runs of one tab (rrweb DOM events + one JPEG still per action):
    browserctrl rec start <tab> --browser dia [--out DIR] [--label L]   record until stopped, across navigations
    browserctrl rec stop <tab> --browser dia                            stop; prints sizes
    browserctrl rec status [--browser dia]                              tabs being recorded
    browserctrl replay <DIR> [--out FILE] [--no-open]                   one self-contained HTML: DOM replay + step timeline
    browserctrl replay <DIR> --video out.mp4 [--gif out.gif] [--webp out.webp] [--gif-speed 4] [--trim-start] [--speed 1] [--width 1280] [--label L] [--proxy socks5://…] [--no-captions] [--no-clock]
                                                          real-time MP4: captions in plain words, a clock, stills where DOM replay is blank
    browserctrl replay --side-by-side <A> <B> --labels "Without,With" --video out.mp4 [--gif out.gif]   two runs on one clock

  Recipes: a site's own API call, faster than its UI (see references/recipes.md):
    browserctrl recipe find <url or words>                recipes for a page or task; open/nav/read also hint at them
    browserctrl recipe run shopee.sg/orders --browser dia run one; key=value args override params; --raw skips output mapping
    browserctrl recipe list                               all recipes, local and tapped
    browserctrl recipe tap add <git-url> [name]           add a shared recipe repo; tap list | update [name] [--accept] | remove <name>
    browserctrl recipe endpoints [host]                   fetch/XHR endpoints captured from attached tabs (after capture on)
    browserctrl recipe inspect <host> [match]             full captured exemplars (headers, tokens, bodies)

  Safari 27 on macOS, through Apple's automation interface:
    browserctrl safari tools --browser safari
    browserctrl safari call <tool> --args '{"key":"value"}' --tab <handle> --browser safari
    browserctrl tabs --browser safari
    browserctrl open <url> --browser safari
    browserctrl read <full-handle> --browser safari
    Safari reads return node UIDs, not Chromium ref_N values.

  Agent activity:
    browserctrl activity --browser dia [--json]
    browserctrl activity describe --intent 'Reviewing guide links' --completed 0 --total 91 --browser dia
    browserctrl activity pause --owner <agent-id> --browser dia
    browserctrl activity resume --owner <agent-id> --browser dia

  Read before you act:
    browserctrl read <tab> --browser dia [--json] [--all] snapshot with ref_1..N + page text (--all: whole page, not just near the viewport)
    browserctrl text <tab> [--max-text 8000] [--match re] [--count]  visible text, bounded by default; with --match, exit 1 when no line matches
    browserctrl text <tab> --selector "<css>"                        the text of the elements a CSS selector matches
                       [--region "main|dialog|<landmark label>|<heading>"] [--from "<line text>" [--to "<line text>"]] [--head N] [--tail N]
    browserctrl table <tab> [--json|--jsonl|--csv] [--selector css] [--max N]  the main table or grid (ARIA and div rows too) as
                                                          header-keyed rows; TSV by default; exit 1 when there is none
    browserctrl find <tab> "<text or regex>" [--json|--jsonl] [--count] [--enabled]  controls whose name matches, hidden ones too: what
                                                          hides them, the control that opens them, their link; handles work in do steps;
                                                          exit 1 when nothing matches (--enabled: disabled controls don't count)
    browserctrl fields <tab> [--all] [--json]            every form field and what it holds now (selects, boxes, sliders, radios)
    browserctrl items <tab> [--group g2] [--all] [--json]  repeated items (results, cards, rows, messages) grouped by page region
                       read, text and items first wait up to 8 s for skeletons/spinners to clear (--no-wait skips);
                       --recover reloads a page that stopped responding and reads it again
    browserctrl html <tab> [selector]
    browserctrl eval <tab> <js> [--out <file> [--force]]
                       --out writes the result to <file> (mode 0600) and prints only its size, so a value
                       you must keep but never see (a kubeconfig, a one-time token) skips the terminal and
                       its redaction; refuses an existing file unless --force
    browserctrl frame <tab> --list | --match <url> | --target <id>  work inside a cross-origin iframe:
                       [--selector <css> --fill <text>|--click] [--eval <js>|--text]

  Act by the name you see (exact name, else Jev, as in do; exit 3 when unsure, 5 for a committing click without --commit):
    browserctrl click <tab> "Save"        browserctrl fill <tab> "Search" "aeron"      browserctrl select <tab> "Country" "Singapore"
    browserctrl hover <tab> "Account"     browserctrl check <tab> "Remember me"        (prints one JSON object: what it acted on
                                          and "changed": the dialog it opened, counts and controls that changed; --no-diff skips it)
    Then look in the same call: --then text|read|items|table|fields, with that command's flags (any action, nav, open):
    browserctrl click <tab> "Billing" --then text --tail 40      browserctrl nav <tab> <url> --then items      browserctrl open <url> --then read

  Act (all accept --ref ref_3, --selector <css>, or --x/--y):
    browserctrl click <tab> --intent "the Grey option" [--expect "…"]   Jev picks the element (also fill/select/hover); never clicks Buy/Send/Pay/Delete
    browserctrl do <tab> 'fill "search" = "aeron"' 'key Enter' 'click Apply => "results are filtered"' [--then items|text]
                                                   run a plan in one call; stops at the first uncertain or committing step,
                                                   or the first unmet => expectation; 'optional click …' skips when absent
                                                   [--dismiss "cookie banner, app-install prompt"] closes only those overlays
                                                   [--repeat 'click Next' [--until "<condition>"] --max 10 --collect items|text|rows]
                                                   ends at the last page (no Next, disabled Next, or the page did not change)
                                                   --out FILE|- streams every page as a JSON line {page, url, text|items|rows}, no total
                                                   cap (--max defaults to 1000 then, up to ${MAX_REPEATS}; --page-cap N per page, default
                                                   ${PAGE_CAP.text} characters / ${PAGE_CAP.items} items / ${PAGE_CAP.rows} rows; --no-dedupe keeps repeats)
                                                   do <tab> - (or --file plan.txt) reads the steps from stdin, one per line
                                                   [--resume [--replace '<step>']] runs the tab's last stopped plan from its failed step
    browserctrl do --each-tab <tab,tab,...|all-mine> '<step>'... [--parallel N] [--json]
                                                   the same plan on each tab (one at a time; --parallel up to ${MAX_PARALLEL}), a report per
                                                   tab then a summary line each; --json an array; exit 3 if any stopped, 5 if one was refused
                                                   a challenge mid-plan goes to the human [--handoff-timeout ms | --no-handoff]
                                                   whole task in one call: 'extract "<what>"' (copies the answering line),
                                                   'pick "<criterion>"' (opens the best-fitting item), 'if "<page shows>" then <step>',
                                                   'click "A" | "B"' (the first name present)
    browserctrl trace <tab> [--last N] [--json]          what recent do runs did: targets, expectations, overlays, notices
    browserctrl trace on|off                              keep that log (on by default; 2 MB per tab, 50 MB in all)
    browserctrl capture on|off|status                     keep tabs' fetch/XHR traffic for recipe endpoints (off by default; 200 MB)
    browserctrl site <site|url> [--json]                 before planning on a site: its recipes (run usage), then flow notes (ids, this page first)
    browserctrl notes [site|url] [--clear] [--json]      flow notes alone; open/nav/read and do steps hint recipes + notes
    browserctrl notes add <site|url> [--path /p] [--api] [--recipe <name>] "<fact>" [--force]
    browserctrl notes add <site|url> --reveal "<target>" '<step>'... "<fact>"   do runs the steps when it cannot find that target
    browserctrl notes add <site|url> --on "<situation>" '<step>'... "<fact>"    do runs the steps when Jev sees the situation
                                                         after a task: what would have saved time (Jev rejects answers/values);
                                                         --api: where a page's data comes from (a recipe candidate)
    browserctrl notes confirm <id> | drop <id> --why "…"  a note held / was wrong. --no-notes skips hints once;
                                                         BROWSERCTRL_NOTES=quiet records without hints, =off disables
    browserctrl check <tab> [--expect "…"]               Jev yes/no checks: challenge, login, error, dialog, empty
    browserctrl click <tab> ref_3 [--button right] [--count 2] [--mod cmd,shift]   (or --ref ref_3; a CSS selector: click <tab> "#id")
    browserctrl hover <tab> ".menu"
    browserctrl fill  <tab> ref_5 "text"                   (or --ref ref_5 --value "text"); a label or wrapper is followed to its field
                       refs mean what your last read saw, even after do or --intent read the page again
    browserctrl select <tab> --ref ref_7 --label "Option"
    browserctrl dialog <tab> --accept | --dismiss [--text "prompt answer"]   answer a JavaScript alert/confirm/prompt
    browserctrl type  <tab> "literal text"
    browserctrl key   <tab> Enter | cmd+a | shift+Tab
    browserctrl upload <tab> "<file input, label or button name>" <file>...   (exact name, else Jev; or --ref ref_2 --files a.pdf,b.png)
                       a missing file exits 2 before anything is touched; a button that makes its own picker is intercepted
    browserctrl scroll <tab> [--dy 600]     browserctrl scroll-to <tab> --ref ref_9
    browserctrl scroll <tab> --in "<pane name or css>" [down|up|end|top|<px>]   a scrollable pane or editor inside the page
    browserctrl drag <tab> --from ref_1 --to ref_2
    browserctrl act <tab> --steps '[{"action":"scroll","dy":800},{"action":"key","key":"Enter"}]'

  Navigate and wait (no blind sleeps):
    browserctrl ready <tab> --browser dia [--until load|domcontentloaded] [--timeout 15000]
                       [--selector CSS] [--text TEXT] [--url substring] (background, no activation)
    browserctrl reload <tab> [--until load|domcontentloaded|networkidle|none] [--timeout 30000] [--hard]  (refresh is an alias;
                       --hard restarts the tab's renderer when the page is stuck and a plain reload times out)
    browserctrl nav <tab> <url> [--until load|domcontentloaded|networkidle|none]
    browserctrl back <tab>     browserctrl forward <tab>     the tab's history, as the browser's buttons; exit 1 at either end
    browserctrl wait <tab> --selector ".done" | --text "Saved" | --url /success | --gone ".spinner" | --network-idle
                   [--timeout 15000]   exit 1 when it never happened; --ms N alone pauses (prefer a condition)
    browserctrl wait --download [DIR] [--timeout 60000] [--since 30]   prints the downloaded file's path (~/Downloads by default)
                       nav, click and do steps already wait for the page to settle and fill in: no sleep after them

  See what happened:
    browserctrl shot <tab> [file | -o file] [--full] [--emulate-focus] [--ref ref_3] [--selector css]
                       [--viewport 1440x900] [--scale 2]   capture at that CSS size and device pixel ratio, then restore
                       [--mask "css;css"] [--mask-blur 12] [--require-mask]   blur matches during the capture only;
                       --require-mask refuses to capture when a mask matches nothing   [--pad 16] margin around --ref/--selector
    browserctrl console <tab> [--limit 50] [--clear]
    browserctrl network <tab> [--failed]
    browserctrl cookies <tab>

  Tabs and claims:
    browserctrl open <url> --browser dia [--anonymous] [--id] [--for-vault]   open a tab (--id prints only its id: t=$(browserctrl open URL --id); with --json, {id, targetId, url, agent})
                       --for-vault opens it as the identity agent-vault's browser.fill runs as (else tab_not_owned): the installation's pinned owner, default agent-vault-fill
    browserctrl visit <url|/path>... [--from <tab>] [--grep RE] [--then items] [--parallel 4]
                       open links in parallel background tabs, return matching lines or items, close them
    browserctrl open <url> --browser dia --anonymous            clean temporary session
    browserctrl profiles --browser chrome [--json]              profiles, their tabs, which is the default
    browserctrl open <url> --profile <name|dir|prefix> --browser chrome   open in that profile (opens its window if needed)
    browserctrl tabs --profile <name> --browser chrome          only that profile's tabs
    browserctrl close <tab>                    browserctrl focus <tab>  (selects it)
    browserctrl wake <tab> [--off]             render in the background without selecting it
    browserctrl group --url <substr>[,<substr>...] [--title T] [--color blue]
    browserctrl ungroup --url <substr>[,<substr>...]
    browserctrl claims [--browser dia]       browserctrl release [<tab>|--mine]
    browserctrl gc --browser chrome [--dry-run] [--ttl 2] [--orphan-grace 30] [--unowned-ttl H] [--no-dedupe] [--json]
                                             close tabs agents left behind: their session ended (after --orphan-grace
                                             minutes) or idle past --ttl hours; and duplicate tabs of one address. Never
                                             claimed, marked, aliased or focused tabs, a profile's last tab, or keep rules
                                             (Lark messenger, Grafana, Kibana, Metabase, Gemini + "keep" in <config>/gc.json)
    browserctrl use <tab> [--json]           this agent's current tab on this browser (open sets it too); commands then take
                                             "." for the tab or leave it out: browserctrl text, browserctrl click "Save".
                                             use alone prints it (exit 1 if none); use --clear forgets it. Per
                                             BROWSERCTRL_AGENT_ID: without one it lasts only while the calling shell runs.
                                             A word is the tab only if it is ".", a tab id, active, marked or an alias, or the
                                             command has more words than it takes (nav <tab> <url>); never a URL, name or step
    browserctrl status --browser dia         browserctrl stop --browser dia

  Unix spellings (references/scripting.md):
    browserctrl cat <tab>                      = text          browserctrl ls          = tabs
    browserctrl head|tail <tab> [-n N]         first/last N lines of the text (10 by default; also -N)
    browserctrl grep <tab> PATTERN [-i] [-v] [-n] [-c] [-F] [-q]   matching lines, as grep (case-sensitive unless -i);
                                               exit 1 when none match
    browserctrl pwd <tab> | url <tab>          the tab's address       browserctrl cd <tab>    = use <tab>
    browserctrl whoami                         the agent identity claims belong to (--agent-id NAME sets it for one call)
    --name=value works for every flag, -- ends the options, and a flag a command does not take is a usage error (exit 2).
    Synonyms (--max-chars, --limit, --first, --last) are taken with a note on stderr, and so are typos in a command that
    only looks (txet, --tali); a typo in an action stays exit 2, so nothing acts on a guess. Line output pipes cleanly.
    --grep/--head/--tail on a look without them cut its lines (read --grep "Sign in" keeps the ref lines).

  Scripting (references/scripting.md): data goes to stdout; hints, warnings and progress to stderr.
    -q/--quiet drops those; find, text --match, wait, ready and check --expect then print nothing (as grep -q).
    --json gives one JSON object; --jsonl one object per line (tabs, find, items, table, fields, console, network, claims, browsers).
    Exit codes: 0 ok/found  1 not found or condition false  2 usage error  3 do plan stopped (or --intent unsure)
                4 no browser or daemon  5 refused (claimed tab, paused agent, cool-down, vault-tainted tab, committing click)
                6 other failure (timeout, closed tab, page error)

  Chromium commands take --browser <${Object.keys(BROWSERS).join('|')}> or --port <n>, or set
  BROWSERCTRL_BROWSER / BROWSERCTRL_PORT once in the environment of the agent that runs them.
  Safari commands take --browser safari and an explicit full native handle.
  Firefox and Camoufox (WebDriver BiDi) take --browser firefox|camoufox [--port N]; start one with
    browserctrl launch firefox|camoufox [--headless] [--port N] [--user-data-dir D]   (--stop ends it)
  Add --steal to take a tab another agent has claimed.`;
}

// Linux and Windows, and --headless anywhere: start a separate instance on its own profile;
// the user's running browser is left alone. --headless runs it on a virtual display (Linux)
// or in Chromium's headless mode; --foreground keeps it attached (for systemd and the like).
async function launchSeparate(key, meta) {
  if (flags.stop) {
    const { stopLaunched } = await import('../lib/launch.mjs');
    const dir = flags['user-data-dir'] ? path.resolve(String(flags['user-data-dir'])) : planDirectLaunch({ key, meta, exists: () => true, which: () => null, playwright: () => ['/x'] }).userDataDir;
    return stopLaunched(dir);
  }
  const server = await import('../lib/server-browser.mjs');
  const headless = server.resolveHeadlessMode(flags.headless);
  const port = flags.port ? Number(flags.port) : meta.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port must be a TCP port, got "${flags.port}"`);
  const ext = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
  const noSandbox = Boolean(flags['no-sandbox']);
  let plan = planDirectLaunch({
    key, meta, port, headless, noSandbox,
    userDataDir: flags['user-data-dir'] ? path.resolve(String(flags['user-data-dir'])) : null,
    extension: !headless && !flags['no-extension'] && fs.existsSync(ext) ? ext : null,
  });
  if (headless === 'new') plan = planDirectLaunch({ key, meta, port, headless, noSandbox, userDataDir: plan.userDataDir, version: server.browserVersion(plan.exe) });
  fs.mkdirSync(plan.userDataDir, { recursive: true });
  plan.logFile = path.join(plan.userDataDir, 'browserctrl-launch.log');
  const probe = () => httpGetJson(port, '/json/version', 1000);
  const foreground = Boolean(flags.foreground);
  let display = null;
  if (headless === 'virtual' && !(await probe().catch(() => null))) {
    display = await server.startVirtualDisplay({ detached: !foreground });
    plan.env = { DISPLAY: display.display };
  }
  let r;
  let vnc = null;
  const vncInfo = flags['vnc-info'] ? path.resolve(String(flags['vnc-info'])) : null;
  const cleanup = () => {
    for (const p of [vnc?.process, display?.process]) { try { p?.kill('SIGTERM'); } catch {} }
    if (vncInfo) { try { fs.rmSync(vncInfo, { force: true }); } catch {} }
  };
  try {
    r = await startDetached({ plan, probe, foreground });
    if (flags.vnc && display) {
      vnc = await server.startVnc({ display: display.display, detached: !foreground });
      if (vncInfo) server.writeVncInfo(vncInfo, { port: vnc.port, display: display.display });
    } else if (flags.vnc && !r.alreadyRunning) {
      throw new Error('--vnc needs --headless=virtual (a display to share)');
    }
  } catch (e) {
    try { r?.child?.kill('SIGTERM'); } catch {}
    cleanup();
    throw e;
  }
  const report = { launched: meta.label, port, ready: r.ready, browser: r.version.Browser, waited_ms: r.waitedMs, profile: plan.userDataDir,
    ...(headless ? { headless } : {}), ...(display ? { display: display.display } : {}), ...(noSandbox ? { sandbox: 'off (--no-sandbox)' } : {}),
    ...(vnc ? { vnc: { port: vnc.port, listen: '127.0.0.1', ...(vncInfo ? { info: vncInfo } : {}) } } : {}),
    note: r.alreadyRunning ? `something already answers on port ${port}; nothing was started` : `started a separate ${meta.label} on its own profile; your normal ${meta.label} was not touched` };
  if (!foreground && !r.alreadyRunning && headless) {
    const { recordLaunch } = await import('../lib/launch.mjs');
    recordLaunch(plan.userDataDir, { pid: r.child?.pid, displayPid: display?.process.pid ?? null, vncPid: vnc?.process.pid ?? null, vncInfo, display: display?.display ?? null, port, exe: plan.exe, started: new Date().toISOString() });
    report.stop = `browserctrl launch ${key} --stop --user-data-dir ${plan.userDataDir}`;
  }
  if (!foreground || r.alreadyRunning) return report;
  // Foreground: report readiness, then live as long as the browser; a stop signal ends both.
  out(report);
  const stop = () => { try { r.child.kill('SIGTERM'); } catch {} };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const code = await new Promise(res => r.child.once('exit', (c, sig) => res(c ?? (sig ? 0 : 1))));
  cleanup();
  process.exit(code);
}

async function launch(name) {
  const meta = BROWSERS[String(name).toLowerCase()];
  if (!meta) throw new Error(`Unknown browser "${name}". Known: ${Object.keys(BROWSERS).join(', ')}`);
  if (process.platform !== 'darwin' || flags.headless !== undefined || flags.stop) return launchSeparate(String(name).toLowerCase(), meta);
  const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, e => (e ? rej(e) : res())));
  // Load the handoff extension alongside the debug port, so a browser started
  // this way has both halves: CDP for the agent, extension UI for the human.
  // Chrome 137+ ignores --load-extension for non-enterprise profiles; other
  // Chromium forks still honour it. Where it is ignored, load it once from
  // chrome://extensions instead and it persists in the profile.
  const extension = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
  const dataDir = flags['user-data-dir'] ? path.resolve(String(flags['user-data-dir'])) : null;
  const plan = planLaunch({
    name, meta, userDataDir: dataDir,
    extension: !flags['no-extension'] && fs.existsSync(extension) ? extension : null,
  });
  if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
  const pgrep = argv => new Promise(res => execFile('/usr/bin/pgrep', argv, e => res(!e)));
  const probe = () => httpGetJson(meta.port, '/json/version', 1000);
  if (!plan.separateInstance) {
    // Never quit the user's running browser (lib/launch.mjs realProfileLaunchDecision).
    const version = await probe().catch(() => null);
    const decision = realProfileLaunchDecision({ label: meta.label, port: meta.port, running: await pgrep(['-x', meta.app]), portUp: Boolean(version) });
    if (decision.action === 'attach') {
      return { launched: meta.label, port: meta.port, ready: true, browser: version.Browser, waited_ms: 0, profile: 'real',
        note: `${meta.label} already answers on port ${meta.port}; attached, nothing was restarted` };
    }
  }
  let result;
  try {
    result = await relaunchWithDebugPort({
      // Nothing is ever quit: a separate instance leaves the user's browser alone, and the
      // real profile only gets here when the browser is not running.
      quit: async () => {},
      isRunning: plan.separateInstance ? () => pgrep(['-f', '--', plan.processMatch]) : () => pgrep(['-x', meta.app]),
      open: () => run('/usr/bin/open', [...(plan.separateInstance ? ['-n'] : []), '-a', meta.app, '--args', ...plan.args]),
      probe,
    });
  } catch (e) {
    throw new Error(`${e.message}. To enable debugging for ${meta.label}: ${meta.enable}`);
  }
  return {
    launched: meta.label,
    port: meta.port,
    ready: result.ready,
    browser: result.version.Browser,
    waited_ms: result.waitedMs,
    reopened: result.reopened,
    profile: dataDir || 'real',
    extension: plan.args.some(a => a.startsWith('--load-extension=')) ? extension : 'not loaded',
  };
}

// Unix spellings become the command and flags they mean (grep, head, tail, cat, ls, cd, pwd;
// --agent-id, --head, shot -o), and --name=value works for every flag (lib/cli-flags.mjs).
let resolved;
try { resolved = resolveArgs(process.argv.slice(2)); }
catch (e) { console.error(`Error: ${e.message}`); process.exit(e.exitCode || 2); }
const { flags, positional, alias: typedAlias } = resolved;
const cmd = resolved.cmd;
// One compact line per call in the local usage log (lib/usage-log.mjs; BROWSERCTRL_USAGE_LOG=0
// turns it off): the command, flag names, timings and outcome, never values or page text.
usageLog.startUsage({ argv: process.argv.slice(2) });
usageLog.noteUsage({ c: cmd, ...(typedAlias ? { a: typedAlias } : {}), br: typeof flags.browser === 'string' ? flags.browser : process.env.BROWSERCTRL_BROWSER });
process.on('exit', code => usageLog.finishUsage(code));
// -q/--quiet: no hints, warnings or progress on stderr (errors still print). Commands that
// test a condition (find, text --match, wait, ready, check --expect) print nothing at all, as
// grep -q: the exit code is the answer. A do plan prints no report, only why it stopped.
const quiet = Boolean(flags.quiet);
const say = console.error.bind(console);
if (quiet) console.error = () => {};
// Synonyms and typos taken as the flag or command meant (lib/cli-flags.mjs autocorrect).
for (const note of resolved.notes || []) console.error(note);
// A reader that stopped early (| head) is not an error.
process.stdout.on('error', e => { if (e.code === 'EPIPE') process.exit(process.exitCode || 0); throw e; });
// The browser is never guessed, but whoever launches an agent can choose it once:
// BROWSERCTRL_BROWSER=dia or BROWSERCTRL_PORT=9230 stands for --browser/--port on every command.
if (flags.browser === undefined && flags.port === undefined) {
  if (setting('PORT')) flags.port = setting('PORT');
  else if (setting('BROWSER')) flags.browser = setting('BROWSER');
}

// Commands are the words the help text documents after "browserctrl", plus every case below.
// An unknown one gets a pointer instead of the whole help text.
const SYNONYMS = { screenshot: 'shot', capture: 'shot', snapshot: 'read', navigate: 'nav', goto: 'nav', go: 'nav', press: 'key', input: 'fill', type_text: 'type', list: 'tabs' };
function knownCommands() {
  const src = fs.readFileSync(new URL(import.meta.url), 'utf8');
  const words = new Set([...usage().matchAll(/browserctrl ([a-z][a-z-]+)/g)].map(m => m[1]));
  for (const m of src.matchAll(/case '([a-z][a-z-]+)':/g)) words.add(m[1]);
  for (const m of src.matchAll(/cmd === '([a-z][a-z-]+)'/g)) words.add(m[1]);
  return words;
}
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
  {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1); // a swap
  }
  return d[a.length][b.length];
}
export function suggestCommand(word, known = knownCommands()) {
  if (known.has(word)) return null;
  if (SYNONYMS[word] && known.has(SYNONYMS[word])) return SYNONYMS[word];
  const best = [...known].map(k => [k, k.startsWith(word) || word.startsWith(k) ? 0.5 : editDistance(word, k)]).sort((a, b) => a[1] - b[1])[0];
  return best && best[1] <= Math.max(2, Math.floor(word.length / 3)) ? best[0] : '';
}

// The steps of a do plan: its arguments, with "-" standing for stdin, after the lines of
// --file. One step per line; blank lines and lines starting with # are skipped.
function planLines(args, flags) {
  const fromText = text => String(text).split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  const lines = [];
  if (typeof flags.file === 'string') {
    try { lines.push(...fromText(fs.readFileSync(flags.file === '-' ? 0 : flags.file, 'utf8'))); }
    catch (e) { throw new Error(`Cannot read the plan file ${flags.file}: ${e.message}`); }
  } else if (flags.file !== undefined) throw new Error('--file needs a file name, or - for stdin');
  for (const a of args) {
    if (a !== '-') { lines.push(a); continue; }
    if (process.stdin.isTTY) throw new Error('do - reads plan steps from stdin, one per line: pipe them in (printf \'%s\\n\' \'click "Next"\' | browserctrl do <tab> -)');
    lines.push(...fromText(fs.readFileSync(0, 'utf8')));
  }
  return lines;
}

// Where --out sends each collected page: one JSON line per page, written as it is read.
function collectSink(file) {
  if (file === '-') {
    return {
      write: rec => new Promise((resolve, reject) => {
        if (process.stdout.write(JSON.stringify(rec) + '\n')) resolve();
        else process.stdout.once('drain', resolve).once('error', reject);
      }),
      close: async () => {},
    };
  }
  const fd = fs.openSync(path.resolve(file), 'w');
  return { write: rec => { fs.writeSync(fd, JSON.stringify(rec) + '\n'); }, close: async () => fs.closeSync(fd) };
}

// What a do plan's flags ask of runSteps, on one tab or on each of several.
function doOptions(flags) {
  return { show: show.showing(flags), noNotes: Boolean(flags['no-notes']),
    then: flags.then, minP: flags['min-p'] ? Number(flags['min-p']) : undefined,
    force: Boolean(flags.force), handoff: !flags['no-handoff'], handoffMs: Number(flags['handoff-timeout'] || 300000),
    dismiss: flags.dismiss, repeat: flags.repeat, until: flags.until, max: flags.max ? Number(flags.max) : undefined, collect: flags.collect,
    pageCap: flags['page-cap'] ? Number(flags['page-cap']) : undefined, dedupe: !flags['no-dedupe'],
    open: flags.open ? Number(flags.open) : 0, grep: flags.grep, prefetch: !flags['no-prefetch'], context: flags.context != null ? Number(flags.context) : 1,
    diff: !flags['no-diff'] };
}

// do --each-tab <tab,tab,…|all-mine>: the same plan on each tab, one at a time, or --parallel N
// at once (at most MAX_PARALLEL). Each tab's claim is checked as a single do checks it. Prints
// each tab's report in the order given, then one summary line per tab; --json prints an array.
// Exit 3 when any plan stopped, else 5 when a tab was refused, else the first failure's code.
const MAX_PARALLEL = 4;
async function doEachTab(conn, port, args, flags) {
  const usageLine = 'Usage: browserctrl do --each-tab <tab,tab,...|all-mine> \'<step>\' ... [--parallel N]   (do --each-tab … - reads the steps from stdin)';
  if (typeof flags['each-tab'] !== 'string' || !flags['each-tab'].trim()) throw new Error(usageLine);
  if (flags.resume || flags.out !== undefined) throw exitError('--each-tab does not combine with --resume or --out: run those on one tab at a time', EXIT.USAGE);
  const lines = planLines(args, flags);
  if (!lines.length && !flags.repeat) throw new Error(usageLine);
  let parallel = 1;
  if (flags.parallel !== undefined) {
    parallel = Number(flags.parallel);
    if (!Number.isInteger(parallel) || parallel < 1) throw new Error('--parallel must be a whole number of tabs, 1 or more');
    if (parallel > MAX_PARALLEL) { console.error(`(--parallel ${parallel} is capped at ${MAX_PARALLEL})`); parallel = MAX_PARALLEL; }
  }
  // Every tab is resolved before any plan runs, so a mistyped id runs nothing.
  let tabs;
  if (flags['each-tab'] === 'all-mine') {
    const mine = new Set(claims.list(port).filter(c => c.owner === agentId()).map(c => c.targetId));
    tabs = (await ops.tabs(conn)).filter(t => mine.has(t.targetId));
    if (!tabs.length) { no(`--each-tab all-mine: ${agentId()} holds no claim on an open tab of this browser (browserctrl claims lists the claims).`); return; }
  } else {
    tabs = [];
    for (const w of flags['each-tab'].split(',').map(x => x.trim()).filter(Boolean)) {
      const t = await resolveTabArg(conn, port, w);
      if (!tabs.some(x => x.targetId === t.targetId)) tabs.push(t);
    }
  }
  const runOne = async t => {
    try {
      claims.claim(port, t.targetId, { steal: Boolean(flags.steal) });
      const r = await runSteps(conn, t.targetId, lines, { ...doOptions(flags), onWarning: w => console.error(`⚠ ${t.id}: ${w}`), refToken: readtokens.recall(port, t.targetId) });
      if (r.refsToken) readtokens.remember(port, t.targetId, r.refsToken);
      return { tab: t.id, targetId: t.targetId, exit: r.done ? EXIT.OK : EXIT.STOPPED, report: r };
    } catch (e) {
      return { tab: t.id, targetId: t.targetId, exit: exitCodeFor(e), error: e.message };
    }
  };
  const print = x => {
    if (flags.json) return;
    if (quiet) {
      if (x.error) say(`✗ ${x.tab}: ${x.error}`);
      else if (x.report.stopped) say(`✗ ${x.tab} stopped at step ${x.report.stopped.step}: ${x.report.stopped.reason}`);
      return;
    }
    const title = tabs.find(t => t.targetId === x.targetId)?.title || '';
    console.log(`── tab ${x.tab}${title ? `  ${title.slice(0, 60)}` : ''}`);
    console.log(x.error ? `✗ ${x.exit === EXIT.REFUSED ? 'refused' : 'failed'}: ${x.error}` : formatSteps({ ...x.report, warnings: [] }));
    console.log('');
  };
  // A pool of `parallel` runners; reports print in the order the tabs were given.
  const results = new Array(tabs.length);
  let next = 0, printed = 0;
  await Promise.all(Array.from({ length: Math.min(parallel, tabs.length) }, async () => {
    while (next < tabs.length) {
      const i = next++;
      results[i] = await runOne(tabs[i]);
      while (printed < tabs.length && results[printed]) print(results[printed++]);
    }
  }));
  const codes = results.map(x => x.exit);
  process.exitCode = codes.includes(EXIT.STOPPED) ? EXIT.STOPPED : codes.includes(EXIT.REFUSED) ? EXIT.REFUSED : codes.find(c => c !== EXIT.OK) ?? EXIT.OK;
  if (flags.json) return out(results.map(({ report, ...x }) => ({ ...x, done: x.exit === EXIT.OK, ...(report || {}) })));
  if (quiet) return;
  const line = x => `${x.tab}  ${x.error ? `✗ ${x.exit === EXIT.REFUSED ? 'refused' : 'failed'}: ${x.error.split('\n')[0]}` : x.report.done ? `✓ done (${x.report.steps?.length ?? 0} steps)` : `✗ stopped at step ${x.report.stopped?.step}: ${x.report.stopped?.reason}`}`;
  const n = k => results.filter(k).length;
  console.log([`${tabs.length} tab${tabs.length === 1 ? '' : 's'}: ${n(x => x.exit === EXIT.OK)} done, ${n(x => x.exit === EXIT.STOPPED)} stopped${n(x => x.error) ? `, ${n(x => x.error)} not run` : ''}`, ...results.map(line)].join('\n'));
}

// The files an upload names, as absolute paths. One that does not exist, or is not a file, is a
// usage error (exit 2) before anything on the page is touched.
function uploadPaths(list) {
  if (!list.length) throw exitError('Usage: browserctrl upload <tab> "<file input, label or button name>" <file>...   (or --ref ref_2 --files a.pdf,b.png): no file given', EXIT.USAGE);
  return list.map(f => {
    const abs = path.resolve(String(f).replace(/^~(?=\/|$)/, os.homedir()));
    let st;
    try { st = fs.statSync(abs); } catch { throw exitError(`File not found: ${f}${abs !== f ? ` (${abs})` : ''}; nothing was uploaded`, EXIT.USAGE); }
    if (!st.isFile()) throw exitError(`Not a file: ${f}; upload takes files, not folders`, EXIT.USAGE);
    return abs;
  });
}

// upload <tab> "<name>" <file>...: the file input, or the label or button that opens one, by the
// name a person sees: the exact name first, else Jev picks among the page's upload controls.
// Unsure, or no upload control: exit 3 with the controls there are. A button that opens a
// picker of the page's making and whose name commits (Upload and submit) needs --commit (else 5).
async function uploadByName(conn, port, targetId, name, files, flags) {
  const found = await ops.evaluate(conn, targetId, page('upload-targets', {}));
  const controls = found.controls || [];
  const stop = (reason, extra = {}) => {
    process.exitCode = extra.exit ?? EXIT.STOPPED;
    const res = { uploaded: false, target: name, reason, upload_controls: controls.map(c => `${c.kind} "${c.name}"${c.within ? ` (in "${c.within}")` : ''}`), ...(extra.res || {}) };
    if (quiet) return say(`✗ upload "${name}": ${reason}`);
    return out(res);
  };
  if (!controls.length) return stop('the page has no file input, and no label or button that opens one');
  const bare = s => norm(s).replace(/[\s*:]+$/, '');
  const exact = controls.filter(c => bare(c.name) === bare(name));
  let pick = exact.find(c => c.opens === 'file input') || exact[0];
  let how = pick ? 'exact name' : null;
  if (!pick) {
    let cfg;
    try { cfg = jev.jevKey(); } catch (e) { return stop(`no upload control is named exactly "${name}"; ${e.message}`); }
    const elements = controls.map(c => ({ ref: `u${c.i}`, role: c.kind, name: c.name, ...(c.within ? { within: c.within } : {}) }));
    const view = await ops.evaluate(conn, targetId, jev.VIEW_TEXT).catch(() => null);
    const r = await jev.pickTarget(cfg, { elements, url: view?.url, title: view?.title, text: '' }, { intent: name, action: 'upload a file to', view });
    const minP = flags['min-p'] ? Number(flags['min-p']) : 0.6;
    if (!r.pick || (r.p ?? 0) < minP) return stop(r.pick ? `Jev was unsure (p=${r.p}); name the control exactly` : `Jev found no upload control matching "${name}"`, { res: { candidates: r.ranked } });
    pick = controls[Number(r.pick.ref.slice(1))];
    how = `Jev (p=${r.p})`;
  }
  if (pick.opens === 'file picker' && !flags.commit && commits(pick.name, { role: 'button', name: pick.name })) {
    return stop(`"${pick.name}" opens the file picker with a click that can commit something`, { exit: EXIT.REFUSED, res: { retry: 'add --commit if the user asked for this action' } });
  }
  const marked = await ops.evaluate(conn, targetId, page('upload-targets', { mark: pick.i }));
  if (!marked.selector) return stop('the page changed while choosing the control; run upload again');
  const r = await ops.upload(conn, targetId, { selector: marked.selector, files });
  if (!quiet) out({ ...r, target: { kind: pick.kind, name: pick.name, ...(pick.within ? { within: pick.within } : {}), opens: pick.opens }, how });
  return await thenAfter(conn, port, targetId);
}

// A plan's outcome for the usage log: counts and a stop's kind, never names or page text.
function noteRun(r) {
  if (!r) return;
  usageLog.noteUsage({ n: r.planned_leaves ?? r.steps?.length, nd: r.executed_leaves ?? r.steps?.filter(s => !s.stopped).length,
    j: r.jev_calls, ms_settle: r.settle_ms, un: Boolean(r.unsure), host: r.page?.url,
    ...(r.stopped ? { stop: String(r.stopped.reason || ''), sp: String(r.stopped.step ?? '') } : {}) });
}

// After an action that worked: --then's look at the page, as that command prints it.
async function thenAfter(conn, port, targetId) {
  if (!flags.then || !targetId || (process.exitCode && process.exitCode !== EXIT.OK)) return;
  const own = new Set(['browser', 'port', 'json', ...THEN_FLAGS[flags.then]]);
  const shaped = Object.fromEntries(Object.entries(flags).filter(([k]) => own.has(k)));
  if (!flags.json) console.log(`\n--- ${flags.then} ---`);
  usageLog.noteUsage({ then: flags.then });
  await observeCommand(flags.then, conn, port, targetId, shaped, targetId);
}

// What an action changed, as a do plan reports it: the page state before, the action, a wait
// for the page to go quiet, the state after. --no-diff skips the before and after looks.
async function withChanges(conn, targetId, act) {
  if (flags['no-diff']) return act();
  const before = await ops.evaluate(conn, targetId, finder.PAGE_STATE_FOR_DIFF).catch(() => null);
  const res = await act();
  if (!before || !res || typeof res !== 'object') return res;
  const settled = await ops.settle(conn, targetId, 'step').catch(() => null);
  const after = await ops.evaluate(conn, targetId, finder.PAGE_STATE_FOR_DIFF).catch(() => null);
  if (!after) return res;
  return { ...res, ...changeReport(finder.diffPage(before, after)), ...(settled?.waitedMs >= 500 ? { settled_ms: settled.waitedMs } : {}) };
}

// A diff as the lines a person would read ("+ dialog "Add card" opened"), for JSON output.
function changeReport(d) {
  if (!d) return { changed: 'no control, heading, count or notice changed' };
  const lines = finder.formatDiff(d).split('\n').map(l => l.trim()).filter(l => l && l !== 'changed on the page:');
  usageLog.noteUsage({ ch: lines.length });
  return { changed: lines };
}

// eval doing what a command does (agent transcripts, 2026-11: a third of evals read text with
// querySelector, clicked or set values by hand): name that command once, on stderr.
export function evalHint(expr, tab) {
  const e = String(expr);
  const sel = /querySelector\(\s*(['"`])((?:(?!\1).){1,120})\1\s*\)\s*\??\.\s*(?:innerText|textContent)/.exec(e);
  if (sel && !/querySelectorAll/.test(e)) return `text ${tab} --selector ${shellWord(sel[2])} reads that element's text (with --tail, --match, --max-text)`;
  if (/querySelectorAll\(\s*['"`][^'"`]*\b(tr|td|th|table|\[role=["']?row)/i.test(e)) return `table ${tab} reads a table or grid as rows (--csv, --jsonl, --selector "<css of the table>")`;
  if (/\.click\(\s*\)/.test(e)) return `click ${tab} "<name or css>" clicks with real input and says what changed; a JS .click() skips both`;
  if (/\.value\s*=[^=]/.test(e)) return `fill ${tab} "<name or css>" "<value>" types as a person would, so the page's own handlers run`;
  if (/(innerText|textContent)/.test(e) && /document\.body/.test(e)) return `text ${tab} (with --region "<heading>", --from/--to, --tail, --match) reads the page text`;
  return null;
}

// The commands that look at a page (text, read, items, table, fields), callable on their own
// and after an action's --then, with the flags that shape them (--tail, --region, --max …).
async function observeCommand(kind, conn, port, targetId, flags, tabArg) {
  switch (kind) {
    case 'items': {
      await waitToRead(conn, targetId, flags);
      const r = await recovering(conn, targetId, flags, (id) => ops.evaluate(conn, id, itemsExpression({ all: Boolean(flags.all), maxGroups: Number(flags.groups || 8), maxItems: Number(flags.max || 30) }), { retry: true }));
      if (flags.group) r.groups = r.groups.filter(g => g.id === flags.group);
      if (!flags['no-prefetch']) await prefetch.start(conn, mainLinks(r, 3, r.url)).catch(() => {});
      if (flags.jsonl) return outLines(r.groups.flatMap(g => g.items.map(it => ({ group: g.id, ...it }))));
      return out(flags.json ? r : formatItems(r, { full: Boolean(flags.group), grep: flags.grep }));
    }
    case 'read': {
      const settled = await waitToRead(conn, targetId, flags, { quiet: true });
      const snap = await recovering(conn, targetId, flags, (id) => ops.readPage(conn, id, {
        maxText: flags.text === 'none' ? 0 : Number(flags['max-text'] || 20000),
        max: Number(flags.max || 400),
        includeHidden: Boolean(flags['include-hidden']),
        all: Boolean(flags.all),
      }));
      const readId = snap.recoveredTab ? (await ops.resolveTab(conn, snap.recoveredTab)).targetId : targetId;
      readtokens.remember(port, readId, snap.token);
      if (settled) { snap.settled = settled; snap.waitNote = ops.describeSettle(settled); }
      if (snap.recovered) snap.waitNote = [snap.waitNote, snap.recovered].filter(Boolean).join('; ');
      hint(snap.url, flags);
      snap.params = await ops.evaluate(conn, readId, PAGE_PARAMS).catch(() => []);
      const blocked = await captcha.notice(conn, readId, tabArg);
      if (flags.json) return out(blocked ? { ...snap, challenge: blocked } : snap);
      return out((blocked ? `${blocked}\n\n` : '') + formatRead(snap) + (snap.params?.length ? `\nurl params (set them with a nav step): ${formatParams(snap.params)}` : ''));
    }
    case 'text': {
      await waitToRead(conn, targetId, flags);
      // Shadow-root text too (a quiz or popup drawn by a web component).
      const raw = await recovering(conn, targetId, flags, (id) => ops.evaluate(conn, id, deepTextExpression(), { retry: true }));
      const source = String(raw || '');
      let selected = source;
      // Ranges, in this order: --region, --from/--to, --match, --tail. A range that finds
      // nothing is a negative answer (exit 1).
      const nothing = (message, extra = {}) => { no(message); if (flags.json && !quiet) out({ text: '', textLength: 0, truncated: false, ...extra }); };
      // --selector "<css>": the text of the elements it matches, as the page shows them.
      if (typeof flags.selector === 'string') {
        const r = await ops.evaluate(conn, targetId, `(() => { try { const els = [...document.querySelectorAll(${JSON.stringify(flags.selector)})];
          return { n: els.length, text: els.map(el => el.innerText ?? el.textContent ?? '').join('\\n\\n') }; } catch (e) { return { error: String(e.message || e) }; } })()`);
        if (r?.error) throw Object.assign(new Error(`--selector is not valid CSS: ${r.error}`), { exitCode: EXIT.USAGE });
        if (!r?.n) return nothing(`No element matches the CSS selector ${flags.selector}.`);
        if (r.n > 1) console.error(`(${r.n} elements match ${flags.selector}; their texts are joined by a blank line)`);
        selected = String(r.text || '');
      }
      if (typeof flags.region === 'string') {
        const r = await ops.evaluate(conn, targetId, page('region-text', { region: flags.region }));
        if (!r.found) return nothing(`No landmark or heading on the page matches "${flags.region}". Landmarks: ${r.landmarks.join(', ') || 'none'}. Headings: ${r.headings.map(h => JSON.stringify(h)).join(', ') || 'none'}.`, { landmarks: r.landmarks, headings: r.headings });
        selected = String(r.text || '');
        console.error(`(${r.found})`);
      }
      if (typeof flags.from === 'string' || typeof flags.to === 'string') {
        const lines = selected.split(/\r?\n/);
        const has = (l, w) => l.toLowerCase().includes(String(w).toLowerCase());
        const start = typeof flags.from === 'string' ? lines.findIndex(l => has(l, flags.from)) : 0;
        if (start < 0) return nothing(`No line contains "${flags.from}".`);
        const rel = typeof flags.to === 'string' ? lines.slice(start + 1).findIndex(l => has(l, flags.to)) : -1;
        selected = lines.slice(start, rel < 0 ? lines.length : start + 2 + rel).join('\n');
      }
      // --match is grep-like: exit 1 when no line matches; -q prints nothing; --count the lines.
      // Case-insensitive unless --case-sensitive (browserctrl grep is, unless -i); --invert-match,
      // --line-number and --fixed-strings as grep's -v, -n and -F.
      if (flags.match !== undefined) {
        if (flags.match === true || flags.match === '') throw Object.assign(new Error('--match needs a pattern'), { exitCode: EXIT.USAGE });
        const pattern = flags['fixed-strings'] ? String(flags.match).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : String(flags.match);
        const caseFlag = flags['case-sensitive'] ? '' : 'i';
        let re;
        try { re = new RegExp(pattern, caseFlag); }
        catch (e) { throw Object.assign(new Error(`Invalid --match regex: ${e.message}`), { exitCode: EXIT.USAGE }); }
        const invert = Boolean(flags['invert-match']);
        const kept = selected.split(/\r?\n/).map((line, i) => [i + 1, line]).filter(([, line]) => re.test(line) !== invert);
        selected = kept.map(([i, line]) => (flags['line-number'] ? `${i}:${line}` : line)).join('\n');
        const n = kept.length;
        if (!n) no(flags.json || flags.count ? '' : `No line of the page ${invert ? 'fails to match' : 'matches'} /${flags.match}/${caseFlag}.`);
        if (quiet) return;
        if (flags.count) return out(String(n));
        if (!n && !flags.json) return;
      } else if (flags['line-number']) {
        selected = selected.split(/\r?\n/).map((line, i) => `${i + 1}:${line}`).join('\n');
      }
      // --head N / --tail N: the first or last N lines (both: the last N of the first M, as head | tail).
      for (const end of ['head', 'tail']) {
        if (flags[end] === undefined) continue;
        if (!(Number(flags[end]) > 0)) throw Object.assign(new Error(`--${end} must be a positive number of lines`), { exitCode: EXIT.USAGE });
        const lines = selected.split(/\r?\n/);
        selected = (end === 'head' ? lines.slice(0, Number(flags[end])) : lines.slice(-Number(flags[end]))).join('\n');
      }
      const limit = flags['max-text'] === undefined ? 20000 : Number(flags['max-text']);
      const clipped = limit > 0 && selected.length > limit;
      const text = clipped ? `${selected.slice(0, limit)}\n\n[truncated ${selected.length - limit} characters]` : selected;
      const blocked = source.length < 3000 ? await captcha.notice(conn, targetId, tabArg) : null;
      if (flags.json) return out({ text, textLength: selected.length, truncated: clipped, ...(blocked ? { challenge: blocked } : {}) });
      // Lines asked for by count or pattern (head, tail, grep) are exactly those lines on stdout,
      // so a pipe gets only page text; a challenge notice goes to stderr then.
      const lineShaped = ['head', 'tail', 'match', 'line-number'].some(k => flags[k] !== undefined);
      if (blocked && lineShaped) { console.error(blocked); return out(text); }
      return out(blocked ? `${blocked}\n\n${text}` : text);
    }
    case 'table': {
      // The page's main table or grid as header-keyed rows (the code do --collect rows uses).
      await waitToRead(conn, targetId, flags);
      const t = await recovering(conn, targetId, flags, (id) => ops.evaluate(conn, id, page('table-rows', { max: Number(flags.max) || PAGE_CAP.rows, selector: typeof flags.selector === 'string' ? flags.selector : null }), { retry: true }));
      if (!t.rows.length) {
        no(t.error ? `No table: ${t.error}` : 'No table, grid or repeated rows on the page. Try items, or table --selector "<css of the table>".');
        if (flags.json && !quiet) out(t);
        return;
      }
      if (quiet) return;
      if (t.truncated) console.error(`(first ${t.rows.length} of ${t.total} rows; --max N for more)`);
      if (flags.json) return out(t);
      if (flags.jsonl) return outLines(t.rows);
      const cell = flags.csv ? v => (/[",\n\r]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : String(v)) : v => String(v).replace(/[\t\n\r]+/g, ' ');
      const sep = flags.csv ? ',' : '\t';
      return out([t.columns, ...t.rows.map(r => t.columns.map(c => r[c] ?? ''))].map(row => row.map(cell).join(sep)).join('\n'));
    }
    case 'fields': {
      await waitToRead(conn, targetId, flags);
      const r = await recovering(conn, targetId, flags, (id) => ops.evaluate(conn, id, finder.FIELDS({ all: !!flags.all }), { retry: true }));
      if (flags.jsonl) return outLines(r.rows || []);
      return out(flags.json ? r : finder.formatFields(r));
    }
  }
}

// click/fill/select/hover/check by name: a one-step do plan, reported in one JSON object.
// It stops as a do step does (exit 3), and refuses a control that commits (exit 5) unless
// --commit says the user wants it clicked.
async function actByName(conn, port, targetId, step, flags) {
  const r = await runSteps(conn, targetId, [step], { onWarning: w => console.error(`⚠ ${w}`), noNotes: Boolean(flags['no-notes']), show: show.showing(flags),
    minP: flags['min-p'] ? Number(flags['min-p']) : undefined, dismiss: flags.dismiss, diff: !flags['no-diff'], prefetch: false, handoff: !flags['no-handoff'] });
  noteRun(r);
  const row = r.steps.find(s => s.step === 1 || s.step === '1') || r.steps[0] || {};
  if (r.done) {
    // What the action changed, so the caller needn't read the page to find out.
    // (no changes key: the plan moved to another tab, or the page could not be read twice)
    const changes = flags['no-diff'] || !Object.hasOwn(r, 'changes') ? {} : changeReport(r.changes);
    if (!quiet) out({ acted: true, step, target: row.target, ...(row.how ? { how: row.how } : {}), ...(row.checked !== undefined ? { checked: row.checked } : {}),
      ...(row.url_change ? { url_change: row.url_change } : {}), page: r.page, ...(r.dialog ? { dialog: r.dialog } : {}), ...changes });
    return await thenAfter(conn, port, r.current_tab || targetId);
  }
  const committing = /commit/i.test(r.stopped?.reason || '');
  process.exitCode = committing ? EXIT.REFUSED : EXIT.STOPPED;
  const res = { acted: Boolean(row.acted), step, reason: r.stopped?.reason, ...(r.stopped?.candidates ? { candidates: r.stopped.candidates } : {}),
    ...(r.stopped?.hidden ? { hidden: r.stopped.hidden } : {}), ...(r.stopped?.controls ? { on_screen: r.stopped.controls } : {}), ...(committing ? { retry: 'add --commit if the user asked for this action' } : {}) };
  const retry = dismissRetry(r);
  if (retry) res.retry = retry;
  if (quiet) return say(`✗ ${step}: ${res.reason}${retry ? `\n${retry}` : ''}`);
  return out(res);
}

// A plan stopped by an overlay: the same command again with that overlay in --dismiss.
function dismissRetry(r) {
  if (!r.stopped?.overlay) return null;
  const named = /^(\w+) "([^"]+)" is blocking/.exec(r.stopped.reason || '');
  const firstLine = String(r.stopped.overlay).split(/\n/).map(l => l.trim()).find(Boolean) || '';
  const kind = (r.stopped.category || (named ? `${named[2]} ${named[1]}` : `"${firstLine.slice(0, 50)}" popup`)).replace(/[",]/g, '').replace(/\s+/g, ' ').trim();
  const argv = process.argv.slice(2);
  const words = [];
  let dismiss = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dismiss') { if (argv[i + 1] && !argv[i + 1].startsWith('--')) dismiss.push(argv[++i]); continue; }
    words.push(argv[i]);
  }
  dismiss = [...dismiss, kind].join(', ');
  return `retry: browserctrl ${[...words, '--dismiss', dismiss].map(shellWord).join(' ')}   # the overlay is "${kind}"; --dismiss closes only overlays of the kinds it names`;
}

// wait --download [DIR]: the newest finished file in the downloads folder that appeared since
// --since seconds ago (30, so a click just before counts; 0: only files from now on). A file
// still being written (.crdownload, .part, .download) is waited for until it is complete.
async function waitDownload(flags) {
  const dir = path.resolve(typeof flags.download === 'string' ? flags.download : typeof flags.dir === 'string' ? flags.dir : path.join(os.homedir(), 'Downloads'));
  if (!fs.existsSync(dir)) throw new Error(`--download: no folder ${dir}`);
  const timeoutMs = Number(flags.timeout || 60000);
  const since = Date.now() - Number(flags.since ?? 30) * 1000;
  const PARTIAL = /\.(crdownload|part|partial|download|tmp)$/i;
  const started = Date.now();
  let last = null;
  for (;;) {
    const files = fs.readdirSync(dir).filter(f => !f.startsWith('.')).map(f => {
      try { const st = fs.statSync(path.join(dir, f)); return { f, st }; } catch { return null; }
    }).filter(x => x && x.st.mtimeMs >= since);
    const partial = files.some(x => PARTIAL.test(x.f));
    const done = files.filter(x => x.st.isFile() && !PARTIAL.test(x.f)).sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)[0];
    // Finished when nothing is partial and its size held still between two looks.
    if (done && !partial && last && last.f === done.f && last.size === done.st.size) {
      return { path: path.join(dir, done.f), bytes: done.st.size, ms: Date.now() - started };
    }
    last = done ? { f: done.f, size: done.st.size } : null;
    if (Date.now() - started >= timeoutMs) return { reason: `No download finished in ${dir} within ${timeoutMs} ms${partial ? ' (one is still being written)' : ''}` };
    await new Promise(r => setTimeout(r, 300));
  }
}

// The tab a command names: its word, or this agent's current tab for "." (placeTab puts "."
// where the tab was left out). A current tab that was closed is a failure naming it (exit 6).
async function resolveTabArg(conn, port, arg) {
  if (arg !== '.') {
    try { return await ops.resolveTab(conn, arg); }
    catch (e) {
      if (!arg && /^No tab given/.test(e.message)) e.message = e.message.replace(/^No tab given\. Pick one:/, 'No tab given, and this agent has no current tab (browserctrl use <tab> sets one). Pick one:');
      throw e;
    }
  }
  const cur = currentTab.get(port);
  if (!cur) throw exitError(`"." stands for this agent's current tab, and ${agentId()} has none on this browser. Set one with browserctrl use <tab> (open sets it too), or name the tab.`, EXIT.USAGE);
  const tab = (await ops.tabs(conn)).find(t => t.targetId === cur.targetId);
  if (!tab) throw exitError(`The current tab ${cur.targetId.slice(0, 8)} (set by use or open) is closed. Pick another with browserctrl use <tab>; browserctrl tabs lists them.`, EXIT.FAILED);
  return tab;
}

const main = async () => {
  requireNode();
  if (!cmd || cmd === 'help' || flags.help) return out(usage());
  if (cmd === 'usage') {
    const { usageReport, formatUsageReport } = await import('../lib/usage-report.mjs');
    const report = usageReport(usageLog.readUsage({ days: Number(flags.days || 7) }));
    return out(flags.json ? report : formatUsageReport(report));
  }
  // Before any browser is reached: a flag the command would ignore is a usage error (exit 2).
  checkFlags(cmd, flags, positional);
  if (flags.then && ACTION_FLAGS[cmd] && (flags.browser === 'safari' || /^(firefox|camoufox)/i.test(String(flags.browser || process.env.BROWSERCTRL_BROWSER || '')))) {
    throw Object.assign(new Error(`--then needs a Chromium-family browser; run ${flags.then} as its own command.`), { exitCode: EXIT.USAGE });
  }
  if (/^[a-z][a-z_-]*$/.test(cmd)) {
    const near = suggestCommand(cmd);
    if (near !== null) throw new Error(`Unknown command "${cmd}".${near ? ` Did you mean "${near}"?` : ''} Run browserctrl help for the list.`);
  }
  // ---- Firefox-family browsers over WebDriver BiDi (lib/bidi) --------------------------
  {
    const { isBidiBrowser } = await import('../lib/bidi/launch.mjs');
    const bidiBrowser = isBidiBrowser(flags.browser) ? String(flags.browser).toLowerCase()
      : cmd === 'launch' && isBidiBrowser(positional[1]) ? String(positional[1]).toLowerCase() : null;
    if (bidiBrowser) {
      const { bidiCommand } = await import('../lib/bidi/cli.mjs');
      let result;
      try {
        result = await bidiCommand(cmd, positional, flags, { browser: bidiBrowser });
      } catch (e) {
        if (['USAGE', 'TAB_REQUIRED', 'TAB_AMBIGUOUS'].includes(e.code)) e.exitCode = EXIT.USAGE;
        if (e.code === 'ECONNREFUSED') e.exitCode = EXIT.UNAVAILABLE;
        throw e;
      }
      if (result.exitCode !== undefined) process.exitCode = result.exitCode;
      if (result.text !== undefined) return out(result.text);
      if (flags.jsonl && Array.isArray(result.data)) return outLines(result.data);
      return out(result.data === undefined ? null : result.data);
    }
  }
  // ---------------------------------------------------------------------------------------
  if (flags.browser === 'safari' || cmd === 'safari') {
    if (flags.port) throw new Error('Safari uses native automation without a CDP port.');
    const safari = await import('../lib/safari.mjs');
    if (cmd === 'safari') {
      if (positional[1] === 'tools') return out(await safari.safariTools());
      if (positional[1] !== 'call') throw new Error('Usage: browserctrl safari tools | call <tool> --args JSON --tab <handle> --browser safari');
      let args = {};
      if (flags.args !== undefined) {
        try { args = JSON.parse(String(flags.args)); } catch (e) { throw new Error(`args must be JSON: ${e.message}`); }
      }
      const result = await safari.safariCall(positional[2], args, { tab: flags.tab });
      // A tool Safari reports as failed exits as any failed command does: 5 refused, else 6.
      process.exitCode = safariResultCode(result) || process.exitCode;
      return out(result);
    }
    if (cmd === 'reload' || cmd === 'refresh') {
      const {safariReload} = await import('../lib/safari-reload.mjs');
      return out(await safariReload(positional[1], {waitUntil: flags.until || 'load', timeoutMs: Number(flags.timeout || 30000)}));
    }
    if (cmd === 'activity') return activityOutput(await safari.safariActivity(positional[1] || 'list', activityDetails(flags)), flags);
    if (cmd === 'status' || cmd === 'doctor') return out(await safari.safariStatus());
    if (cmd === 'stop') return out(await safari.safariStop());
    if (cmd === 'claims') return out(claims.list(9228));
    if (cmd === 'release') return out({ released: flags.mine || !positional[1] ? claims.releaseMine() : claims.release(9228, positional[1]) });
    const request = safariCLI(cmd, positional, flags);
    const result = await safari.safariCall(request.name, request.args, { tab: request.tab });
    process.exitCode = safariResultCode(result) || process.exitCode;
    return out(result);
  }
  if (cmd === 'doctor') {
    const seconds = flags['watch-seconds'] === undefined ? null : Number(flags['watch-seconds']);
    if (seconds !== null && (flags['watch-seconds'] === true || !Number.isFinite(seconds) || seconds <= 0 || seconds > 60)) throw new Error('watch-seconds must be greater than 0 and at most 60.');
    const report = await diagnose(flags);
    if (seconds !== null && report.port) report.capture = await captureConnections(report.port, { seconds, daemonPid: report.daemonPid });
    report.cooldowns = cooldown.list().map(e => ({ site: e.site, kind: e.kind, until: new Date(e.until).toISOString(), strikes: e.strikes, summary: cooldown.describe(e) }));
    // --fix: the sanctioned self-heal. Reach the daemon on a lifecycle connection (never
    // deferred by a stuck gate) and prune taints/orphan marks for tabs that have since closed,
    // releasing a sensitive-entry deadlock without a manual kill.
    if (flags.fix) {
      if (!report.port) report.fix = { healed: false, reason: 'no endpoint selected' };
      else if (!report.daemonPid) report.fix = { healed: false, reason: 'no running daemon to heal' };
      else {
        try {
          const conn = await connect(report.port, { mediated: true, lifecycle: true });
          try { report.fix = { healed: true, ...(await conn.heal()) }; } finally { conn.close(); }
        } catch (e) { report.fix = { healed: false, reason: e.message }; }
      }
    }
    return out(report);
  }

  // Lifecycle commands reach a running daemon regardless of its code version: a stuck
  // cooperative-upgrade gate must never force a manual kill to stop or inspect the daemon.
  if (cmd === 'stop' || cmd === 'restart') {
    const port = await requireBrowser(flags);
    const conn = await connect(port, { mediated: true, lifecycle: true });
    try { await conn.stop().catch(() => {}); } finally { conn.close(); }
    if (cmd === 'stop') return out(`Daemon stopped for port ${port}`);
    await new Promise(r => setTimeout(r, 300));
    const fresh = await connect(port, { mediated: true });
    try { const s = await fresh.status(); return out({ restarted: true, port, pid: s.pid, code: s.code }); }
    finally { fresh.close(); }
  }
  if (cmd === 'status') {
    const port = await requireBrowser(flags);
    const conn = await connect(port, { mediated: true, lifecycle: true });
    try { return out(await conn.status()); } finally { conn.close(); }
  }

  if (cmd === 'migrate') {
    // Folders an earlier version made are used in place until this moves them (lib/config.mjs).
    const apply = Boolean(flags.apply);
    const moves = migrateLegacy({ moves: legacyMoves(), dry: !apply });
    if (apply) {
      const { retireLegacyDaemon } = await import('../lib/daemon.mjs');
      for (const port of Object.values(BROWSERS).map(b => b.port).concat(flags.port ? [Number(flags.port)] : [])) retireLegacyDaemon(port);
    }
    const lines = moves.map(m => `${m.skipped ? 'kept ' : apply ? 'moved' : 'would move'} ${m.from} -> ${m.to}${m.skipped ? `  (${m.skipped})` : ''}`);
    return out(lines.length ? `${lines.join('\n')}${apply ? '' : '\n\nStop any older browserctrl first (its agents and daemons), then: browserctrl migrate --apply'}` : 'Nothing to move: no folders from an earlier version.');
  }
  if (cmd === 'whoami') {
    // The identity tab claims and the current tab belong to (--agent-id or BROWSERCTRL_AGENT_ID).
    const id = agentId();
    return out(flags.json ? { agent: id, from: /^pid:/.test(id) ? 'parent process (set BROWSERCTRL_AGENT_ID or --agent-id to keep it across shell calls)' : flags['agent-id'] ? '--agent-id' : 'BROWSERCTRL_AGENT_ID' } : id);
  }
  if (cmd === 'login-test') {
    const { loginTest, summarize, isFailure } = await import('../lib/login-test.mjs');
    const text = k => (typeof flags[k] === 'string' ? flags[k] : undefined);
    const report = await loginTest({
      operation: text('operation'), url: text('url'), client: text('client'), unlock: text('unlock'), policy: text('policy'), owner: text('owner'),
      agentVault: text('agent-vault'), browser: flags.browser, port: flags.port, keepTab: Boolean(flags['keep-tab']),
      origins: text('origins')?.split(',').map(s => s.trim()).filter(Boolean),
    });
    if (isFailure(report.outcome)) process.exitCode = EXIT.FAILED;
    return out(flags.json ? report : summarize(report));
  }
  if (cmd === 'where') {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    return out({ install: root, stdio: path.join(root, 'bin', 'stdio.mjs'), ...dirs });
  }

  if (cmd === 'browsers') {
    const rows = await listBrowsers();
    if (flags.json) return out(rows);
    if (flags.jsonl) return outLines(rows);
    return out(
      rows
        .map(b => {
          if (b.provider === 'safari') return `  Safari    --browser safari  Apple automation adapter; ${b.enable}`;
          if (b.debuggable) {
            const bits = [`:${b.port}`, b.tabs === null ? 'tabs ?' : `${b.tabs} tabs`, b.daemon ? 'daemon up' : 'no daemon'];
            const prof = b.profiles.length ? `  profiles: ${b.profiles.join(', ')}` : '';
            return `✓ ${b.label.padEnd(9)} --browser ${b.key.padEnd(9)} ${bits.join('  ')}${prof}`;
          }
          if (b.running) return `• ${b.label.padEnd(9)} running, not debuggable -> ${b.enable}`;
          return `  ${b.label.padEnd(9)} not running`;
        })
        .join('\n'),
    );
  }

  if (cmd === 'native-tabs' || cmd === 'native-focus' || cmd === 'native-group') {
    if (!flags.browser || flags.port) throw new Error('Native commands require an explicit local --browser');
    const adapter = getNativeTabAdapter(flags.browser);
    if (cmd === 'native-tabs') return out(await adapter.listTabs());
    const ids = String(flags.ids || '').split(',').filter(Boolean);
    const groupId = Number(flags['group-id']);
    if (cmd === 'native-group' && flags['dry-run']) return out(planNativeGroup(await adapter.listTabs(),ids,groupId));
    const port = await requireBrowser(flags);
    const conn = await connect(port, { mediated: true });
    try { return out(cmd === 'native-group' ? await conn.groupNativeTabs(ids,groupId,{allowFocus:Boolean(flags['allow-focus'])}) : await conn.focusNativeTab(positional[1])); } finally { conn.close(); }
  }

  if (cmd === 'launch') return out(await launch(positional[1]));
  // Nothing is logged unless switched on: capture keeps the fetch/XHR traffic recipes are built
  // from, trace keeps a line per do step.
  if ((cmd === 'capture' || cmd === 'trace') && ['on', 'off', 'status', undefined].includes(positional[1]) && (cmd === 'capture' || positional[1])) {
    const what = cmd === 'capture' ? 'capturing fetch/XHR traffic for recipes' : 'tracing do plans';
    if (positional[1] === 'on' || positional[1] === 'off') recording.set(cmd, positional[1] === 'on');
    return out(`${recording.enabled(cmd) ? 'on' : 'off'}: ${what}${recording.enabled(cmd) ? ` (browserctrl ${cmd} off to stop)` : ` (browserctrl ${cmd} on to start)`}`);
  }
  if (cmd === 'trace') {
    if (!positional[1]) throw new Error('Usage: browserctrl trace <tab> [--last N] [--json]');
    const runs = trace.read(positional[1], { last: Number(flags.last || 5) });
    return out(flags.json ? runs : trace.format(runs));
  }
  if (cmd === 'site') {
    if (!positional[1]) throw new Error('Usage: browserctrl site <site|url> [--json]   recipes, then flow notes, for a site or page');
    const info = site.lookup(positional[1]);
    return out(flags.json ? info : site.format(info));
  }
  if (cmd === 'notes') {
    const sub = positional[1];
    if (sub === 'add') {
      // A boolean flag written before the text swallows it (--force "text"); take it back.
      const rest = [...positional.slice(3), ...(typeof flags.force === 'string' ? [flags.force] : [])];
      if (!positional[2] || (!rest.length && typeof flags.api !== 'string')) throw new Error('Usage: browserctrl notes add <site|url> [--path /search] [--api] [--recipe <name>] "<one-line fact about how the site works>" [--force]');
      const recipe = typeof flags.recipe === 'string' ? flags.recipe : undefined;
      if (recipe && !listRecipes().some(r => r.name === recipe)) throw new Error(`No recipe ${recipe}. See: browserctrl site ${positional[2]}`);
      // --api "<text>": the text is the value of the flag when written before it.
      const restApi = typeof flags.api === 'string' ? [flags.api, ...rest] : rest;
      // --reveal "<target>" / --on "<situation>": the words before the last are do steps, the last is the note.
      const runFlag = typeof flags.reveal === 'string' ? 'reveal' : typeof flags.on === 'string' ? 'on' : null;
      if ((flags.reveal || flags.on) && !runFlag) throw new Error('Usage: browserctrl notes add <site|url> --reveal "<target>" \'<step>\'... "<fact>"   or   --on "<situation>" \'<step>\'... "<fact>"');
      if (runFlag && restApi.length < 2) throw new Error(`--${runFlag} needs at least one do step and then the note, e.g. notes add example.com --${runFlag} "${runFlag === 'reveal' ? 'Pets' : 'a cookie banner'}" 'click "${runFlag === 'reveal' ? 'Guests' : 'Accept'}"' "<what the note says>"`);
      const text = runFlag ? restApi.at(-1) : restApi.join(' ');
      const runSpec = runFlag ? { [runFlag]: { [runFlag === 'reveal' ? 'target' : 'situation']: flags[runFlag], steps: restApi.slice(0, -1) } } : {};
      const r = await notes.add(positional[2], text, { path: typeof flags.path === 'string' ? flags.path : undefined, force: Boolean(flags.force), api: Boolean(flags.api), recipe, ...runSpec });
      if (flags.json) return out(r);
      if (!r.ok) { process.exitCode = 1; return out(`Not added: ${r.reason}`); }
      return out(`Added ${r.id} to ${r.site}${r.p != null ? ` (Jev p=${r.p})` : ''}${r.unchecked ? ` (not checked by Jev: ${r.unchecked})` : ''}`);
    }
    if (sub === 'confirm' || sub === 'drop') {
      if (!positional[2]) throw new Error(`Usage: browserctrl notes ${sub} <id>${sub === 'drop' ? ' --why "what was wrong"' : ''}`);
      const r = sub === 'confirm' ? notes.confirm(positional[2]) : notes.drop(positional[2], { why: typeof flags.why === 'string' ? flags.why : '' });
      if (flags.json) return out(r);
      if (!r.ok) { process.exitCode = 1; return out(r.reason); }
      return out(sub === 'confirm' ? `Confirmed ${r.id} on ${r.site} (worked ${r.count}×)` : `Dropped ${r.id} from ${r.site}: ${r.text}`);
    }
    const what = sub;
    if (flags.clear) return out(`Cleared flow notes: ${notes.clear(what)}`);
    if (!what) {
      const all = notes.sites();
      if (flags.json) return out(all);
      return out(all.map(s => `${s.site}  ${s.facts} notes, last ${s.last.slice(0, 10)}`).join('\n') || `(no flow notes yet; add one with notes add <site> "…"; stored in ${notes.dir()})`);
    }
    const note = notes.show(what);
    return out(flags.json ? note : notes.format(note));
  }
  if (cmd === 'replay' && (flags.video || flags['side-by-side'])) {
    const dirs = flags['side-by-side'] ? [flags['side-by-side'], ...positional.slice(1)].filter(d => typeof d === 'string') : positional.slice(1, 2);
    if (!dirs.length || dirs.some(d => !fs.existsSync(path.join(d, 'steps.jsonl'))) || (flags['side-by-side'] && dirs.length < 2) || typeof flags.video !== 'string') {
      throw new Error('Usage: browserctrl replay <recording dir> --video out.mp4 [--gif out.gif] [--gif-speed 4] [--fps 12] [--width 1280] [--speed 1] [--label "…"] [--no-captions] [--no-clock]\n       browserctrl replay --side-by-side <dirA> <dirB> --labels "Without do,With do + Jev" --video out.mp4 [--gif out.gif]');
    }
    const { renderVideo } = await import('../lib/video.mjs');
    const labels = typeof flags.labels === 'string' ? flags.labels.split(/\s*[,|]\s*/) : typeof flags.label === 'string' ? [flags.label] : [];
    const num = (v, d) => (v === undefined || v === true ? d : Number(v));
    return out(await renderVideo(dirs, {
      out: flags.video, gif: typeof flags.gif === 'string' ? flags.gif : null, webp: typeof flags.webp === 'string' ? flags.webp : null, gifSpeed: num(flags['gif-speed'], 4),
      fps: num(flags.fps, 12), width: flags.width ? Number(flags.width) : undefined, speed: num(flags.speed, 1), labels,
      captions: !flags['no-captions'], clock: !flags['no-clock'], trimStart: Boolean(flags['trim-start']), ...(typeof flags.proxy === 'string' ? { proxy: flags.proxy } : {}),
      onProgress: (i, f, n) => process.stderr.write(`video${dirs.length > 1 ? ` ${i + 1}/${dirs.length}` : ''}: ${Math.round((f / n) * 100)}%\r`),
    }));
  }
  if (cmd === 'replay') {
    const dir = positional[1];
    if (!dir || !fs.existsSync(path.join(dir, 'steps.jsonl'))) throw new Error('Usage: browserctrl replay <recording dir> [--out FILE] [--no-open]');
    const file = path.resolve(flags.out || path.join(os.tmpdir(), `browserctrl-replay-${path.basename(path.resolve(dir))}.html`));
    fs.writeFileSync(file, rec.replayHtml(dir));
    if (!flags['no-open']) execFile(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [file]);
    return out({ replay: file, bytes: fs.statSync(file).size });
  }
  if (cmd === 'rec' && positional[1] === 'status') {
    const rows = Object.entries(rec.all());
    if (flags.json) return out(Object.fromEntries(rows));
    return out(rows.map(([t, r]) => `${t.slice(0, 8)}  :${r.port}  ${r.n} stills  since ${new Date(r.startedAt).toISOString().slice(11, 19)}  ${r.dir}`).join('\n') || '(no tab is being recorded)');
  }
  if (cmd === 'cooldown') {
    if (positional[1] === 'clear') {
      if (!positional[2]) throw new Error('Usage: browserctrl cooldown clear <site>');
      const url = /^[a-z]+:\/\//i.test(positional[2]) ? positional[2] : `https://${positional[2]}`;
      return out({ cleared: cooldown.clear(url) ? cooldown.siteOf(url) : null });
    }
    if (flags.json) return out(cooldown.list());
    return out(cooldownLines().join('\n') || '(no site is cooling down)');
  }
  if (cmd === 'captcha' && positional[1] === 'plugins') {
    const list = await captcha.plugins();
    return out(list.length ? list.map(p => p.error ? `${p.file}  (failed to load: ${p.error})` : `${p.name.padEnd(12)} ${p.kinds.join(', ')}  ${p.file}`).join('\n') : `(no solver plugins; put one in ${configPath('plugins')} or list it in BROWSERCTRL_CAPTCHA_PLUGINS)`);
  }
  if (cmd === 'captcha' && positional[1] && !/^[0-9a-f]{4,}$/i.test(positional[1]) && !/^\d+$/.test(positional[1])) {
    const plugin = (await captcha.plugins()).find(p => p.name === positional[1]);
    if (plugin?.cli) return out(await plugin.cli(positional.slice(2), captcha.pluginApi));
    if (positional[1] === 'solver') throw new Error('The jigsaw solver is an optional plugin now: browserctrl captcha plugins lists what is installed.');
  }
  if (cmd === 'recipe' && positional[1] !== 'run') {
    const sub = positional[1] || 'list';
    const row = r => `${r.name.padEnd(28)} ${r.error || `${r.kind}${r.tab === 'handoff' ? ', handoff tab' : ''}${r.source !== 'local' ? `, tap ${r.source}` : ''}  ${r.description || ''}`}`;
    if (sub === 'list') return out(flags.json ? listRecipes() : listRecipes().map(row).join('\n') || '(no recipes yet; add a tap: browserctrl recipe tap add <git-url>)');
    if (sub === 'find') {
      const found = findRecipes(positional.slice(2).join(' '));
      return out(flags.json ? found : found.map(row).join('\n') || '(no matching recipe)');
    }
    if (sub === 'tap') {
      const action = positional[2] || 'list';
      if (action === 'list') return out(listTaps().join('\n') || '(no taps)');
      if (action === 'add') return out(await tapAdd(positional[3], positional[4]));
      if (action === 'update') return out(await tapUpdate(positional[3] ?? (typeof flags.accept === "string" ? flags.accept : undefined), undefined, { accept: Boolean(flags.accept) }));
      if (action === 'remove') return out(tapRemove(positional[3]));
      throw new Error('Usage: browserctrl recipe tap list | add <git-url> [name] | update [name] [--accept] | remove <name>');
    }
    const store = createStore();
    if (sub === 'endpoints') {
      const off = recording.enabled('capture') ? '' : ' Capture is off: browserctrl capture on, then use the site.';
      if (!positional[2]) return out(store.hosts().join('\n') || `(nothing captured yet)${off}`);
      const rows = store.catalog(positional[2]);
      return out(flags.json ? rows : rows.map(r => `${String(r.count).padStart(4)}  ${r.lastSeen.slice(0, 16)}  ${r.status ?? '-'}  ${r.template}`).join('\n') || `(nothing captured for this host)${off}`);
    }
    if (sub === 'inspect') return out(store.exemplars(positional[2], positional[3]));
    throw new Error('Usage: browserctrl recipe list | find <url or words> | run <site/name> [key=value ...] [--raw] --browser B | endpoints [host] | inspect <host> [match] | tap ...');
  }

  if (cmd === 'claims') {
    const port = flags.browser || flags.port ? await requireBrowser(flags) : null;
    const rows = claims.list(port);
    if (flags.json) return out(rows);
    if (flags.jsonl) return outLines(rows);
    return out(rows.length ? rows.map(r => `${r.targetId.slice(0, 8)}  :${r.port}  ${r.label} (${r.owner})  ${Math.round(r.ageMs / 60000)}m ago`).join('\n') : '(no live claims)');
  }

  if (cmd === 'release' && (flags.mine || !positional[1])) return out({ released: claims.releaseMine() });

  if (cmd === 'annotations') {
    if (flags.clear) return out({ cleared: annotations.clear() });
    const rows = flags.consume ? annotations.consume() : annotations.pending();
    return out(flags.json ? rows : annotations.render(rows));
  }

  if (cmd === 'group' || cmd === 'ungroup') {
    const port = await requireBrowser(flags);
    const patterns = String(flags.url || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!patterns.length) throw new Error(`Usage: browserctrl ${cmd} --url <substring>[,<substring>...]`);
    const expression = cmd === 'group'
      ? `__cdpAgent.groupByUrl(${JSON.stringify(patterns)}, ${JSON.stringify({
          title: flags.title || 'agent', color: flags.color || 'blue', collapsed: Boolean(flags.collapsed),
        })})`
      : `__cdpAgent.ungroupByUrl(${JSON.stringify(patterns)})`;
    return out(await ext.evaluate(port, expression));
  }

  if (cmd === 'bridge') {
    await ensureRunning();
    return out({ bridge: `http://127.0.0.1:${BRIDGE_PORT}`, tray: `http://127.0.0.1:${BRIDGE_PORT}/tray?t=${bridgeToken()}` });
  }

  if (cmd === 'record' && positional[1] === 'stop') {
    await ensureRunning();
    const id = positional[2] || (await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings`)).json()).find(r => !r.stoppedAt)?.id;
    if (!id) throw new Error('No recording is running.');
    const res = await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings/${id}/stop`, { method: 'POST' })).json();
    return out({
      ...res,
      next: res.hasVideo ? `browserctrl annotate ${id} --browser <name>` : `browserctrl recording ${id} --steps`,
    });
  }

  if (cmd === 'recordings') {
    await ensureRunning();
    const rows = await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings`)).json();
    return out(
      rows.length
        ? rows.map(r => `${r.id}  ${r.stoppedAt ? 'done' : 'RECORDING'}  ${r.events} events  ${r.marks} marks${r.label ? `  ${r.label}` : ''}`).join('\n')
        : '(no recordings)',
    );
  }

  if (cmd === 'recording') {
    await ensureRunning();
    const id = positional[1];
    if (!id) throw new Error('Which recording? See: browserctrl recordings');
    if (flags.steps) return out(await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings/${id}/steps`)).text());
    const marks = await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings/${id}/marks`)).json();
    if (flags.json) return out(marks);
    const summary = await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings/${id}`)).json();
    const lines = [`${summary.id}  ${Math.round(summary.durationMs / 1000)}s  ${summary.events} events  video: ${summary.hasVideo ? 'yes' : 'no'}`, ''];
    for (const m of marks) {
      lines.push(`${m.clock}  ${m.note || '(no note)'}`);
      lines.push(`     -> ${m.summary}`);
      const el = m.events?.[0]?.element;
      if (el) lines.push(`     -> ${el.role} "${el.name}"${el.testid ? ` [${el.testid}]` : ''}  selector: ${el.selector}`);
      if (m.events?.[0]?.url) lines.push(`     -> ${m.events[0].url}`);
    }
    return out(lines.join('\n'));
  }

  // A download is a file, not a page: no browser needed.
  // wait --ms N (or --sleep/--seconds) with nothing to wait for: a pause (lib/cli-flags.mjs).
  if (cmd === 'wait' && flags.pause !== undefined) {
    const ms = Math.min(Number(flags.pause), MAX_PAUSE_MS);
    if (!(ms >= 0)) throw Object.assign(new Error('--pause takes milliseconds'), { exitCode: EXIT.USAGE });
    await new Promise(r => setTimeout(r, ms));
    return quiet ? undefined : out({ paused_ms: ms });
  }
  if (cmd === 'wait' && flags.download) {
    const r = await waitDownload(flags);
    if (!r.path) { no(r.reason); return quiet ? undefined : out({ downloaded: false, reason: r.reason }); }
    return quiet ? undefined : out(flags.json ? r : r.path);
  }

  const port = await requireBrowser(flags);
  const conn = await connect(port, { mediated: true });
  let stillAfter = null;
  try {
    if (cmd === 'activity') return activityOutput(await conn.activity(positional[1] || 'list', activityDetails(flags)), flags);
    if (cmd === 'use') {
      // use <tab>: this agent's current tab on this browser; use: print it; use --clear: forget it.
      if (flags.clear) return out({ cleared: currentTab.clear(port) });
      if (!positional[1]) {
        const cur = currentTab.get(port);
        if (!cur) { no(`No current tab for ${agentId()} on this browser. Set one with browserctrl use <tab>.`); return; }
        const t = await resolveTabArg(conn, port, '.');
        return out(flags.json ? { tab: t.id, targetId: t.targetId, title: t.title, url: t.url, agent: agentId() } : t.id);
      }
      const t = await resolveTabArg(conn, port, positional[1]);
      claims.claim(port, t.targetId, { steal: Boolean(flags.steal) });
      currentTab.set(port, t.targetId);
      if (/^pid:/.test(agentId())) console.error('(BROWSERCTRL_AGENT_ID is not set, so the current tab lasts only while this shell runs. Set BROWSERCTRL_AGENT_ID=<name> on each command line to keep it across shell calls.)');
      return out(flags.json ? { current: t.id, targetId: t.targetId, title: t.title, url: t.url, agent: agentId() } : t.id);
    }
    if (cmd === 'do' && flags['each-tab'] !== undefined) return await doEachTab(conn, port, positional.slice(1), flags);
    // With a current tab, the tab may be left out (see lib/current-tab.mjs for how a word is told
    // apart from a tab); "." always stands for it.
    if (currentTab.TAB_COMMANDS.has(cmd)) {
      const placed = currentTab.placeTab(positional, { hasCurrent: Boolean(currentTab.get(port)), aliases: state.aliasNames(port) });
      positional.splice(0, positional.length, ...placed);
    }
    if (cmd === 'ready') {
      const tab = await resolveTabArg(conn, port, positional[1]);
      let r;
      try { r = await waitForBackgroundReady(conn, tab.targetId, {waitUntil: flags.until || 'load', timeoutMs: Number(flags.timeout || 15000), selector: flags.selector, text: flags.text, url: flags.url}); }
      catch (e) {
        if (!/readiness timed out/.test(e.message)) throw e;
        no(e.message);
        return quiet ? undefined : out({ ready: false, reason: e.message });
      }
      return quiet ? undefined : out(r);
    }
    if (cmd === 'status') return out(await conn.status());
    if (cmd === 'stop') {
      await conn.stop().catch(() => {});
      return out(`Daemon stopped for port ${port}`);
    }
    if (cmd === 'profiles') {
      const info = await profiles.inspect(conn);
      if (flags.json) return out({ userDataDir: info.userDataDir, profiles: info.profiles });
      return out([`user data: ${info.userDataDir}`, ...info.profiles.map(p =>
        `${p.dir.padEnd(12)} ${p.name.slice(0, 24).padEnd(24)} ${p.tabs ? `${p.tabs} tab${p.tabs === 1 ? '' : 's'}` : p.contexts.length ? 'open, no tabs' : 'no window'}` +
        `${p.default ? '  [default: new tabs land here]' : ''}${p.email ? `  ${p.email}` : ''}`)].join('\n'));
    }
    if (cmd === 'tabs') {
      if (!flags.json && !flags.jsonl && !flags.ids) for (const line of cooldownLines()) console.error(line);
      let rows = await ops.tabs(conn, { focus: !flags['no-focus'] });
      // Profile names cost a one-time probe per profile; see lib/profiles.mjs.
      rows = flags.profile ? await profiles.filterByProfile(conn, rows, flags.profile) : await profiles.labelTabs(conn, rows);
      const cur = currentTab.get(port);
      if (cur) rows = rows.map(t => (t.targetId === cur.targetId ? { ...t, current: true } : t));
      if (flags.json) return out(rows);
      if (flags.jsonl) return outLines(rows);
      // One id per line, for xargs: browserctrl tabs --ids | xargs -n1 browserctrl text
      if (flags.ids) { if (rows.length) process.stdout.write(rows.map(t => t.id).join('\n') + '\n'); return; }
      return out(
        rows
          .map(t => {
            const tags = [];
            if (t.focused) tags.push('←you');
            if (t.current) tags.push('current');
            if (t.rendering) tags.push('rendering');
            if (t.anonymous) tags.push('anonymous');
            if (t.marked) tags.push(`marked${t.marked.note ? `: ${t.marked.note}` : ''}`);
            if (t.suspended) tags.push('suspended');
            if (t.claimedBy) tags.push(t.claimedBy);
            const name = t.alias ? `${t.alias} (${t.id})` : t.id;
            const profile = rows.some(r => r.profile && r.profile !== '?') ? `${(t.profile || '-').slice(0, 14).padEnd(14)} ` : '';
            return `${name.padEnd(22)} ${profile}${(t.title || '').slice(0, 38).padEnd(38)}  ${t.url.slice(0, 52)}${tags.length ? `  [${tags.join(' | ')}]` : ''}`;
          })
          .join('\n') || '(no tabs)',
      );
    }
    if (cmd === 'gc') {
      // Close tabs agents left behind, and duplicates (lib/gc.mjs). --dry-run only reports.
      const hours = v => (v === undefined ? undefined : Number(v));
      const settings = gc.loadSettings(PORT_TO_KEY[port], { overrides: {
        ttlHours: hours(flags.ttl), orphanGraceMinutes: hours(flags['orphan-grace']),
        unownedTtlHours: hours(flags['unowned-ttl']), dedupe: flags['no-dedupe'] ? false : undefined,
      } });
      for (const [k, v] of [['ttl', settings.ttlHours], ['orphan-grace', settings.orphanGraceMinutes], ['unowned-ttl', settings.unowned.ttlHours]]) {
        if (!Number.isFinite(v) || v < 0) throw exitError(`--${k} takes a number (hours, or minutes for --orphan-grace)`, EXIT.USAGE);
      }
      const rows = await ops.tabs(conn, { focus: true });
      const { seen } = opened.sync(port, rows);
      const ledger = new Map(opened.list(port).map(o => [o.targetId, o]));
      const table = opened.processTable();
      const result = gc.plan({
        tabs: rows.map(t => ({ ...t, claimed: Boolean(t.claimedBy) })),
        opened: ledger, seen, settings, alive: s => opened.sessionAlive(s, table),
      });
      const closed = [], failed = [];
      if (!flags['dry-run']) {
        for (const t of result.close) {
          try { await ops.closeTab(conn, t.targetId); currentTab.clear(port, { targetId: t.targetId }); closed.push(t); }
          catch (e) { failed.push({ ...t, error: e.message.split('\n')[0] }); }
        }
      }
      const report = { dryRun: Boolean(flags['dry-run']), settings: settings.file, [flags['dry-run'] ? 'wouldClose' : 'closed']: flags['dry-run'] ? result.close : closed, failed, kept: result.kept };
      if (flags.json) return out(report);
      const line = t => `  ${t.id}  ${(t.title || '').slice(0, 34).padEnd(34)}  ${t.url.slice(0, 48).padEnd(48)}  ${t.why}`;
      const gone = flags['dry-run'] ? result.close : closed;
      return out([
        `${flags['dry-run'] ? 'would close' : 'closed'} ${gone.length} of ${rows.length} tabs (settings: ${settings.file})`,
        ...gone.map(line),
        ...(failed.length ? [`could not close ${failed.length}:`, ...failed.map(t => `${line(t)}  (${t.error})`)] : []),
        `kept ${result.kept.length}:`, ...result.kept.map(line),
      ].join('\n'));
    }
    if (cmd === 'marks') {
      const rows = state.marks(port);
      if (flags.json) return out(rows);
      if (!rows.length) return out('(no marked tabs)');
      const all = await ops.tabs(conn);
      return out(
        rows
          .map(m => {
            const t = all.find(x => x.targetId === m.targetId);
            return `${m.targetId.slice(0, 8)}  ${(t?.title || m.title || '(closed)').slice(0, 40).padEnd(40)}  ${Math.round(m.ageMs / 60000)}m ago${m.note ? `  note: ${m.note}` : ''}`;
          })
          .join('\n'),
      );
    }
    if (cmd === 'tray') {
      await ensureRunning();
      const trayUrl = `http://127.0.0.1:${BRIDGE_PORT}/tray?t=${bridgeToken()}`;
      await ops.newTab(conn, trayUrl);
      return out({ tray: trayUrl });
    }
    if (cmd === 'record') {
      await ensureRunning();
      const sub = positional[1];
      if (sub === 'start') {
        const meta = await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ port, video: Boolean(flags.video), apps: flags.apps !== 'false', label: flags.label === true ? null : flags.label }),
        })).json();
        return out({ ...meta, note: 'Drive the browser now. Stop with: browserctrl record stop ' + meta.id });
      }
      if (sub === 'stop') {
        const id = positional[2] || (await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings`)).json()).find(r => !r.stoppedAt)?.id;
        if (!id) throw new Error('No recording is running.');
        const res = await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/recordings/${id}/stop`, { method: 'POST' })).json();
        return out({ ...res, annotate: res.hasVideo ? `browserctrl annotate ${id} --browser <name>` : 'no video: read the steps with browserctrl recording ' + id + ' --steps' });
      }
      if (sub === 'arm') {
        const st = await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/prewarm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ port }),
        })).json();
        return out({ ...st, note: 'Capture is warming. `browserctrl record start --video` will adopt it, so the first seconds are on film.' });
      }
      if (sub === 'disarm') {
        return out(await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/prewarm`, { method: 'DELETE' })).json());
      }
      if (sub === 'status') {
        return out(await (await bridgeFetch(`http://127.0.0.1:${BRIDGE_PORT}/api/prewarm`)).json());
      }
      throw new Error('Usage: browserctrl record start|stop [id] | browserctrl record arm|disarm|status');
    }
    if (cmd === 'annotate') {
      await ensureRunning();
      const id = positional[1];
      const url = `http://127.0.0.1:${BRIDGE_PORT}/annotator?id=${encodeURIComponent(id)}&t=${bridgeToken()}`;
      await ops.newTab(conn, url);
      return out({ annotator: url });
    }
    if (cmd === 'ext') {
      const sub = positional[1];
      if (!sub || sub === 'info') return out(await ext.info(port));
      if (sub === 'group') {
        const pats = (flags.url || '').split(',').map(s => s.trim()).filter(Boolean);
        if (!pats.length) throw new Error('Usage: browserctrl ext group --url <substr>[,<substr>...] [--title T] [--color blue] [--collapsed]');
        return out(await ext.evaluate(port, `__cdpAgent.groupByUrl(${JSON.stringify(pats)}, ${JSON.stringify({
          title: flags.title || 'agent',
          color: flags.color || 'blue',
          collapsed: Boolean(flags.collapsed),
        })})`));
      }
      if (sub === 'outline') return out(await ext.operation(port, 'outline'));
      if (sub === 'undo-close') return out(await ext.evaluate(port, '__cdpAgent.undoClose()'));
      if (sub === 'api') {
        const apiPath = positional[2];
        if (!apiPath) throw new Error('Usage: browserctrl ext api <chrome.path> [jsonArgs]   e.g. browserctrl ext api tabs.update \'[123,{"pinned":true}]\'');
        let args = [];
        const raw = positional.slice(3).join(' ').trim();
        if (raw) {
          try { args = JSON.parse(raw); } catch { throw new Error(`args must be JSON: ${raw}`); }
          if (!Array.isArray(args)) args = [args];
        }
        if (['tabs.query','tabGroups.query','tabGroups.get','tabs.group','tabs.remove','tabGroups.update'].includes(apiPath)) return out(await ext.operation(port, apiPath, args));
        return out(await ext.evaluate(port, `__cdpAgent.api(${JSON.stringify(apiPath)}, ${JSON.stringify(args)})`));
      }
      if (sub === 'apis') return out(await ext.evaluate(port, '__cdpAgent.apis()'));
      if (sub === 'eval') {
        const expr = positional.slice(2).join(' ');
        if (!expr) throw new Error('Usage: browserctrl ext eval "chrome.bookmarks.getTree()"');
        return out(await ext.evaluate(port, expr));
      }
      throw new Error('Usage: browserctrl ext [info] | apis | api <chrome.path> [jsonArgs] | group --url a,b | outline | undo-close | eval <expr>');
    }
    if (cmd === 'recipe') {
      const params = Object.fromEntries(positional.slice(3).map(kv => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
      const res = await runRecipe(conn, loadRecipe(positional[2]), params, {
        raw: Boolean(flags.raw), force: Boolean(flags.force), handoff: !flags['no-handoff'],
        ...(flags['handoff-timeout'] ? { handoffMs: Number(flags['handoff-timeout']) } : {}),
      });
      if (res.challenge) console.error(`  challenge: ${res.challenge.captcha} cleared by ${res.challenge.solvedBy}${res.challenge.waitedMs ? ` after ${Math.round(res.challenge.waitedMs / 1000)} s` : ''}`);
      console.error(`[${res.recipe}] ${res.count} items, ${res.calls} calls, ${res.ms} ms (tab ${res.tab})`);
      for (const r of res.retried || []) console.error(`  retried after: ${r}`);
      return out(res.items);
    }
    if (cmd === 'visit') {
      let urls = positional.slice(1);
      if (!urls.length) throw new Error('Usage: browserctrl visit <url|/path> ... [--from <tab>] [--grep "Source branch|files changed"] [--context 1] [--then items] [--parallel 4]');
      // Paths from `items` resolve against the tab they came from.
      if (flags.from) {
        const base = (await ops.resolveTab(conn, flags.from)).url;
        urls = urls.map(u => new URL(u, base).href);
      }
      const res = await visit(conn, urls, {
        grep: flags.grep, then: flags.then === 'items' ? 'items' : 'text', parallel: Number(flags.parallel || 4),
        maxText: Number(flags['max-text'] || 1500), force: Boolean(flags.force), show: show.showing(flags), context: flags.context != null ? Number(flags.context) : 1,
      });
      return out(flags.json ? res : formatVisits(res));
    }
    if (cmd === 'rec') {
      const sub = positional[1];
      if (!['start', 'stop', 'recover'].includes(sub) || !positional[2]) throw new Error('Usage: browserctrl rec start|stop <tab> [--out DIR] [--label L]; rec recover <full-closed-target-id>');
      if (sub === 'recover') return out(await conn.recording('recover', positional[2]));
      const t = await resolveTabArg(conn, port, positional[2]);
      if (sub === 'start') return out(await conn.recording('start', t.targetId, { out: flags.out, label: flags.label === true ? null : flags.label }));
      const row = rec.get(t.targetId);
      const res = row?.managed ? await conn.recording('stop', t.targetId) : await rec.stop(conn, t.targetId);
      return out({ ...res, replay: `browserctrl replay ${res.recording}` });
    }
    if (cmd === 'open') {
      if (flags.profile && flags.anonymous) throw new Error('--profile and --anonymous are exclusive: an anonymous tab belongs to no profile.');
      if (positional[1]) cooldown.guard(positional[1], { force: Boolean(flags.force), action: 'open' });
      let res = flags.profile
        ? await profiles.openInProfile(conn, positional[1], flags.profile)
        : await ops.newTab(conn, positional[1], { anonymous: Boolean(flags.anonymous) });
      if (flags.until !== 'none' && positional[1]) {
        await ops.waitForReady(conn, res.targetId, { waitUntil: flags.until || 'load' }).catch(() => {});
        res = await observe(conn, res.targetId, res);
      }
      hint(positional[1], flags);
      // The new tab becomes this agent's current tab: later commands may leave the tab out.
      currentTab.set(port, res.targetId);
      // --id: only the new tab's id, for t=$(browserctrl open URL --id)
      usageLog.noteUsage({ host: positional[1], tab: res.targetId });
      if (flags['for-vault']) console.error(`(tab ${res.id} is claimed by ${agentId()}: run the commands that use it, and agent-vault's browser.fill, as that identity: --agent-id ${agentId()} or BROWSERCTRL_AGENT_ID=${agentId()}; fill's tab_id takes the id printed here or the full target id)`);
      out(flags.id ? (flags.json ? { id: res.id, targetId: res.targetId, url: res.url, agent: agentId() } : res.id) : res);
      return await thenAfter(conn, port, res.targetId);
    }

    const tab = await resolveTabArg(conn, port, positional[1]);
    const targetId = tab.targetId;
    if (MUTATING.has(cmd) || (cmd === 'check' && positional[2] !== undefined && !flags.expect)) claims.claim(port, targetId, { steal: Boolean(flags.steal) });
    if (rec.get(targetId) && (STILL_ACT.has(cmd) || STILL_READ.has(cmd))) {
      // One still per action once the command is done (or failed), outside its timing.
      stillAfter = { targetId, label: actionLabel(cmd, positional, flags), ifChanged: STILL_READ.has(cmd) };
    }

    const target = {
      ref: refName(flags.ref),
      selector: flags.selector,
      x: flags.x !== undefined ? Number(flags.x) : undefined,
      y: flags.y !== undefined ? Number(flags.y) : undefined,
      token: flags.token,
    };
    const timeoutMs = flags.timeout ? Number(flags.timeout) : undefined;
    // The natural forms: `click <tab> ref_9`, `click <tab> "#id"`, `fill <tab> ref_61 "value"`,
    // and by the name a person sees: `click <tab> "Save"`, `fill <tab> "Search" "aeron"`.
    // `fill <tab> ref_14 = "x"`, the do step's spelling: the = is not the value.
    if (['fill', 'select'].includes(cmd) && positional[3] === '=' && positional.length > 4) positional.splice(3, 1);
    let valueArg = positional[2];
    let named = null;
    if (TARGET_CMDS.has(cmd) && !flags.intent && !target.ref && !target.selector && target.x === undefined && positional[2] !== undefined) {
      const p = String(positional[2]);
      if (!p.trim()) throw new Error(`Usage: browserctrl ${cmd} ${tab.id} "<visible name>" | ref_N | "<css>": the target is empty (a shell variable that should hold it is unset?)`);
      const num = (v) => v !== undefined && /^-?\d+(\.\d+)?$/.test(String(v));
      if (isRef(p)) target.ref = refName(p);
      else if (num(p) && num(positional[3]) && cmd !== 'fill') { target.x = Number(p); target.y = Number(positional[3]); } // click <tab> 150 407
      else if (looksLikeSelector(p) || await selectorOnPage(conn, targetId, p)) target.selector = p;
      else if (/^i\d+$/.test(p)) throw new Error(`${p} is an item id from \`items\`, not a ref. Click the item by its text: browserctrl do ${tab.id} 'click "<the item's text>"', or use a ref_N from browserctrl read ${tab.id}.`);
      else if (['click', 'hover', 'select', 'upload'].includes(cmd) || (cmd === 'fill' && (positional[3] !== undefined || typeof flags.value === 'string'))) named = p;
      else if (cmd !== 'fill') throw new Error(`"${p}" is not a ref (ref_9) or a CSS selector. Name it in words instead: browserctrl do ${tab.id} '${cmd} "${p}"', or browserctrl ${cmd} ${tab.id} --intent "${p}".`);
      if (target.ref || target.selector) valueArg = positional[3];
      if (target.x !== undefined) valueArg = positional[4];
    }
    usageLog.noteUsage({ tab: targetId, ...(ACTION_FLAGS[cmd] && cmd !== 'nav' ? { k: named !== null ? 'name' : target.ref ? 'ref' : target.selector ? 'sel' : target.x !== undefined ? 'xy' : flags.intent ? 'intent' : 'none' } : {}) });
    // A ref means what the agent's last `read` of this tab printed, not whatever snapshot
    // ran last (do and --intent read the page again).
    if (target.ref && !target.token) target.token = readtokens.recall(port, targetId);

    // --show / BROWSERCTRL_SHOW=1: bring the tab forward, outline the target and log the
    // action in a corner panel, so a person can watch the automation.
    if (show.showing(flags) && ['click', 'fill', 'select', 'hover', 'key', 'type', 'scroll', 'scroll-to', 'nav', 'reload'].includes(cmd)) {
      await show.bringToFront(conn, targetId);
      const what = flags.intent ? `"${flags.intent}"` : target.ref || target.selector || positional.slice(2).join(' ');
      await show.panel(conn, targetId, { title: 'browserctrl', append: `▶ ${cmd} ${String(what).slice(0, 70)}${flags.value !== undefined ? ` = ${String(flags.value).slice(0, 30)}` : ''}` });
      const label = cmd === 'fill' ? `type "${String(flags.value ?? positional[2] ?? '').slice(0, 40)}"` : cmd === 'type' ? `type "${String(positional[2] ?? '').slice(0, 40)}"` : cmd === 'key' ? `⌨ ${positional[2]}` : cmd === 'nav' ? `go to ${String(positional[2] || '').slice(0, 60)}` : `${cmd} ${String(what).slice(0, 50)}`;
      if (!flags.intent) await show.act(conn, targetId, { ref: target.ref, kind: cmd, label });
      await show.busy(conn, targetId, false); // the idle timer runs from here until the next command
    }

    // A visible name: found the way a do step finds it (exact name, else Jev), and done as one.
    if (cmd === 'check' && positional[2] !== undefined && !flags.expect) named = String(positional[2]);
    // upload's files: the words after its target, and --files a,b.
    const filesGiven = () => [...(typeof flags.files === 'string' ? flags.files.split(',').filter(Boolean) : []),
      ...positional.slice(named !== null || (positional[2] !== undefined && (target.ref || target.selector) && !flags.ref && !flags.selector) ? 3 : 2)];
    if (named !== null && cmd === 'upload') return await uploadByName(conn, port, targetId, named, uploadPaths(filesGiven()), flags);
    if (named !== null) {
      const value = cmd === 'fill' ? (flags.value ?? positional[3]) : cmd === 'select' ? (flags.label ?? flags.value ?? positional[3]) : undefined;
      if (cmd === 'select' && (value === undefined || value === true)) throw new Error(`Usage: browserctrl select ${tab.id} "<list name>" "<option>"`);
      if (cmd === 'click' && (flags.button || flags.count || flags.mod)) throw new Error('--button, --count and --mod need a ref or a CSS selector: browserctrl click <tab> ref_9 --button right');
      const q = v => `"${String(v)}"`;
      const step = `${cmd}${cmd === 'click' && flags.commit ? '!' : ''} ${q(named)}${value !== undefined ? ` = ${q(value)}` : ''}`;
      return await actByName(conn, port, targetId, step, flags);
    }

    // Refs that --intent prints come from its own snapshot, the page's latest. A do plan reads
    // the caller's refs in the caller's last read, and hands over its own snapshot only when
    // its report prints refs.
    const callerToken = cmd === 'do' ? readtokens.recall(port, targetId) : null;
    if (flags.intent) readtokens.forget(port, targetId);
    // --intent: Jev picks the target from the page instead of the caller naming a ref.
    if (flags.intent && ['click', 'fill', 'select', 'hover'].includes(cmd)) {
      const cfg = jev.jevKey();
      const snap = await ops.readPage(conn, targetId, { maxText: 0, max: 1500, all: true });
      const view = await ops.evaluate(conn, targetId, jev.VIEW_TEXT);
      const pick = await jev.pickTarget(cfg, snap, { intent: String(flags.intent), action: cmd, view });
      const why = jev.refusal(pick, flags['min-p'] ? Number(flags['min-p']) : undefined);
      if (why) {
        // A click that could commit is refused (5); an unsure pick stops like a do step (3).
        process.exitCode = /intents never click it/.test(why) ? EXIT.REFUSED : EXIT.STOPPED;
        return out({ acted: false, reason: why, candidates: pick.ranked, jev_ms: pick.ms });
      }
      const t = { ref: pick.pick.ref, token: snap.token };
      let result;
      if (cmd === 'click') result = await ops.click(conn, targetId, { ...t, button: flags.button || 'left', clickCount: Number(flags.count || 1) });
      else if (cmd === 'fill') result = await ops.fill(conn, targetId, { ...t, value: flags.value ?? positional[2] });
      else if (cmd === 'select') result = await ops.selectOption(conn, targetId, { ...t, value: flags.value, label: flags.label });
      else result = await ops.hover(conn, targetId, t);
      const report = { acted: true, target: { ref: t.ref, role: pick.pick.role, name: (pick.pick.name || '').slice(0, 80) }, p: pick.p, result, jev_ms: pick.ms };
      if (!flags['no-check']) {
        await ops.waitForReady(conn, targetId, { timeoutMs: 5000 }).catch(() => {});
        await new Promise(r => setTimeout(r, 400));
        const page = await ops.evaluate(conn, targetId, jev.VIEW_TEXT);
        report.page = { url: page.url, title: page.title };
        report.after = await jev.checkPage(cfg, page, { expect: flags.expect });
      }
      out(report);
      return await thenAfter(conn, port, targetId);
    }

    switch (cmd) {
      case 'do': {
        // --resume: the tab's last stopped plan from its failed step (--replace swaps that step).
        const lines = flags.resume ? resumeLines(targetId, { replace: typeof flags.replace === 'string' ? flags.replace : null }) : planLines(positional.slice(2), flags);
        if (!lines.length && !flags.repeat) throw new Error('Usage: browserctrl do <tab> \'click "More filters"\' \'click Apply => "results are filtered"\' ... [--dismiss "cookie banner, …"] [--repeat \'click Next\' [--until "…"] --collect items|text|rows [--out FILE|-]] [--then items|text] [--open N --grep "label|label"]   (do <tab> - reads the steps from stdin)');
        const outPath = typeof flags.out === 'string' ? flags.out : null;
        if (flags.out !== undefined && !outPath) throw new Error('--out needs a file name, or - for stdout');
        if (outPath && (!flags.repeat || !flags.collect)) throw new Error('--out needs --repeat \'<step>\' and --collect text|items|rows');
        if (flags['page-cap'] !== undefined && !(Number(flags['page-cap']) > 0)) throw new Error('--page-cap must be a positive number');
        const sink = outPath ? collectSink(outPath) : null;
        let r;
        try {
          r = await runSteps(conn, targetId, lines, { ...doOptions(flags), onWarning: warning => console.error(`⚠ ${warning}`),
            max: flags.max ? Number(flags.max) : outPath ? 1000 : undefined, collectSink: sink?.write, collectOut: outPath, refToken: callerToken,
          });
        } finally { await sink?.close(); }
        if (r.refsToken) readtokens.remember(port, targetId, r.refsToken);
        noteRun(r);
        if (flags.then) usageLog.noteUsage({ then: String(flags.then) });
        if (!r.done) process.exitCode = EXIT.STOPPED;
        const retry = r.stopped ? dismissRetry(r) : null;
        // The report is stdout's data, unless --out sends the collected pages there or to a file.
        const print = outPath ? say : console.log;
        if (quiet) {
          if (r.stopped) say(`✗ stopped at step ${r.stopped.step}: ${r.stopped.reason}${retry ? `\n${retry}` : ''}`);
        } else print(flags.json ? JSON.stringify(retry ? { ...r, retry } : r, null, 2) : formatSteps({ ...r, warnings: [] }) + (retry ? `\n${retry}` : ''));
        return;
      }
      case 'items': case 'read': case 'text': case 'table': case 'fields':
        return await observeCommand(cmd, conn, port, targetId, flags, positional[1]);
      case 'check': {
        const page = await ops.evaluate(conn, targetId, jev.VIEW_TEXT);
        const c = await jev.checkPage(jev.jevKey(), page, { expect: flags.expect });
        const cool = c.flags.includes('challenge') ? cooldown.record(page.url, { kind: 'challenge (Jev)' }) : null;
        if (flags.expect && !c.expected) no(`The page does not show: ${flags.expect} (p=${c.checks.expect})`);
        if (quiet) return;
        return out({ page: { url: page.url, title: page.title }, ...c, ...(cool ? { cooldown: cooldown.describe(cool) } : {}) });
      }
      case 'find': {
        const pattern = positional.slice(2).join(' ');
        if (!pattern) throw new Error('Usage: browserctrl find <tab> "<text or regex>"');
        try { new RegExp(pattern, 'i'); } catch (e) { throw new Error(`Invalid pattern: ${e.message}`); }
        await waitToRead(conn, targetId, flags);
        const r = await recovering(conn, targetId, flags, (id) => ops.evaluate(conn, id, finder.FIND(pattern, { limit: Number(flags.max) || 25 }), { retry: true }));
        // --enabled: a disabled control (a greyed-out Next) does not count as found.
        if (flags.enabled) { r.rows = r.rows.filter(x => !x.disabled && x.role !== 'text'); r.matches = r.rows.length + (r.more || 0); }
        const count = r.rows.length ? Math.max(r.matches, r.rows.length) : 0;
        // grep-like: exit 1 when nothing matches; -q prints nothing; --count prints the number.
        if (!count) no(flags.json || flags.count || flags.jsonl ? '' : finder.formatFind(r, pattern));
        if (quiet) return;
        if (flags.count) return out(String(count));
        if (flags.jsonl) return outLines(r.rows);
        if (flags.json) return out(r);
        if (count) return out(finder.formatFind(r, pattern));
        return;
      }
      case 'html': {
        const html = await ops.html(conn, targetId, positional[2]);
        return out(flags.json ? { html } : html);
      }
      case 'eval': {
        const expr = positional.slice(2).join(' ');
        const res = await ops.evaluate(conn, targetId, expr, { timeoutMs, caller: true });
        if (flags.out !== undefined) return say(writeEvalResult(flags.out, res, { force: Boolean(flags.force) }));
        const tip = evalHint(expr, tab.id);
        if (tip && !quiet) console.error(`hint: ${tip}`);
        return out(res);
      }
      case 'frame': {
        // An out-of-process iframe is its own CDP target. Work in its session:
        // select it by URL substring, or exactly by target id after --list.
        const spec = flags.target || flags.match || flags.url;
        if (flags.list) {
          const { targetInfos } = await conn.browser('Target.getTargets');
          const inTab = async frameId => {
            const seen = new Set();
            let current = frameId;
            while (current && !seen.has(current)) {
              seen.add(current);
              const { targetInfo } = await conn.browser('Target.getTargetInfo', { targetId: current });
              if (!targetInfo) return false;
              if (targetInfo.targetId === targetId) return true;
              current = targetInfo.parentId || targetInfo.parentFrameId;
            }
            return false;
          };
          const frames = [];
          for (const t of targetInfos.filter(t => t.type === 'iframe' && (!spec || String(t.url || '').includes(spec)))) {
            if (await inTab(t.targetId)) frames.push(t);
          }
          if (flags.json) return out(frames.map(t => ({ targetId: t.targetId, url: t.url })));
          if (!frames.length) return say('No iframe targets.');
          return say(frames.map(t => `${t.targetId}  ${t.url}`).join('\n'));
        }
        if (!spec) throw new Error('Usage: browserctrl frame <tab> --match <url substring> | --target <id> [--list] [--eval <expression>] [--selector <css> --fill <text>|--click] [--text]');
        const frameSend = (method, params = {}, ms = timeoutMs) =>
          conn.send(targetId, method, params, ms, { frame: spec });
        const evalInFrame = async expression => {
          const r = await frameSend('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'The iframe expression failed.');
          return r.result?.value;
        };
        const point = async selector => {
          const expr = `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,tag:e.tagName,type:e.type};})()`;
          const p = await evalInFrame(expr);
          if (!p) throw new Error(`No element matches ${JSON.stringify(selector)} in the iframe.`);
          return p;
        };
        const press = async ({ x, y }) => {
          await frameSend('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
          await frameSend('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
          await frameSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        };
        if (flags.fill !== undefined) {
          if (typeof flags.fill !== 'string') throw new Error('--fill needs a value.');
          const selector = flags.selector || positional[2];
          if (!selector) throw new Error('--fill needs --selector <css>.');
          const p = await point(selector);
          if (p.tag === 'SELECT' || p.tag === 'INPUT' && /^(checkbox|radio|file)$/i.test(p.type)) throw new Error(`${p.tag} ${p.type || ''} is not a text field; use --eval.`);
          await press(p);
          await evalInFrame(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return false;e.focus();if(e.select)e.select();else if(e.setSelectionRange)e.setSelectionRange(0,(e.value||'').length);return true;})()`);
          await frameSend('Input.insertText', { text: flags.fill });
          return out({ frame: spec, selector, filled: true, valueLength: flags.fill.length });
        }
        if (flags.click) {
          const selector = flags.selector || positional[2];
          if (!selector) throw new Error('--click needs --selector <css>.');
          await press(await point(selector));
          return out({ frame: spec, selector, clicked: true });
        }
        if (flags.text) {
          const selector = flags.selector || positional[2];
          const value = await evalInFrame(selector ? `(()=>{const e=document.querySelector(${JSON.stringify(selector)});return e?e.innerText:'';})()` : `document.body?document.body.innerText:''`);
          return out(flags.json ? { frame: spec, text: value } : value);
        }
        if (flags.eval !== undefined) {
          const expr = typeof flags.eval === 'string' ? flags.eval : positional.slice(2).join(' ');
          if (!expr) throw new Error('--eval needs an expression.');
          const value = await evalInFrame(expr);
          return out(value === undefined ? null : value);
        }
        const url = await evalInFrame('location.href');
        const title = await evalInFrame('document.title');
        return out({ frame: spec, url, title });
      }
      case 'act': {
        let raw = flags.steps ?? positional.slice(2).join(' ');
        if (!raw) throw new Error('Usage: browserctrl act <tab> --steps \'[{"action":"scroll","dy":800}]\'');
        let steps;
        try { steps = JSON.parse(raw); } catch (e) { throw new Error(`--steps must be valid JSON: ${e.message}`); }
        if (!Array.isArray(steps) || !steps.length) throw new Error('--steps must be a non-empty JSON array');
        const results = [];
        for (const [i, a] of steps.entries()) {
          try {
            const target2 = { ref: a.ref, selector: a.selector, x: a.x, y: a.y };
            let result;
            switch (a.action) {
              case 'click': result = await ops.click(conn, targetId, { ...target2, button: a.button || 'left', clickCount: a.clickCount || 1, modifiers: a.modifiers || [] }); break;
              case 'double_click': result = await ops.click(conn, targetId, { ...target2, clickCount: 2, modifiers: a.modifiers || [] }); break;
              case 'right_click': result = await ops.click(conn, targetId, { ...target2, button: 'right', modifiers: a.modifiers || [] }); break;
              case 'hover': result = await ops.hover(conn, targetId, target2); break;
              case 'type': result = await ops.type(conn, targetId, a.text ?? ''); break;
              case 'key': result = await ops.key(conn, targetId, a.key); break;
              case 'fill': result = await ops.fill(conn, targetId, { ...target2, value: a.value }); break;
              case 'select': result = await ops.selectOption(conn, targetId, { ...target2, value: a.value, label: a.label }); break;
              case 'scroll': result = await ops.scroll(conn, targetId, { deltaY: a.dy ?? 400, deltaX: a.dx ?? 0 }); break;
              case 'scroll_to': result = await ops.scrollTo(conn, targetId, target2); break;
              case 'drag': result = await ops.drag(conn, targetId, { from: { ref: a.from }, to: { ref: a.to } }); break;
              case 'upload': result = await ops.upload(conn, targetId, { ...target2, files: a.files }); break;
              default: throw new Error(`Unknown action "${a.action}"`);
            }
            results.push({ step: i + 1, action: a.action, result });
          } catch (e) {
            results.push({ step: i + 1, action: a.action, error: e.message });
            return out(flags.json ? { results, stoppedAt: i + 1 } : results.map(r => JSON.stringify(r)).join('\n'));
          }
        }
        return out(flags.json ? { results } : results.map(r => JSON.stringify(r)).join('\n'));
      }
      case 'nav': {
        cooldown.guard(positional[2], { force: Boolean(flags.force), action: 'navigate to' });
        let res = await ops.navigate(conn, targetId, positional[2], { waitUntil: flags.until || 'load', timeoutMs: timeoutMs || 30000 });
        if ((flags.until || 'load') !== 'none') res = await observe(conn, targetId, res);
        hint(res.url, flags);
        usageLog.noteUsage({ host: res.url });
        out(res);
        return await thenAfter(conn, port, targetId);
      }
      case 'wait': {
        // A condition that never came true is a negative answer (exit 1), not a failure.
        let r;
        try {
          r = await ops.waitFor(conn, targetId, {
            selector: flags.selector, text: flags.text, url: flags.url, gone: flags.gone, present: Boolean(flags.present),
            fn: flags.fn, networkIdle: Boolean(flags['network-idle']), timeoutMs: timeoutMs || 15000,
          });
        } catch (e) {
          if (!/^Timed out after/.test(e.message)) throw e;
          no(e.message);
          return quiet ? undefined : out({ matched: false, reason: e.message });
        }
        return quiet ? undefined : out(r);
      }
      case 'back': case 'forward': {
        const res = await ops.history(conn, targetId, cmd === 'back' ? -1 : 1, { waitUntil: flags.until || 'load', timeoutMs: timeoutMs || 30000 });
        if (!res.moved) { no(res.reason); return quiet ? undefined : out(res); }
        hint(res.url, flags);
        usageLog.noteUsage({ host: res.url });
        out(await observe(conn, targetId, res));
        return await thenAfter(conn, port, targetId);
      }
      case 'url':
        return out(flags.json ? { tab: tab.id, url: tab.url, title: tab.title } : tab.url);
      case 'click':
        out(await withChanges(conn, targetId, () => ops.click(conn, targetId, {
          ...target,
          button: flags.button || 'left',
          clickCount: Number(flags.count || 1),
          modifiers: flags.mod ? String(flags.mod).split(',') : [],
        })));
        return await thenAfter(conn, port, targetId);
      case 'hover':
        out(await withChanges(conn, targetId, () => ops.hover(conn, targetId, target)));
        return await thenAfter(conn, port, targetId);
      case 'drag':
        return out(await ops.drag(conn, targetId, { from: { ref: refName(flags.from) }, to: { ref: refName(flags.to) } }));
      case 'type':
        out(await withChanges(conn, targetId, () => ops.type(conn, targetId, positional.slice(2).join(' '))));
        return await thenAfter(conn, port, targetId);
      case 'key':
        out(await withChanges(conn, targetId, () => ops.key(conn, targetId, positional[2])));
        return await thenAfter(conn, port, targetId);
      case 'fill': {
        const value = flags.value ?? valueArg;
        if (value === undefined || value === true) throw new Error(`Usage: browserctrl fill ${tab.id} ref_5 "text"   (or --ref ref_5 --value "text")`);
        out(await withChanges(conn, targetId, () => ops.fill(conn, targetId, { ...target, value })));
        return await thenAfter(conn, port, targetId);
      }
      case 'select':
        out(await withChanges(conn, targetId, () => ops.selectOption(conn, targetId, { ...target, value: flags.value, label: flags.label })));
        return await thenAfter(conn, port, targetId);
      case 'upload': {
        const files = uploadPaths(filesGiven());
        if (!target.ref && !target.selector) throw new Error(`Usage: browserctrl upload ${tab.id} "<file input, label or button name>" <file>...   (or --ref ref_2, or a CSS selector)`);
        out(await ops.upload(conn, targetId, { ...target, files }));
        return await thenAfter(conn, port, targetId);
      }
      case 'scroll': {
        if (typeof flags.in !== 'string') return out(await ops.scroll(conn, targetId, { deltaY: Number(flags.dy || 400), deltaX: Number(flags.dx || 0) }));
        // --in "<pane>" [down|up|end|top|N]: a scrollable pane inside the page, by its name.
        const amount = positional[2] ?? (flags.dy !== undefined ? Number(flags.dy) : 'down');
        if (!/^(down|up|end|top|-?\d+)$/.test(String(amount))) throw new Error('Usage: browserctrl scroll <tab> --in "<pane name or CSS>" [down|up|end|top|<pixels>]');
        const r = await ops.evaluate(conn, targetId, page('scroll-in', { name: flags.in, amount: /^-?\d+$/.test(String(amount)) ? Number(amount) : amount }));
        if (!r.pane) {
          no(`No scrollable pane matches "${flags.in}"${r.matched ? ` (${r.matched} elements match, none scrolls)` : ''}. Scrollable panes: ${r.panes.join(', ') || 'none'}.`);
          return;
        }
        // A pane that scrolls with its own script (an editor) gets a mouse wheel at its centre.
        if (r.wheel) {
          await conn.send(targetId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: r.wheel.x, y: r.wheel.y, deltaX: 0, deltaY: r.wheel.deltaY });
          return quiet ? undefined : out({ pane: r.pane, wheel: r.wheel.deltaY, at: { x: r.wheel.x, y: r.wheel.y } });
        }
        return quiet ? undefined : out(r);
      }
      case 'scroll-to':
        return out(await ops.scrollTo(conn, targetId, target));
      case 'captcha':
        return out(await captcha.solve(conn, targetId, { timeoutMs: Number(flags.timeout || 300000), attempt: !flags['no-attempt'], focus: !flags['no-focus'] }));
      case 'shot': {
        const res = await ops.screenshot(conn, targetId, {
          path: positional[2],
          fullPage: Boolean(flags.full), emulateFocus: Boolean(flags['emulate-focus']),
          ref: refName(flags.ref),
          selector: flags.selector,
          viewport: ops.parseViewport(flags.viewport),
          scale: ops.parseScale(flags.scale),
          mask: ops.parseMasks(flags.mask),
          maskBlur: flags['mask-blur'],
          requireMask: Boolean(flags['require-mask']),
          pad: Number(flags.pad || 0),
          ...(flags.timeout ? { timeoutMs: Number(flags.timeout) } : {}),
        });
        const zero = Object.entries(res.masked || {}).filter(([, n]) => !n).map(([s]) => s);
        if (zero.length) console.error(`warning: --mask matched nothing for: ${zero.join(' ; ')} (add --require-mask to refuse the capture instead)`);
        if (flags.json) return out({ path: res.path, bytes: res.bytes, dpr: res.dpr, ...(res.masked ? { masked: res.masked } : {}), ...(res.viewport ? { viewport: res.viewport } : {}) });
        const maskNote = res.masked ? `; masked ${Object.entries(res.masked).map(([s, n]) => `${n}×${s}`).join(', ')}` : '';
        return out(`Saved ${res.path} (${Math.round(res.bytes / 1024)} KB, DPR=${res.dpr}${res.viewport ? `, viewport ${res.viewport.width}x${res.viewport.height}` : ''}${maskNote}; CSS px = image px / DPR)`);
      }
      case 'console': {
        const d = await ops.diagnostics(conn, targetId, { limit: Number(flags.limit || 50), clear: Boolean(flags.clear) });
        if (flags.json) return out({ console: d.console, errors: d.errors });
        if (flags.jsonl) return outLines([...d.console, ...d.errors.map(e => ({ level: 'error', ...e }))]);
        const rows = [...d.console.map(c => `[${c.level}] ${c.text}`), ...d.errors.map(e => `[error] ${e.text} (${e.url || ''}:${e.line ?? ''})`)];
        return out(rows.join('\n') || '(no console output buffered since the daemon attached to this tab)');
      }
      case 'network': {
        const rows = flags.failed
          ? await ops.failedRequests(conn, targetId, { limit: Number(flags.limit || 50) })
          : (await ops.diagnostics(conn, targetId, { limit: Number(flags.limit || 50) })).network;
        if (flags.json) return out(rows);
        if (flags.jsonl) return outLines(rows);
        return out(rows.map(r => `${String(r.status ?? (r.failed ? 'ERR' : '...')).padEnd(4)} ${r.method.padEnd(5)} ${r.url.slice(0, 100)}${r.errorText ? `  ${r.errorText}` : ''}`).join('\n') || '(no requests buffered)');
      }
      case 'cookies':
        return out(await ops.cookies(conn, targetId));
      case 'close': {
        const r = await ops.closeTab(conn, targetId);
        currentTab.clear(port, { targetId });
        return out(r);
      }
      case 'focus':
        return out(await ops.focus(conn, targetId));
      case 'wake':
        return out(await ops.wake(conn, targetId, { enabled: !flags.off }));
      case 'reload':
      case 'refresh':
        if (flags.hard) return out(await ops.hardReload(conn, targetId, { timeoutMs: timeoutMs || 30000 }));
        try {
          return out(await ops.reload(conn, targetId, {waitUntil: flags.until || 'load', timeoutMs: timeoutMs || 30000}));
        } catch (e) {
          // A stuck page cannot run a reload: recover it instead (see ops.recoverTab).
          const d = await ops.diagnoseTab(conn, targetId);
          if (!['hung', 'crashed'].includes(d.kind)) throw e;
          const rc = await recoverTab(conn, targetId, { timeoutMs: Math.min(timeoutMs || 20000, 20000) });
          return out({ ...rc, note: `the page was not responding (${d.kind}); ${recoveryNote(rc)}` });
        }
      case 'dialog': {
        if (!flags.accept && !flags.dismiss) throw new Error(`Usage: browserctrl dialog ${tab.id} --accept | --dismiss [--text "prompt answer"]`);
        const open = (await conn.events(targetId, { limit: 0 }).catch(() => null))?.dialog;
        await conn.send(targetId, 'Page.handleJavaScriptDialog', { accept: Boolean(flags.accept), ...(typeof flags.text === 'string' ? { promptText: flags.text } : {}) }, 5000);
        return out({ answered: flags.accept ? 'accept' : 'dismiss', ...(open ? { dialog: { type: open.type, message: open.message } } : {}) });
      }
      case 'release':
        claims.release(port, targetId);
        return out({ released: tab.id });
      case 'overlay': {
        await ensureRunning();
        // The overlay refuses to install twice, so upgrading it needs an
        // explicit teardown of both the object and the DOM marker.
        const res = await ops.installOverlay(conn, targetId, { bridgePort: BRIDGE_PORT, force: Boolean(flags.force) });
        if (flags.on) await ops.toggleOverlay(conn, targetId);
        return out({ ...res, hotkey: 'option+A in the page toggles annotate mode', state: await ops.overlayState(conn, targetId) });
      }
      case 'name':
        if (!positional[2]) {
          state.clearAlias(port, targetId);
          return out({ cleared: tab.id });
        }
        return out(state.setAlias(port, targetId, positional[2]));
      case 'mark':
        return out({
          marked: tab.alias || tab.id,
          title: tab.title,
          ...state.mark(port, targetId, { note: flags.note === true ? null : flags.note, url: tab.url, title: tab.title }),
        });
      case 'unmark':
        return out({ unmarked: tab.alias || tab.id, wasMarked: state.unmark(port, targetId) });
      default:
        return out(usage());
    }
  } catch (e) {
    if (stillAfter) stillAfter.status = 'FAILED';
    throw e;
  } finally {
    timing.mark('command_done');
    if (stillAfter) await rec.still(conn, stillAfter.targetId, stillAfter.label, { status: stillAfter.status || 'SUCCESS', ifChanged: stillAfter.ifChanged && !stillAfter.status });
    for (const warning of conn.takeWarnings()) console.error(`Warning: ${warning}`);
    conn.close();
  }
};

timing.mark('imports_done');
main().catch(e => {
  // Each shell call starts with a fresh environment: say how to name the browser on the line.
  if (/^No browser specified/.test(e.message)) e.message += '\nSet it on the same command line, since every shell call starts fresh: BROWSERCTRL_BROWSER=dia browserctrl … (or BROWSERCTRL_PORT=9222), or pass --browser dia.';
  say(`Error: ${e.message}`);
  process.exit(exitCodeFor(e));
});
