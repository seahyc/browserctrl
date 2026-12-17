import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickFrameTarget } from '../lib/frame.mjs';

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