// A snapshot of the top page cannot see or click the fields of a cross-origin iframe. One from
// another site is a CDP target of its own (an OOPIF); one from the same site (login.example.com
// inside www.example.com) shares the tab's process and appears only in its frame tree. `frame`
// selects either by URL substring, or exactly by frame id (an OOPIF's target id is its frame id).
export const FRAME_ID = /^[A-Fa-f0-9]{32}$/;

// Every frame of a tab, outermost first:
//   {frameId, parentFrameId, targetId, url, origin, depth, crossOrigin}
// `targetId` is the target whose session holds the frame (the tab, or an OOPIF) and `crossOrigin`
// says whether its parent's scripts are locked out of it. `targets()` lists the browser's targets
// and `tree(targetId)` returns one target's frame tree.
export async function listFrames(tabId, { targets, tree }) {
  const iframes = (await targets()).filter(t => t?.type === 'iframe');
  const rows = [], entered = new Set([tabId]);
  const visit = async (node, targetId, parent) => {
    const f = node.frame, origin = f.securityOrigin || '';
    const row = { frameId: f.id, parentFrameId: parent?.frameId ?? null, targetId, url: f.url || '', origin,
      depth: parent ? parent.depth + 1 : 0, crossOrigin: Boolean(parent) && (targetId !== parent.targetId || origin !== parent.origin) };
    rows.push(row);
    for (const child of node.childFrames || []) await visit(child, targetId, row);
    for (const t of iframes) {
      if (entered.has(t.targetId) || (t.parentFrameId || t.parentId) !== f.id) continue;
      entered.add(t.targetId);
      // A frame can go away between the two calls.
      const sub = await tree(t.targetId).catch(() => null);
      if (sub) await visit(sub, t.targetId, row);
    }
  };
  await visit(await tree(tabId), tabId, null);
  return rows;
}

// The frames `frame` offers by address: those `read` cannot see into.
export const crossOriginFrames = rows => rows.filter(r => r.crossOrigin);

// The one row a spec names: an exact frame id (any frame), else a URL substring of a cross-origin one.
export function pickFrame(rows, spec) {
  const value = String(spec || '').trim();
  const pool = FRAME_ID.test(value) ? rows.filter(r => r.depth) : crossOriginFrames(rows);
  const { target } = pickFrameTarget(pool.map(r => ({ type: 'iframe', targetId: r.frameId, url: r.url })), FRAME_ID.test(value) ? value.toUpperCase() : value);
  return rows.find(r => r.frameId === target.targetId);
}

export function pickFrameTarget(targetInfos, spec) {
  const value = String(spec || '').trim();
  if (!value) throw new Error('Give an iframe URL substring, or an exact target id.');
  const frames = (Array.isArray(targetInfos) ? targetInfos : []).filter(t => t && t.type === 'iframe');
  const exact = FRAME_ID.test(value);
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
