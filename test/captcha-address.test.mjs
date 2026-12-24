// What a page's address says it is: a bot check, a step of signing in, or neither.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressKind } from '../lib/captcha.mjs';

test('a sign-in step under …/challenge/… is an account step', () => {
  for (const p of ['/v3/signin/challenge/pk', '/v3/signin/challenge/pk/presend', '/v3/signin/challenge/selection', '/signin/v2/challenge/pwd',
    '/signin/challenge/totp/2', '/account/challenge/password', '/login/challenge/webauthn', '/u/auth/mfa/challenge/sms']) assert.equal(addressKind(p), 'account-step', p);
});

test('a bot check is one, also under a sign-in address', () => {
  for (const p of ['/captcha', '/challenge', '/challenge/', '/challenge/pk', '/verify/captcha', '/verify/traffic/error', '/verify/human', '/bot-check', '/security-check/',
    '/v3/signin/challenge/recaptcha', '/account/challenge/recaptcha', '/login/challenge', '/login/challenge/puzzle', '/login/challenge/xyz',
    '/login/captcha/challenge/otp', '/cdn-cgi/challenge/x']) assert.equal(addressKind(p), 'bot-check', p);
});

test('other addresses say nothing', () => {
  for (const p of ['/', '/signin', '/challenges/42', '/blog/captcha-history', '', undefined]) assert.equal(addressKind(p), null, String(p));
});
