import test from 'node:test';
import assert from 'node:assert/strict';
import { tabs, resolveTab } from '../lib/ops.mjs';
import * as anonymousContexts from '../lib/anonymous.mjs';

test('listing and resolving never dispose a stale anonymous context', async () => {
  const port = 65432;
  const staleOriginalTarget = 'anonymous-original-target';
  const replacementTarget = 'anonymous-replacement-target';
  const ordinaryTarget = 'ordinary-target';
  const calls = [];
  const conn = {
    port,
    async browser(method, params) {
      calls.push({ method, params });
      assert.equal(method, 'Target.getTargets');
      return {
        targetInfos: [
          {
            targetId: replacementTarget,
            browserContextId: 'anonymous-context',
            type: 'page',
            title: 'Replacement tab',
            url: 'https://example.test/replacement',
            attached: false,
          },
          {
            targetId: ordinaryTarget,
            type: 'page',
            title: 'Ordinary tab',
            url: 'https://example.test/ordinary',
            attached: false,
          },
        ],
      };
    },
  };

  anonymousContexts.record(port, staleOriginalTarget, 'anonymous-context');
  try {
    const listed = await tabs(conn);
    assert.deepEqual(listed.map(tab => tab.targetId), [replacementTarget, ordinaryTarget]);
    assert.equal(listed[0].anonymous, false);

    const resolved = await resolveTab(conn, ordinaryTarget);
    assert.equal(resolved.targetId, ordinaryTarget);
    assert.deepEqual(calls.map(call => call.method), ['Target.getTargets', 'Target.getTargets']);
    assert.equal(anonymousContexts.get(port, staleOriginalTarget)?.browserContextId, 'anonymous-context');
  } finally {
    anonymousContexts.release(port, staleOriginalTarget);
  }
});

test('listing leaves a tab that does not answer the focus probe untouched', async () => {
  // A suspended tab times out the probe. Diagnosing it (thaw, a second evaluate) would claim it
  // for the caller: `tabs` under a vault plan's tab owner then made that owner's capture or
  // passkey call at the same site fail as ambiguous.
  const sent = [];
  const conn = {
    port: 65433,
    async browser() {
      return { targetInfos: [
        { targetId: 'awake', type: 'page', title: 'Awake', url: 'https://example.test/a', attached: true },
        { targetId: 'asleep', type: 'page', title: 'Asleep', url: 'https://example.test/b', attached: false },
      ] };
    },
    async status() { return { rendering: [] }; },
    async send(targetId, method, params, timeoutMs, options) {
      sent.push({ targetId, method, light: options?.light === true });
      if (targetId === 'asleep') throw new Error('Runtime.evaluate timed out after 1500ms');
      return { result: { value: JSON.stringify({ f: true, v: 'visible' }) } };
    },
    async events() { throw new Error('a probe must not read events'); },
  };
  const listed = await tabs(conn, { focus: true });
  assert.equal(listed.find(t => t.targetId === 'awake').focused, true);
  assert.equal(listed.find(t => t.targetId === 'asleep').suspended, true);
  assert.deepEqual(sent.filter(c => c.targetId === 'asleep'), [{ targetId: 'asleep', method: 'Runtime.evaluate', light: true }]);
  assert.ok(sent.every(c => c.light));
});
