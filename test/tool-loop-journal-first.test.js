// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolLoop } from '../src/tools/loop.js';

function makeLoop(order) {
  const loop = new ToolLoop({
    engine: { sessionId: 's1', transcript: [], authority: { snapshot: () => ({}) }, config: {},
      tools: { definition: () => null } },
    state: { state: 'validating_tool_requests', transition() {} },
    lifecycles: { start: () => ({ id: 'lc-1' }), finish() {} },
    tools: {
      seal: async (call) => ({ id: call.id, toolName: call.name, args: call.args, definitionVersion: 1 }),
      definition: () => null,
    },
    governor: { review: async () => ({ outcome: 'deny_with_guidance', id: 'd1', reasonCode: 'operator_denied' }) },
    events: { dispatch: async (event) => order.push(['dispatch', event.name]) },
    eventFactory: { create: (name) => ({ name }) },
    output: async () => {},
    persist: async (type) => order.push(['persist', type]),
    publish: async () => {},
    toolContext: () => ({}),
  });
  // Why: the cache is a public field, so the test observes its write ordering
  // without reaching into private methods.
  loop.results.record = () => order.push(['cache', 'record']);
  return loop;
}

const ACTIVE = () => ({
  turnId: 'turn-1', stepId: 'step-1', controller: { signal: new AbortController().signal },
  toolCalls: 0, authority: null, observableStateRevision: 0,
});
const CALL = { id: 'call-1', name: 'fs_read', args: {}, providerCallId: 'pc-1' };

test('a denied tool request is journaled before its terminal reaches observers', async () => {
  const order = [];
  await makeLoop(order).process([CALL], ACTIVE());
  const sequence = order.filter(([channel, name]) => channel === 'persist' && name === 'lifecycle_event'
    || channel === 'dispatch' && name === 'permission.terminal');
  assert.deepEqual(sequence, [
    ['persist', 'lifecycle_event'], ['persist', 'lifecycle_event'], ['dispatch', 'permission.terminal'],
  ]);
});

test('the tool result cache never records ahead of the journal', async () => {
  const order = [];
  await makeLoop(order).process([CALL], ACTIVE());
  const resultPersist = order.findIndex(([channel, name]) => channel === 'persist' && name === 'tool_result');
  const cacheRecord = order.findIndex(([channel]) => channel === 'cache');
  assert.ok(resultPersist >= 0, 'tool_result must be persisted on the deny path');
  assert.ok(cacheRecord > resultPersist, 'the result cache must be written after the journal');
});

test('a tool_result persist failure leaves no cache entry the journal lacks', async () => {
  const loop = makeLoop([]);
  loop.persist = async (type) => {
    if (type === 'tool_result') throw new Error('journal down');
  };
  await assert.rejects(loop.process([CALL], ACTIVE()));
  assert.equal(loop.results.lookup(CALL), null);
});
