import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listFrames, crossOriginFrames, pickFrame, pickFrameTarget } from '../lib/frame.mjs';

const A = 'A'.repeat(32), B = 'B'.repeat(32), C = 'C'.repeat(32);
const targets = [
  { type: 'page', targetId: A, url: 'https://checkout.stripe.com/c/pay' },
  { type: 'iframe', targetId: B, url: 'https://js.stripe.com/v3/elements-inner-habanero.html' },
  { type: 'iframe', targetId: C, url: 'https://js.stripe.com/v3/hcaptcha.html' },
];

test('picks an iframe by URL substring', () => {
  assert.equal(pickFrameTarget(targets, 'elements-inner-habanero').target.targetId, B);
});

test('picks an iframe by exact target id', () => {
  assert.equal(pickFrameTarget(targets, C).target.targetId, C);
});

test('refuses an ambiguous substring instead of guessing', () => {
  assert.throws(() => pickFrameTarget(targets, 'js.stripe.com'), /2 iframe targets match.*pick one with the exact target id/);
});

test('a page is not an iframe', () => {
  assert.throws(() => pickFrameTarget(targets, 'checkout.stripe.com'), /No iframe target matches/);
});

test('no match names the iframes that do exist', () => {
  assert.throws(() => pickFrameTarget(targets, 'example.com'), /Iframes: .*elements-inner-habanero/);
});

test('an empty selector is refused', () => {
  assert.throws(() => pickFrameTarget(targets, '  '), /Give an iframe URL substring/);
});

// A tab whose own process holds a same-origin and a same-site frame; another site's frame sits
// inside the latter, in a process of its own.
const [TAB, OWN, SITE, OTHER] = ['1', '2', '3', '4'].map(c => c.repeat(32));
const node = (id, url, childFrames = []) => ({ frame: { id, url, securityOrigin: new URL(url).origin }, childFrames });
const trees = {
  [TAB]: node(TAB, 'https://www.example.com/', [node(OWN, 'https://www.example.com/login'), node(SITE, 'https://login.example.com/')]),
  [OTHER]: node(OTHER, 'https://id.other.example/login'),
};
const list = () => listFrames(TAB, {
  targets: async () => [{ type: 'page', targetId: TAB }, { type: 'iframe', targetId: OTHER, parentId: TAB, parentFrameId: SITE }, { type: 'iframe', targetId: A, parentFrameId: B }],
  tree: async id => trees[id],
});

test('lists every frame of a tab, in its process or not, and no other tab\'s', async () => {
  const rows = await list();
  assert.deepEqual(rows.map(r => [r.frameId, r.parentFrameId, r.targetId, r.depth, r.crossOrigin]), [
    [TAB, null, TAB, 0, false], [OWN, TAB, TAB, 1, false], [SITE, TAB, TAB, 1, true], [OTHER, SITE, OTHER, 2, true]]);
  assert.deepEqual(crossOriginFrames(rows).map(r => r.frameId), [SITE, OTHER]);
});

test('an address names a cross-origin frame; an id names any frame but the tab itself', async () => {
  const rows = await list();
  assert.equal(pickFrame(rows, 'other.example').frameId, OTHER);
  assert.throws(() => pickFrame(rows, 'www.example.com/login'), /No iframe target matches/);
  assert.equal(pickFrame(rows, OWN).frameId, OWN);
  assert.throws(() => pickFrame(rows, TAB), /No iframe target matches/);
});
