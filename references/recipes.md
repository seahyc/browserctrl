# API recipe format

A recipe is one JSON file at `<site>/<name>.json`, either in your own
`recipes` folder (in the config folder that `browserctrl where` prints; override with `BROWSERCTRL_RECIPES`) or in a tap.
`browserctrl recipe run <site>/<name>` runs it. Every request runs inside
a tab on the recipe's origin, so the site's cookies, request signing and
anti-fraud wrappers apply as they do for the page itself.

A tap is a git repo of recipes (at its root or under `recipes/`), cloned with
`browserctrl recipe tap add <git-url>` into the `taps/<tap>/` folder of the config folder.
A tap is code from someone else, so it is pinned to the commit you accepted. Recipes run from
that commit only. `recipe tap update [name]` fetches and shows what changed; `--accept` applies
it. A tap that is not at its pinned commit, or has local edits, does not run.
A local recipe overrides a tapped one with the same name. To share a recipe, copy it into a tap repo and open a pull request.

Recipes hold no secrets. Auth is a source that is read when the recipe runs.
Captured exemplars, which do contain tokens, stay in
the `exemplars` folder of the data folder and are never copied into a recipe.

## Fields

| Field | Meaning |
| --- | --- |
| `name`, `description` | `site/name` and one line on what it returns. |
| `kind` | `read` or `write`. A `write` recipe changes data; get the user's approval before each call. |
| `origin` | Site origin. Requests run in a tab on it. |
| `match` | Optional URL regexes for the pages this recipe serves, used by `recipe find <url>` and the `hint:` line. Default: any page on the recipe's site or origin host, including subdomains. |
| `keywords` | Optional words for `recipe find`, e.g. `["orders", "purchases", "history"]`. |
| `warm_path` | Page to open when browserctrl creates the tab. |
| `tab` | Omit for a background tab browserctrl opens, reuses and keeps rendering (`wake`: see [tabs-and-browser.md](tabs-and-browser.md)). `handoff` uses a tab the human opened (marked tabs first, matched by `handoff_match`); it is never opened, navigated or reloaded. Use it for sites that drop the session on automation-started page loads. |
| `settle_ms` | Wait after a newly created tab loads (default 1500). Some anti-fraud SDKs sign requests only once they finish starting. |
| `pace_ms` | Delay between paginated calls. |
| `timeout_ms` | Deadline for each in-page call (default 20000). A call that does not finish is aborted in the page. A `read` recipe that stalls is retried once; a `write` is never retried. |
| `auth` | Named values: `{"from": "html", "path": "/", "regex": "..."}` takes the first capture group from that page's HTML, `{"from": "cookie", "name": "..."}` reads a cookie, `{"from": "ws", "host": "...", "frame": "LOGI", "path": "key", "expires_path": "expires_at", "max_age_s": 3000}` reads a field from the latest captured WebSocket frame of that kind, unless the frame's own expiry (seconds or milliseconds) is within 30 seconds (the recipe's own tab is reloaded when none is fresh; that one frame kind is kept even with capture off). Use them as `{{auth.<name>}}`. |
| `request` | `method`, `url` (relative to the origin, or absolute for another host), `headers`, `body` (object becomes JSON; string is sent as is), `credentials` (`include` by default; `omit` for a third-party API that rejects cookies on cross-origin requests). |
| `params` | Defaults. `key=value` arguments override them and keep the default's type. `{{now_iso}}` is the current time. |
| `paginate` | `{"type": "offset", "param", "step", "items", "stop_when_fewer_than"}` or `{"type": "cursor", "param", "items", "next", "dedupe"}`. `items` is the path to the result list; `max_pages` caps calls (default 100). |
| `js` | Instead of `request`: an async function source `(cursor, params) => ({ items, next })` evaluated in the page. Use it when the page's own client must sign requests or the response is not a plain list. Return `{error}` to fail. `paginate.start` is the first cursor. |
| `output` | `{field: path}` mapping applied to each item; `--raw` skips it. |
| `verified` | When it last returned the same facts as the UI, and what it returned. |

Paths use dots, `[n]`, `[-1]` for the last element and `[*]` to collect every
element. `{{x}}` alone keeps `x`'s type; inside a longer string it is
interpolated, and in a URL it is percent-encoded.

## Writing one from captured traffic

1. Drive the flow once in the UI with browserctrl so the daemon records it.
2. `browserctrl recipe endpoints <host>` lists what the page called. Pick the endpoint
   whose response holds the data; `recipe inspect <host> <match>` shows its full
   request and response.
3. Find where each token comes from: a cookie, a value in the page HTML, or a
   header the page's own client adds. When only the page's client can produce it,
   use a `js` hook that calls that client.
4. Run it with `browserctrl recipe run` and compare the result with what the UI
   showed (counts, totals, oldest item). Then fill in `verified`.

## Example

```json
{
  "name": "carousell.sg/chats",
  "kind": "read",
  "keywords": ["chats", "inbox", "offers", "messages"],
  "origin": "https://www.carousell.sg",
  "warm_path": "/inbox/",
  "pace_ms": 400,
  "auth": { "csrf": { "from": "html", "path": "/inbox/", "regex": "\"csrfToken\":\"([^\"]+)\"" } },
  "request": {
    "method": "GET",
    "url": "/ds/offer/1.0/me/?count={{count}}&type=all&latest_price_created={{cursor}}",
    "headers": { "csrf-token": "{{auth.csrf}}" }
  },
  "params": { "count": 50, "cursor": "{{now_iso}}" },
  "paginate": { "type": "cursor", "param": "cursor", "items": "data.offers", "next": "data.offers[-1].latest_price_created", "dedupe": "id" },
  "output": { "id": "id", "role": "offer_type", "title": "product.title", "at": "latest_price_created" }
}
```

`recipe run` output follows the same no-silent-cut rule as `eval`, `text`, `read`, `html`,
`table` and `items`: over `--max-text` (8,000 characters by default; 0 prints all) the full fetched
items are saved to a 0600 file, stdout gets a short marked preview and the path, stderr repeats
the notice, and the exit code is 7 (valid JSON with `truncated`, `length`, `path`, `preview`,
`recipe`, `count`, `calls` under `--json`). A recipe that stops at its `max_pages` cap exits 7
too and says the result is incomplete (its fetched items are saved; `--max-text 0` does not lift
the page cap). Scripts that parse the whole JSON pass `--max-text 0`.
