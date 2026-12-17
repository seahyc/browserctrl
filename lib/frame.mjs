// Cross-origin iframes are separate CDP targets (OOPIFs), so a snapshot of the
// top page cannot see or click their fields. `frame` selects one of those
// targets by URL substring, or exactly by target id.
export function pickFrameTarget(targetInfos, spec) {
  const value = String(spec || '').trim();
  if (!value) throw new Error('Give an iframe URL substring, or an exact target id.');
  const frames = (Array.isArray(targetInfos) ? targetInfos : []).filter(t => t && t.type === 'iframe');
  const exact = /^[A-Fa-f0-9]{32}$/.test(value);
  const matches = frames.filter(t => exact ? t.targetId === value : String(t.url || '').includes(value));
  if (!matches.length) {
    const seen = frames.slice(0, 8).map(t => `${t.targetId} ${shortUrl(t.url)}`);
    throw new Error(`No iframe target matches ${JSON.stringify(value)}.${seen.length ? ` Iframes: ${seen.join('; ')}` : ' This tab has no iframe targets.'}`);
  }
  if (matches.length > 1 && !exact) {
    const seen = matches.slice(0, 8).map(t => `${t.targetId} ${shortUrl(t.url)}`);
    throw new Error(`${matches.length} iframe targets match ${JSON.stringify(value)}; pick one with the exact target id: ${seen.join('; ')}`);
  }
  return { target: matches[0], matches };
}

function shortUrl(url) {
  const s = String(url || '');
  return s.length > 90 ? `${s.slice(0, 87)}...` : s || '(no URL)';
}