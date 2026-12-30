---
name: browserctrl
description: Control explicitly selected Chromium browsers, Firefox/Camoufox (WebDriver BiDi) or Safari 27+ from the terminal. Use for page automation, browser QA, multi-step research, long forms and multi-screen flows, admin consoles and data export, or tab organization. Works on macOS, Linux and Windows. Safari uses Apple's separate automation session.
---

# browserctrl

Use the `browserctrl` CLI on PATH. `browserctrl help` is a short overview; `browserctrl help <topic>`, `browserctrl help <command>` (or `<command> --help`) and `browserctrl help all` cover the rest.

## Connect

- **Every shell call starts fresh.** Put the browser and your identity on each command line,
  or export them in the same call that uses them:
  `BROWSERCTRL_BROWSER=<your browser> BROWSERCTRL_AGENT_ID=<task-name> browserctrl tabs`, where
  your browser is the one signed in to the site you need (e.g. `dia` on YC's Mac, `chrome` elsewhere).
  There is no default browser. `browserctrl browsers` lists what is debuggable.
- Keep one `BROWSERCTRL_AGENT_ID` for the whole task.
- macOS Dia supports dormant tabs (see dia-native.md).
- Open your own background tab: `t=$(browserctrl open <url> --id)`. `open` also makes it your
  current tab, so later commands can leave the tab out or write `.`; `browserctrl use <tab>`
  switches. Respect other agents' claims. Never stop the daemon or open your own CDP or Playwright session.
- Close the tabs you opened when you are done (`browserctrl close "$t"`). `browserctrl gc` closes
  the ones agents leave behind (session ended, or idle 2 h) and duplicates, never keep-rule
  tabs such as Lark, Grafana or Kibana; see [tabs-and-browser.md](references/tabs-and-browser.md#cleaning-up-tabs-browserctrl-gc).
- Never quit, kill or restart the user's browser (no `kill`/`pkill`/`killall`/`osascript quit`, no
  relaunch to "fix" it). If its debug port is down, `browserctrl launch <browser>` attaches or starts
  it and refuses when it is running without the port: then ask the user, do not restart it.
- Firefox and Camoufox: `--browser firefox|camoufox --port <N>` on every command (start one with
  `browserctrl launch camoufox --headless --port <N>`). The shared commands only; see
  [connecting.md](references/connecting.md#firefox-and-camoufox-webdriver-bidi).

## Output and exit codes

| Exit | Meaning |
| --- | --- |
| 0 | done, or found |
| 1 | not found or false (`find`, `text --match`, `wait`, `table`) |
| 2 | usage error |
| 3 | a `do` plan stopped, or a by-name action was unsure |
| 4 | no browser or daemon |
| 5 | refused (claimed tab, cool-down, a committing control, a protected tab) |
| 6 | other failure (timeout, closed tab, page error) |
| 7 | output was over its size limit: a marked preview and the path of the full output (mode 0600) were printed; nothing was cut silently |

- Read reports in full. Don't cut an action's or a `do` plan's report with `| tail`, `| head` or
  `| grep`, and don't send it to `/dev/null`: that hides the stop reason and the exit code. Use
  `-q` for quiet output and test the exit code: `browserctrl find "$t" "Next" --enabled -q && …`.
- **Bounded output is never cut silently.** `eval`, `text`, `read`, `table`, `items`, `html` and `recipe`
  have size limits (eval/text/read/html/recipe 8,000 characters; table 500 rows; items 8 groups ×
  30 items each); a recipe that stops at its page cap exits 7 too, and scripts that want the
  whole recipe JSON pass `--max-text 0`. Over a limit the whole output is saved to a private file under `<data>/spill`
  (mode 0600, cleaned after 24 h), stdout carries only a short marked preview and the path,
  stderr repeats the notice, and the exit code is 7 (stderr, not stdout, carries the notice for
  line-shaped output like `grep`/`text --match`, whose stdout gets only complete preview lines).
  With `--json` the stdout is valid JSON `{truncated:true, length, path, preview, …}`. Pass
  `--max-text 0` (eval/text/read/html/recipe) or `--max 0` / `--all` (table/items) to print everything.
  Vault-tainted tabs never spill: `eval` is refused there (exit 5).
- `--json` on read commands gives one object, `--jsonl` one record per line.
- Page text works like a file, through the commands' own Unix spellings. Their stdout is only
  the lines, so they pipe cleanly (`| wc -l`, `| sort`, `| xargs`), and notices go to stderr:

  | Typed | Means |
  | --- | --- |
  | `grep "$t" 'Total\|Due' [-i -v -n -c -F -q]` | matching lines; case-sensitive unless `-i`; exit 1 when none |
  | `head "$t" -n 40`, `tail "$t" -n 40` | the first or last lines (`text --head/--tail`) |
  | `cat "$t"` | `text` |
  | `ls`, `ls --ids` | `tabs` |
  | `cd "$t"`, `pwd` | `use "$t"`; the current tab's address (`url "$t"` for any tab) |
  | `back "$t"`, `forward "$t"` | history, as the browser's buttons (`--then text` works) |
  | `whoami` | the identity tab claims belong to |

- `--agent-id NAME` on any command sets the identity for that call; `--tab "$t"` names the tab;
  `--name=value` and `--` work as in getopt.
- A flag a command doesn't take exits 2 and says what it takes. Known synonyms are taken with a
  note on stderr (`--max-chars` as `--max-text`, `--limit` as `--max`, `--first`/`--last` as
  `--head`/`--tail`), and so are typos in a command that only looks (`txet`, `--tali`); a typo in
  an action is still an error, so nothing is clicked on a guess. A look given `--grep`/`--head`/
  `--tail` it lacks shapes its own lines (`read "$t" --grep "Sign in"` keeps the ref lines,
  `tabs --grep shop`); `read --region/--from/--selector` runs `text`. `wait --ms N` pauses (with
  `--text` or `--selector`, it is the timeout), but nav, click and do already wait for the page:
  prefer `wait --text "…"`. Details: [scripting](references/scripting.md).

## Fastest way through a task

First `browserctrl site <site or URL>`: its recipes (the site's own API) and flow notes.

| The task needs | Use |
| --- | --- |
| Data a recipe covers | the `recipe run` that `site` prints |
| A page whose address you can build (search, sort, filter) | `nav`, then `items` or `text` |
| One action | by the name you see: `click "$t" "Save"`, `fill "$t" "Search" "aeron"`, `select "$t" "Country" "Singapore"`, `check "$t" "Remember me"`. Its `changed` lists what it did to the page (a dialog that opened, counts and controls that changed): don't `read` to find out |
| One action, then the page | `click "$t" "Billing" --then text --tail 40` (also `--then read\|items\|table\|fields`, on any action, `nav` and `open`) |
| Two or more actions you can foresee | one `do` plan with `--then items` |
| A table or grid | `table "$t"` (`--csv`, `--jsonl`) |
| Part of a long page | `text "$t" --region "<heading>"`, `--from "<line>" --to "<line>"`, `--tail 40`, `--selector "<css>"` |
| Every page of a paged list or log | one `do` with `--repeat 'click "Next"' --collect rows --out /tmp/rows.jsonl` |
| The same steps on several tabs | `do --each-tab <id,id\|all-mine> '<step>' …` |
| A file upload | `upload "$t" "Resume" ~/cv.pdf` |
| A field or button inside a cross-origin iframe (Stripe, a payment or captcha widget) | `frame "$t" --fields` lists them, then `frame "$t" --target <id> --selector "<css>" --fill "<text>"` / `--click`; `--eval` or `--text` to read it |
| A screenshot for a deck, with personal data blurred | `shot "$t" out.png --viewport 1440x900 --scale 2 --mask '<css>;<css>' --require-mask` ([details](references/reading-and-acting.md#screenshots-for-a-deck-or-document)) |
| Details from several list items | `visit <links> --grep "<label>"` |
| Controls whose names you can't guess | `read "$t"` once, then plan from the names it shows |

| Instead of | Use |
| --- | --- |
| `click … && text`, `nav … && text`, `open … && read` | the same action with `--then text` (or `read`, `items`), and text's flags |
| `read \| grep` to find a ref | the visible name: `click "$t" "Trust Policy"` |
| `eval` with `querySelectorAll` or `innerText.slice` | `table`, `items`, `text --selector/--region/--from/--tail` |
| a shell loop over pages | `do --repeat … --collect … --out` |
| `sleep` | nothing: `nav`, `click` and `do` wait for content; `wait` for a condition; `wait --download` for a file |
| `key Escape; sleep 1` before a click | `do … --dismiss "<that dialog>"` (a notice that only closes is closed for you) |
| `open \| grep` for the tab id | `open <url> --id`, `tabs --ids` |
| scrolling an inner pane with `eval` | `scroll "$t" --in "<pane name>" end` |

## Use `do` well

Most tasks take two `do` calls: one to reach the page, one plan to the answer.

1. **Reach the page and look.** `nav` to an address you can build, or use the site's search,
   with `--then items`. The report lists the controls on screen and the `url params` you can set.
2. **Plan to the answer from real names.** Use names from a report or `read`. A guessed name
   ("Duration" for a "Length" filter) can click the wrong control. Set filters and sort in the
   address when `url params` shows them. Then `extract` one fact per step.
3. **Check steps that change the results:** `'click "4 stars & up" => "4 stars"'`. A wrong pick
   then stops the plan instead of carrying on.

```bash
browserctrl do "$t" 'fill "Where" = "Cleveland"' 'key Enter' 'date 2026-10-17' \
  'click "Free parking" => "results show parking"' 'extract "the lowest price"' \
  --dismiss "cookie banner" --then items
```

- **Reading the report.** It ends with `✓ done: 3/3 steps` or `✗ stopped at step 2/3: <reason>`.
  Steps marked ✓ did what they say: answer from the report, and don't re-read the page.
  An extracted value prints with its source line and page. A ⚠ names what is uncertain (two
  competing lines, a line that did not verify): check only that. `changed on the page:` lists
  what the plan changed.
- **After a stop,** run the `retry:` or `resume:` line it prints. `resume:` is
  `do "$t" --resume --replace '<step>'` with the closest control filled in; swap in another name
  from `On screen:` or an `i12` item if that one is wrong. Don't split the rest into single calls.
- **Without a TypeSafe key,** a plan that needs Jev stops before acting and says how to set it.
  Plans of exact names, refs and CSS selectors run without one.
- **Steps:** `click`, `check`, `fill <el> = <value>`, `select <el> = <option>`, `hover`,
  `key Enter`, `type "<text>"`, `scroll down|up`, `nav <url>`, `expect <what shows>`,
  `date YYYY-MM-DD`, `set <slider> = <value>`, `optional click "Accept all"`, and
  `click "Filters" | "All filters"` for the first name present.
- **Answers in the same call:** `extract "<what>"` copies the answering line into the report;
  `pick "lowest price" top 1 as $x` ranks the main list by a value the page shows, and later
  steps can use `${x.title}` and `${x.link}`. For a detail of the chosen item, keep going in the
  same plan: `'open $x' 'extract "rating"'` (`open $x in new tab` keeps the list). Several items
  in one plan: `for top 3 { extract "price" }` (the first few), `try pick "free cancellation" up to 3
  => "free cancellation"` (the first that qualifies), `each "nonstop" up to 10 { extract "price" }`
  (every one that qualifies). When the site can sort by the criterion, sort there instead. Details:
  [compare, rank or check](references/reading-and-acting.md#compare-rank-or-check-several-items).
- **Suggest-as-you-type fields:** pick the suggestion by the value you typed plus a word that
  makes it unique: `'fill "To" = "90028"' 'click "CA 90028"'`.
- **Plans from a file or another tool:** `browserctrl do "$t" - < plan.txt`, one step per line.
- **Naming:** exact names need no model. Jev picks the rest and needs `TYPESAFE_API_KEY`
  ([settings](references/settings.md)). Refs (`ref_25`), items ids (`i140`) and CSS selectors
  never go to Jev.

Full syntax, blocks, variables and loops: [`do` reference](references/reading-and-acting.md#plan-several-steps-in-one-call-with-do).

## Cross-origin iframes

Stripe, payment widgets and some login forms put their fields in an iframe from another origin.
`read`, `click` and `fill` only see the top page, so list the iframes and work in one by its
exact id (a URL substring must be unique; `--list` shows the ids, `--fields` also each frame's
visible controls and their selectors):

```bash
browserctrl frame "$t" --fields
browserctrl frame "$t" --target <id> --selector 'input[name=taxId]' --fill 'M90375012G'
browserctrl frame "$t" --target <id> --selector 'button[type=submit]' --click
browserctrl frame "$t" --target <id> --eval 'document.title'
```

For a secret you must not see (a card number), `--fill-file <path>` types the file's one line, so it is
never on a command line; don't `read`, `shot` or `--text` that frame until the form is submitted.
`--fill` and `--click` send real CDP input events in the iframe's own viewport; `--text` reads
its text. The fill result reports `valueLength`, not the value. For a vault fill in a frame, pass
the `element` string from `--fields --json` ([frame paths](references/vault-fill.md#fields-inside-a-frame)).

## Admin consoles and data

- **Tables and grids:** `table "$t"` reads ARIA grids, split-header tables and div rows as
  header-keyed rows. `--selector` picks one when the page has several.
- **Paged logs and lists:** `do "$t" --repeat 'click "Go to next page"' --collect rows --out FILE`
  writes one JSON line per page and stops at the last page.
- **Inner panes and editors:** `scroll "$t" --in "<pane name>" end`, then `text --region`.
- **Downloads:** click the export control, then `browserctrl wait --download` prints the file path.

## When something goes wrong

- **A dialog in the way:** a notice whose only buttons close it is closed and listed under
  `events`. A dialog that asks for a choice or input stops the plan; the stop prints a `retry:`
  line with `--dismiss` when closing it is safe.
- **"the page acknowledged the click late":** a busy page. Its result was waited for (up to 5 s).
  If the step still stopped, read the page before retrying: the click may have landed.
- **A JavaScript dialog:** `dialog "$t" --accept` (or `--dismiss`).
- **The page stopped responding:** `reload "$t"` (or `read --recover`).
- **A captcha or bot check:** `browserctrl captcha "$t"` tries a plain slider, else hands the tab
  to the user.
- **A timeout or dropped connection:** check the page before retrying. Uncertain actions are
  never replayed.

## Vault credentials

For a username, password or authenticator code, use agent-vault's approved credential-use flow;
do not ask the user to log in or read out a code first. `vault-signin SITE` lists what is already
registered (agent-vault skill, "TOTP through agent-vault").
Never fetch values into agent context or enter them through `fill`, `type`, `do` or JavaScript.
Read [protected field fill](references/vault-fill.md) first: the owner approves an item for a set
of websites, and each call fills one field in a tab and element you choose, so a multi-step login
is fill, click Next, fill. Open a new tab for the login with `open <url> --id --for-vault` (it is
claimed by `agent-vault-fill`, the identity the fill runs as); a user's tab with history is refused.
`browserctrl login-test --operation OP --url URL --client FILE --json` runs a whole sign-in test for one
item (one attempt, stops at 2FA, never retries) and classifies it signed_in, rejected, needs_2fa,
no_login_form, origin_mismatch or unclear.
After a fill the tab refuses `eval`, `shot` and capture until it closes or reaches a clean page;
reads still work, with values redacted. For Safari, read the Safari section of
[vault entry](references/vault-entry.md#safari-27). A tab claim is not vault permission, and
lease expiry does not log out the website.

For a passkey, never add a virtual authenticator yourself (`cdp WebAuthn.*`): agent-vault's
`task write-plan passkey register|use` saves a site's passkey on its vault item and signs in
with it, in a tab you opened under the plan's tab owner
([protected passkey ceremony](references/vault-fill.md#protected-passkey-ceremony-v8)). The
tab is selected briefly while it runs.

When a site shows a new secret once (an API token), don't read or copy it: agent-vault's
protected capture saves it from the tab into a new vault item and taints the tab
([protected capture](references/vault-fill.md#protected-capture-v3)). As a net under that,
the CLI prints credential-shaped strings (provider token formats, `Bearer …`, free-standing
high-entropy words) as `[redacted credential]`; a page's "Copy" button may copy a whole
command with the secret in it, so don't paste the clipboard into a shell either.
When a value the page builds must reach a file intact and unread (a kubeconfig from an API
call, for example), use `eval <tab> '<js>' --out <file>` (raw and unredacted): the result goes straight to a 0600
file, skips the redaction, and only its size is printed. `--force` replaces an existing file.

## Safety

- Never complete a purchase, booking, payment, sign-up, message or deletion unless the user asked
  for it. `do` refuses a committing control unless the step is `click!` and names it exactly;
  a by-name `click` needs `--commit`. A click by ref is deliberate.
- Recipes call a site's internal API from your signed-in tab, within the site's terms. Writes
  need `--confirm` and are never retried.

## References

| Read | When |
| --- | --- |
| [scripting.md](references/scripting.md) | exit codes, streams, JSON, stdin plans, bulk export |
| [reading-and-acting.md](references/reading-and-acting.md) | full `do` syntax, `read`, `items`, waiting, Jev |
| [multi-step-flows.md](references/multi-step-flows.md), [batch.md](references/batch.md), [workflow.md](references/workflow.md) | long forms and multi-screen flows with verified outcomes |
| [sites.md](references/sites.md), [recipes.md](references/recipes.md) | recipes, flow notes, captchas |
| [recording.md](references/recording.md) | recordings, replay, video |
| [tabs-and-browser.md](references/tabs-and-browser.md) | tabs, claims, profiles, handing over to the user, the extension |
| [connecting.md](references/connecting.md) | browsers, launching, Safari, Firefox/Camoufox (BiDi), diagnostics |
| [activity.md](references/activity.md), [dia-native.md](references/dia-native.md) | agent activity, Dia dormant tabs |
| [usage-log.md](references/usage-log.md) | the local usage log and `browserctrl usage` |
| [vault-fill.md](references/vault-fill.md), [vault-entry.md](references/vault-entry.md) | protected credential fill, taint and recovery |
| [settings.md](references/settings.md), [architecture.md](references/architecture.md) | every `BROWSERCTRL_*` setting, the Jev key, the CLI and daemon |
