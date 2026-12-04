// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { continueAfterExactToolBoundary } from '../src/engine/tool-recovery.js';

function fakeEngine() {
  return { reliability: {
    toolRequestFingerprints: () => ['fp-a', 'fp-b'],
    behavioralCheckpoint: () => ({ category: 'tool_no_progress' }),
  } };
}

test('a failed recovery journal append rolls the exact-request blocks back', async () => {
  const active = { turnId: 'turn-1', observableStateRevision: 7, blockedToolRequests: new Map() };
  await assert.rejects(continueAfterExactToolBoundary(fakeEngine(), active, [], { count: 1 },
    async () => { throw new Error('journal down'); }));
  assert.equal(active.blockedToolRequests.size, 0);
});

test('rollback removes only the blocks this revision created', async () => {
  const active = {
    turnId: 'turn-1', observableStateRevision: 7,
    blockedToolRequests: new Map([['fp-older', 3]]),
  };
  await assert.rejects(continueAfterExactToolBoundary(fakeEngine(), active, [], { count: 1 },
    async () => { throw new Error('journal down'); }));
  assert.equal(active.blockedToolRequests.get('fp-older'), 3);
  assert.equal(active.blockedToolRequests.has('fp-a'), false);
});
