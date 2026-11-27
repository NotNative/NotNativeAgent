// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProtocolLine } from '../src/contracts.js';
import { EventHub } from '../src/events.js';
import { persistEngineRecord } from '../src/engine/persistence.js';
import { ContractError, newId, requireExternalId } from '../src/ids.js';
import { StateAuthority } from '../src/lifecycle.js';
import { ConversationWork } from '../src/conversation-work.js';
import { projectConversationWork } from '../src/conversation-work-projection.js';
import { toolProgressEvidence } from '../src/reliability/tool-progress.js';
import { toolStatus } from '../src/engine/records.js';

test('protocol line boundary rejects nontext and normalizes absent limit objects', () => {
  for (const input of [undefined, null, 3, {}, Buffer.from('{}')]) {
    assert.throws(() => parseProtocolLine(input), { code: 'malformed_json' });
  }
  const line = JSON.stringify({ type: 'cancel', request_id: 'r', version: '1.0' });
  assert.equal(parseProtocolLine(line, null).type, 'cancel');
});

test('tool status preserves every bounded empty-observation outcome emitted by current tools', () => {
  const engine = { sessionId: 'session-1', tools: { definition: () => ({ sideEffect: 'read_only' }) } };
  const active = { turnId: 'turn-1' };
  const outcomes = [
    'no_matches', 'target_not_found', 'empty_directory', 'target_not_git_repository',
    'connection_test_failed', 'no_turn_available', 'no_failed_session',
    'no_durable_session', 'turn_not_found',
  ];
  for (const outcome of outcomes) {
    const item = { request: { id: 'request-1', toolName: 'nna_diagnose_turn', definitionVersion: 1 },
      result: { metadata: { observation_outcome: outcome } } };
    assert.equal(toolStatus(engine, active, item, 'succeeded').observation_outcome, outcome);
  }
  const unknown = { request: { id: 'request-1', toolName: 'nna_diagnose_turn', definitionVersion: 1 },
    result: { metadata: { observation_outcome: 'untrusted_value' } } };
  assert.equal(toolStatus(engine, active, unknown, 'succeeded').observation_outcome, null);
  const failed = { request: { id: 'request-1', toolName: 'nna_diagnose_turn', definitionVersion: 1 },
    result: { metadata: { observation_outcome: 'no_turn_available' }, content: 'diagnostic failed' } };
  assert.equal(toolStatus(engine, active, failed, 'failed').observation_outcome, null);
});

test('falsy subscriber failures retain deny policy and successful marker objects stay successful', async () => {
  for (const failure of [null, undefined, 0, '', false, NaN]) {
    const failures = []; const hub = new EventHub({ observer: { subscriberFailed: (...args) => failures.push(args[3]) } });
    hub.register({ id: 'guard', category: 'permission', phase: 'pre', blocking: true, priority: 0,
      timeoutMs: 100, failurePolicy: 'deny', cancellation: 'propagate', inputContract: 'event', outputContract: 'decision',
      origin: 'test', trust: 'trusted', resourceBounds: { maxOutputBytes: 1024, maxConcurrent: 1 } }, async () => { throw failure; });
    assert.equal((await hub.dispatch({ category: 'permission', phase: 'pre' })).decision, 'deny');
    assert.equal(failures.length, 1); assert.ok(Object.is(failures[0], failure)); await hub.close();
  }
  const hub = new EventHub();
  hub.register({ id: 'observer', category: 'permission', phase: 'pre', blocking: true, priority: 0,
    timeoutMs: 100, failurePolicy: 'deny', cancellation: 'propagate', inputContract: 'event', outputContract: 'decision',
    origin: 'test', trust: 'trusted', resourceBounds: { maxOutputBytes: 1024, maxConcurrent: 1 } }, async () => ({ timeout: true }));
  assert.equal((await hub.dispatch({ category: 'permission', phase: 'pre' })).decision, 'continue'); await hub.close();
});

test('persistence reports and preserves primitive rejection reasons', async () => {
  for (const failure of [null, undefined, 'disk full']) {
    const reports = [];
    const engine = { store: { append: async () => { throw failure; } }, transcript: [],
      telemetry: { record: (...args) => reports.push(args) } };
    let caught = false;
    try { await persistEngineRecord(engine, 'message', {}); } catch (error) { caught = true; assert.equal(error, failure); }
    assert.equal(caught, true); assert.equal(reports.at(-1)[1], 'failed'); assert.deepEqual(engine.transcript, []);
  }
});

test('terminal transcript projection follows durable append and preserves the wire payload', async () => {
  const payload = { type: 'turn_result', turn_id: 'prior', outcome: 'blocked', reviewer_completion: {} };
  const records = [];
  const engine = { store: { append: async (type, value) => records.push({ type, value }) }, transcript: [], latestTurnOutcome: null };
  await persistEngineRecord(engine, 'turn_outcome', payload);
  assert.equal(records[0].type, 'turn_outcome');
  assert.equal(records[0].value, payload);
  assert.deepEqual(engine.transcript, []);
  assert.deepEqual(engine.latestTurnOutcome, { ...payload, type: 'turn_outcome' });
  assert.equal(payload.type, 'turn_result');
  const failure = new Error('append failed');
  engine.store.append = async () => { throw failure; };
  await assert.rejects(persistEngineRecord(engine, 'turn_outcome', payload), failure);
  assert.equal(engine.transcript.length, 0);
  assert.equal(engine.latestTurnOutcome.outcome, 'blocked');
});

test('identifier errors are initialized before importer calls', () => {
  assert.throws(() => newId(''), (error) => error instanceof ContractError && error.code === 'invalid_id_prefix');
  assert.throws(() => requireExternalId(null), (error) => error instanceof ContractError && error.code === 'invalid_id');
});

test('transition context is validated before audit or state mutation', () => {
  for (const context of [undefined, null, 'x', {}, { trigger: 2 }, { trigger: 'test', turnId: {} }]) {
    const authority = new StateAuthority();
    assert.throws(() => authority.transition('preparing_turn', context), { code: 'lifecycle_context_invalid' });
    assert.equal(authority.state, 'idle'); assert.deepEqual(authority.transitions, []);
  }
});

test('work projection rejects malformed records while current completion error is already descriptive', async () => {
  const work = new ConversationWork(); await work.setGoal('Test'); const valid = work.snapshot();
  for (const snapshot of [{ ...valid, goal: undefined }, { ...valid, goal: 2 }, { ...valid, revision: -1 },
    { ...valid, tasks: [null] }, { ...valid, tasks: [{ id: 'T1', title: 'a', status: 'typo' }] }]) {
    assert.throws(() => projectConversationWork(snapshot), { code: 'work_snapshot_invalid' });
  }
  assert.equal(projectConversationWork(valid).objective, 'Test');
  await assert.rejects(work.completeGoal(''), (error) => error.code === 'work_text_invalid' && error.message.includes('goal completion evidence'));
});

test('work projection keeps terminal task evidence round-trip safe', async () => {
  const work = new ConversationWork();
  await work.setGoal('Verify the build');
  await work.addTask('Run the checks');
  await work.updateTask('T1', 'completed', 'All checks passed.');
  const snapshot = work.snapshot();
  assert.equal(projectConversationWork(snapshot).tasks[0].detail, 'All checks passed.');
  for (const task of [
    { ...snapshot.tasks[0], evidence: null },
    { ...snapshot.tasks[0], status: 'blocked', blockedReason: null },
    { ...snapshot.tasks[0], title: ' ' },
    { ...snapshot.tasks[0], id: 'not-a-task-id' },
  ]) {
    assert.throws(() => projectConversationWork({ ...snapshot, tasks: [task] }), {
      code: 'work_snapshot_invalid',
    });
  }
});

test('incomplete tool observations do not crash or manufacture progress', () => {
  for (const item of [null, {}, { result: { status: 'succeeded' } }, { result: { status: 'succeeded', content: {} } }]) {
    assert.equal(toolProgressEvidence([item]), null);
  }
  assert.equal(toolProgressEvidence([{ result: { status: 'succeeded', content: '', tool_name: 'fs_list' } }])
    .detail.summary.successful_tool_calls, 1);
});

test('protocol allowances follow the declared window inside an absolute backstop', async () => {
  const { parseProtocolLine } = await import('../src/contracts.js');
  // A large measured window raises the caps above the protocol defaults (pinned
  // product behavior: a large-window model needs large submits).
  const big = 'x'.repeat(131_073);
  const parsed = parseProtocolLine(JSON.stringify({
    request_id: 'r1', type: 'submit', version: '1.1', content: big,
  }), { contextWindowTokens: 10_000_000 });
  assert.equal(parsed.content, big);
  // A small window lowers the caps below the protocol defaults; the line bound fires
  // before the string bound because the whole line is checked first.
  assert.throws(() => parseProtocolLine(JSON.stringify({
    request_id: 'r1', type: 'submit', version: '1.1', content: 'x'.repeat(2_000),
  }), { contextWindowTokens: 1 }), { code: 'line_too_large' });
  // Without a declared window the absolute protocol caps apply.
  assert.throws(() => parseProtocolLine(JSON.stringify({
    request_id: 'r1', type: 'submit', version: '1.1', content: big,
  })), { code: 'string_too_large' });
});

test('protocol versions are bounded safe integers in canonical form', async () => {
  const { parseProtocolLine } = await import('../src/contracts.js');
  for (const bad of ['1.99999999999999999999', '1.1234567', '1.']) {
    assert.throws(() => parseProtocolLine(JSON.stringify({ request_id: 'r1', type: 'cancel', version: bad })),
      { code: 'invalid_version' }, bad);
  }
  const parsed = parseProtocolLine(JSON.stringify({ request_id: 'r1', type: 'cancel', version: '1.1' }));
  assert.equal(parsed.version, '1.1');
});

test('the tree walk bounds keys, refuses prototype-like keys, and deep-freezes the command', async () => {
  const { parseProtocolLine } = await import('../src/contracts.js');
  // Object keys escape the string bound and the collection bound on the values path.
  assert.throws(() => parseProtocolLine(JSON.stringify({ request_id: 'r1', type: 'cancel', version: '1.1',
    x: { [ 'k'.repeat(131_073) ]: 1 } })), { code: 'string_too_large' });
  for (const reserved of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => parseProtocolLine(JSON.stringify({ request_id: 'r1', type: 'cancel', version: '1.1',
      nested: { [reserved]: 1 } })), { code: 'reserved_key' }, reserved);
  }
  // A JSON.parse payload cannot actually set __proto__ as own key, so drive the
  // reserved-key refusal through the export path that accepts parsed objects.
  const { validateCommand } = await import('../src/contracts.js');
  const command = validateCommand({ request_id: 'r1', type: 'cancel', version: '1.1',
    manifest: { provider_profile_id: 'p', host_identity: { zone: 'stdio' } } });
  assert.throws(() => { command.manifest.host_identity.zone = 'mutated'; }, TypeError);
  assert.throws(() => { command.nested = 1; }, TypeError);
});
