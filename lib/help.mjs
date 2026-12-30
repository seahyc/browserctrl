// The CLI's help text. Default help is short (under 1.5 KB); the full text is kept whole
// for `help all`, and every topic and command answers from it on demand.

export function fullHelp({ browsers, maxRepeats, pageCap, maxParallel }) {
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
    browserctrl recipe run shopee.sg/orders --browser dia run one; key=value args override params; --raw skips output mapping;
                       output over --max-text (default 8000, 0 = all) or a recipe page limit: preview + file, exit 7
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
    browserctrl read <tab> --browser dia [--json] [--all] [--max-text N]  snapshot with ref_1..N + page text up to --max-text chars
                       (default 8000, 0 = none; --all: whole page); over the limit: preview + full text file, exit 7
    browserctrl text <tab> [--max-text 8000] [--match re] [--count]  visible text, capped at --max-text chars (default 8000, 0 = none;
                       over the limit: preview + full text file, exit 7); with --match, exit 1 when no line matches
    browserctrl text <tab> --selector "<css>"                        the text of the elements a CSS selector matches
                       [--region "main|dialog|<landmark label>|<heading>"] [--from "<line text>" [--to "<line text>"]] [--head N] [--tail N]
    browserctrl table <tab> [--json|--jsonl|--csv] [--selector css] [--max N]  the main table or grid (ARIA and div rows too) as
                                                          header-keyed rows; TSV by default; exit 1 when there is none; --max N rows
                                                          (default 500, 0 = all; over: preview + full rows file, exit 7)
    browserctrl find <tab> "<text or regex>" [--json|--jsonl] [--count] [--enabled]  controls whose name matches, hidden ones too: what
                                                          hides them, the control that opens them, their link; handles work in do steps;
                                                          exit 1 when nothing matches (--enabled: disabled controls don't count)
    browserctrl fields <tab> [--all] [--json]            every form field, what it holds now and its length limit (selects, boxes, sliders, radios)
    browserctrl items <tab> [--group g2] [--all] [--json]  repeated items (results, cards, rows, messages) grouped by page region
                       (--all lists every group and item; over the default limits: preview + full items file, exit 7)
                       read, text and items first wait up to 8 s for skeletons/spinners to clear (--no-wait skips);
                       --recover reloads a page that stopped responding and reads it again
    browserctrl html <tab> [selector] [--max-text N]      outer HTML, capped at --max-text chars (default 8000, 0 = all)
    browserctrl eval <tab> <js> [--out <file> [--force]] [--max-text N]   printed result, capped at --max-text chars
                       (default 8000, 0 = all); over a limit eval, text, read, table, items and html never cut silently:
                       the whole output is saved to a 0600 file (cleaned after 24 h), a short marked preview and the
                       path print on stdout, the notice repeats on stderr, --json prints valid JSON with truncated,
                       length, path and preview, and the exit code is 7 (nothing was truncated inside the file)
                       --out writes the result to <file> (mode 0600) and prints only its size, so a value
                       you must keep but never see (a kubeconfig, a one-time token) skips the terminal and
                       its redaction; refuses an existing file unless --force
    browserctrl frame <tab> --list | --fields | --match <url> | --target <id>  work inside a cross-origin iframe:
                       [--selector <css> --fill <text>|--fill-file <path>|--click] [--eval <js>|--text]
                       --fields lists each frame's controls with their selectors; with --json also the element string a vault fill takes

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
                                                   cap (--max defaults to 1000 then, up to ${maxRepeats}; --page-cap N per page, default
                                                   ${pageCap.text} characters / ${pageCap.items} items / ${pageCap.rows} rows; --no-dedupe keeps repeats)
                                                   do <tab> - (or --file plan.txt) reads the steps from stdin, one per line
                                                   [--resume [--replace '<step>']] runs the tab's last stopped plan from its failed step
    browserctrl do --each-tab <tab,tab,...|all-mine> '<step>'... [--parallel N] [--json]
                                                   the same plan on each tab (one at a time; --parallel up to ${maxParallel}), a report per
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
                7 output was over its size limit: a preview and the path of the full output printed; nothing cut silently

  Chromium commands take --browser <${browsers.join('|')}> or --port <n>, or set
  BROWSERCTRL_BROWSER / BROWSERCTRL_PORT once in the environment of the agent that runs them.
  Safari commands take --browser safari and an explicit full native handle.
  Firefox and Camoufox (WebDriver BiDi) take --browser firefox|camoufox [--port N]; start one with
    browserctrl launch firefox|camoufox [--headless] [--port N] [--user-data-dir D]   (--stop ends it)
  Add --steal to take a tab another agent has claimed.`;
}

export const SHORT_MAX_BYTES = 1500;

export function shortHelp() {
  return `browserctrl — browser control
  Browser: --browser dia|chrome|... or BROWSERCTRL_BROWSER (browserctrl browsers).
  Fresh shell each call: set BROWSERCTRL_BROWSER + BROWSERCTRL_AGENT_ID; keep one id.
  Tabs: t=$(browserctrl open <url> --id); browserctrl close "$t" when done. open sets current.

  Read: read <tab>  text <tab> [--max-text N|--from/--to|--region|--tail N]  items <tab>  table <tab>
        fields <tab>  find <tab> "name" [--enabled]  url <tab>  tabs [--ids]
  Act:  click <tab> "Save"  fill <tab> "Search" "text"  select <tab> "Country" "SG"  check <tab> "Remember me"
        key <tab> Enter  type <tab> "text"  upload <tab> "Resume" file.pdf  scroll <tab> --in "<pane>" end
        click/fill take ref_3 or CSS; actions report what changed (--no-diff skips).
  Then: --then text|read|items|table|fields on any action, nav or open.
  Plan: do <tab> 'fill "Search" = "x"' 'key Enter' 'click "Apply" => "done"' [--then items]
        do --repeat 'click "Next"' --collect rows --out f.jsonl; site <url>; recipe run <name>
  Go:   nav <tab> <url>  back/forward <tab>  reload <tab>  wait <tab> --text "Saved"
  Exit: 0 ok · 1 no/false · 2 usage · 3 stopped/unsure · 4 no browser · 5 refused · 6 failed · 7 truncated
  Out:  --json, --jsonl, -q; data on stdout, hints/errors on stderr.
  Help: browserctrl help <topic>|<cmd>|commands|all   topics: connect captcha recordings recipes
        safari activity read naming act navigate see tabs unix scripting`;
}

// Where each section of the full text starts.
const SECTIONS = [
  ['connect', '  Pick a browser first'],
  ['captcha', '  Captchas:'],
  ['recordings', '  Recordings:'],
  ['recipes', '  Recipes:'],
  ['safari', '  Safari 27'],
  ['activity', '  Agent activity:'],
  ['read', '  Read before you act:'],
  ['naming', '  Act by the name you see'],
  ['act', '  Act (all accept'],
  ['navigate', '  Navigate and wait'],
  ['see', '  See what happened:'],
  ['tabs', '  Tabs and claims:'],
  ['unix', '  Unix spellings'],
  ['scripting', '  Scripting'],
  ['tail', '  Chromium commands take'],
];

export const TOPICS = ['commands', 'all', ...SECTIONS.map(([id]) => id)];

export function fullSections(text) {
  const out = {};
  let cur = 'intro';
  const lines = String(text).split('\n');
  for (const line of lines) {
    const hit = SECTIONS.find(([, prefix]) => line.startsWith(prefix));
    if (hit) { cur = hit[0]; if (!out[cur]) out[cur] = []; }
    (out[cur] ||= []).push(line);
  }
  return out;
}

export function topicHelp(text, name) {
  const key = String(name || '').toLowerCase();
  if (key === 'all') return text;
  const sections = fullSections(text);
  if (key === 'commands') {
    const lines = [];
    for (const id of Object.keys(sections)) for (const line of sections[id]) {
      if (/^    browserctrl /.test(line)) lines.push(line);
    }
    return lines.join('\n') + '\n\nMore: browserctrl help <command> | all';
  }
  if (sections[key]) return sections[key].join('\n').trimEnd();
  const cmd = commandHelp(text, key);
  if (cmd) return cmd;
  return null;
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function commandHelp(text, cmd) {
  const words = String(cmd || '').toLowerCase().split(/[\s|]+/).filter(Boolean);
  if (!words.length || words.length > 2) return null;
  const re = new RegExp('^    browserctrl\\s+' + escapeRe(words[0]) + '(?![a-z0-9-])');
  const lines = String(text).split('\n');
  const picked = [];
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    if (!picked.length && /^    browserctrl /.test(lines[i]) === false && !/^  \S/.test(lines[i])) continue;
    if (!picked.includes(lines[i])) picked.push(lines[i]);
    // Continuation lines: the next lines indented deeper than the command's own indent.
    const indent = lines[i].length - lines[i].trimStart().length;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim()) { if (j + 1 < lines.length && /^\s+/.test(lines[j + 1]) && lines[j + 1].length - lines[j + 1].trimStart().length > indent) continue; break; }
      if (l.length - l.trimStart().length > indent && !/^\s+browserctrl /.test(l)) { if (!picked.includes(l)) picked.push(l); continue; }
      break;
    }
  }
  if (!picked.length) return null;
  return [...picked, '', 'More: browserctrl help all | help <topic>'].join('\n');
}
