// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { awaitEngineAttention } from '../src/engine/attention.js';
import { createActiveTurn } from '../src/engine/active.js';

function attentionFixture() {
  const persisted = [];
  const engine = {
    sessionId: 'session_attention', surface: 'headless', output: async () => undefined,
    config: { executionManifest: null }, steering: [], transcript: [],
    state: { transition: () => undefined },
    reliability: { exhaustionDetail: () => ({ depth: 3 }), exhaustionText: () => 'attention required' },
  };
  const active = createActiveTurn('turn_attention', 'request_attention', {}, null);
  const operations = {
    persist: async (type, payload) => persisted.push([type, payload]),
    consumeSteering: async () => [],
  };
  return { engine, active, operations, persisted };
}

test('a non-array steering consumption fails as a contract error, not a TypeError', async () => {
  const { engine, active, operations } = attentionFixture();
  operations.consumeSteering = async () => undefined;
  engine.steering.push({ id: 'steer-1', content: 'go left' });
  await assert.rejects(awaitEngineAttention(engine, active, { category: 'tool_no_progress' }, operations),
    { code: 'attention_resume_invalid' });
});

test('an aborted attention park never reaches steering consumption', async () => {
  const { engine, active, operations } = attentionFixture();
  let consumeCalls = 0;
  operations.consumeSteering = async () => { consumeCalls += 1; return ['steer-1']; };
  const pending = assert.rejects(awaitEngineAttention(engine, active, { category: 'tool_no_progress' }, operations),
    { code: 'turn_cancelled' });
  active.controller.abort(new Error('operator cancelled'));
  await pending;
  assert.equal(consumeCalls, 0);
  assert.equal(active.attentionWaiter, null);
});

test('the persisted attention category is consistent across the park and resume records', async () => {
  const { engine, active, operations, persisted } = attentionFixture();
  engine.steering.push({ id: 'steer-1', content: 'go left' });
  operations.consumeSteering = async () => ['steer-1'];
  const resumed = await awaitEngineAttention(engine, active, {}, operations);
  assert.equal(resumed.terminal, false);
  const categories = persisted.filter(([type]) => ['attention_required', 'attention_resumed'].includes(type))
    .map(([, payload]) => payload.category);
  assert.deepEqual(categories, ['no_progress', 'no_progress']);
});

test('the active turn record declares every externally mutated field', () => {
  const assemblerCalls = [];
  const active = createActiveTurn('turn_record', 'request_record', {}, {
    createToolCallAssembler: () => ({ marker: 'assembler', calls: assemblerCalls.push('made') }),
  });
  for (const field of ['attemptUsage', 'missionTimer', 'missionFailure']) assert.equal(active[field], null, field);
  assert.equal(active.attemptUsageAccounted, false);
  assert.equal(active.attemptOutputBytes, 0);
  assert.equal(active.stepUsage, null);
  assert.equal(active.toolAssembler.marker, 'assembler');
  const factoryProduct = active.toolAssemblerFactory();
  assert.deepEqual(Object.keys(factoryProduct), Object.keys(active.toolAssembler));
  assert.equal(assemblerCalls.length, 2);
  const plain = createActiveTurn('turn_plain', 'request_plain');
  assert.equal(plain.toolAssembler.constructor.name, 'ToolCallAssembler');
});
