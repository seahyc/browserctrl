// Protected field fill (contract v2): one vault value into one input, then a tainted tab.
// The value travels only over private stdio/IPC and Input.insertText. It is never part of a
// Runtime.evaluate expression, a log line, a marker file or a reply.
import fs from 'node:fs';
import { connectDaemon } from './daemon-key.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { BROWSERS, SOCK, runtimePath, agentId } from './env.mjs';
import { setting } from './config.mjs';
import { validateVaultRecovery } from './vault-entry.mjs';
import { page } from './page/index.mjs';
import { FIND_BOXES, CHECK_BOXES, typeIntoBoxes, createBoxMask } from './vault-code-boxes.mjs';
import { MAX_FRAMES, PLACE_OF, TYPES_HERE, splitPath, enterFrames } from './vault-frames.mjs';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIELD_KINDS = { username: ['text', 'email', 'tel'], password: ['password'], totp: ['text', 'tel', 'number', 'password'] };
const fail = (code, attempted = false) => ({ status: attempted ? 'indeterminate' : 'failed', verification: 'not_verified', input_attempted: attempted, action_may_have_run: false, code });
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));

// Why a fill request was refused before any input: one fixed code per kind of mistake, so a
// caller can tell a request id of the wrong length from a bad element or tab. No code carries
// a value. The broker accepts request ids of 1-128 characters and tab ids of 8-128; this
// contract needs a request id of 16-128 (invalid_request_id_length) and a tab id that is a
// full target id or a unique prefix of one (resolved by the daemon).
export const FILL_INVALID = ['invalid_request', 'invalid_request_id', 'invalid_request_id_length', 'invalid_deadline', 'invalid_destination',
  'invalid_browser', 'invalid_origins', 'invalid_tab', 'invalid_element', 'invalid_fields'];
export const invalidCode = e => (FILL_INVALID.includes(e?.message) ? e.message : 'invalid_request');

export function validateVaultFill(r, now = Date.now() / 1000) {
  const no = code => { throw Error(code); };
  if (!exact(r, ['version', 'request_id', 'deadline', 'destination', 'field', 'value']) || r.version !== 2) no('invalid_request');
  if (typeof r.request_id !== 'string') no('invalid_request_id');
  if (r.request_id.length < 16 || r.request_id.length > 128) no('invalid_request_id_length');
  if (!/^[A-Za-z0-9_-]+$/.test(r.request_id)) no('invalid_request_id');
  if (!Number.isFinite(r.deadline) || r.deadline <= now || r.deadline > now + 120) no('invalid_deadline');
  const d = r.destination;
  if (!exact(d, ['browser', 'origins', 'tab_id', 'element'])) no('invalid_destination');
  if (typeof d.browser !== 'string' || !Object.hasOwn(BROWSERS, d.browser)) no('invalid_browser');
  if (typeof d.tab_id !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(d.tab_id)) no('invalid_tab');
  if (typeof d.element !== 'string' || !d.element.trim() || d.element.length > 512 || !elementSpec(d.element)) no('invalid_element');
  if (!Array.isArray(d.origins) || d.origins.length < 1 || d.origins.length > 8 || new Set(d.origins).size !== d.origins.length) no('invalid_origins');
  for (const origin of d.origins) {
    let u; try { u = new URL(origin); } catch { no('invalid_origins'); }
    if (typeof origin !== 'string' || u.protocol !== 'https:' || u.origin !== origin || u.username || u.password) no('invalid_origins');
  }
  if (!Object.hasOwn(FIELD_KINDS, r.field) || typeof r.value !== 'string' || !r.value || r.value.length > 8192) no('invalid_fields');
  return r;
}

// The page target a fill's `tab_id` names: the exact target id, else the one page whose id starts
// with it (`browserctrl open --id` prints 8 characters). A prefix that fits several is refused.
export function resolveFillTab(targetInfos, id) {
  const pages = targetInfos.filter(t => t.type === 'page' && typeof t.targetId === 'string');
  if (pages.some(t => t.targetId === id)) return { targetId: id };
  const hits = pages.filter(t => t.targetId.startsWith(id));
  return hits.length === 1 ? { targetId: hits[0].targetId } : { code: hits.length ? 'tab_ambiguous' : 'tab_not_found' };
}

// ------------------------------------------------------------ capture (v3) --
// Protected capture is the mirror of a fill: one value a page displays (a new API token)
// goes from one approved element to the trusted caller over private IPC/stdio, never to an
// agent, and the tab is tainted afterwards exactly as after a fill.

export const CAPTURE_CHARSETS = {
  printable: Array.from({ length: 0x7f - 0x21 }, (_, i) => String.fromCharCode(0x21 + i)).join(''),
  base64url: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-',
  base64: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=',
  alphanumeric: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  hex: '0123456789abcdefABCDEF',
  base32: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz234567=',
  digits: '0123456789',
};
// A list capture (two-factor recovery codes) adds these to the shape: how many codes, and
// whether one code may hold single spaces ("1234 5678"), which do not count to its length.
const LIST_KEYS = ['min_count', 'max_count', 'spaces'];
const listShape = s => object(s) && Object.hasOwn(s, 'min_count');
// Sites print a TOTP setup key in groups ("abcd efgh ..."), sometimes behind its own label.
// Only a base32 capture is rewritten: a leading "Key:" or "Secret:" goes, and whitespace
// (non-breaking too) and zero-width spaces go when they cut it into equal groups (the last
// may be shorter) written in one letter case. Anything else, such as a sentence, keeps its spaces and fails the shape.
export function normalizeCaptured(value, s) {
  if (s.charset !== 'base32') return value;
  const shown = value.replace(/^\s*(?:(?:secret|setup|authenticator)\s+)?(?:key|secret)\s*:/i, '').trim();
  const groups = shown.split(/[\s\u200b]+/).filter(Boolean), n = groups[0]?.length;
  const oneCase = shown === shown.toLowerCase() || shown === shown.toUpperCase();
  return n >= 3 && oneCase && groups.every((g, i) => i === groups.length - 1 ? g.length <= n : g.length === n) ? groups.join('') : shown;
}
// A long value is recognised however a page groups it: spaces, dashes, line breaks, either case.
const RUN = 12;
const ungrouped = s => s.replace(/[\s\u200b-]+/g, '').toLowerCase();
const CAPTURE_MAX = 8192;
const controlFree = s => typeof s === 'string' && ![...s].some(c => c.charCodeAt(0) < 32);

export function validateVaultCapture(r, now = Date.now() / 1000) {
  if (!exact(r, ['version', 'request_id', 'deadline', 'destination', 'shape']) || r.version !== 3 || typeof r.request_id !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(r.request_id) ||
      !Number.isFinite(r.deadline) || r.deadline <= now || r.deadline > now + 120) throw Error('invalid_request');
  const d = r.destination;
  if (!exact(d, ['browser', 'origin', 'tab_owner', 'element', ...(object(d) && Object.hasOwn(d, 'frames') ? ['frames'] : [])]) || typeof d.browser !== 'string' || !Object.hasOwn(BROWSERS, d.browser) ||
      typeof d.tab_owner !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(d.tab_owner)) throw Error('invalid_destination');
  // A framed element names every <iframe> on the way to it and the exact origin of each.
  const frames = d.frames ?? [];
  if (!Array.isArray(frames) || (d.frames !== undefined && !frames.length) || frames.length > MAX_FRAMES ||
      frames.some(f => !exact(f, ['selector', 'origin']) || !controlFree(f.selector) || !f.selector.trim() || f.selector.length > 512)) throw Error('invalid_destination');
  for (const origin of [d.origin, ...frames.map(f => f.origin)]) {
    let u; try { u = new URL(origin); } catch { throw Error('invalid_destination'); }
    if (typeof origin !== 'string' || u.protocol !== 'https:' || u.origin !== origin || u.username || u.password) throw Error('invalid_destination');
  }
  const e = d.element, keys = object(e) ? Object.keys(e) : [];
  if (!keys.length || keys.some(k => !['selector', 'name'].includes(k))) throw Error('invalid_destination');
  for (const [k, limit] of [['selector', 512], ['name', 256]]) {
    if (Object.hasOwn(e, k) && (!controlFree(e[k]) || !e[k].trim() || e[k].length > limit)) throw Error('invalid_destination');
  }
  const s = r.shape;
  const list = listShape(s);
  if (!exact(s, ['min_length', 'max_length', 'charset', 'prefix', ...(list ? LIST_KEYS : [])]) || !Number.isInteger(s.min_length) || !Number.isInteger(s.max_length) ||
      s.min_length < 1 || s.min_length > s.max_length || s.max_length > CAPTURE_MAX || !Object.hasOwn(CAPTURE_CHARSETS, s.charset) ||
      typeof s.prefix !== 'string' || s.prefix.length > 64 || s.prefix.length >= s.max_length || [...s.prefix].some(c => !CAPTURE_CHARSETS[s.charset].includes(c))) throw Error('invalid_shape');
  if (list && (!Number.isInteger(s.min_count) || !Number.isInteger(s.max_count) || s.min_count < 1 || s.min_count > s.max_count || s.max_count > 64 ||
      typeof s.spaces !== 'boolean' || s.min_length < 6 || s.max_length > 64 || s.prefix !== '' || s.charset === 'printable' ||
      !Object.hasOwn(e, 'selector'))) throw Error('invalid_shape');
  return r;
}

// Whether a captured value matches the approved shape. Never reports which rule failed.
export function captureShapeOk(value, s) {
  if (listShape(s)) {
    if (typeof value !== 'string') return false;
    const codes = value.split('\n'), one = { min_length: s.min_length, max_length: s.max_length, charset: s.charset, prefix: '' };
    return codes.length >= s.min_count && codes.length <= s.max_count && new Set(codes).size === codes.length &&
      codes.every(c => captureShapeOk(s.spaces && /^[^ ]+( [^ ]+)*$/.test(c) ? c.replaceAll(' ', '') : c, one));
  }
  if (typeof value !== 'string' || value.length < s.min_length || value.length > s.max_length || !value.startsWith(s.prefix)) return false;
  const allowed = CAPTURE_CHARSETS[s.charset];
  for (const c of value) if (!allowed.includes(c)) return false;
  return true;
}

// `@e12`, `e12` and `ref_3` use the snapshot refs ordinary commands use; anything else is CSS,
// after the frame steps of a path (vault-frames.mjs). null: a malformed path. A snapshot gives no
// refs inside a cross-origin frame, so a ref never follows a frame step.
export function elementSpec(element) {
  const path = splitPath(element);
  if (!path) return null;
  const m = /^@?(ref_\d+|e\d+)$/.exec(path.inner);
  if (m) return path.frames.length ? null : { ref: m[1] };
  return path.frames.length ? { frames: path.frames, selector: path.inner } : { selector: element };
}

// ------------------------------------------------------------------ redaction --

// The forms a value takes in strings a page or URL hands back: raw, URI- and form-encoded,
// JSON-escaped and HTML-entity encoded (named, decimal and hex).
export function secretForms(value) {
  const forms = new Set([value, encodeURIComponent(value), encodeURI(value), encodeURIComponent(value).replace(/%20/g, '+'), JSON.stringify(value).slice(1, -1)]);
  for (const f of [...forms]) forms.add(f.replace(/%[0-9A-F]{2}/g, h => h.toLowerCase()));
  const named = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const q of ['"', '&quot;', '&#34;', '&#x22;']) for (const a of ["'", '&#39;', '&#x27;', '&apos;']) forms.add(named.replaceAll('"', q).replaceAll("'", a));
  const chars = [...value];
  forms.add(chars.map(c => `&#${c.codePointAt(0)};`).join(''));
  forms.add(chars.map(c => `&#x${c.codePointAt(0).toString(16)};`).join(''));
  return [...forms].filter(Boolean).sort((a, b) => b.length - a.length);
}

// Page scripts cut names, values and text to a length before the daemon sees them, so a reply can
// hold a piece of a value that no whole-value match finds. This masks every run of RUN characters
// or more shared with a value. Nothing shorter is masked: a caller who can put text on a page
// could otherwise find a value a few characters at a time from what comes back masked.
const GRAM = 6;
const separator = c => c <= 32 || c === 45 || (c > 127 && /[\s\u200b]/.test(String.fromCharCode(c)));
function createPieceMask(values) {
  const forms = new Set();
  for (const v of values) {
    // Not part of the secret: an address's scheme and host, and an authenticator address's label
    // (`taint` adds its key as a value of its own).
    if (/^otpauth:/i.test(v)) continue;
    const secret = v.replace(/^[a-z][\w+.-]*:\/\/[^/?#@]*(?=[/?#]|$)/i, '');
    for (const f of secret ? secretForms(secret) : []) if (!/^(&#x?[0-9a-f]+;)+$/i.test(f)) forms.add(ungrouped(f));
  }
  const grams = new Map();
  for (const f of forms) {
    if (f.length < RUN) continue;
    for (let i = 0; i + GRAM <= f.length; i++) {
      const g = f.slice(i, i + GRAM), at = grams.get(g);
      if (!at) grams.set(g, [[f, i]]); else if (at.length < 32) at.push([f, i]);
    }
  }
  if (!grams.size) return s => s;
  return s => {
    if (s.length < RUN) return s;
    // `text` is `s` in lower case without separators; `at` maps it back.
    let low = s.toLowerCase();
    if (low.length !== s.length) low = s.replace(/[A-Z]+/g, x => x.toLowerCase());
    let text = low, at = null;
    if (/[\s\u200b-]/.test(low)) {
      const parts = []; let n = 0, from = -1;
      at = new Uint32Array(low.length);
      for (let i = 0; i < low.length; i++) {
        if (!separator(low.charCodeAt(i))) { if (from < 0) from = i; at[n++] = i; } else if (from >= 0) { parts.push(low.slice(from, i)); from = -1; }
      }
      if (from >= 0) parts.push(low.slice(from));
      text = parts.join('');
    }
    const cuts = [];
    let done = 0;
    // A run of RUN characters holds a whole gram at one of these steps.
    for (let i = 0; i + GRAM <= text.length;) {
      let from = 0, to = 0;
      for (const [f, p] of grams.get(text.slice(i, i + GRAM)) || []) {
        let a = 0, b = GRAM;
        while (p > a && i - a > done && f[p - a - 1] === text[i - a - 1]) a++;
        while (p + b < f.length && i + b < text.length && f[p + b] === text[i + b]) b++;
        if (a + b >= RUN && a + b > to - from) { from = i - a; to = i + b; }
      }
      if (to) { cuts.push([from, to]); done = i = to; } else i += GRAM;
    }
    if (!cuts.length) return s;
    let out = '', last = 0;
    for (const [from, to] of cuts) {
      out += s.slice(last, at ? at[from] : from) + '[redacted]';
      last = (at ? at[to - 1] : to - 1) + 1;
    }
    return out + s.slice(last);
  };
}

// `split` values were typed one character per box, so they also read back spaced apart. Pieces
// of the `pieces` values are masked too; a username's are not, they are ordinary words.
export function createRedactor(values, split = [], pieces = values) {
  values = [...values];
  const forms = [...new Set([...values].flatMap(secretForms))].sort((a, b) => b.length - a.length);
  const pans = [...values].filter(v => /^[0-9]{13,19}$/.test(v)).sort((a,b) => b.length-a.length).map(v => new RegExp(v.split('').join('[\\s-]*'), 'g'));
  for (const v of split) pans.push(new RegExp([...v].map(c => c.replace(/[\\^$.*+?()[\]{}|\-]/g, '\\$&')).join('[\\s\\u200b]*'), 'g'));
  const maskPieces = createPieceMask(pieces);
  const text = s => { for (const p of pans) s = s.replace(p, '[redacted]'); for (const f of forms) if (s.includes(f)) s = s.split(f).join('[redacted]'); return maskPieces(s); };
  const walk = v => typeof v === 'string' ? text(v)
    : Array.isArray(v) ? v.map(walk)
    : object(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)]))
    : v;
  return forms.length ? walk : v => v;
}

// Whether a string, or any of a list of strings, holds one of `values` in a form a page may show.
// A list is searched as one text: a large page has tens of thousands of strings.
export function containsSecret(s, values) {
  const list = (Array.isArray(s) ? s : [s]).filter(x => typeof x === 'string' && x);
  if (!list.length) return false;
  const text = list.join('\n');
  const decoded = list.map(x => { if (/[%+]/.test(x)) try { return decodeURIComponent(x.split('+').join(' ')); } catch {} return x; }).join('\n');
  let joined;
  return [...values].some(v => decoded.includes(v) || secretForms(v).some(f => text.includes(f)) ||
    (ungrouped(v).length >= RUN && (joined ??= ungrouped(decoded)).includes(ungrouped(v))));
}

// ------------------------------------------------------------ page functions --
// These run in browserctrl's isolated vault world with `this` bound to the element. They
// receive origins and the field name, never the value.

const CHECK = `function (a) {
  const el = this, kinds = ${JSON.stringify(FIELD_KINDS)}, placeOf = ${PLACE_OF}, typesHere = ${TYPES_HERE};
  const check = () => {
    const place = placeOf(el, a);
    if (place) return place;
    const view = el.ownerDocument.defaultView;
    if (el.localName !== 'input' || el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !kinds[a.field].includes(el.type)) return 'element_kind_mismatch';
    if (el.disabled || el.matches(':disabled') || el.readOnly) return 'element_not_editable';
    const r = el.getBoundingClientRect(), s = view.getComputedStyle(el);
    if (!el.getClientRects().length || !r.width || !r.height || s.visibility === 'hidden' || s.display === 'none') return 'element_not_visible';
    return null;
  };
  const deepActive = () => {
    let e = document.activeElement;
    for (let i = 0; e && e !== el && i < 32; i++) e = (e.shadowRoot && e.shadowRoot.activeElement) || (e.contentDocument && e.contentDocument.activeElement) || null;
    return e === el && typesHere(a);
  };
  try {
    let code = check();
    if (code) return { code };
    if (a.focus) {
      el.focus();
      if (!deepActive()) return { code: 'focus_failed' };
      el.select();
      code = check();
      if (code) return { code };
    }
    if (a.verify) return { ok: deepActive(), length: el.value.length, maxLength: el.maxLength };
    return { ok: true };
  } catch (e) { return { code: 'element_check_failed' }; }
}`;

const BY_SELECTOR = selector => `(() => { try { const n = document.querySelectorAll(${JSON.stringify(selector)}); return n.length === 1 ? n[0] : n.length ? 'ambiguous' : 'no_match'; } catch { return 'invalid_selector'; } })()`;

// Capture targets: the CSS selector's matches (or every input and textarea when only a name
// is approved), narrowed to those whose accessible name equals the approved name. Runs in the
// isolated vault world, so page scripts cannot replace what it calls.
export const CAPTURE_FIND = (selector, name, all = false) => `(() => { try {
  const norm = s => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const label = el => {
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = norm(by.split(/\\s+/).map(id => document.getElementById(id)).filter(Boolean).map(e => e.textContent).join(' ')); if (t) return t; }
    for (const a of ['aria-label']) { const t = norm(el.getAttribute(a)); if (t) return t; }
    if (el.labels && el.labels.length) { const t = norm([...el.labels].map(l => l.textContent).join(' ')); if (t) return t; }
    for (const a of ['title', 'placeholder']) { const t = norm(el.getAttribute(a)); if (t) return t; }
    // A selected display element (a span showing a secret, no form control) takes the one
    // <label> of its nearest enclosing field: the closest ancestor, up to eight levels, that
    // holds any label outside the element (Lark's console nests the secret six deep). Two or
    // more labels there name nothing.
    if (selector !== null && !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
      for (let a = el.parentElement, i = 0; a && i < 8; a = a.parentElement, i++) {
        const ls = [...a.querySelectorAll('label')].filter(l => !l.contains(el));
        if (ls.length === 1) return norm(ls[0].textContent);
        if (ls.length > 1) return '';
      }
    }
    return '';
  };
  const selector = ${JSON.stringify(selector ?? null)}, name = ${JSON.stringify(name ?? null)};
  let nodes = [...document.querySelectorAll(selector === null ? 'input,textarea' : selector)];
  if (name !== null) nodes = nodes.filter(e => label(e) === norm(name));
  if (${all}) return nodes.length > 64 ? 'element_ambiguous' : nodes.length ? nodes : 'element_not_found';
  return nodes.length === 1 ? nodes[0] : nodes.length ? 'element_ambiguous' : 'element_not_found';
} catch { return 'element_not_found'; } })()`;

// Reads the bound element's value (inputs and textareas) or text in the same page turn that
// re-checks the origins (the tab's and every frame's on the way down) and visibility. Only the trusted daemon sees the result.
const CAPTURE_READ = `function (a) {
  const el = this;
  try {
    const place = (${PLACE_OF})(el, a), view = el.ownerDocument && el.ownerDocument.defaultView;
    if (place) return { code: place };
    if (view !== window) return { code: 'element_not_found' };
    const r = el.getBoundingClientRect(), s = view.getComputedStyle(el);
    if (!el.getClientRects().length || !r.width || !r.height || s.visibility === 'hidden' || s.display === 'none') return { code: 'element_not_visible' };
    const field = el.namespaceURI === 'http://www.w3.org/1999/xhtml' && (el.localName === 'input' || el.localName === 'textarea');
    const value = field ? el.value : el.textContent;
    return { ok: true, value: typeof value === 'string' ? value.trim() : '' };
  } catch (e) { return { code: 'element_not_found' }; }
}`;

// The list form, bound to the array of matched elements: every one must be visible, and each
// line of each one's rendered text is one code. `raw` keeps the page's own spelling of a line
// so that it is redacted too.
const CAPTURE_READ_LIST = `function (a) {
  const one = ${CAPTURE_READ};
  const lines = [], raw = [];
  for (const el of this) {
    const checked = one.call(el, a);
    if (!checked.ok) return checked;
    const field = el.localName === 'input' || el.localName === 'textarea';
    for (const line of String((field ? el.value : el.innerText) || '').split(/[\\r\\n\\t]+/)) {
      const shown = line.trim();
      if (!shown) continue;
      raw.push(shown); lines.push(shown.replace(/\\s+/g, ' '));
      if (lines.length > 64) return { code: 'value_shape_mismatch' };
    }
  }
  return { ok: true, value: lines.join('\\n'), raw };
}`;

// Everything the v1 scan looks at (URL, text, attributes, input values, open shadow roots,
// templates), returned to the daemon, which looks for the values itself.
const DOCUMENT_STRINGS = `(() => { try {
  if (document.readyState !== 'complete' || document.querySelector('iframe,frame')) return { ok: false };
  const out = [location.href]; let size = 0;
  const add = v => { if (typeof v === 'string' && v) { out.push(v); size += v.length; } };
  const scan = root => {
    add(root.textContent); add(root.documentElement && root.documentElement.textContent);
    for (const e of root.querySelectorAll('*')) {
      for (const at of e.attributes) add(at.value);
      if (typeof e.value === 'string') add(e.value);
      if (e.shadowRoot) scan(e.shadowRoot);
      if (e instanceof HTMLTemplateElement) scan(e.content);
      if (size > 8e6) throw 0;
    }
  };
  scan(document);
  // Split code boxes: their characters read as one value.
  add([...document.querySelectorAll('input')].map(e => e.value).filter(v => v.length === 1).join(''));
  return { ok: true, strings: out };
} catch { return { ok: false }; } })()`;

// ----------------------------------------------------------------- the gate --

export const TAINTED = 'tab_tainted: a protected vault field was filled in this tab. Screenshots, eval, raw CDP, ' +
  'recording and console/network capture stay off until the tab closes or navigates to a page that shows no secret. ' +
  'Navigation, clicks, keys, scrolling and reads (text, read, items, do) still work, with filled values redacted.';
const ORPHANED = 'tab_tainted: this tab held a protected vault fill when the daemon restarted, so every operation except ' +
  'closing it is refused. Ask the owner to close the tab, then run browserctrl-vault --recover with the same agent id.';
// Methods that capture pages or run caller code outside browserctrl's structured reads.
const CAPTURE = /^(Page\.(captureScreenshot|captureSnapshot|startScreencast|screencastFrameAck|printToPDF|addScriptToEvaluateOnNewDocument)|Runtime\.(addBinding|compileScript|runScript)|Network\.(getResponseBody|getRequestPostData|takeResponseBodyForInterceptionAsStream|getResponseBodyForInterception)|Fetch\.|Debugger\.|Profiler\.|HeapProfiler\.|Tracing\.|LayerTree\.|Cast\.|HeadlessExperimental\.|WebAuthn\.|Input\.(startScreencast))/;
const TARGET_RAW = new Set(['Target.attachToTarget', 'Target.sendMessageToTarget', 'Target.exposeDevToolsProtocol', 'Target.detachFromTarget']);
const BROWSER_CAPTURE = /^(Tracing\.|Target\.(attachToBrowserTarget|setAutoAttach|autoAttachRelated|sendMessageToTarget|exposeDevToolsProtocol))/;
// A taint only redacts a live tab's contents; it is pointless once the tab is gone and
// must not linger across sessions. After this long with no refresh it is pruned.
const TAINT_TTL_MS = 12 * 60 * 60 * 1000;

// The tab an IPC request acts on, if it names one.
export const targetOf = req => req.op === 'browser' ? req.params?.targetId : ['vault-fill', 'vault-card-fill', 'vault-transfer-fill'].includes(req.op) ? req.request?.destination?.tab_id
  : ['cdp', 'events', 'render', 'detach'].includes(req.op) ? req.targetId : null;

export function createFillGate(port, { recording, send, sessionFor, withInput, onLift = () => {}, now = () => Date.now() / 1000 }) {
  const marker = runtimePath(`vault-taint-${port}.json`);
  const journal = runtimePath(`vault-requests-${port}.json`);
  const taints = new Map(); // targetId -> {values, scan, loaderId, scanned, scannedAt}
  // Tabs a passkey ceremony is running in (vault-passkey.mjs): protected exactly like a tainted
  // tab while a virtual authenticator holds key material. Memory only: the authenticator dies
  // with the daemon's browser connection, so a restart leaves nothing to protect.
  const holds = new Set();
  // A cross-site iframe is a target of its own. It is as protected as the tab it belongs to:
  // iframe target -> its tab, or UNPLACED when that could not be told (then treated as tainted).
  const frameTabs = new Map(), UNPLACED = Symbol('unplaced');
  const sensitive = id => taints.has(id) || orphans.has(id) || holds.has(id);
  // Whether to drop a target's console, network and recorder events: those of a protected tab, and
  // of any iframe not known to belong to an unprotected one.
  const quiet = (id, type) => sensitive(id) || ((taints.size > 0 || orphans.size > 0 || holds.size > 0) &&
    (frameTabs.has(id) ? frameTabs.get(id) === UNPLACED || sensitive(frameTabs.get(id)) : type === 'iframe'));
  const guarded = req => { const id = targetOf(req), tab = frameTabs.get(id); return sensitive(id) || tab === undefined ? id : tab; };
  let saved = { version: 2, tabs: {} };
  try { const m = JSON.parse(fs.readFileSync(marker, 'utf8')); if (m.version === 2 && object(m.tabs)) saved = m; } catch {}
  // Tabs marked by an earlier daemon: their values are gone, so nothing can be redacted.
  const orphans = new Set(Object.keys(saved.tabs));
  // Tabs opened through this daemon: their history is browserctrl's to reset. Kept
  // values-free on disk so a restart still knows them.
  const createdFile = runtimePath(`vault-created-${port}.json`);
  let created = new Set();
  try { const c = JSON.parse(fs.readFileSync(createdFile, 'utf8')); if (Array.isArray(c.targets)) created = new Set(c.targets.filter(t => typeof t === 'string')); } catch {}
  const saveCreated = () => {
    try { const tmp = `${createdFile}.tmp`; fs.writeFileSync(tmp, JSON.stringify({ version: 1, targets: [...created].slice(-5000) }), { mode: 0o600 }); fs.renameSync(tmp, createdFile); } catch {}
  };
  let redact = v => v;
  const save = () => {
    if (!Object.keys(saved.tabs).length) { try { fs.unlinkSync(marker); } catch (e) { if (e.code !== 'ENOENT') throw e; } return; }
    const tmp = `${marker}.tmp`; fs.writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 }); fs.renameSync(tmp, marker);
  };
  const rebuild = () => { const all = key => [...taints.values()].flatMap(t => [...(t[key] || [])]); redact = createRedactor(all('values'), all('split'), all('scan')); };
  const lift = targetId => {
    taints.delete(targetId); delete saved.tabs[targetId]; save(); rebuild(); onLift(targetId);
  };

  function taint(targetId, request, owner, loaderId, { split = false } = {}) {
    const t = taints.get(targetId) || { values: new Set(), scan: new Set() };
    t.values.add(request.value);
    if (split) (t.split ||= new Set()).add(request.value);
    if (request.field !== 'username') t.scan.add(request.value);
    // A page that shows an authenticator address usually shows its key beside it.
    const key = /^otpauth:.*[?&]secret=([^&#]+)/i.exec(request.value)?.[1];
    if (key) { t.values.add(key); t.scan.add(key); }
    t.loaderId = loaderId; t.scanned = null;
    const prior = saved.tabs[targetId];
    saved.tabs[targetId] = { browser: request.destination.browser, owner, origins: [...new Set([...(prior?.origins || []), ...request.destination.origins])], at: prior?.at ?? Date.now() };
    // Durable before the value reaches the page.
    save();
    taints.set(targetId, t); rebuild();
  }

  function useRequestId(id) {
    let seen; try { seen = JSON.parse(fs.readFileSync(journal, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return 'journal_unavailable'; seen = {}; }
    const key = crypto.createHash('sha256').update(id).digest('hex');
    if (seen[key]) return 'request_already_used';
    if (Object.keys(seen).length >= 10000) return 'journal_full';
    seen[key] = true;
    const tmp = `${journal}.tmp`; fs.writeFileSync(tmp, JSON.stringify(seen), { mode: 0o600 }); fs.renameSync(tmp, journal);
    return null;
  }

  // Resolve the element to an object in the isolated vault world of its frame.
  async function resolve({ sid, frameId }, spec) {
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName: 'browserctrl-vault' }, sid, 5000);
    if (spec.selector) {
      const r = await send('Runtime.evaluate', { expression: BY_SELECTOR(spec.selector), contextId: executionContextId, returnByValue: false }, sid, 5000);
      return r.result?.subtype === 'node' ? { objectId: r.result.objectId } : { code: 'element_not_found' };
    }
    // Refs live in the page's own world, where snapshots put them.
    const r = await send('Runtime.evaluate', { expression: page('ref-lookup', { ref: spec.ref, token: null }), returnByValue: false }, sid, 5000);
    if (r.result?.subtype !== 'node') return { code: 'element_not_found' };
    const { node } = await send('DOM.describeNode', { objectId: r.result.objectId }, sid, 5000);
    await send('Runtime.releaseObject', { objectId: r.result.objectId }, sid, 5000).catch(() => {});
    const { object: o } = await send('DOM.resolveNode', { backendNodeId: node.backendNodeId, executionContextId }, sid, 5000).catch(() => ({}));
    return o?.objectId ? { objectId: o.objectId } : { code: 'element_not_found' };
  }
  const call = (sid, objectId, args) => send('Runtime.callFunctionOn', { functionDeclaration: CHECK, objectId, arguments: [{ value: args }], returnByValue: true }, sid, 5000)
    .then(r => r.exceptionDetails ? { code: 'element_check_failed' } : (r.result?.value || { code: 'element_check_failed' }));

  // Whether the tab holds a frame of another process. Page.getFrameTree leaves those out, and the
  // page's own scripts cannot find one in a closed shadow root or behind <object>.
  async function framed(targetId, frameId) {
    const { targetInfos } = await send('Target.getTargets', {}, undefined, 5000);
    return targetInfos.some(t => t.type === 'iframe' && ([t.parentId, t.parentFrameId].some(p => p === targetId || p === frameId) || (!t.parentId && !t.parentFrameId)));
  }

  const transfer = { taint, useRequestId, created: targetId => created.has(targetId), owner: targetId => saved.tabs[targetId]?.owner, secrets: () => [...taints.values()].flatMap(t => [...t.scan]) };
  return {
    transfer, card: transfer,
    tainted: sensitive,
    quiet,
    active: () => taints.size > 0 || holds.size > 0,
    taintedCount: () => taints.size + orphans.size + [...holds].filter(id => !taints.has(id) && !orphans.has(id)).length,
    hold: targetId => { holds.add(targetId); },
    release: targetId => { holds.delete(targetId); },
    held: targetId => holds.has(targetId),
    redact: (v, targetId) => {
      const split = [targetId, frameTabs.get(targetId)].flatMap(id => [...(taints.get(id)?.split || [])]);
      return split.length ? createBoxMask(split.join(''))(redact(v)) : redact(v);
    },
    hasOrphan: targetId => orphans.has(targetId),

    // The tabs this gate currently treats as sensitive, for a specific deferral message.
    blockers: () => [
      ...[...taints.keys()].map(id => ({ targetId: id, kind: 'taint', owner: saved.tabs[id]?.owner })),
      ...[...holds].filter(id => !taints.has(id)).map(id => ({ targetId: id, kind: 'taint' })),
      ...[...orphans].map(id => ({ targetId: id, kind: 'orphan', owner: saved.tabs[id]?.owner })),
    ],

    // Drop taints and orphan marks for tabs that are no longer live (not in `liveTargetIds`,
    // when given) or whose taint has outlived its TTL. A gone tab's taint can redact nothing,
    // so it must never keep gating an upgrade, recording reap or lifecycle command. Persists
    // the pruned marker. Returns the ids dropped so a caller can report them.
    prune(liveTargetIds = null, { now: nowMs = Date.now(), ttlMs = TAINT_TTL_MS } = {}) {
      const live = liveTargetIds == null ? null : (liveTargetIds instanceof Set ? liveTargetIds : new Set(liveTargetIds));
      const stale = id => (live && !live.has(id)) || (ttlMs && saved.tabs[id]?.at && nowMs - saved.tabs[id].at > ttlMs);
      const dropped = { taints: [], orphans: [] };
      for (const id of [...taints.keys()]) if (stale(id)) { taints.delete(id); delete saved.tabs[id]; onLift(id); dropped.taints.push(id); }
      for (const id of [...orphans]) if (stale(id)) { orphans.delete(id); delete saved.tabs[id]; dropped.orphans.push(id); }
      if (dropped.taints.length || dropped.orphans.length) { save(); rebuild(); }
      return dropped;
    },

    targetOf,
    // Before `refusal`: work out which tab the named target belongs to, when it is an iframe and
    // some tab is protected. `tabOf(targetId)` resolves to the tab's id, null for a target that
    // is no iframe, and throws when it cannot tell.
    async locate(req, tabOf) {
      const id = targetOf(req);
      if (typeof id !== 'string' || (!taints.size && !orphans.size && !holds.size) || sensitive(id) || (frameTabs.has(id) && frameTabs.get(id) !== UNPLACED)) return;
      let tab;
      try { tab = await tabOf(id); } catch { tab = UNPLACED; }
      if (tab) frameTabs.set(id, tab); else frameTabs.delete(id);
    },
    // The one place that decides whether an operation may touch a tainted tab.
    refusal(req) {
      const target = guarded(req);
      if (req.op === 'browser' && (taints.size || holds.size) && BROWSER_CAPTURE.test(String(req.method))) return TAINTED;
      if (!target) return null;
      // A fill answers with its own fixed code.
      if (['vault-fill', 'vault-card-fill', 'vault-transfer-fill'].includes(req.op)) return null;
      if (orphans.has(target)) return req.op === 'browser' && req.method === 'Target.closeTarget' ? null : ORPHANED;
      if (!taints.has(target) && !holds.has(target) && target !== UNPLACED) return null;
      if (req.op === 'cdp' && (!req.mediated || req.caller || CAPTURE.test(String(req.method)))) return TAINTED;
      if (req.op === 'events' && req.limit !== 0) return TAINTED;
      if (req.op === 'browser' && TARGET_RAW.has(req.method)) return TAINTED;
      return null;
    },

    // A cross-document navigation to a page that shows no password or code lifts the taint,
    // after the tab's history is reset so Back cannot restore the filled form.
    async settle(targetId) {
      const t = taints.get(targetId);
      if (!t) return;
      try {
        const sid = await sessionFor(targetId);
        const { frameTree } = await send('Page.getFrameTree', {}, sid, 5000);
        const frame = frameTree.frame;
        if (!frame.loaderId || frame.loaderId === t.loaderId || frameTree.childFrames?.length) return;
        if (t.scanned === frame.loaderId && Date.now() - t.scannedAt < 2000) return;
        t.scanned = frame.loaderId; t.scannedAt = Date.now();
        if (containsSecret(frame.url, t.scan) || await framed(targetId, frame.id)) return;
        if (t.scan.size) {
          const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'browserctrl-vault' }, sid, 5000);
          const r = await send('Runtime.evaluate', { expression: DOCUMENT_STRINGS, contextId: executionContextId, returnByValue: true }, sid, 10000);
          const v = r.result?.value;
          if (r.exceptionDetails || v?.ok !== true || !Array.isArray(v.strings) || containsSecret(v.strings, t.scan)) return;
          // The browser's own copy of the document also has what closed shadow roots hold.
          const { documents, strings } = await send('DOMSnapshot.captureSnapshot', { computedStyles: [] }, sid, 10000);
          const texts = documents.flatMap(d => {
            const typed = (d.nodes.inputValue?.value || []).map(i => strings[i] ?? '');
            return [d.nodes.nodeValue.map(i => strings[i] ?? '').join(''), typed.filter(x => x.length === 1).join('')];
          });
          if (containsSecret(strings, t.scan) || containsSecret(texts, t.scan)) return;
        }
        const current = await send('Page.getFrameTree', {}, sid, 5000);
        if (current.frameTree.frame.loaderId !== frame.loaderId || current.frameTree.childFrames?.length || !taints.has(targetId) || await framed(targetId, frame.id)) return;
        await send('Page.resetNavigationHistory', {}, sid, 5000);
        const history = await send('Page.getNavigationHistory', {}, sid, 5000);
        if (history.entries?.length !== 1 || history.currentIndex !== 0 || history.entries[0].url !== frame.url) return;
        if (taints.get(targetId) === t && t.loaderId !== frame.loaderId) lift(targetId);
      } catch { /* An unverified lift keeps the taint. */ }
    },

    closed(targetId) {
      holds.delete(targetId);
      frameTabs.delete(targetId);
      if (taints.has(targetId)) lift(targetId);
      if (created.delete(targetId)) saveCreated();
    },
    created(targetId) { if (typeof targetId === 'string' && !created.has(targetId)) { created.add(targetId); saveCreated(); } },

    // The tab's page target was replaced (a prerendered page activated): the same tab, so
    // its taint, orphan mark and history ownership move with it. With several possible
    // predecessors (`from` a list) the new target takes on every one's taint and theirs stay.
    replaced(from, to) {
      const moving = !Array.isArray(from);
      for (const id of moving ? [from] : from) {
        const t = taints.get(id);
        if (t) {
          const into = taints.get(to) || { values: new Set(), scan: new Set(), loaderId: t.loaderId, scanned: null };
          for (const v of t.values) into.values.add(v);
          for (const v of t.scan) into.scan.add(v);
          for (const v of t.split || []) (into.split ||= new Set()).add(v);
          taints.set(to, into);
        }
        if (saved.tabs[id]) {
          const prior = saved.tabs[to];
          saved.tabs[to] = { ...saved.tabs[id], origins: [...new Set([...(prior?.origins || []), ...saved.tabs[id].origins])] };
        }
        if (orphans.has(id)) orphans.add(to);
        if (holds.has(id)) { holds.add(to); if (moving) holds.delete(id); }
        if (moving) {
          taints.delete(id); delete saved.tabs[id]; orphans.delete(id);
          if (created.delete(id)) { created.add(to); saveCreated(); }
        }
      }
      save(); rebuild();
    },

    async recover(request, owner, verifyAbsent) {
      try { validateVaultRecovery(request); } catch { return fail('invalid_request'); }
      const d = request.destination, entry = saved.tabs[d.tab_id];
      if (!orphans.has(d.tab_id) || !entry) return fail('recovery_unavailable');
      if (entry.browser !== d.browser || entry.owner !== owner || !entry.origins.includes(d.origin)) return fail('recovery_mismatch');
      try { if (!(await verifyAbsent(d.tab_id))) return fail('target_still_present'); } catch { return fail('recovery_unverified'); }
      orphans.delete(d.tab_id); delete saved.tabs[d.tab_id]; save();
      return { status: 'completed', verification: 'not_verified', input_attempted: false, action_may_have_run: false, code: 'closed_target_recovered' };
    },

    // Protected capture (v3). The request names no tab: the one page target claimed by
    // `tab_owner` whose current origin is the approved origin is used, or nothing is.
    // `claimOf(targetId)` returns the claiming owner; `authorize(targetId)` holds the tab.
    async capture(request, owner, { claimOf, authorize }) {
      const no = code => ({ status: 'failed', verification: 'not_verified', code });
      try { validateVaultCapture(request, now()); } catch { return no('invalid_request'); }
      const d = request.destination;
      if (owner !== d.tab_owner) return no('tab_not_owned');
      if (recording()) return no('capture_or_action_active');
      let targetInfos;
      try { ({ targetInfos } = await send('Target.getTargets', {}, undefined, 5000)); } catch { return no('browser_unavailable'); }
      const originOf = url => { try { return new URL(url).origin; } catch { return null; } };
      const candidates = targetInfos.filter(t => t.type === 'page' && claimOf(t.targetId) === owner && originOf(t.url) === d.origin);
      // This owner may capture from a tab it filled or captured from (a password, then the key
      // the site shows behind it): the value check below keeps a protected value from being
      // captured again. Another owner's taint, or one orphaned by a restart, is refused.
      if (candidates.some(t => orphans.has(t.targetId) || (taints.has(t.targetId) && saved.tabs[t.targetId]?.owner !== owner))) return no('tab_tainted');
      if (!candidates.length) return no('tab_not_found');
      if (candidates.length > 1) return no('tab_ambiguous');
      const targetId = candidates[0].targetId;
      // Lifting the taint resets the tab's whole history, as after a fill.
      if (!taints.has(targetId) && !created.has(targetId)) {
        try {
          const history = await send('Page.getNavigationHistory', {}, await sessionFor(targetId), 5000);
          if (history.entries?.length !== 1) return no('tab_not_dedicated');
        } catch { return no('tab_not_dedicated'); }
      }
      let denied, used;
      try { denied = authorize(targetId); } catch { denied = 'tab_not_owned'; }
      if (denied) return no(denied);
      try { used = useRequestId(request.request_id); } catch { used = 'journal_unavailable'; }
      if (used) return no(used);
      let objectId, sid;
      const list = listShape(request.shape);
      const frames = d.frames ?? [], chain = [d.origin, ...frames.map(f => f.origin)];
      try {
        const tabSid = await sessionFor(targetId);
        const { frameTree } = await send('Page.getFrameTree', {}, tabSid, 5000);
        if (originOf(frameTree.frame.url) !== d.origin) return no('origin_mismatch');
        const at = await enterFrames({ send, sessionFor }, targetId, { sid: tabSid, frameId: frameTree.frame.id }, frames.map(f => f.selector));
        if (at.code) return no(at.code);
        sid = at.sid;
        const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: at.frameId, worldName: 'browserctrl-vault' }, sid, 5000);
        const found = await send('Runtime.evaluate', { expression: CAPTURE_FIND(d.element.selector, d.element.name, list), contextId: executionContextId, returnByValue: false }, sid, 5000);
        if (found.result?.subtype !== (list ? 'array' : 'node')) return no(['element_ambiguous', 'element_not_found'].includes(found.result?.value) ? found.result.value : 'element_not_found');
        objectId = found.result.objectId;
        if (recording()) return no('capture_or_action_active');
        if (now() >= request.deadline) return no('deadline_passed');
        const read = await send('Runtime.callFunctionOn', { functionDeclaration: list ? CAPTURE_READ_LIST : CAPTURE_READ, objectId, arguments: [{ value: { chain, depth: at.depth } }], returnByValue: true }, sid, 5000);
        const v = read.exceptionDetails ? null : read.result?.value;
        if (!v?.ok) return no(['element_not_found', 'element_not_visible', 'origin_mismatch', ...(list ? ['value_shape_mismatch'] : [])].includes(v?.code) ? v.code : 'element_not_found');
        let value = list ? v.value : normalizeCaptured(v.value, request.shape);
        if (!value) return no('value_empty');
        if (!captureShapeOk(value, request.shape)) { value = null; return no('value_shape_mismatch'); }
        // A value another protected fill put on a page is never captured somewhere else.
        // A list is redacted code by code, in the page's spelling and without spaces.
        const secrets = list ? [...new Set([...value.split('\n'), ...v.raw, ...value.split('\n').map(c => c.replaceAll(' ', ''))])] : [value];
        if (secrets.some(s => containsSecret(s, [...taints.values()].flatMap(t => [...t.values])))) { value = null; return no('tab_tainted'); }
        // Durable taint before the value leaves the daemon: from here every reply redacts it.
        for (const secret of secrets) taint(targetId, { value: secret, field: 'password', destination: { browser: d.browser, origins: [...new Set(chain)] } }, owner, frameTree.frame.loaderId);
        return { status: 'completed', verification: 'captured', value };
      } catch {
        return no('capture_failed');
      } finally {
        if (objectId) send('Runtime.releaseObject', { objectId }, sid, 5000).catch(() => {});
      }
    },

    // `authorize(targetId)` holds the tab for this caller or returns a refusal code.
    // `limits`: the driver accepts `max_length`; an older pinned driver refuses unknown keys.
    async run(request, owner, authorize = () => null, { limits = false } = {}) {
      try { validateVaultFill(request, now()); } catch (e) { return fail(invalidCode(e)); }
      const d = request.destination;
      if (orphans.has(d.tab_id)) return fail('tab_tainted');
      if (recording()) return fail('capture_or_action_active');
      let targetInfos;
      try { ({ targetInfos } = await send('Target.getTargets', {}, undefined, 5000)); } catch { return fail('browser_unavailable'); }
      const resolved = resolveFillTab(targetInfos, d.tab_id);
      if (resolved.code) return fail(resolved.code);
      const targetId = resolved.targetId;
      if (orphans.has(targetId)) return fail('tab_tainted');
      // Lifting the taint resets the tab's whole history. The first fill therefore needs a
      // tab browserctrl opened, or one with no earlier history to lose.
      if (!taints.has(targetId) && !created.has(targetId)) {
        try {
          const history = await send('Page.getNavigationHistory', {}, await sessionFor(targetId), 5000);
          if (history.entries?.length !== 1) return fail('tab_not_dedicated');
        } catch { return fail('tab_not_dedicated'); }
      }
      let denied, used;
      try { denied = authorize(targetId); } catch { denied = 'tab_not_owned'; }
      if (denied) return fail(denied);
      try { used = useRequestId(request.request_id); } catch { used = 'journal_unavailable'; }
      if (used) return fail(used);
      let attempted = false, objectId, boxesId, sid, emulated = false;
      try {
        const tabSid = await sessionFor(targetId);
        const { frameTree } = await send('Page.getFrameTree', {}, tabSid, 5000);
        let top; try { top = new URL(frameTree.frame.url).origin; } catch { top = null; }
        if (!d.origins.includes(top)) return fail('origin_mismatch');
        const spec = elementSpec(d.element);
        const at = await enterFrames({ send, sessionFor }, targetId, { sid: tabSid, frameId: frameTree.frame.id }, spec.frames ?? []);
        if (at.code) return fail(at.code);
        // From here on `sid` is the session of the element's own process.
        sid = at.sid;
        const found = await resolve(at, spec);
        if (found.code) return fail(found.code);
        objectId = found.objectId;
        const place = { origins: d.origins, depth: at.depth };
        const args = { ...place, field: request.field };
        const checked = await call(sid, objectId, args);
        if (!checked.ok) return fail(checked.code || 'element_check_failed');
        return await withInput(targetId, tabSid, async () => {
          if (now() >= request.deadline) return fail('deadline_passed');
          // A frame in another process is told it has the focus separately from the tab.
          if (sid !== tabSid) { await send('Emulation.setFocusEmulationEnabled', { enabled: true }, sid, 3000); emulated = true; }
          // A one-time code may be split into one box per character.
          const characters = [...request.value];
          if (request.field === 'totp' && characters.length > 1) {
            const group = await send('Runtime.callFunctionOn', { functionDeclaration: FIND_BOXES, objectId, arguments: [{ value: { length: characters.length, types: FIELD_KINDS.totp } }], returnByValue: false }, sid, 5000);
            if (group.exceptionDetails) return fail('element_check_failed');
            if (group.result?.value === 'mismatch') return fail('fill_boxes_mismatch');
            if (group.result?.subtype === 'array') {
              boxesId = group.result.objectId;
              const check = a => send('Runtime.callFunctionOn', { functionDeclaration: CHECK_BOXES, objectId: boxesId, arguments: [{ value: { ...a, ...place, types: FIELD_KINDS.totp } }], returnByValue: true }, sid, 5000)
                .then(r => r.exceptionDetails ? { code: 'element_check_failed' } : (r.result?.value || { code: 'element_check_failed' }));
              const first = await check({ index: 0 });
              if (!first.ok) return fail(first.code || 'element_check_failed');
              taint(targetId, request, owner, frameTree.frame.loaderId, { split: true });
              attempted = true;
              const code = await typeIntoBoxes(characters, { check, press: params => send('Input.dispatchKeyEvent', params, sid, 10000), expired: () => now() >= request.deadline });
              return code ? fail(code, true) : { status: 'completed', verification: 'filled', input_attempted: true, action_may_have_run: false };
            }
          }
          const focused = await call(sid, objectId, { ...args, focus: true });
          if (!focused.ok) return fail(focused.code || 'element_check_failed');
          taint(targetId, request, owner, frameTree.frame.loaderId);
          attempted = true;
          await send('Input.insertText', { text: request.value }, sid, 10000);
          let after = await call(sid, objectId, { ...args, verify: true });
          if (after.ok && after.length > request.value.length) {
            const selected = await call(sid, objectId, { ...args, focus: true });
            if (!selected.ok) return fail(selected.code || 'focus_failed', true);
            for (const character of request.value) {
              if (now() >= request.deadline) return fail('deadline_passed', true);
              const current = await call(sid, objectId, { ...args, verify: true });
              if (!current.ok) return fail(current.code || 'fill_focus_lost', true);
              await send('Input.dispatchKeyEvent', { type: 'char', text: character }, sid, 10000);
            }
            after = await call(sid, objectId, { ...args, verify: true });
          }
          if (after.code) return fail(after.code, true);
          if (!after.ok) return fail('fill_focus_lost', true);
          if (!after.length) return fail('fill_value_empty', true);
          if (after.length < request.value.length) {
            // The page's own limit on the field, so a caller can choose a value that fits.
            const limited = limits && after.maxLength > 0 && after.maxLength < request.value.length;
            return { ...fail('fill_value_shortened', true), ...(limited && { max_length: after.maxLength }) };
          }
          if (after.length > request.value.length) return fail('fill_value_expanded', true);
          return { status: 'completed', verification: 'filled', input_attempted: true, action_may_have_run: false };
        });
      } catch {
        return fail(attempted ? 'fill_outcome_uncertain' : 'fill_failed', attempted);
      } finally {
        if (emulated) send('Emulation.setFocusEmulationEnabled', { enabled: false }, sid, 3000).catch(() => {});
        for (const id of [objectId, boxesId]) if (id) send('Runtime.releaseObject', { objectId: id }, sid, 5000).catch(() => {});
      }
    },
  };
}

// ------------------------------------------------------------------- driver --

// Install folders whose daemon a driver may hand a value to: its own, plus absolute folders in
// BROWSERCTRL_VAULT_TRUSTED_ROOTS (separated by ':'). A pinned driver copy (agent-vault vendors
// one per executor) names the browser's real install there, through its owner-approved policy.
export function trustedRoots(env = process.env, root = ROOT) {
  const extra = String(env.BROWSERCTRL_VAULT_TRUSTED_ROOTS || '').split(':').map(s => s.trim()).filter(Boolean);
  return [root, ...extra.filter(r => path.isAbsolute(r))];
}

// The listener on the daemon socket, found by the OS, must run a trusted install's daemon-run.mjs.
export async function daemonTrusted(sock, port, { root = ROOT, roots = trustedRoots(process.env, root), exec = run } = {}) {
  if (process.platform === 'win32') return false;
  const allowed = new Set();
  for (const r of roots) { try { allowed.add(fs.realpathSync(path.join(r, 'lib', 'daemon-run.mjs'))); } catch {} }
  if (!allowed.size) return false;
  let pids;
  try {
    const { stdout } = await exec(fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof', ['-t', '--', sock], { timeout: 5000 });
    pids = [...new Set(stdout.split('\n').map(s => s.trim()).filter(Boolean))].map(Number).filter(pid => pid !== process.pid);
  } catch { return false; }
  if (!pids.length || pids.some(pid => !Number.isInteger(pid) || pid <= 1)) return false;
  for (const pid of pids) {
    try {
      if (fs.existsSync(`/proc/${pid}/cmdline`)) {
        const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
        if (argv.length !== 3 || !allowed.has(fs.realpathSync(argv[1])) || argv[2] !== String(port)) return false;
      } else {
        const { stdout } = await exec('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { timeout: 5000 });
        const cmd = stdout.trim();
        if (![...allowed].some(script => cmd.endsWith(` ${script} ${port}`))) return false;
      }
    } catch { return false; }
  }
  return true;
}

// Test fixtures only: with an isolated BROWSERCTRL_HOME (never the default folders), the
// driver may be pointed at a test browser's daemon instead of the browser's fixed port.
export function testPort(env = process.env) {
  const p = Number(env.BROWSERCTRL_VAULT_TEST_PORT);
  return setting('HOME', env) && Number.isInteger(p) && p > 1024 && p < 65536 ? p : undefined;
}

// `port` and `trusted` are for tests; the installed driver derives the port from the browser.
export async function submitVaultFill(request, { trusted = daemonTrusted, port } = {}) {
  try { validateVaultFill(request); } catch (e) { return fail(invalidCode(e)); }
  port ??= testPort() ?? BROWSERS[request.destination.browser].port;
  const sock = SOCK(port);
  // No ensureDaemon(): a missing or old daemon is never started or replaced from here.
  return new Promise(resolve => {
    const socket = connectDaemon(port);
    let buf = '', sent = false, finished = false;
    const done = result => { if (finished) return; finished = true; socket.destroy(); resolve(result); };
    socket.setTimeout(Math.max(5000, Math.min(45000, (request.deadline - Date.now() / 1000) * 1000 + 5000)), () => done(fail('adapter_timeout', sent)));
    socket.on('connect', async () => {
      let ok = false;
      try { ok = await trusted(sock, port); } catch {}
      if (finished) return;
      if (!ok) return done(fail('daemon_untrusted'));
      sent = true;
      socket.write(JSON.stringify({ reqId: 1, op: 'vault-fill', owner: agentId(), label: 'vault-fill', limits: true, request }) + '\n');
    });
    socket.on('data', chunk => {
      buf += chunk;
      if (buf.length > 8192) return done(fail('adapter_response_invalid', sent));
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const row = JSON.parse(buf.slice(0, nl)), v = row.result;
        // The daemon answers with an error only before a fill starts (an old daemon, a busy or blocked one).
        if (row.error !== undefined && v === undefined) return done(fail('daemon_refused'));
        const keys = object(v) ? Object.keys(v) : [];
        if (!object(v) || !keys.every(k => ['status', 'verification', 'input_attempted', 'action_may_have_run', 'code', 'max_length'].includes(k)) ||
            (v.max_length !== undefined && (v.code !== 'fill_value_shortened' || !Number.isInteger(v.max_length) || v.max_length < 1)) ||
            !['completed', 'failed', 'indeterminate'].includes(v.status) || !['filled', 'not_verified'].includes(v.verification) ||
            typeof v.input_attempted !== 'boolean' || v.action_may_have_run !== false || (v.code !== undefined && !/^[a-z_]{1,64}$/.test(v.code))) return done(fail('adapter_unavailable', sent));
        done(v);
      } catch { done(fail('adapter_response_invalid', sent)); }
    });
    socket.on('error', () => done(fail('adapter_unavailable', sent)));
    socket.on('end', () => done(fail('adapter_disconnected', sent)));
  });
}
