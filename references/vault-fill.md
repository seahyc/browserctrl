# Protected field fill (v2)

Read this when a browser task needs a vault username, password or authenticator
code. This is the recommended path; [v1 vault entry](vault-entry.md) still works
for one-page forms. Use the agent-vault skill to request the lease. The broker
resolves values and passes them to `browserctrl-vault` over private stdin. Never
fetch values into agent context or enter them with `fill`, `type`, `do` or
JavaScript.

## What the owner approves

The owner approves **which vault item may reach which origins**: 1 to 8 exact
HTTPS origins (no path, credentials or trailing slash) and the fields
(`username`, `password`, `totp`) the item supplies. The approval does not name
a tab or selectors. The lease allows repeated calls until it expires. Each call
fills exactly one field, and the broker resolves only that field. A TOTP code is
generated fresh for each call.

## Agent workflow

1. Select the browser explicitly. Keep one stable `BROWSERCTRL_AGENT_ID` for both
   your browserctrl commands and the broker's invocation. The target tab must be
   claimed by that id or unclaimed.
2. Open a new tab for the login as the fill's own identity:
   `browserctrl open <url> --id --for-vault --json` (the tab is claimed by
   `agent-vault-fill`, which the executor runs as; any other owner gets
   `tab_not_owned`). Run your later commands on it with
   `--agent-id agent-vault-fill`. Navigate it to the sign-in
   page. The first fill refuses a tab that has earlier history and was not
   opened through browserctrl (`tab_not_dedicated`), because lifting the taint
   resets the tab's history. Read the page (`read`) to
   get a ref for the input, or choose a CSS selector that matches exactly one
   element. A field in a cross-origin iframe has no ref: see
   [Fields inside a frame](#fields-inside-a-frame).
3. Call the approved lease with `tab_id` (the full target ID, or the unique
   prefix `open --id` prints; a prefix that fits two tabs is `tab_ambiguous`),
   `element` (`@e12`, `e12`, `ref_3`, CSS, or a frame path) and `field`. Every browserctrl
   command takes the same ref spellings (`click @e12`, `click e12`, `click ref_3`).
4. Check the receipt. Then click Next or Sign in yourself with an ordinary
   `click`; a fill never submits. Repeat for the next step: username, Next,
   password, Next, TOTP.

A multi-step login is just this sequence. Because the tab is tainted after the
first fill (see below), use `read`, `text`, `click` and `do` between steps,
not `eval` or `shot`.

## Driver contract

The installed command is `browserctrl-vault` (or
`node /absolute/path/to/bin/browserctrl-vault.mjs`). Only the trusted credential
executor should build its stdin request: one JSON line, at most 32 KiB.

```json
{
  "version": 2,
  "request_id": "stable-unique-id",
  "deadline": 1761200000,
  "destination": {"browser": "dia", "origins": ["https://accounts.example.com"],
                  "tab_id": "FULL_TARGET_ID", "element": "@e12, CSS selector or frame path"},
  "field": "password",
  "value": "..."
}
```

| Field | Rule |
| --- | --- |
| `version` | `2` (`1` selects [v1](vault-entry.md)) |
| `request_id` | 16–128 of `A-Z a-z 0-9 _ -`; single use, journalled as a hash shared with v1. The broker accepts 1–128, so an id of 1–15 characters passes it and is refused here with `invalid_request_id_length` |
| `deadline` | Unix seconds, in the future and at most 120 s away; cap it by TOTP expiry |
| `destination.browser` | A configured Chromium browser name, such as `dia` |
| `destination.origins` | 1–8 distinct exact HTTPS origins |
| `destination.tab_id` | The full target ID, or a unique prefix of it (8–128 characters) |
| `destination.element` | Ref, CSS selector or [frame path](#fields-inside-a-frame), at most 512 characters |
| `field` | `username`, `password` or `totp` |
| `value` | The one resolved value, 1–8192 characters |

Every key is required and no other key is accepted. The driver writes one line
to stdout and never includes values, DOM text or raw errors:

```json
{"status": "completed|failed|indeterminate", "verification": "filled|not_verified",
 "input_attempted": true, "action_may_have_run": false, "code": "optional_fixed_code"}
```

`action_may_have_run` is always false; a fill never submits. `completed` with
`filled` means the focused input now holds a value of the expected length. A field that
kept fewer characters gives `fill_value_shortened`, with `max_length` (the input's own
`maxlength`) when that is what cut the value: do not submit, choose a value that fits. A
reused ID gets `request_already_used`. A daemon that cannot take the request
(an old version, a busy or blocked one) gives `daemon_refused` with no input
attempted. After an uncertain result, look at the page before retrying under a
new ID.

## Refusal codes before any input

A request that is malformed gets one fixed code per kind of mistake (no input attempted, request id unused):

| Code | Fix |
| --- | --- |
| `invalid_request` | wrong version, a missing or extra key |
| `invalid_request_id_length` | the request id must be 16–128 characters |
| `invalid_request_id` | the request id has a character outside `A-Za-z0-9_-` |
| `invalid_deadline` | the deadline must be in the future and at most 120 s away |
| `invalid_destination`, `invalid_browser`, `invalid_origins` | the destination's shape, browser name, or origins |
| `invalid_tab` | `tab_id` is not 8–128 characters of `A-Za-z0-9_-` |
| `invalid_element` | `element` is empty, longer than 512 characters, or a malformed frame path |
| `invalid_fields` | the field name or value |
| `tab_not_found`, `tab_ambiguous` | no page, or several pages, start with that `tab_id` |
| `tab_not_owned` | the tab is claimed by another identity: open it with `open --for-vault` |

Older pinned copies of the driver answer `invalid_request` for all of the first group.

## Checks before input

1. **Trusted daemon.** The driver asks the OS (`lsof -t` on the daemon socket)
   which process listens, then checks that its command line runs this install's
   `lib/daemon-run.mjs` for that port. Anything else fails with
   `daemon_untrusted` before the value is sent. This catches a stray dev-checkout
   daemon; it is not a defence against hostile code running as the same user.
   The driver never starts or replaces a daemon. A pinned copy of the driver
   (agent-vault vendors one per executor) trusts the browser's real install only
   when its executor policy sets `BROWSERCTRL_VAULT_TRUSTED_ROOTS` to that install
   folder (absolute paths, separated by `:`).
2. `tab_id` is an exact page target on that browser, claimed by the caller or
   unclaimed (`tab_not_found`, `tab_not_owned`). The fill claims it for the caller.
   The first fill on an untainted tab also needs a tab whose history is safe to
   reset: one opened through this browserctrl daemon (any number of entries;
   the list is kept values-free on disk across restarts) or one with exactly one
   history entry. Anything else gives `tab_not_dedicated` with no input
   attempted and the request ID unused. Later fills on a tainted tab skip this.
3. `element` resolves to exactly one connected, visible, enabled, writable
   `<input>` in the top document, a same-origin frame, or the frame a path names.
   Refs may reach into open shadow DOM; CSS searches one document
   (`element_not_found`, `element_not_visible`, `element_not_editable`).
4. The top-level origin, the origin of the element's document **and** every frame
   between them are in `origins` (`origin_mismatch`).
5. Field kinds: `password` needs `type=password`; `totp` needs text, tel, number
   or password; `username` needs text, email or tel (`element_kind_mismatch`).
6. The daemon focuses the element, repeats checks 4 and 5 in the same turn, then
   inserts the value with CDP `Input.insertText`. That is trusted input, so React
   and other framework-controlled inputs see it.

Checks run in an isolated JavaScript world that never receives the value. The
value is never part of a `Runtime.evaluate` expression, a log, a marker or a
recording. The daemon refuses a fill while capture or a recording is active
(`capture_or_action_active`).

## Taint after a fill

After any fill attempt the tab is **tainted**. The daemon keeps the filled values
in memory, for that tab only.

Refused on a tainted tab with `tab_tainted`:

- `eval`, `wait --fn` and any other caller JavaScript;
- raw CDP passthrough: the Node `connect()` API and `bin/stdio.mjs` `send`
  (only the CLI, batch and workflow frontends send structured commands);
- `shot`, video, recording and annotation screenshots;
- `console`, `network` and response or request bodies.

Allowed: `nav`, `click`, `key`, `type`, `scroll`, `read`, `text`, `items`,
`find`, `fields`, `html`, `do` (grounding and extraction), and closing the tab.
Every string the daemon returns while any tab is tainted passes a redactor that
replaces each filled value, raw, URI-encoded or HTML-entity encoded, with
`[redacted]`, however a page groups it with spaces or dashes. Page scripts cut long text before
the daemon sees it, so pieces are masked too: any 12 characters or more in a row of a password,
code or captured value. Up to 11 characters of a cut value can still show, so do not read near
a field you just filled more than you need to. `fields` shows a password input only as `(filled)`.

The taint lifts when:

- the tab closes; or
- the tab completes a cross-document navigation to a page with no frames (those in
  shadow roots and `<object>` elements count) whose URL, text, attributes, input
  values and shadow roots, open or closed, contain no filled password or TOTP. A
  displayed username is allowed.

On lift the daemon resets the tab's navigation history, so Back cannot restore
the filled form, and wipes the values. Chromium can only reset a tab's whole
history, so entries from before the fill go too; the current page stays. That
is why the first fill needs a browserctrl tab or one with no earlier history. If the
reset fails, the taint stays. A client-side (SPA) submission never lifts the
taint, because page JavaScript may still hold the value.

## After a daemon restart

A restart loses the values, so each taint is also recorded in a values-free
marker (`vault-taint-<port>.json`: tab, browser, owner, origins). After a restart
a marked tab refuses every operation except closing it. Ask the owner to close
the tab, then run the [v1 recovery command](vault-entry.md#owner-recovery-after-uncertain-cleanup)
with the same `BROWSERCTRL_AGENT_ID`, any one of the approved origins, and the
full target ID. The daemon checks that the tab is gone before it clears the mark.
A daemon holding taints refuses a stop, and waits with an upgrade: it keeps serving
commands and restarts on the new code by itself once the taints are lifted (a taint
on a tab that has since closed is dropped first).

## A sign-in test for one item: `login-test`

`browserctrl login-test --operation OP --url URL --client FILE --json` runs the whole sequence
for one vault item and says what the site did. It never sees a value: it opens the URL in a clean
tab owned by `agent-vault-fill`, finds the fields, and fills each one only through
`agent-vault task call` (the broker resolves the value, the driver types it).

```bash
BROWSERCTRL_BROWSER=chrome browserctrl login-test \
  --operation personal.acme.login.v1 --url https://acme.example.com/login \
  --client /abs/private/client.json --json
```

| `outcome` | Meaning |
| --- | --- |
| `signed_in` | the password was accepted and the page moved on (the page is never quoted) |
| `rejected` | the site said the credentials are wrong |
| `needs_2fa` | the password was accepted; a second factor is asked for and is not entered |
| `no_login_form` | no username or password field; nothing was unlocked or filled |
| `origin_mismatch` | the page ended on an origin the operation does not approve (`final_origin` says which); nothing was unlocked or filled |
| `unclear` | none of these: `title` and `text_head` say what the page shows |
| `open_failed`, `unlock_failed`, `unlock_timeout`, `fill_failed`, `fill_indeterminate` | an operational failure (exit 6); `detail` carries the fixed code |

- **One attempt per item, never a retry.** A failed or uncertain fill is reported and stops the run.
- **Redirects are resolved first.** `final_url`, `final_origin` and `redirected` say where the page
  really is. When the operation's approved origins can be read (from the installation policy, or
  `--origins https://a,https://b`) a mismatch stops the run before the owner is asked for Touch ID.
- **Unlock:** by default it runs `task prepare --method touchid` for the item once a form is found, and
  `task cancel` at the end. `--unlock none` expects the operation already prepared.
- **Submit:** the button after the password field in page order, never the site header's; Enter if
  there is none. A "Log in with Email" step is opened first; a username-first page gets Next, then the
  password.
- `--agent-vault CMD` names a different `agent-vault` command; `--keep-tab` leaves the tab open.

## Split code boxes

A `totp` value also fills a code split into one box per character, of any length. Name any box:
the group is the smallest enclosing element holding one box per character, typed in document
order with a real key press each. The origin is checked before every key, focus must stay in
the group (`fill_focus_lost`), and a box count that differs from the code types nothing
(`fill_boxes_mismatch`). Reads of the filled tab mask the single characters. A new box style is
one rule in `CELL_RULES` in `lib/vault-code-boxes.mjs`, plus a case in
`test/vault-code-boxes-browser.test.mjs`.

## Fields inside a frame

A sign-in or verification form is often an iframe from another origin. Name its field with a path:
up to three frame steps, then a CSS selector, joined by ` >>> ` (with the spaces).

```text
iframe#login >>> input[name=code]
3B3676373CDD1D5BB347B8C5BAEF7B6A >>> #code
```

- A frame step is a CSS selector that matches exactly one visible `<iframe>` in the document
  before it, or, as the first step only, a frame id. An id names any frame of the tab at any
  depth, and tells apart frames a selector cannot. It changes when the frame is created again.
- `browserctrl frame <tab> --fields --json` lists the controls of every cross-origin frame, each
  with the `element` string to pass. It says whether a field is filled, never with what.
- The last part is always CSS: a snapshot has no refs inside a cross-origin frame. For split code
  boxes name any one box, as in the page itself.
- Press the form's button with `browserctrl frame <tab> --match <url part> --selector <css> --click`.

**Which origins must be approved: all of them.** The frame's own origin, the tab's page and any
frame in between must each be in `origins`. The value only reaches the frame, but the pages
around it decide which frame is on show, where it sits and when it is replaced, so a page the
owner did not name may not host the fill. An approval that lists only the page, or only the
frame, gives `origin_mismatch`; the operation then needs a new approval with both.

The origins are read from the browser (`location.origin` and `location.ancestorOrigins`) in the
frame, in the same turn as the focus, and again before every key. A frame that navigates, goes
away or loses the focus gets no further key. A sandboxed frame without an origin of its own is
refused. Other refusals before input: `frame_not_found`, `frame_ambiguous`, `frame_not_visible`.

The whole tab is tainted, frames included: `frame --eval`, raw CDP, screenshots and events on a
frame's own target are refused, and reads of a frame are redacted. The frame may share the tab's
process (same site) or run in another; both work the same way. A new way to name a frame is one
entry in `STEPS` in `lib/vault-frames.mjs`.

## Protected capture (v3)

The mirror of a fill: one value a page displays, such as a newly created API token, goes
from one element to agent-vault's create-only writer, which saves it as a new login. Agents
get only the new item reference. See agent-vault's `task write-plan capture`.

The owner's plan fixes the browser, one exact HTTPS origin, a **tab owner** (a
browserctrl agent id), the element and the value's shape. The request names no tab:

```json
{
  "version": 3,
  "request_id": "stable-unique-id",
  "deadline": 1761200000,
  "destination": {"browser": "dia", "origin": "https://dash.cloudflare.com",
                  "tab_owner": "agent-vault-capture",
                  "element": {"selector": "input[readonly]", "name": "API token"}},
  "shape": {"min_length": 40, "max_length": 40, "charset": "base64url", "prefix": ""}
}
```

`element` has a CSS `selector`, an accessible `name` (aria-labelledby, aria-label, label,
title, then placeholder, whitespace-normalised, exact), or both. A name alone searches inputs
and textareas. Charsets are `printable` (ASCII without spaces), `base64url`, `base64`,
`alphanumeric` and `hex`.

A value inside a frame adds `"frames": [{"selector": "iframe#setup", "origin": "https://id.example.com"}]`
to `destination`: one to three steps from the page inwards, each with the exact origin the owner
approved for it. `origin` stays the tab's own page, and `element` is looked up in the last frame.

The daemon checks, in order: no recording or capture running; exactly one page target claimed
by `tab_owner` whose URL is at `origin` (`tab_not_found`, `tab_ambiguous`), not already
tainted (`tab_tainted`); a browserctrl-opened or one-entry tab (`tab_not_dedicated`); the
request ID unused; the top frame at `origin`; exactly one matching element
(`element_not_found`, `element_ambiguous`). It then reads the value of an input or textarea
(or another element's text) in the isolated vault world, in the same page turn that
re-checks the origin and visibility (`origin_mismatch`, `element_not_visible`), and checks
the shape (`value_empty`, `value_shape_mismatch`). Nothing is read on a refusal and the tab
stays untainted.

On success the tab is tainted exactly as after a fill (the value counts as a password, so the
taint lifts only on a page that doesn't show it) before the daemon answers, and every other
reply redacts it. Only the capture's own reply carries the value, to the driver, which writes
`{"status":"completed","verification":"captured","value":"..."}` to its stdout, the trusted
writer's private pipe. A refusal is `{"status":"failed","verification":"not_verified","code":"..."}`.
Capture protects the value from the moment it is read; before that it is an ordinary page.

## Protected passkey ceremony (v8)

A passkey for a website can live in the same vault item as its password. Two calls let
agent-vault's trusted provider put one there and sign in with it, without the key ever
reaching an agent. Both answer the page's own WebAuthn request with a Chrome DevTools
Protocol (CDP) virtual authenticator that exists only for the call. See agent-vault's
`task write-plan passkey register|use`.

The owner's plan fixes the browser, one exact HTTPS origin, a **tab owner** and the relying
party ID (`rp_id`), which must be the origin's host or a parent domain of it. Optionally it
names the one page control (`trigger`: a CSS `selector`, an accessible `name`, or both) that
starts the ceremony; without it the call waits up to 45 seconds for the page to ask.

```json
{
  "version": 8,
  "request_id": "stable-unique-id",
  "deadline": 1761200000,
  "destination": {"browser": "dia", "origin": "https://gitlab.example.com",
                  "tab_owner": "agent-vault-passkey"},
  "passkey": {"action": "register", "rp_id": "gitlab.example.com",
              "trigger": {"name": "Add passkey"}}
}
```

`"action": "assert"` signs in and also carries `credential`: `credential_id`, `private_key`
(PKCS#8, ECDSA P-256 only, the kind Bitwarden stores), optional `user_handle` (all base64url
without padding) and `sign_count`. The request arrives on the driver's stdin and is never
logged.

The daemon checks, in order: no recording or capture running; exactly one page target claimed
by `tab_owner` whose URL is at `origin` (`tab_not_found`, `tab_ambiguous`); not held by
another ceremony, orphaned by a restart or tainted by another owner (`tab_tainted`); the
request ID unused; the top frame at `origin` (`origin_mismatch`). The tab is then **held**:
until the call ends it refuses caller JavaScript, raw CDP, screenshots and recording exactly
like a tainted tab, and the daemon drops every `WebAuthn.*` event before its trace and event
buffers, because those events carry the private key.

Chrome refuses WebAuthn in a tab that is not showing, so a background tab is selected in its
window for the ceremony (`Target.activateTarget`, which does not bring the browser to the
front) and the previously selected tab is selected again afterwards. A tab that still does
not show (a locked screen, a minimised window) fails with `tab_not_visible`. Focus emulation
(`wake`, or input a moment earlier) makes a hidden page report itself visible, so the daemon
turns it off before it looks and puts it back afterwards on a tab it keeps rendering.

Then: any earlier virtual authenticator on the tab is removed, a fresh one is added (CTAP2,
internal, resident keys, user verification, automatic presence), an `assert` imports its
credential, the trigger is clicked with a real mouse event (`trigger_not_found`,
`trigger_ambiguous`, `trigger_not_visible`), and the daemon polls the authenticator until a
credential appears or the stored one's signature counter moves.

A ceremony that gets no answer fails with the cause. For the length of the call a
pass-through wrapper around the page's `navigator.credentials.create` and `get` notes each
passkey request and how the browser answered it; arguments and results pass untouched and
the wrapper is removed before the call returns. The page could forge that note, so it only
chooses between these fixed codes and never decides whether a passkey was made or used:

| Code | Cause | What to do |
| --- | --- | --- |
| `passkey_not_requested` | The page made no passkey request during the call. The browser's own passkey prompt, left open by a request from before the call, can take the trigger's click. | Check the trigger starts the site's passkey step, and that no browser passkey prompt is open. |
| `tab_not_focused` | The browser refused because the tab was not the one showing when the page asked. | Leave the browser window open and unminimised, and do not switch tabs during the call. |
| `request_pending` | The browser refused because a request the page made before the call is still open. | Dismiss the browser's own passkey prompt, or reload the tab during the call. |
| `request_unanswered` | The page asked and the browser has not answered, as with an autofill (conditional) request. | Use the page's passkey button as the trigger. |
| `request_aborted` | The page cancelled its own request. | Try again; the page may have timed out or moved on. |
| `rp_refused` | The browser refused the relying party ID for this page or frame. | The site's passkey setup does not belong to this origin. |
| `request_refused` | Any other refusal: no key type both sides support, the page's own timeout, a denied permission. | Read the page's message. |

A refusal the page does not follow with another request ends the wait after three seconds
instead of at the deadline.

Only a request made during the call is answered. A page that asks as it loads (the passkey
page of a self-managed GitLab does) has already asked: open it in a background tab, where
that first request fails at once and the page offers its retry button, and approve that
button as the trigger; or approve no trigger and reload the tab during the call.

- **register** returns the new credential only if its relying party ID equals `rp_id`
  (`rp_mismatch`) and its key is P-256 (`passkey_key_unsupported`): the driver writes
  `{"status":"completed","verification":"registered","credential":{...}}` to its stdout, the
  trusted provider's private pipe. The browser itself refuses a relying party ID the page's
  origin may not use.
- **assert** turns automatic presence off, reads the counter once more and returns
  `{"status":"completed","verification":"asserted","sign_count":N}`. A page at another
  origin, or one asking for another relying party ID, gets no signature: the browser finds no
  matching credential. If the call fails after the key was imported, the counter is read
  before any refusal is reported, so a signature that did happen is never reported as none.

The authenticator stays for a moment after it has answered, so the page has its result
before anything is removed. Whatever happens, the virtual authenticator is removed and the
WebAuthn domain disabled before the call returns. The hold lifts only when the browser confirms that; otherwise the
tab stays protected until it closes. A ceremony leaves no taint: nothing secret remains in
the page.

## Limits

Safari is not supported. A frame inside a shadow root is reachable only by its id. A passkey
ceremony runs in the top frame of a Chromium-family browser only, and briefly selects its tab. Protection
covers browserctrl's mediated channels, not direct CDP on the debugging port,
another automation tool, OS screenshots or other same-user programs. The
approved site receives the value and must be trusted; lease expiry does not log
out the website.
