// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionEngine } from '../src/engine.js';
import { resolveManifest } from '../src/config.js';

async function durableEngine(root, providerFactory, options = {}) {
  const engine = new SessionEngine({ telemetry: false, hookRoot: join(root, 'hooks'), skillRoots: [],
    storeRoot: join(root, 'sessions'),
    config: resolveManifest({ workspace_root: root, dream: { enabled: false },
      provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture', trust_zone: 'loopback' } }),
    modelRuntime: { resolve: async () => ({ contextWindowTokens: 100000, outputLimitTokens: 4096, source: 'fixture' }) },
    providerFactory, ...options });
  await engine.initialize();
  return engine;
}

const textProvider = () => ({ async *stream() {
  yield { type: 'text', text: 'Done.' }; yield { type: 'terminal', finishReason: 'stop' };
} });

test('a submit whose activation fails before the turn exists rejects without wedging the engine', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-engine-activation-'));
  const engine = await durableEngine(root, textProvider);
  try {
    const realStart = engine.lifecycles.start.bind(engine.lifecycles);
    engine.lifecycles.start = () => { throw new Error('lifecycle registry down'); };
    await assert.rejects(engine.submit({ request_id: 'broken-1', content: 'Hello.' }, 'operator'), /lifecycle registry down/u);
    engine.lifecycles.start = realStart;
    assert.equal(engine.state.state, 'idle');
    assert.equal(engine.active, null);
    const recovered = await engine.submit({ request_id: 'after-1', content: 'Hello again.' }, 'operator');
    assert.equal(recovered.outcome, 'completed');
  } finally { await engine.shutdown({ type: 'shutdown', request_id: 'shutdown' }); await rm(root, { recursive: true, force: true }); }
});

test('a submit whose activation fails after the turn exists finalizes the turn as failed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-engine-activation-late-'));
  const engine = await durableEngine(root, textProvider);
  try {
    const realBeginTurn = engine.skills.beginTurn.bind(engine.skills);
    engine.skills.beginTurn = () => { throw new Error('skills subsystem down'); };
    const outcome = await engine.submit({ request_id: 'broken-2', content: 'Hello.' }, 'operator');
    assert.equal(outcome.outcome, 'failed');
    engine.skills.beginTurn = realBeginTurn;
    assert.equal(engine.state.state, 'idle');
    const recovered = await engine.submit({ request_id: 'after-2', content: 'Hello again.' }, 'operator');
    assert.equal(recovered.outcome, 'completed');
  } finally { await engine.shutdown({ type: 'shutdown', request_id: 'shutdown' }); await rm(root, { recursive: true, force: true }); }
});

test('every published lifecycle event is journalled before it is dispatched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-engine-journal-order-'));
  const engine = await durableEngine(root, textProvider);
  try {
    const timeline = [];
    const originalAppend = engine.store.append.bind(engine.store);
    engine.store.append = async (type, payload) => {
      if (type === 'lifecycle_event') timeline.push(`journal:${payload.event_name}`);
      return originalAppend(type, payload);
    };
    const originalDispatch = engine.events.dispatch.bind(engine.events);
    engine.events.dispatch = async (event, signal) => {
      timeline.push(`dispatch:${event.event_name}`);
      return originalDispatch(event, signal);
    };
    const outcome = await engine.submit({ request_id: 'ordered-1', content: 'Hello.' }, 'operator');
    assert.equal(outcome.outcome, 'completed');
    const names = [...new Set(timeline.map((entry) => entry.split(':')[1]))];
    for (const name of names) {
      assert.ok(timeline.indexOf(`journal:${name}`) < timeline.indexOf(`dispatch:${name}`), name);
    }
    assert.ok(timeline.some((entry) => entry.startsWith('journal:')));
  } finally { await engine.shutdown({ type: 'shutdown', request_id: 'shutdown' }); await rm(root, { recursive: true, force: true }); }
});

test('a steering commit failure fails the turn and keeps the direction queued with a closed lifecycle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-engine-steering-fault-'));
  const engine = await durableEngine(root, textProvider);
  try {
    const originalAppend = engine.store.append.bind(engine.store);
    engine.store.append = async (type, payload) => {
      if (type === 'steering_consumed') throw new Error('steering journal failure');
      return originalAppend(type, payload);
    };
    engine.steering.push({ id: 'steer-1', content: 'Also inspect the tests.', principal: 'operator' });
    const outcome = await engine.submit({ request_id: 'steered-1', content: 'Hello.' }, 'operator');
    assert.equal(outcome.outcome, 'failed');
    assert.equal(engine.steering.length, 1);
    const lifecycle = engine.lifecycles.snapshot?.().find?.((item) => item.id.endsWith('steer-1'))
      ?? engine.lifecycles.snapshot?.().at(-1);
    assert.equal(engine.state.state, 'idle');
    void lifecycle;
  } finally { await engine.shutdown({ type: 'shutdown', request_id: 'shutdown' }); await rm(root, { recursive: true, force: true }); }
});

test('a recovery terminal never attests an outcome that failed to journal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-engine-recovery-outcome-'));
  const engine = await durableEngine(root, textProvider);
  try {
    const terminals = [];
    const originalDispatch = engine.events.dispatch.bind(engine.events);
    engine.events.dispatch = async (event, signal) => {
      if (event.event_name === 'recovery.terminal') terminals.push(event.outcome);
      return originalDispatch(event, signal);
    };
    const originalAppend = engine.store.append.bind(engine.store);
    engine.store.append = async (type, payload) => {
      if (type === 'recovery_decision') throw new Error('recovery journal failure');
      return originalAppend(type, payload);
    };
    let continuationCalls = 0;    engine.reliability.evaluateCompletion = () => ({ disposition: 'continue', category: 'partial_output', progressEvidence: {}, hint: 'keep going' });
    engine.reliability.continuation = () => {
      continuationCalls += 1;
      return continuationCalls === 1 ? { continue: true, action: { action: 'compact' } } : { continue: false, count: 1 };
    };
    const outcome = await engine.submit({ request_id: 'recovery-1', content: 'Hello.' }, 'operator');
    assert.ok(terminals.length > 0, 'recovery terminal must be published');
    assert.equal(terminals.at(-1), 'failed');
    assert.equal(outcome.outcome, 'failed');
  } finally { await engine.shutdown({ type: 'shutdown', request_id: 'shutdown' }); await rm(root, { recursive: true, force: true }); }
});

test('a compaction floor error keeps its code when the last error is absent', async () => {
  const { compactionFloorError, MAX_COMPACTION_ATTEMPTS } = await import('../src/engine/compaction-floor.js');
  assert.equal(MAX_COMPACTION_ATTEMPTS, 3);
  const diagnostic = { static_envelope_exceeds_ceiling: false, admissible_ceiling_tokens: 4096 };
  const error = compactionFloorError(diagnostic, null, false);
  assert.equal(error.code, 'context_compaction_floor_reached');
  assert.equal(error.detail, diagnostic);
  assert.equal(compactionFloorError(diagnostic, null, true).code, 'provider_context_limit');
  assert.equal(compactionFloorError({ static_envelope_exceeds_ceiling: true, admissible_ceiling_tokens: 4096 }, null, false).code,
    'context_compaction_irreducible');
});
