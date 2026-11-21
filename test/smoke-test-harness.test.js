// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSmokeProvider, isMainModule, runEngineSmoke } from '../scripts/smoke-test.js';

const quiet = () => {};

test('the smoke turn always attempts shutdown and keeps the primary failure', async () => {
  const events = [];
  const diagnostics = [];
  const initializeFailure = new Error('initialize exploded');
  const engine = {
    async initialize() { events.push('initialize'); throw initializeFailure; },
    async submit() { events.push('submit'); return { outcome: 'completed', text: 'offline smoke response' }; },
    async shutdown() { events.push('shutdown'); throw new Error('shutdown exploded'); },
  };
  // The initialize failure must survive; the cleanup failure is reported beside it, not instead.
  await assert.rejects(runEngineSmoke(engine, { diagnose: (text) => diagnostics.push(text) }), (error) => error === initializeFailure);
  assert.deepEqual(events, ['initialize', 'shutdown']);
  assert.match(diagnostics.join(''), /offline smoke shutdown failed: .*shutdown exploded/u);
});

test('a failing shutdown alone still decides the smoke run', async () => {
  const engine = {
    async initialize() {},
    async submit() { return { outcome: 'completed', text: 'offline smoke response' }; },
    async shutdown() { throw new Error('cleanup timeout'); },
  };
  await assert.rejects(runEngineSmoke(engine, { diagnose: quiet }), /cleanup timeout/u);
});

test('a turn that disagrees with the fixture fails with its own assertion', async () => {
  const engine = {
    async initialize() {},
    async submit() { return { outcome: 'completed', text: 'something else' }; },
    async shutdown() {},
  };
  await assert.rejects(runEngineSmoke(engine, { diagnose: quiet }), (error) => error.code === 'ERR_ASSERTION');
});

test('a hung initialize is reported by stage instead of hanging the run', async () => {
  const engine = {
    initialize: () => new Promise(() => {}),
    submit: async () => { throw new Error('submit must not run'); },
    shutdown: async () => {},
  };
  await assert.rejects(runEngineSmoke(engine, { deadlineMs: 50, diagnose: quiet }), /offline smoke initialize exceeded 50ms/u);
});

test('the smoke stub records request facts and refuses a third provider call', async () => {
  const stub = createSmokeProvider();
  const first = [];
  for await (const event of stub.provider.stream({ model: 'fixture', messages: [{ role: 'user', content: 'ask' }] })) first.push(event.type);
  assert.deepEqual(first, ['tool_fragment', 'terminal']);
  const second = [];
  for await (const event of stub.provider.stream({ model: 'fixture', messages: [] })) second.push(event.type);
  assert.deepEqual(second, ['text', 'terminal']);
  assert.deepEqual(stub.calls, [
    { model: 'fixture', lastContent: 'ask' },
    { model: 'fixture', lastContent: undefined },
  ]);
  await assert.rejects((async () => {
    for await (const event of stub.provider.stream({ model: 'fixture', messages: [] })) void event;
  })(), /unexpected call 3/u);
});

test('the smoke entry point matches only the real file behind any alias', () => {
  const self = new URL('../scripts/smoke-test.js', import.meta.url);
  assert.equal(isMainModule(fileURLToPath(self), self.href), true);
  assert.equal(isMainModule(fileURLToPath(import.meta.url), self.href), false);
  assert.equal(isMainModule(undefined, self.href), false);
});
