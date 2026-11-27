// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { compactEngineConversation } from '../src/engine/context-controls.js';

function controlFixture() {
  const transcript = [];
  const resolvers = [];
  let resolveCalls = 0;
  const engine = {
    state: { state: 'idle' },
    telemetry: null,
    transcript,
    store: null,
    router: { resolve: () => 'route-primary' },
    modelRuntime: { resolve: async () => {
      resolveCalls += 1;
      await new Promise((yes) => resolvers.push(yes));
      return { runtime: true };
    } },
    reliability: {
      planContextBudget: () => ({ scaledTokens: 1000 }),
      compactTranscript: (records) => ({ fact: { kind: 'fact', omitted: records.length, projection: {} } }),
      refineContinuation: async (fact) => fact,
      attachTaskCheckpoint: (fact) => fact,
    },
  };
  return { engine, transcript,
    releaseNext: async () => {
      for (let spins = 0; spins < 100 && resolvers.length === 0; spins += 1) {
        await new Promise((yes) => setTimeout(yes, 2));
      }
      resolvers.shift()?.();
    },
    callCount: () => resolveCalls };
}

test('concurrent compactions are serialized, not interleaved', async () => {
  const { engine, releaseNext, callCount } = controlFixture();
  const first = compactEngineConversation(engine);
  const second = compactEngineConversation(engine);
  await new Promise((resolve) => setTimeout(resolve, 10));
  // Only the serialized leader may be inside the model runtime call.
  assert.equal(callCount(), 1);
  await releaseNext();
  const firstResult = await first;
  assert.equal(firstResult.omitted, 0);
  await releaseNext();
  const secondResult = await second;
  // The follower observes the transcript the leader already committed.
  assert.equal(secondResult.omitted, 1);
  assert.equal(engine.transcript.length, 2);
});

test('a turn that starts during compaction prevents the commit instead of being spliced into', async () => {
  const { engine, transcript, releaseNext } = controlFixture();
  const pending = compactEngineConversation(engine);
  await new Promise((resolve) => setTimeout(resolve, 10));
  engine.state.state = 'preparing_turn';
  await releaseNext();
  await assert.rejects(pending, { code: 'compaction_busy' });
  assert.equal(transcript.length, 0);
});
