// Protected fields inside frames, cross-origin ones included. A target is a path: zero to three
// frame steps, then the element, joined by ` >>> `:
//
//   iframe#login >>> input[name=code]
//   3B3676373CDD1D5BB347B8C5BAEF7B6A >>> #code      (a frame id, from `browserctrl frame <tab> --fields`)
//
// A cross-origin frame may live in the tab's own process (same site: login.example.com inside
// www.example.com) or in another one, where it is a CDP target of its own. `enterFrames` hides
// the difference: it returns the session and frame to work in. To name a frame another way, add
// one entry to STEPS.
//
// Nothing here receives a value.
import { listFrames, FRAME_ID } from './frame.mjs';

export const MAX_FRAMES = 3;
export const FRAME_CODES = ['frame_not_found', 'frame_ambiguous', 'frame_not_visible'];
const WORLD = 'browserctrl-vault';

// {frames: [step, ...], inner} or null when the path is malformed.
export function splitPath(element) {
  const parts = element.split(/\s+>>>\s+/).map(s => s.trim());
  const inner = parts.pop();
  // An empty step leaves its separator on the next one.
  if ([...parts, inner].some(p => !p || p.startsWith('>>>') || p.endsWith('>>>')) || parts.length > MAX_FRAMES) return null;
  // Only a whole-tab lookup finds a frame by id, so an id can only be the first step.
  if (parts.some((p, i) => i && FRAME_ID.test(p))) return null;
  return { frames: parts, inner };
}

// ------------------------------------------------------------ page functions --
// `placeOf(el, a)`: null when `el` is where the request says, else a fixed code. It runs in the
// isolated vault world of the element's frame, in the same page turn as whatever follows it.
// `a.depth` is how many frames down that document is (absent or 0: the tab's own page). Every
// document from the element's up to the tab's page must be at an approved origin: `a.origins`
// is the approved set; `a.chain` (capture) is the exact origins, outermost first.
// location.ancestorOrigins comes from the browser and a page cannot replace it.
export const PLACE_OF = `(el, a) => {
  const view = el.ownerDocument && el.ownerDocument.defaultView, above = location.ancestorOrigins;
  if (!el.isConnected || !view) return 'element_not_found';
  if (a.depth ? window === window.top || !above || above.length !== a.depth : window !== window.top) return 'element_not_found';
  for (let w = view; w !== window; w = w.parent) { if (!w.frameElement || w.parent === w) return 'element_not_found'; }
  // A sandboxed document keeps its URL's origin in location but has none of its own.
  if (a.depth && window.origin !== location.origin) return 'origin_mismatch';
  const here = [...(a.depth ? above : [])].reverse().concat(location.origin);
  if (a.chain ? here.join(' ') !== a.chain.join(' ') : !here.every(o => a.origins.includes(o))) return 'origin_mismatch';
  return (a.origins || a.chain).includes(view.location.origin) ? null : 'origin_mismatch';
}`;
// Whether typed input reaches this world's document: in a frame, activeElement alone does not say
// that the frame is the one holding the focus.
export const TYPES_HERE = `a => !a.depth || document.hasFocus()`;

const SHOWN = `el => {
  const r = el.getBoundingClientRect(), s = getComputedStyle(el);
  return el.isConnected && el.getClientRects().length > 0 && r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' &&
    (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
}`;
const FIND_FRAME = selector => `(() => { try {
  const n = document.querySelectorAll(${JSON.stringify(selector)});
  if (n.length > 1) return 'frame_ambiguous';
  if (!n.length || !['iframe', 'frame'].includes(n[0].localName)) return 'frame_not_found';
  return (${SHOWN})(n[0]) ? n[0] : 'frame_not_visible';
} catch { return 'frame_not_found'; } })()`;

// ------------------------------------------------------------------ stepping --

const refuse = code => { throw Object.assign(Error(code), { frameCode: code }); };

// How a path names a frame: `is(step)` and `enter(at, step, io)`, which resolves to the next place
// {sid, frameId, depth} or throws a FRAME_CODES code. The first match wins.
const STEPS = [
  {
    is: step => FRAME_ID.test(step),
    async enter(at, step, io) {
      const rows = await io.list();
      const row = rows.find(r => r.frameId === step.toUpperCase());
      if (!row?.depth) refuse('frame_not_found');
      // Every enclosing <iframe> must be on show, as when a path walks them one by one.
      for (let r = row; r.depth; r = rows.find(p => p.frameId === r.parentFrameId)) {
        const parent = rows.find(p => p.frameId === r.parentFrameId) || refuse('frame_not_found');
        const sid = await io.session(parent);
        const { executionContextId } = await io.world(sid, parent.frameId);
        const { backendNodeId } = await io.send('DOM.getFrameOwner', { frameId: r.frameId }, sid, 5000);
        const { object } = await io.send('DOM.resolveNode', { backendNodeId, executionContextId }, sid, 5000);
        const shown = await io.send('Runtime.callFunctionOn', { functionDeclaration: `function () { return (${SHOWN})(this); }`, objectId: object.objectId, returnByValue: true }, sid, 5000);
        io.release(sid, object.objectId);
        if (shown.result?.value !== true) refuse('frame_not_visible');
      }
      return { sid: await io.session(row), frameId: row.frameId, depth: row.depth };
    },
  },
  {
    is: () => true, // a CSS selector that matches exactly one <iframe> in the current document
    async enter(at, step, io) {
      const { executionContextId } = await io.world(at.sid, at.frameId);
      const r = await io.send('Runtime.evaluate', { expression: FIND_FRAME(step), contextId: executionContextId, returnByValue: false }, at.sid, 5000);
      if (r.result?.subtype !== 'node') refuse(FRAME_CODES.includes(r.result?.value) ? r.result.value : 'frame_not_found');
      const { node } = await io.send('DOM.describeNode', { objectId: r.result.objectId }, at.sid, 5000);
      io.release(at.sid, r.result.objectId);
      if (!node.frameId) refuse('frame_not_found');
      let sid = at.sid;
      // The parent's session answers for a frame in its own process. Any other frame is a target
      // whose id is the frame's: attach to exactly that one, never to one found by its address.
      try { await io.world(sid, node.frameId); } catch {
        const { targetInfo } = await io.send('Target.getTargetInfo', { targetId: node.frameId }, undefined, 5000);
        if (targetInfo?.type !== 'iframe' || targetInfo.targetId !== node.frameId) refuse('frame_not_found');
        sid = await io.attach(node.frameId);
      }
      return { sid, frameId: node.frameId, depth: at.depth + 1 };
    },
  },
];

// Walk `frames` down from the tab's page. Resolves to {sid, frameId, depth} or {code}.
export async function enterFrames({ send, sessionFor }, targetId, top, frames) {
  const attach = id => sessionFor(id, { light: true });
  const io = {
    send, attach,
    session: row => row.targetId === targetId ? top.sid : attach(row.targetId),
    world: (sid, frameId) => send('Page.createIsolatedWorld', { frameId, worldName: WORLD }, sid, 5000),
    release: (sid, objectId) => { send('Runtime.releaseObject', { objectId }, sid, 5000).catch(() => {}); },
    list: () => listFrames(targetId, {
      targets: async () => (await send('Target.getTargets', {}, undefined, 5000)).targetInfos,
      tree: async id => (await send('Page.getFrameTree', {}, id === targetId ? top.sid : await attach(id), 5000)).frameTree,
    }),
  };
  let at = { ...top, depth: 0 };
  try {
    for (const step of frames) at = await STEPS.find(s => s.is(step)).enter(at, step, io);
    return at;
  } catch (e) {
    // A frame that navigates or goes away while it is being looked up.
    return { code: e.frameCode || 'frame_not_found' };
  }
}
