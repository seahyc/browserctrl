// The visible controls of one frame, each with a CSS selector that matches it alone. Says whether
// a field holds something, never what.
() => {
  const only = s => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
  const css = el => {
    const tag = el.localName;
    if (el.id && only(`#${CSS.escape(el.id)}`)) return `#${CSS.escape(el.id)}`;
    for (const at of ['name', 'data-testid', 'autocomplete', 'aria-label', 'placeholder']) {
      const v = el.getAttribute(at), s = v && v.length <= 80 && `${tag}[${at}=${JSON.stringify(v)}]`;
      if (s && only(s)) return s;
    }
    // By position, from the nearest ancestor with an id of its own.
    const steps = [];
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      if (e !== el && e.id && only(`#${CSS.escape(e.id)}`)) { steps.unshift(`#${CSS.escape(e.id)}`); break; }
      const same = e.parentElement ? [...e.parentElement.children].filter(c => c.localName === e.localName) : [e];
      steps.unshift(same.length > 1 ? `${e.localName}:nth-of-type(${same.indexOf(e) + 1})` : e.localName);
    }
    const s = steps.join(' > ');
    return only(s) ? s : null;
  };
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const name = el => clean(el.getAttribute('aria-label') || (el.labels && [...el.labels].map(l => l.textContent).join(' ')) || el.getAttribute('title') || el.getAttribute('placeholder') ||
    (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) ? (/^(submit|button|reset)$/.test(el.type) ? el.value : '') : el.innerText));
  const out = [];
  for (const el of document.querySelectorAll('input,textarea,select,button,[role=button],a[href]')) {
    const r = el.getBoundingClientRect();
    if (el.type === 'hidden' || !r.width || !r.height || (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true }))) continue;
    const selector = css(el);
    if (!selector) continue;
    const field = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
    out.push({ kind: field ? el.type : el.localName === 'a' ? 'link' : 'button', name: name(el), selector,
      ...(field && el.maxLength > 0 ? { maxLength: el.maxLength } : {}), ...(el.disabled || el.readOnly ? { disabled: true } : {}),
      ...(field && !/^(submit|button|reset|checkbox|radio)$/.test(el.type) && el.value ? { filled: true } : {}) });
    if (out.length >= 100) break;
  }
  return out;
}
