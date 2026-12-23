// Split one-time-code inputs: a code typed into one box per character (any site, any length).
// The group is declared once from the approved element, then typed box by box on the same
// protected fill path as a single input. Page functions here never receive the value.
//
// To support another box style add one rule to CELL_RULES: a page function `el => boolean`
// that says "this input holds one character of a code".
export const CELL_RULES = [
  `el => el.maxLength === 1`,
  `el => el.getAttribute('size') === '1'`,
  // Drawn as a box (autoAdvance widgets that trim in script instead of declaring a length).
  `el => { const r = el.getBoundingClientRect(); return r.width <= 96 && r.width <= r.height * 1.6; }`,
];

// `this` is the approved element; `a` is {length, types}. Returns the array of boxes in document
// order, 'none' when the element is not one box of a split code, or 'mismatch' when it is but
// the group does not have exactly one box per character.
export const FIND_BOXES = `function (a) {
  const rules = [${CELL_RULES.join(',')}];
  const cell = el => {
    if (el.localName !== 'input' || !a.types.includes(el.type) || el.disabled || el.readOnly) return false;
    const s = el.ownerDocument.defaultView.getComputedStyle(el);
    if (!el.getClientRects().length || s.visibility === 'hidden' || s.opacity === '0') return false;
    return rules.some(rule => rule(el));
  };
  if (!cell(this)) return 'none';
  // The smallest enclosing element that holds enough boxes is the group.
  let node = this.parentNode || this.host;
  for (let depth = 0; node && depth < 8; depth++, node = node.parentNode || node.host) {
    if (!node.querySelectorAll) continue;
    const boxes = [...node.querySelectorAll('input')].filter(cell);
    if (boxes.length === a.length) return boxes;
    if (boxes.length > a.length) return 'mismatch';
  }
  // A lone input that declares one character can never take the code.
  return this.maxLength === 1 ? 'mismatch' : 'none';
}`;

// `this` is the box array. Every call re-checks the origin and the box it is about to use, and
// reports which box of the group holds focus (-1: focus has left the group).
export const CHECK_BOXES = `function (a) {
  const boxes = this;
  const deepActive = () => {
    let e = document.activeElement;
    for (let i = 0; e && !boxes.includes(e) && i < 32; i++) e = (e.shadowRoot && e.shadowRoot.activeElement) || (e.contentDocument && e.contentDocument.activeElement) || null;
    return e;
  };
  const origin = el => {
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    if (!el.isConnected || !view || window !== window.top) return 'element_not_found';
    for (let w = view; w !== window; w = w.parent) { if (!w.frameElement || w.parent === w) return 'element_not_found'; }
    return a.origins.includes(location.origin) && a.origins.includes(view.location.origin) ? null : 'origin_mismatch';
  };
  try {
    // Verification reads only lengths: a page may disable or hide its boxes once they are full.
    if (a.verify) {
      for (const el of boxes) { const code = origin(el); if (code) return { code }; }
      return { ok: true, lengths: boxes.map(el => el.value.length) };
    }
    const el = boxes[a.index], code = origin(el);
    if (code) return { code };
    if (!a.types.includes(el.type)) return { code: 'element_kind_mismatch' };
    if (el.disabled || el.matches(':disabled') || el.readOnly) return { code: 'element_not_editable' };
    const r = el.getBoundingClientRect(), s = el.ownerDocument.defaultView.getComputedStyle(el);
    if (!el.getClientRects().length || !r.width || !r.height || s.visibility === 'hidden' || s.display === 'none') return { code: 'element_not_visible' };
    if (a.focus) { el.focus(); el.select(); }
    return { ok: true, active: boxes.indexOf(deepActive()) };
  } catch (e) { return { code: 'element_check_failed' }; }
}`;

// A real key press, so widgets that act on keydown, input or keyup all see it.
export function keyPress(character) {
  const digit = /^[0-9]$/.test(character), letter = /^[a-z]$/i.test(character);
  const keyCode = digit || letter ? character.toUpperCase().charCodeAt(0) : 0;
  const key = { key: character, ...(digit ? { code: `Digit${character}` } : letter ? { code: `Key${character.toUpperCase()}` } : {}), windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  return [{ type: 'keyDown', ...key, text: character, unmodifiedText: character }, { type: 'keyUp', ...key }];
}

// Type `characters` into the boxes. `check(args)` runs CHECK_BOXES, `press(params)` sends one
// key event and `expired()` says the deadline passed. Resolves to null or a fixed failure code.
export async function typeIntoBoxes(characters, { check, press, expired, pause = ms => new Promise(r => setTimeout(r, ms)) }) {
  for (const [index, character] of characters.entries()) {
    let state = await check({ index, focus: index === 0 });
    // Give the page's own auto-advance a moment, so it cannot fire after our focus call.
    for (let i = 0; state.ok && state.active !== index && state.active >= 0 && i < 5; i++) { await pause(20); state = await check({ index }); }
    if (!state.ok) return state.code || 'element_check_failed';
    if (state.active < 0) return index ? 'fill_focus_lost' : 'focus_failed';
    state = await check({ index, focus: true });
    if (!state.ok) return state.code || 'element_check_failed';
    if (state.active !== index) return 'fill_focus_lost';
    if (expired()) return 'deadline_passed';
    const [down, up] = keyPress(character);
    await press(down);
    // Skipped when the page has already moved on (a full code that submits itself).
    if ((await check({ verify: true })).ok) await press(up);
  }
  const after = await check({ verify: true });
  if (!after.ok) return after.code || 'element_check_failed';
  if (after.lengths.some(n => !n)) return 'fill_value_shortened';
  if (after.lengths.some(n => n > 1)) return 'fill_value_expanded';
  return null;
}

// Redaction on the filled tab: one box's value is a single character, which whole-value
// matching cannot see. Masks such values wherever a read reports them.
const KEYS = new Set(['value', 'name', 'text', 'label']);
export function createBoxMask(characters) {
  const set = [...new Set(characters)].map(c => c.replace(/[\\^$.*+?()[\]{}|\-]/g, '\\$&')).join('');
  if (!set) return v => v;
  const alone = new RegExp(`^\\s*[${set}](?:\\s+[${set}])*\\s*$`);
  const inline = new RegExp(`(\\b(?:value|name|text|label)\\\\?"?\\s*[:=]\\s*\\\\?")[${set}](?=\\\\?")`, 'g');
  const walk = (v, key) => {
    if (typeof v === 'string') return KEYS.has(key) && alone.test(v) ? '[redacted]' : v.replace(inline, '$1[redacted]');
    if (Array.isArray(v)) return v.map((x, i) => walk(x, KEYS.has(v[i - 1]) ? 'value' : undefined));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return v => walk(v);
}
