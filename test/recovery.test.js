// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveManifest } from '../src/config.js';
import { SessionEngine as RuntimeSessionEngine } from '../src/engine.js';
import { ContractError } from '../src/ids.js';
import { JournalStore } from '../src/store.js';
import { restoreSessionRecords } from '../src/persistence/session-history.js';
import { LifecycleRegistry, StateAuthority } from '../src/lifecycle.js';
import { ProviderRunner } from '../src/provider/runner.js';
import { RecoverySupervisor, recoveryExhaustionText, recoveryHint } from '../src/reliability/recovery-supervisor.js';
import { ToolCallAssembler } from '../src/reliability/tool-call-assembler.js';
import { contextPressureScale } from '../src/reliability/provider-recovery.js';
import { toolProgressEvidence } from '../src/reliability/tool-progress.js';
import { awaitEngineAttention } from '../src/engine/attention.js';
import { runModelStepLoop } from '../src/engine/step-loop.js';
import { recoverContentFreeCompletion, recoverProviderContextLimit, recoverReasoningOnly } from '../src/engine/provider-recovery.js';
import { updateToolFailures } from '../src/engine/tool-failures.js';
import { manifestFromConfig, withRecoverySettings } from '../src/provider/route-configuration.js';
import { buildConversationTextLane } from '../src/conversation-text-lane.js';
import { CONTEXT_NOTICE_PREFIX } from '../src/context.js';

class SessionEngine extends RuntimeSessionEngine {
  constructor(options) {
    const factory = options.providerFactory;
    super({ ...options, providerFactory: factory ? (...args) => typedProvider(factory(...args)) : factory });
  }
}

let finishSequence = 0;
function typedProvider(provider) {
  const wrapper = Object.create(provider);
  wrapper.stream = async function* stream(request, ...args) {
    const supportsFinish = request.tools?.some((tool) => tool.function?.name === 'turn_finish') === true;
    if (supportsFinish && !request.responseFormat && !currentTurnDeclared(request.messages)) {
      finishSequence += 1;
      yield { type: 'tool_fragment', fragments: [{
        index: 0, id: `typed-finish-${finishSequence}`, function: { name: 'turn_finish', arguments: '{"outcome":"completed"}' },
      }] };
      yield { type: 'terminal', finishReason: 'tool_calls' };
      return;
    }
    yield* provider.stream(request, ...args);
  };
  return wrapper;
}

function currentTurnDeclared(messages = []) {
  let latestUser = -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const notice = typeof message.content === 'string' && message.content.startsWith(CONTEXT_NOTICE_PREFIX);
    if (message.role === 'user' && !notice) latestUser = index;
  }
  return messages.slice(latestUser + 1).some((message) => message.tool_calls
    ?.some((call) => call.function?.name === 'turn_finish'));
}

test('a host without steering returns terminal bounded recovery instead of an attention wait', async () => {
  const records = [];
  const result = await awaitEngineAttention({
    config: { executionManifest: { allowedCapabilities: ['tools'] } }, transcript: [],
    reliability: {
      exhaustionDetail: () => ({ resume_condition: 'new authenticated request' }),
      exhaustionText: () => 'Recovery stopped without a steering channel.',
    },
  }, {
    recovery: {}, unresolvedToolFailures: [], turnId: 'turn-1', stepId: 'step-1',
    controller: new AbortController(),
  }, { category: 'tool_no_progress' }, {
    persist: async (type, payload) => records.push({ type, payload }),
    consumeSteering: async () => [],
  });
  assert.equal(result.terminal, true);
  assert.equal(result.explanation, 'Recovery stopped without a steering channel.');
  assert.equal(records[0].type, 'attention_unavailable');
});

test('missing or malformed execution capabilities do not enter an unreachable steering wait', async () => {
  for (const executionManifest of [undefined, {}, { allowedCapabilities: 'steering' },
    { allowedCapabilities: { includes: () => true } }]) {
    const records = [];
    const result = await awaitEngineAttention({
      config: { executionManifest }, transcript: [],
      reliability: {
        exhaustionDetail: () => ({}), exhaustionText: () => 'Recovery stopped.',
      },
    }, {
      recovery: {}, unresolvedToolFailures: [], turnId: 'turn-1', stepId: 'step-1',
      controller: new AbortController(),
    }, { category: 'tool_no_progress' }, {
      persist: async (type) => records.push(type), consumeSteering: async () => [],
    });
    assert.equal(result.terminal, true);
    assert.deepEqual(records, ['attention_unavailable']);
  }
});

test('possible-effect failures persist across a success elsewhere while no-effect failures never bind completion', () => {
  const active = { toolFailureLedger: new Map() };
  const item = (path, status, effect = 'none') => ({
    call: { name: 'fs_write_text', args: { path } },
    result: { status, reason_code: status === 'failed' ? 'write_failed' : null, effect_certainty: effect },
  });
  updateToolFailures(active, [item('a.txt', 'failed')]);
  assert.deepEqual(active.unresolvedToolFailures, []);

  updateToolFailures(active, [item('a.txt', 'failed', 'unknown')]);
  updateToolFailures(active, [item('b.txt', 'succeeded')]);
  assert.deepEqual(active.unresolvedToolFailures, ['write_failed']);
  updateToolFailures(active, [item('a.txt', 'succeeded')]);
  // Why: a later success on the same target cannot disprove what an unknown-effect
  // failure may already have changed, so its obligation stays visible.
  assert.deepEqual(active.unresolvedToolFailures, ['write_failed']);
});

function config(root, persistence = 'ephemeral', extra = {}) {
  return resolveManifest({
    persistence, workspace_root: root, ...extra,
    provider: {
      id: 'fixture', endpoint: 'http://127.0.0.1:9999/v1',
      model: 'fixture-model', trust_zone: 'loopback',
    },
  });
}

async function waitForEngineState(engine, expected, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (engine.state.state !== expected) {
    if (Date.now() >= deadline) {
      assert.fail(`engine did not reach ${expected}; current state is ${engine.state.state}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test('provider runner accepts only declared constructor dependencies', () => {
  const runner = new ProviderRunner({ run: null, unexpected: true });
  assert.equal(typeof runner.run, 'function');
  assert.equal(Object.hasOwn(runner, 'unexpected'), false);
});

test('AC-FAIL-12 exhaustion record identifies bounded completed evidence and actual effect uncertainty', () => {
  const recovery = new RecoverySupervisor();
  recovery.observeProgress('first completed observation', {
    kind: 'tool_results', checkpoint: 'tool_results_committed', summary: { successful_tool_calls: 1 },
  });
  recovery.observeProgress('second completed observation', {
    kind: 'partial_model_output', checkpoint: 'partial_assistant_message_committed', summary: { output_bytes: 20 },
  });
  recovery.noProgress('stall');
  const record = recovery.exhaustion([{ type: 'tool_result', effectCertainty: 'unknown' }]);
  assert.equal(record.completed_progress.unique_evidence_count, 2);
  assert.equal(record.completed_progress.fingerprints.length, 2);
  assert.equal(record.completed_progress.fingerprints.every((item) => /^[a-f0-9]{64}$/u.test(item)), true);
  assert.deepEqual(record.completed_progress.evidence.map((item) => item.kind), ['tool_results', 'partial_model_output']);
  assert.equal(record.last_verified_checkpoint, 'partial_assistant_message_committed');
  assert.equal(record.last_checkpoint, record.last_verified_checkpoint);
  assert.equal(record.side_effect_certainty, 'unknown');
  assert.equal(record.recovery_actions.length, 1);
});

test('configured recovery ladder escalates without treating uncertain progress as terminal', () => {
  const manifest = config(process.cwd(), 'ephemeral', {
    recovery: { max_model_steps: 4096, local_retry_limit: 5, ladder: ['nudge', 'nudge', 'compact', 'compact'] },
  });
  assert.deepEqual(manifest.recovery, { maxModelSteps: 4096, localLimit: 5, turnWallClockMs: null, ladder: ['nudge', 'nudge', 'compact', 'compact'] });
  assert.equal(manifest.limits.maxModelSteps, 4096);
  assert.equal(manifest.limits.turnWallClockMs, null);
  assert.equal(config(process.cwd(), 'ephemeral', {
    recovery: { max_model_steps: 4096, local_retry_limit: 5, ladder: ['nudge', 'nudge', 'compact', 'compact'], turn_wall_clock_ms: 0 },
  }).limits.turnWallClockMs, null);
  assert.equal(config(process.cwd(), 'ephemeral', {
    recovery: { max_model_steps: 4096, local_retry_limit: 5, ladder: ['nudge', 'nudge', 'compact', 'compact'], turn_wall_clock_ms: 90_000 },
  }).limits.turnWallClockMs, 90_000);
  assert.throws(() => config(process.cwd(), 'ephemeral', {
    recovery: { max_model_steps: 4096, local_retry_limit: 5, ladder: ['nudge', 'nudge', 'compact', 'compact'], turn_wall_clock_ms: 500 },
  }), { code: 'invalid_limit' });
  assert.throws(() => config(process.cwd(), 'ephemeral', {
    recovery: { local_retry_limit: 5, ladder: ['nudge', 'compact'] },
  }), { code: 'recovery_config_invalid' });
  const recovery = new RecoverySupervisor({ localLimit: 5, ladder: ['nudge', 'nudge', 'compact', 'compact'] });
  const actions = [];
  for (let count = 0; count < 4; count += 1) actions.push(recovery.noProgress('configured').action.action);
  assert.deepEqual(actions, ['nudge', 'nudge', 'compact', 'compact']);
  assert.deepEqual(recovery.noProgress('configured'), {
    continue: true, progress: false, count: 5,
    action: recovery.actions.at(-1),
  });
  assert.equal(recovery.actions.at(-1).action, 'reassess');
  for (let count = 0; count < 5; count += 1) recovery.noProgress('configured');
  assert.equal(recovery.actions.at(-1).action, 'change_strategy');
  recovery.noProgress('configured');
  assert.equal(recovery.actions.at(-1).action, 'recover_objective');
});

test('per-turn wall-clock budget round-trips through the config-manifest bridge', () => {
  const ladder = ['nudge', 'nudge', 'compact', 'compact'];
  const base = config(process.cwd(), 'ephemeral');
  assert.equal(base.limits.turnWallClockMs, null, 'the budget is opt-in and disabled when absent');
  const set = withRecoverySettings(base, 4096, 5, ladder, 90_000);
  assert.equal(set.manifest.recovery.turn_wall_clock_ms, 90_000);
  assert.equal(set.config.recovery.turnWallClockMs, 90_000);
  assert.equal(set.config.limits.turnWallClockMs, 90_000);
  assert.equal(manifestFromConfig(set.config).recovery.turn_wall_clock_ms, 90_000, 'a set value survives config-to-manifest');
  const preserved = withRecoverySettings(set.config, 4096, 5, ladder);
  assert.equal(preserved.config.limits.turnWallClockMs, 90_000, 'omitting the budget preserves the resolved value');
  const disabled = withRecoverySettings(set.config, 4096, 5, ladder, null);
  assert.equal(disabled.manifest.recovery.turn_wall_clock_ms, undefined, 'a disabled budget carries no manifest value');
  assert.equal(manifestFromConfig(disabled.config).recovery.turn_wall_clock_ms, undefined);
  assert.equal(disabled.config.limits.turnWallClockMs, null);
  const zeroed = withRecoverySettings(set.config, 4096, 5, ladder, 0);
  assert.equal(zeroed.config.limits.turnWallClockMs, null);
  assert.throws(() => withRecoverySettings(base, 4096, 5, ladder, '90000'), { code: 'invalid_limit' });
  assert.throws(() => withRecoverySettings(base, 4096, 5, ladder, 86_400_001), { code: 'invalid_limit' });
});

test('low-pressure no-progress recovery does not substitute compaction for correction', () => {
  const recovery = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'compact'] });
  assert.equal(recovery.noProgress('schema', null, {}, { allowCompaction: false }).action.action, 'nudge');
  assert.equal(recovery.noProgress('schema', null, {}, { allowCompaction: false }).action.action, 'nudge');
});

test('structured completion gates stop at their local recovery boundary', () => {
  const recovery = new RecoverySupervisor({ localLimit: 2 });
  const first = recovery.continuation('unresolved_reviewed_tool_outcome');
  const second = recovery.continuation('unresolved_reviewed_tool_outcome');
  assert.equal(first.continue, true);
  assert.equal(second.continue, false);
  assert.equal(second.exhausted, true);
});

test('consecutive output-ceiling attempts count one bounded truncation episode instead of fresh tail evidence', () => {
  const recovery = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'nudge'] });
  const ceiling = (limit) => ({
    value: `output_ceiling:${limit ?? 'length_stop'}`,
    detail: {
      kind: 'output_ceiling', checkpoint: 'partial_assistant_message_committed',
      summary: { output_limit_tokens: limit ?? null },
    },
  });
  const first = recovery.continuation('truncated_output', ceiling(32_000));
  assert.equal(first.progress, true);
  assert.equal(first.action.action, 'retry_continuation');
  assert.equal(recovery.continuation('truncated_output', ceiling(32_000)).action.action, 'nudge');
  assert.equal(recovery.continuation('truncated_output', ceiling(32_000)).action.action, 'nudge');
  assert.deepEqual(recovery.continuation('truncated_output', ceiling(32_000)),
    { continue: false, exhausted: true, count: 3 });
  const raised = recovery.continuation('truncated_output', ceiling(64_000));
  assert.equal(raised.progress, true);
  assert.equal(raised.action.action, 'retry_continuation');
});

test('content-free provider completions park after a separate finite retry episode', () => {
  const recovery = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'nudge'] });
  const plans = Array.from({ length: 8 }, () => recovery.providerUnusableCompletion(
    { event_shape: { terminal_events: 1 } }, { routeIdentity: 'fixture\0model' },
  ));
  assert.equal(plans.slice(0, -1).every((plan) => plan.continue && !plan.exhausted), true);
  assert.deepEqual(plans.slice(0, 4).map((plan) => plan.delayMs), [250, 500, 1000, 2000]);
  assert.deepEqual(plans.at(-1), { continue: false, exhausted: true, progress: false, count: 8 });
  assert.equal(new Set(plans.slice(0, -1).map((plan) => recoveryHint(plan.action))).size, 7);
  recovery.providerOutputObserved();
  assert.equal(recovery.providerUnusableCompletion({}, { routeIdentity: 'fixture\0model' }).count, 1);
});

test('content-free recovery reaches attention without consuming productive model steps', async () => {
  const recovery = new RecoverySupervisor();
  const active = {
    turnId: 'empty-turn', stepId: 'empty-step', startedAt: Date.now(),
    providerResource: 'fixture', modelName: 'model', tokenReceipts: [], recovery,
    unresolvedToolFailures: [], controller: new AbortController(),
  };
  let waits = 0; let attempts = 0;
  const persisted = [];
  const engine = {
    config: { limits: { maxModelSteps: 1, turnWallClockMs: null },
      executionManifest: { allowedCapabilities: ['tools'] } },
    state: { transition() {} }, steering: [], transcript: [],
    reliability: {
      providerUnusableCompletion: (_active, detail, options) => recovery.providerUnusableCompletion(detail, options),
      hint: (action) => recoveryHint(action),
      exhaustionDetail: (_supervisor, _transcript, _failures, result) => result,
      exhaustionText: (detail, options) => recoveryExhaustionText({
        ...detail, exhaustion_category: 'empty_output', exhaustion_count: detail.count,
      }, options),
    },
    providerRunner: { waitForProviderRecovery: async () => { waits += 1; return 'retry'; } },
  };
  const result = await runModelStepLoop(engine, active, [], {
    runModelStep: async () => {
      attempts += 1;
      return recoverContentFreeCompletion(engine, active, {
        settleAttempt: async () => {}, settleStep: async () => {}, recordRecovery: async () => {},
        consumeSteering: async () => [],
      });
    },
    prepareContext: async () => [],
    persist: async (type) => { persisted.push(type); },
    consumeSteering: async () => [],
    finalize: async (outcome, text, detail) => ({ outcome, text, detail }),
  });
  assert.equal(attempts, 8);
  assert.equal(waits, 7);
  assert.equal(result.outcome, 'limit_reached');
  assert.equal(result.detail.category, 'empty_output');
  assert.equal(result.detail.count, 8);
  assert.match(result.text, /automatic recovery stopped/u);
  assert.match(result.text, /This turn ended because the host has no steering channel/u);
  assert.doesNotMatch(result.text, /The turn remains active/u);
  assert.deepEqual(persisted, ['attention_unavailable']);
});

test('cancellation during empty-completion settlement cannot enter or resume recovery', async () => {
  for (const cancelledAt of ['before', 'attempt', 'record', 'step', 'wait', 'steering']) {
    const controller = new AbortController();
    if (cancelledAt === 'before') controller.abort();
    const active = {
      turnId: 'cancelled-empty-turn', startedAt: Date.now(), controller,
      tokenReceipts: [], providerResource: 'fixture', modelName: 'model',
    };
    const transitions = [];
    let waits = 0; let attempts = 0; let records = 0; let steps = 0; let steering = 0;
    const engine = {
      state: { transition: (state) => transitions.push(state) },
      reliability: { providerUnusableCompletion: () => ({ continue: true, delayMs: 1, action: {} }) },
      providerRunner: { waitForProviderRecovery: async () => {
        waits += 1;
        if (cancelledAt === 'wait') controller.abort();
        return 'retry';
      } },
      config: { limits: { turnWallClockMs: null } },
      steering: cancelledAt === 'steering' ? [{}] : [],
    };
    await assert.rejects(recoverContentFreeCompletion(engine, active, {
      settleAttempt: async () => { attempts += 1; if (cancelledAt === 'attempt') controller.abort(); },
      settleStep: async () => { steps += 1; if (cancelledAt === 'step') controller.abort(); },
      recordRecovery: async () => { records += 1; if (cancelledAt === 'record') controller.abort(); },
      consumeSteering: async () => { steering += 1; if (cancelledAt === 'steering') controller.abort(); return []; },
    }), { code: 'turn_cancelled' });
    assert.deepEqual(transitions, ['before', 'attempt'].includes(cancelledAt) ? [] : ['recovering']);
    assert.equal(attempts, cancelledAt === 'before' ? 0 : 1);
    assert.equal(records, ['before', 'attempt'].includes(cancelledAt) ? 0 : 1);
    assert.equal(steps, ['step', 'wait', 'steering'].includes(cancelledAt) ? 1 : 0);
    assert.equal(waits, cancelledAt === 'wait' ? 1 : 0);
    assert.equal(steering, cancelledAt === 'steering' ? 1 : 0);
  }
});

test('cancellation during context-limit recovery cannot start another continuation', async () => {
  for (const cancelledAt of ['before', 'attempt', 'record', 'step']) {
    const controller = new AbortController();
    const active = { turnId: 'context-cancel', controller };
    const state = new StateAuthority();
    state.transition('preparing_turn', { trigger: 'test', turnId: active.turnId });
    state.transition('invoking_model', { trigger: 'test', turnId: active.turnId });
    const engine = {
      state,
      reliability: { providerContextLimit: () => ({ continue: true, scale: 0.5, action: {} }) },
    };
    const cancel = () => {
      controller.abort();
      state.transition('cancelling', { trigger: 'test_cancel', turnId: active.turnId });
    };
    if (cancelledAt === 'before') cancel();
    await assert.rejects(recoverProviderContextLimit(engine, { code: 'provider_context_limit' }, active, {
      settleAttempt: async () => { if (cancelledAt === 'attempt') cancel(); },
      recordRecovery: async () => { if (cancelledAt === 'record') cancel(); },
      settleStep: async () => { if (cancelledAt === 'step') cancel(); },
    }), { code: 'turn_cancelled' });
    assert.equal(state.state, 'cancelling');
    assert.equal(state.transitions.some((item) => item.guard === 'rejected'), false);
    assert.equal(state.transitions.some((item) => item.to === 'preparing_continuation'), false);
    assert.equal(active.contextRetryScale, undefined);
  }
});

test('cancellation during reasoning-only recovery cannot start another continuation', async () => {
  for (const cancelledAt of ['before', 'attempt', 'record', 'step']) {
    const controller = new AbortController();
    const active = {
      turnId: 'reasoning-cancel', stepId: 'step-reasoning', controller,
      enrichment: {}, stepReasoningText: 'reasoning', providerResource: 'fixture', modelName: 'model',
    };
    const state = new StateAuthority();
    state.transition('preparing_turn', { trigger: 'test', turnId: active.turnId });
    state.transition('invoking_model', { trigger: 'test', turnId: active.turnId });
    state.transition('streaming_model', { trigger: 'test', turnId: active.turnId });
    const cancel = () => {
      controller.abort();
      state.transition('cancelling', { trigger: 'test_cancel', turnId: active.turnId });
    };
    const engine = {
      state, surface: 'headless',
      lifecycles: { finish() {} },
      reliability: { reasoningOnly: () => ({ action: 'retry_without_reasoning' }) },
      providerRunner: {
        settleAttempt: async () => { if (cancelledAt === 'attempt') cancel(); },
        recordRecovery: async () => { if (cancelledAt === 'record') cancel(); },
        publish: async () => { if (cancelledAt === 'step') cancel(); },
      },
    };
    if (cancelledAt === 'before') cancel();
    await assert.rejects(recoverReasoningOnly(engine, active), { code: 'turn_cancelled' });
    assert.equal(state.state, 'cancelling');
    assert.equal(state.transitions.some((item) => item.guard === 'rejected'), false);
    assert.equal(state.transitions.some((item) => item.to === 'preparing_continuation'), false);
  }
});

test('tool recovery budgets are isolated by stable failure fingerprint', () => {
  const recovery = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'nudge'] });
  assert.equal(recovery.noProgress('tool_no_progress', null, {}, { failureFingerprint: 'search-glob' }).count, 1);
  assert.equal(recovery.noProgress('tool_no_progress', null, {}, { failureFingerprint: 'search-glob' }).count, 2);
  const different = recovery.noProgress('tool_no_progress', null, {}, { failureFingerprint: 'task-detail' });
  assert.equal(different.count, 1);
  assert.equal(different.action.failure_fingerprint, 'task-detail');
  let repeated;
  for (let count = 3; count <= 12; count += 1) {
    repeated = recovery.noProgress('tool_no_progress', null, {}, { failureFingerprint: 'search-glob' });
  }
  assert.deepEqual(repeated, { continue: false, exhausted: true, count: 12 });
});

test('distinct repeated successful requests do not consume one shared no-progress budget', () => {
  const recovery = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'nudge'] });
  const evidence = (value, requestFingerprint) => ({
    value,
    detail: {
      kind: 'tool_results', checkpoint: 'tool_results_committed',
      summary: { successful_tool_calls: 1, request_fingerprints: [requestFingerprint] },
    },
  });
  const directory = evidence('unchanged-directory-result', 'list-directory-request');
  const file = evidence('unchanged-file-result', 'read-file-request');

  assert.equal(recovery.noProgress('tool_no_progress', directory).progress, true);
  assert.equal(recovery.noProgress('tool_no_progress', file).progress, true);
  assert.equal(recovery.noProgress('tool_no_progress', directory).count, 1);
  assert.equal(recovery.noProgress('tool_no_progress', file).count, 1);
  assert.equal(recovery.noProgress('tool_no_progress', directory).count, 2);
  let repeated;
  for (let count = 3; count <= 12; count += 1) repeated = recovery.noProgress('tool_no_progress', directory);
  assert.deepEqual(repeated, { continue: false, exhausted: true, count: 12 });
});

test('the same observation is fresh progress after an observable workspace revision', () => {
  const recovery = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'nudge'] });
  const items = [{
    request: { toolName: 'web_browse', args: { action: 'navigate', url: 'http://127.0.0.1:4173' } },
    result: { tool_name: 'web_browse', status: 'succeeded', content: 'same rendered page' },
  }];
  const before = toolProgressEvidence(items, [], { stateRevision: 0 });
  const after = toolProgressEvidence(items, [], { stateRevision: 1 });
  assert.equal(recovery.noProgress('tool_no_progress', before).progress, true);
  assert.equal(recovery.noProgress('tool_no_progress', before).count, 1);
  assert.equal(recovery.noProgress('tool_no_progress', after).progress, true);
});

test('a new turn supervisor starts with fresh progress evidence and recovery episodes', () => {
  const evidence = {
    value: 'same-observation',
    detail: {
      kind: 'tool_results', checkpoint: 'tool_results_committed',
      summary: { successful_tool_calls: 1, request_fingerprints: ['same-request'] },
    },
  };
  const firstTurn = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'nudge'] });
  assert.equal(firstTurn.noProgress('tool_no_progress', evidence).progress, true);
  assert.equal(firstTurn.noProgress('tool_no_progress', evidence).count, 1);

  const nextTurn = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'nudge'] });
  assert.equal(nextTurn.noProgress('tool_no_progress', evidence).progress, true);
  assert.equal(nextTurn.actions.length, 0);
});

test('new verified progress settles stale no-progress budgets across categories', () => {
  const recovery = new RecoverySupervisor({ localLimit: 3, ladder: ['nudge', 'nudge'] });
  const unchangedFailure = 'one unresolved reviewed tool outcome';
  assert.equal(recovery.continuation('unresolved_reviewed_tool_outcome', unchangedFailure).progress, true);
  assert.equal(recovery.continuation('unresolved_reviewed_tool_outcome', unchangedFailure).count, 1);

  const toolProgress = recovery.noProgress('tool_no_progress', {
    value: 'unique committed tool result',
    detail: {
      kind: 'tool_results', checkpoint: 'tool_results_committed',
      summary: { successful_tool_calls: 1 },
    },
  });
  assert.equal(toolProgress.progress, true);

  const resumedFailure = recovery.continuation('unresolved_reviewed_tool_outcome', unchangedFailure);
  assert.equal(resumedFailure.count, 1);
  assert.equal(resumedFailure.action.action, 'nudge');
});

function toolCall(id, path) {
  return [
    { type: 'tool_fragment', fragments: [{
      index: 0, id, function: { name: 'fs_read_text', arguments: JSON.stringify({ path }) },
    }] },
    { type: 'terminal', finishReason: 'tool_calls' },
  ];
}

function finishCall(outcome) {
  return [
    { type: 'tool_fragment', fragments: [{
      index: 0, id: `finish-${outcome}`, function: {
        name: 'turn_finish', arguments: JSON.stringify({ outcome }),
      },
    }] },
    { type: 'terminal', finishReason: 'tool_calls' },
  ];
}

test('interactive context usage refreshes after every settled model step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-context-usage-'));
  await writeFile(join(root, 'target.txt'), 'verified evidence', 'utf8');
  let count = 0;
  const provider = { async *stream() {
    count += 1;
    if (count === 1) {
      yield* toolCall('context-read', 'target.txt');
      return;
    }
    yield { type: 'text', text: 'The target was verified.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const output = [];
  const engine = new SessionEngine({
    config: config(root), surface: 'interactive_tui', providerFactory: () => provider,
    modelRuntime: { resolve: async () => ({
      contextWindowTokens: 65_536, outputLimitTokens: 4_096, source: 'fixture',
    }) },
    output: async (record) => output.push(record),
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'context-usage', content: 'Read target.txt.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  const usage = output.filter((record) => record.type === 'context_usage');
  assert.equal(usage.length, 3);
  assert.equal(usage.every((record) => Number.isFinite(record.current_bytes)), true);
  assert.equal(usage.every((record) => Number.isFinite(record.current_estimated_tokens)), true);
  assert.equal(usage.every((record) => record.limit_tokens > 0), true);
  assert.ok(usage[2].current_estimated_tokens >= usage[0].current_estimated_tokens);
});

test('AC-FAIL-04/AC-TOOL-05 accepted cancellation wins over late provider success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-cancel-'));
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const provider = { async *stream(_request, signal) {
    started();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    yield { type: 'text', text: 'late success' };
    yield { type: 'terminal' };
  } };
  const output = [];
  const engine = new SessionEngine({
    config: config(root), providerFactory: () => provider,
    output: async (record) => output.push(record),
  });
  await engine.initialize();
  const turn = engine.submit({ request_id: 'cancel-turn', content: 'Wait' }, 'operator');
  await ready;
  const first = await engine.cancel({ request_id: 'cancel-1' });
  const second = await engine.cancel({ request_id: 'cancel-2' });
  const result = await turn;
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, true);
  assert.equal(result.outcome, 'cancelled');
  assert.equal(output.filter((item) => item.type === 'stream_delta').length, 0);
  assert.equal(output.filter((item) => item.type === 'turn_result').length, 1);
});

test('AC-PROV-05 transient failures retry same step with distinct attempts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-retry-'));
  let count = 0;
  const provider = { async *stream() {
    count += 1;
    if (count < 3) throw new ContractError('provider_transient', 'temporary', true);
    yield { type: 'text', text: 'Recovered.' };
    yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'retry-turn', content: 'Recover' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 3);
  const attempts = engine.lifecycles.snapshot().filter((item) => item.kind === 'provider_attempt');
  assert.deepEqual(attempts.map((item) => item.outcome), ['completed', 'failed', 'failed', 'completed']);
  assert.equal(result.recovery.length, 2);
});

test('AC-PROV-02 reasoning is typed and counted without entering transcript or output text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-reasoning-private-'));
  const secretReasoning = 'private model reasoning must not persist';
  const provider = { async *stream() {
    yield { type: 'reasoning', text: secretReasoning };
    yield { type: 'text', text: 'Public answer.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const output = [];
  const engine = new SessionEngine({
    config: config(root), providerFactory: () => provider, output: async (record) => output.push(record),
    surface: 'interactive_tui',
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'reasoning-private', content: 'Answer' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(result.reasoning_bytes, Buffer.byteLength(secretReasoning));
  assert.equal(JSON.stringify(engine.transcript).includes(secretReasoning), false);
  assert.equal(JSON.stringify(output).includes(secretReasoning), false);
  assert.equal(output.some((item) => item.type === 'state_status' && item.semantic_state === 'reasoning'), true);
});

test('tool continuations retain native reasoning with a bounded output allowance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-opening-action-thinking-'));
  await writeFile(join(root, 'target.txt'), 'verified evidence', 'utf8');
  const requests = [];
  const provider = { async *stream(request) {
    requests.push(request);
    if (requests.length === 1) {
      yield* toolCall('opening-action-read', 'target.txt');
      return;
    }
    yield { type: 'text', text: 'The build can now continue from verified evidence.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'opening-action-thinking', content: 'Build the project after reading target.txt.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(requests.map((request) => request.reasoningMode), [undefined, undefined]);
  assert.equal(requests[1].maxOutputTokens, 32_000);
});

test('read-only analytical turns retain configured opening-step reasoning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-opening-analysis-thinking-'));
  const requests = [];
  const provider = { async *stream(request) {
    requests.push(request);
    yield { type: 'text', text: 'Analysis complete.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'opening-analysis-thinking', content: 'Inspect and explain the repository structure.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(requests[0].reasoningMode, undefined);
});

test('reasoning-only output receives one reasoning-preserving checkpoint retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-reasoning-empty-'));
  const requests = [];
  const provider = { async *stream(request) {
    requests.push(request);
    if (requests.length === 1) {
      yield { type: 'reasoning', text: 'hidden reasoning without a final answer' };
      yield { type: 'terminal', finishReason: 'stop' };
      return;
    }
    yield { type: 'text', text: 'Visible answer after the bounded fallback.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'reasoning-empty', content: 'Answer visibly.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].reasoningMode, undefined);
  assert.equal(requests[1].reasoningMode, undefined);
  assert.equal(requests[1].messages.find((message) => message.reasoning_content)?.reasoning_content,
    'hidden reasoning without a final answer');
  assert.equal(result.text, 'Visible answer after the bounded fallback.');
  assert.deepEqual(result.recovery.map((item) => item.action), ['retry_reasoning_to_action']);
});

test('reasoning truncated at the output ceiling gets one reasoning-preserving action retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-reasoning-truncated-'));
  const requests = [];
  const provider = { async *stream(request) {
    requests.push(request);
    if (requests.length === 1) {
      yield { type: 'reasoning', text: 'long but potentially useful reasoning' };
      yield { type: 'terminal', finishReason: 'length' };
      return;
    }
    yield { type: 'text', text: 'Visible action after the bounded reasoning retry.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'reasoning-truncated', content: 'Act after reasoning.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(requests.map((request) => request.reasoningMode), [undefined, undefined]);
  assert.equal(requests.every((request) => request.maxOutputTokens === 32_000), true);
  assert.deepEqual(result.recovery.map((item) => item.action), ['retry_reasoning_to_action']);
});

test('reasoning checkpoint retry occurs once before non-terminal empty-completion recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-reasoning-empty-bounded-'));
  const modes = [];
  const provider = { async *stream(request) {
    modes.push(request.reasoningMode);
    if (modes.length === 1) yield { type: 'reasoning', text: 'hidden only' };
    if (modes.length > 4) yield { type: 'text', text: 'Visible answer after operator guidance.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'reasoning-empty-bounded', content: 'Answer visibly.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(modes, [undefined, undefined, undefined, undefined, undefined]);
  assert.equal(engine.state.transitions.some((item) => item.to === 'awaiting_attention'), false);
  assert.deepEqual(result.recovery.map((item) => item.action), [
    'retry_reasoning_to_action', 'retry_provider_completion',
    'retry_provider_completion', 'retry_provider_completion',
  ]);
});

test('AC-FAIL-06 provider size rejection compacts once and never resends unchanged context', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-provider-overflow-'));
  const sizes = [];
  const provider = { async *stream(request) {
    sizes.push(Buffer.byteLength(JSON.stringify(request.messages)));
    if (sizes.length === 1) throw new ContractError('provider_context_limit', 'too large');
    yield { type: 'text', text: 'Recovered after provider-directed compaction.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  for (let index = 0; index < 200; index += 1) {
    engine.transcript.push({ type: 'message', role: 'assistant', content: `${index}:${'x'.repeat(2000)}`, trust: 'model' });
  }
  const result = await engine.submit({ request_id: 'provider-overflow', content: 'Continue' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(sizes.length, 2);
  assert.ok(sizes[1] < sizes[0]);
  const recovery = result.recovery.filter((item) => item.action === 'compact_context_limit');
  assert.equal(recovery.length, 1);
  assert.equal(recovery[0].scale, 0.75);
});

test('provider overflow pressure scaling uses advertised parallel capacity only after rejection', () => {
  assert.equal(contextPressureScale({ parallelCapacity: 1 }), 0.75);
  assert.equal(contextPressureScale({ parallelCapacity: 2 }), 0.5);
  assert.equal(contextPressureScale({ parallelCapacity: 4 }), 0.25);
  assert.equal(contextPressureScale({ parallelCapacity: 16 }), 0.125);
});

test('AC-FAIL-06 repeated provider size rejection stops when no smaller request evidence exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-provider-overflow-stop-'));
  let calls = 0;
  const provider = { async *stream() {
    calls += 1;
    throw new ContractError('provider_context_limit', 'still too large');
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'provider-overflow-stop', content: 'Continue' }, 'operator');
  assert.equal(result.outcome, 'failed');
  assert.equal(result.failure.code, 'provider_context_limit');
  assert.equal(calls, 1);
});

test('AC-FAIL-06 a second provider size recovery requires and produces a smaller request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-provider-overflow-twice-'));
  const sizes = [];
  const provider = { async *stream(request) {
    sizes.push(Buffer.byteLength(JSON.stringify(request.messages)));
    if (sizes.length < 3) throw new ContractError('provider_context_limit', 'still too large');
    yield { type: 'text', text: 'Recovered after a second evidence-gated compaction.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  for (let index = 0; index < 200; index += 1) {
    engine.transcript.push({
      type: 'message', role: 'assistant', content: `${index}:${'文'.repeat(2_000)}`, trust: 'model',
    });
  }
  const result = await engine.submit({ request_id: 'provider-overflow-twice', content: 'Continue' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(sizes.length, 3);
  assert.ok(sizes[1] < sizes[0]);
  assert.ok(sizes[2] < sizes[1]);
  const recovery = result.recovery.filter((item) => item.action === 'compact_context_limit');
  assert.deepEqual(recovery.map((item) => item.scale), [0.75, 0.375]);
  assert.ok(recovery[1].estimated_input_tokens < recovery[1].previous_estimated_input_tokens);
});

test('AC-FAIL-02 idle deadline is distinct and cancels a partial stalled stream', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-timeout' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  let observedAbort = false;
  const provider = { async *stream(_request, signal) {
    yield { type: 'text', text: 'partial' };
    await new Promise((resolve) => signal.addEventListener('abort', () => {
      observedAbort = true;
      resolve();
    }, { once: true }));
  } };
  const active = {
    turnId: 'turn-timeout', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false,
    stepText: '', toolAssembler: new ToolCallAssembler(),
    providerTerminal: false, recovery: new RecoverySupervisor(),
  };
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => undefined, recordRecovery: async () => undefined,
  });
  await assert.rejects(
    runner.run(provider, {}, { overallMs: 1000, firstTokenMs: 50, idleMs: 5 }, active),
    { code: 'provider_idle_timeout' },
  );
  assert.equal(observedAbort, true);
  assert.equal(active.stepText, 'partial');
});

test('reasoning chunks count as provider activity throughout a long productive generation', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-reasoning-activity' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  const active = {
    turnId: 'turn-reasoning-activity', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false, stepText: '',
    toolAssembler: new ToolCallAssembler(), providerTerminal: false,
    recovery: new RecoverySupervisor(), reasoningBytes: 0, stepReasoningBytes: 0,
    usage: null, finishReason: null,
  };
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => undefined, recordRecovery: async () => undefined,
  });
  const provider = { async *stream() {
    for (let index = 0; index < 6; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 4));
      yield { type: 'reasoning', text: `private-${index}` };
    }
    yield { type: 'text', text: 'completed' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };

  await runner.run(provider, {}, { overallMs: 250, firstTokenMs: 20, idleMs: 10 }, active);
  assert.equal(active.stepText, 'completed');
  assert.ok(active.reasoningBytes > 0);
});

test('provider streaming stops after a second complete equivalent tool call', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-duplicate-stream' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  const active = {
    turnId: 'turn-duplicate-stream', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false, stepText: '',
    toolAssembler: new ToolCallAssembler(), providerTerminal: false,
    recovery: new RecoverySupervisor(), reasoningBytes: 0, stepReasoningBytes: 0,
    usage: null, finishReason: null,
  };
  const telemetry = [];
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => undefined, recordRecovery: async () => undefined,
    telemetry: { record: (name, outcome, detail) => telemetry.push({ name, outcome, detail }) },
  });
  const provider = { async *stream() {
    yield { type: 'tool_fragment', fragments: [{
      index: 0, id: 'duplicate-0', function: { name: 'fs_write_text', arguments: '{"path":"capture.mjs","content":"same"}' },
    }] };
    yield { type: 'tool_fragment', fragments: [{
      index: 1, id: 'duplicate-1', function: { name: 'fs_write_text', arguments: '{"content":"same","path":"capture.mjs"}' },
    }] };
    yield { type: 'text', text: 'must not be consumed' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  await runner.run(provider, {}, { overallMs: null, firstTokenMs: 50, idleMs: 50 }, active);
  assert.equal(active.stepText, '');
  assert.equal(active.providerTerminal, true);
  assert.equal(active.finishReason, 'tool_calls');
  assert.equal(active.toolAssembler.hasEquivalentCompleteCalls, true);
  assert.ok(telemetry.some((item) => item.name === 'provider.tool_stream'
    && item.detail.reason === 'equivalent_complete_tool_call'));
});

test('provider retries tool identity drift before any assembled call can execute', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-identity-drift' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  const active = {
    turnId: 'turn-identity-drift', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false, stepText: '',
    toolAssembler: new ToolCallAssembler(), providerTerminal: false,
    recovery: new RecoverySupervisor(), reasoningBytes: 0, stepReasoningBytes: 0,
    usage: null, finishReason: null,
  };
  let attempts = 0; let settlements = 0; const recoveries = [];
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => { settlements += 1; },
    recordRecovery: async (action) => recoveries.push(action),
  });
  const provider = { async *stream() {
    attempts += 1;
    if (attempts === 1) {
      yield { type: 'tool_fragment', fragments: [{
        index: 0, id: 'drift-a', function: { name: 'fs_read', arguments: '{"path":' },
      }] };
      yield { type: 'tool_fragment', fragments: [{
        index: 0, id: 'drift-b', function: { name: '', arguments: '"README.md"}' },
      }] };
      return;
    }
    yield { type: 'tool_fragment', fragments: [{
      index: 0, id: 'stable-call', function: { name: 'fs_read', arguments: '{"path":"README.md"}' },
    }] };
    yield { type: 'terminal', finishReason: 'tool_calls' };
  } };

  await runner.run(provider, {}, { overallMs: null, firstTokenMs: 50, idleMs: 50 }, active);

  assert.equal(attempts, 2);
  assert.equal(settlements, 1);
  assert.equal(recoveries[0].category, 'tool_identity_drift');
  assert.equal(active.toolAssembler.size, 1);
  assert.equal(active.toolAssembler.complete()[0].providerCallId, 'stable-call');
});

test('an unset overall route deadline does not create an immediate timeout', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-unbounded' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  const active = {
    turnId: 'turn-unbounded', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false, stepText: '',
    toolAssembler: new ToolCallAssembler(), providerTerminal: false,
    recovery: new RecoverySupervisor(), reasoningBytes: 0, stepReasoningBytes: 0,
    usage: null, finishReason: null,
  };
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => undefined, recordRecovery: async () => undefined,
  });
  const provider = { async *stream() {
    await new Promise((resolve) => setTimeout(resolve, 10));
    yield { type: 'text', text: 'completed' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  await runner.run(provider, {}, { overallMs: null, firstTokenMs: 50, idleMs: 50 }, active);
  assert.equal(active.stepText, 'completed');
});

test('successful trusted-local health probes renew the default silent-stream lease', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-health-probe' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  const active = {
    turnId: 'turn-health-probe', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false, stepText: '',
    toolAssembler: new ToolCallAssembler(), providerTerminal: false,
    recovery: new RecoverySupervisor(), reasoningBytes: 0, stepReasoningBytes: 0,
    usage: null, finishReason: null, providerResource: 'local', modelName: 'slow-model',
  };
  const events = [];
  let probes = 0;
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => undefined, recordRecovery: async () => undefined,
    healthProbeIntervalMs: 8, healthProbeTimeoutMs: 5,
    telemetry: { record: (name, outcome) => events.push([name, outcome]) },
  });
  const provider = {
    profile: { trustZone: 'loopback' },
    health: async () => { probes += 1; return true; },
    async *stream() {
      yield { type: 'text', text: 'working' };
      await new Promise((resolve) => setTimeout(resolve, 55));
      yield { type: 'text', text: 'completed' };
      yield { type: 'terminal', finishReason: 'stop' };
    },
  };
  await runner.run(provider, {}, {
    overallMs: 200, firstTokenMs: 20, idleMs: 20,
    renewFirstTokenOnHealth: true, renewIdleOnHealth: true,
  }, active);
  assert.equal(active.stepText, 'workingcompleted');
  assert.ok(probes >= 3);
  assert.ok(events.some(([name, outcome]) => name === 'provider.health' && outcome === 'succeeded'));
});

test('failed trusted-local health probes do not renew a silent-stream lease', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-failed-health-probe' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  const active = {
    turnId: 'turn-failed-health-probe', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false, stepText: '',
    toolAssembler: new ToolCallAssembler(), providerTerminal: false,
    recovery: new RecoverySupervisor(), reasoningBytes: 0, stepReasoningBytes: 0,
    usage: null, finishReason: null, providerResource: 'local', modelName: 'slow-model',
  };
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => undefined, recordRecovery: async () => undefined,
    healthProbeIntervalMs: 8, healthProbeTimeoutMs: 5,
  });
  const provider = {
    profile: { trustZone: 'loopback' },
    health: async () => { throw Object.assign(new Error('offline probe'), { code: 'ECONNREFUSED' }); },
    async *stream() {
      yield { type: 'text', text: 'working' };
      await new Promise((resolve) => setTimeout(resolve, 55));
      yield { type: 'text', text: 'late' };
    },
  };
  await assert.rejects(runner.run(provider, {}, {
    overallMs: 200, firstTokenMs: 20, idleMs: 20,
    renewFirstTokenOnHealth: true, renewIdleOnHealth: true,
  }, active), { code: 'provider_idle_timeout' });
  assert.equal(active.stepText, 'working');
});

test('explicit trusted-local idle deadlines are not renewed by successful health probes', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-explicit-idle' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  const active = {
    turnId: 'turn-explicit-idle', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false, stepText: '',
    toolAssembler: new ToolCallAssembler(), providerTerminal: false,
    recovery: new RecoverySupervisor(), reasoningBytes: 0, stepReasoningBytes: 0,
    usage: null, finishReason: null, providerResource: 'local', modelName: 'slow-model',
  };
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => undefined, recordRecovery: async () => undefined,
    healthProbeIntervalMs: 8, healthProbeTimeoutMs: 5,
  });
  const provider = {
    profile: { trustZone: 'loopback' }, health: async () => true,
    async *stream() {
      yield { type: 'text', text: 'working' };
      await new Promise((resolve) => setTimeout(resolve, 55));
      yield { type: 'text', text: 'late' };
    },
  };
  await assert.rejects(runner.run(provider, {}, {
    overallMs: 200, firstTokenMs: 20, idleMs: 20,
    renewFirstTokenOnHealth: false, renewIdleOnHealth: false,
  }, active), { code: 'provider_idle_timeout' });
  assert.equal(active.stepText, 'working');
});

test('provider cache observation is scoped to the successful transport attempt', async () => {
  const state = new StateAuthority();
  state.transition('preparing_turn', { trigger: 'test', turnId: 'turn-cache-usage' });
  const lifecycles = new LifecycleRegistry();
  const turn = lifecycles.start('turn');
  const step = lifecycles.start('model_step', turn.id);
  const active = {
    turnId: 'turn-cache-usage', stepId: step.id, attemptId: null,
    controller: new AbortController(), cancelled: false, stepText: '',
    toolAssembler: new ToolCallAssembler(), providerTerminal: false,
    recovery: new RecoverySupervisor(), reasoningBytes: 0, stepReasoningBytes: 0,
    usage: { prompt_cache_hit_tokens: 1024 }, finishReason: null,
    providerResource: 'fallback', modelName: 'qwen', sessionId: 'session-cache-usage',
  };
  let observed;
  const runner = new ProviderRunner({
    state, lifecycles, publish: async () => undefined,
    acceptText: async (text) => { active.stepText += text; },
    settleAttempt: async () => undefined, recordRecovery: async () => undefined,
    reliability: {
      localRetryLimit: () => 1,
      observeProviderUsage: (_route, usage) => { observed = usage; },
    },
  });
  const provider = { async *stream() {
    yield { type: 'text', text: 'completed' };
    yield { type: 'terminal', finishReason: 'stop', usage: { prompt_cache_hit_tokens: 0 } };
  } };

  await runner.run(provider, {}, { overallMs: null, firstTokenMs: 50, idleMs: 50 }, active);
  assert.deepEqual(observed, { prompt_cache_hit_tokens: 0 });
  assert.deepEqual(active.usage, { prompt_cache_hit_tokens: 1024 });
});

test('content-free completions wait, change the recovery request, and preserve the turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-empty-'));
  let count = 0;
  let healthChecks = 0;
  const requests = [];
  const provider = { profile: { trustZone: 'loopback' }, async health() { healthChecks += 1; return true; }, async *stream(request) {
    requests.push(request);
    count += 1;
    if (count > 3) yield { type: 'text', text: 'Completed after provider recovery.' };
    yield { type: 'terminal' };
  } };
  const output = [];
  const engine = new SessionEngine({
    config: config(root), providerFactory: () => provider,
    output: async (record) => output.push(record),
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'empty-turn', content: 'Produce output' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 4);
  assert.equal(healthChecks, 3);
  assert.equal(result.recovery.length, 3);
  assert.equal(output.some((record) => record.delta_type === 'recovery_attention'), false);
  const systemMessages = requests.slice(1).map((request) => request.messages[0].content);
  assert.equal(new Set(systemMessages).size, systemMessages.length);
  assert.match(systemMessages[0], /Provider recovery attempt 1/u);
});

test('an unhealthy provider cannot hold content-free recovery beyond the turn wall clock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-empty-deadline-'));
  let streams = 0;
  let probes = 0;
  const provider = {
    profile: { trustZone: 'loopback' },
    async health() { probes += 1; return false; },
    async *stream() { streams += 1; yield { type: 'terminal' }; },
  };
  const engine = new SessionEngine({
    config: config(root, 'ephemeral', { recovery: { turn_wall_clock_ms: 1000 } }),
    providerFactory: () => provider,
  });
  await engine.initialize();
  // The cancel is only a hang guard. Give a loaded test host enough slack for the
  // one-second wall-clock boundary to settle before the guard owns the outcome.
  const timer = setTimeout(() => engine.cancel({ request_id: 'empty-deadline-cancel' }), 10000);
  try {
    const result = await engine.submit({ request_id: 'empty-deadline-turn', content: 'Produce output' }, 'operator');
    assert.equal(result.outcome, 'limit_reached');
    assert.equal(result.failure?.exhaustion_category, 'turn_wall_clock_limit');
    assert.equal(streams, 1);
    assert.ok(probes >= 1);
  } finally {
    clearTimeout(timer);
  }
});

test('an unusable primary completion does not cross into another role', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-empty-route-fallback-'));
  const calls = [];
  const providers = {
    primary: { async *stream() {
      calls.push('primary');
      yield { type: 'terminal', finishReason: 'stop' };
    } },
    fallback: { async *stream() {
      calls.push('fallback');
      yield { type: 'text', text: 'Completed on the fallback route.' };
      yield { type: 'terminal', finishReason: 'stop' };
    } },
  };
  const manifest = resolveManifest({
    persistence: 'ephemeral', workspace_root: root,
    providers: [
      { id: 'primary', endpoint: 'http://127.0.0.1:9001/v1', model: 'primary-model', trust_zone: 'loopback', capabilities: { tools: true } },
      { id: 'fallback', endpoint: 'http://127.0.0.1:9002/v1', model: 'fallback-model', trust_zone: 'loopback', capabilities: { tools: true } },
    ],
    routes: {
      primary: { provider_id: 'primary', budget: 2 },
      subagent: { provider_id: 'fallback' },
    },
  });
  const engine = new SessionEngine({ config: manifest, providerFactory: (profile) => providers[profile.id] });
  await engine.initialize();
  // Why: no fallback candidate exists, so the content-free completion parks in a
  // bounded wait. The explicit cancel keeps this test finite.
  const timer = setTimeout(() => engine.cancel({ request_id: 'empty-fallback-cancel' }), 5_000);
  try {
    const result = await engine.submit({ request_id: 'empty-fallback-turn', content: 'Complete the request.' }, 'operator');
    assert.equal(calls.every((call) => call === 'primary'), true);
    assert.ok(result.outcome === 'completed' || result.outcome === 'failed' || result.outcome === 'limit_reached'
      || result.outcome === 'cancelled');
  } finally {
    clearTimeout(timer);
  }
  assert.equal(engine.state.transitions.some((item) => item.trigger === 'empty_route_fallback'), false);
});

test('a context rejection receives a compacted request while the primary keeps its own context', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-fallback-context-'));
  const dispatched = [];
  let rejectOnce = true;
  const providers = {
    primary: {
      runtimeSnapshot: async () => ({ contextWindowTokens: 32_768, outputLimitTokens: 1_024, source: 'fixture' }),
      async *stream(request) {
        const bytes = Buffer.byteLength(JSON.stringify(request.messages));
        dispatched.push({ route: 'primary', bytes, continuation: request.responseFormat?.json_schema?.name === 'nna_continuation' });
        // Why: reject the first dispatched step once, so the assertion measures the
        // compacted retry against the request the server actually refused.
        if (rejectOnce && request.responseFormat?.json_schema?.name !== 'nna_continuation') {
          rejectOnce = false;
          throw new ContractError('provider_context_limit', 'server rejected context', false);
        }
        if (request.responseFormat?.json_schema?.name === 'nna_continuation') {
          yield { type: 'text', text: JSON.stringify({
            completed_work: ['Preserved earlier conversation'], open_questions: [], next_actions: ['Continue the task'],
          }) };
          yield { type: 'terminal', finishReason: 'stop' };
          return;
        }
        dispatched.push({ route: 'primary', bytes, messages: request.messages.length, schema: request.responseFormat?.json_schema?.name ?? null });
        yield { type: 'text', text: 'The primary completed the request.' };
        yield* finishCall('completed');
      },
    },
  };
  const manifest = resolveManifest({
    persistence: 'ephemeral', workspace_root: root,
    providers: [
      { id: 'primary', endpoint: 'http://127.0.0.1:9001/v1', model: 'primary-model', trust_zone: 'loopback', capabilities: { tools: true } },
    ],
    routes: { primary: { provider_id: 'primary', budget: 2 } },
  });
  const engine = new SessionEngine({ config: manifest, providerFactory: (profile) => providers[profile.id] });
  await engine.initialize();
  for (let index = 0; index < 100; index += 1) {
    engine.transcript.push({ type: 'message', role: 'assistant', content: `${index}:${'x'.repeat(1_000)}`,
      trust: 'model', turnId: `historical-${index}` });
  }
  const result = await engine.submit({ request_id: 'fallback-context', content: 'Continue the task.' }, 'operator');
  assert.equal(result.outcome, 'completed', JSON.stringify({ failure: result.failure, recovery: result.recovery, dispatched }));
  assert.equal(engine.transcript.some((item) => item.type === 'compaction'), true, JSON.stringify(result.recovery));
});

test('a primary context rejection replans against the same primary model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-fallback-provider-limit-'));
  let primaryCalls = 0;
  const providers = {
    primary: {
      runtimeSnapshot: async () => ({ contextWindowTokens: 32_768, outputLimitTokens: 1_024, source: 'fixture' }),
      async *stream(request) {
        if (request.responseFormat?.json_schema?.name === 'nna_continuation') {
          yield { type: 'text', text: JSON.stringify({
            completed_work: ['Earlier context retained'], open_questions: [], next_actions: ['Continue'],
          }) };
          yield { type: 'terminal', finishReason: 'stop' };
          return;
        }
        primaryCalls += 1;
        if (primaryCalls === 1) throw new ContractError('provider_context_limit', 'server rejected context', false);
        yield { type: 'text', text: 'Recovered after compaction.' };
        yield* finishCall('completed');
      },
    },
  };
  const manifest = resolveManifest({
    persistence: 'ephemeral', workspace_root: root,
    providers: [
      { id: 'primary', endpoint: 'http://127.0.0.1:9001/v1', model: 'primary-model', trust_zone: 'loopback', capabilities: { tools: true } },
    ],
    routes: { primary: { provider_id: 'primary', budget: 2 } },
  });
  const engine = new SessionEngine({ config: manifest, providerFactory: (profile) => providers[profile.id] });
  await engine.initialize();
  for (let index = 0; index < 50; index += 1) {
    engine.transcript.push({ type: 'message', role: 'assistant', content: `${index}:${'x'.repeat(500)}`,
      trust: 'model', turnId: `historical-${index}` });
  }
  const result = await engine.submit({ request_id: 'fallback-server-limit', content: 'Continue.' }, 'operator');
  assert.equal(result.outcome, 'completed', JSON.stringify(result.failure));
  // 20261025-1 tier-first pressure: the context-limit retry runs under a reduced tier
  // projection, and the compaction hint directs the model to continue from the
  // preserved task, so completion supervision gives the restored context one worked
  // step before accepting the declaration: reject + supervised retry + final step.
  assert.equal(primaryCalls, 3);
  assert.equal(engine.lastContextMeasurement.windowTokens, 32_768);
  assert.equal(result.recovery.some((item) => item.action === 'compact_context_limit'), true);
});

test('authenticated steering wakes an empty-completion wait and resets its episode', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-empty-steering-'));
  const requests = [];
  const provider = { async *stream(request) {
    requests.push(request);
    if (requests.length > 1) yield { type: 'text', text: 'Continued with the new direction.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const operation = engine.submit({ request_id: 'empty-steering-turn', content: 'Start the request.' }, 'operator');
  await waitForEngineState(engine, 'recovering');
  await engine.steer({ request_id: 'empty-steering', content: 'Use this additional constraint.' }, 'operator');
  const result = await operation;
  assert.equal(result.outcome, 'completed');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].messages.some((message) => message.role === 'user'
    && message.content === 'Use this additional constraint.'), true);
  assert.equal(result.recovery.filter((item) => item.action === 'retry_provider_completion').length, 1);
});

test('operator cancellation wakes an empty-completion recovery wait immediately', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-attention-cancel-'));
  const provider = { async *stream() { yield { type: 'terminal' }; } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const operation = engine.submit({ request_id: 'attention-cancel-turn', content: 'Produce output' }, 'operator');
  await waitForEngineState(engine, 'recovering');
  await engine.cancel({ request_id: 'attention-cancel' });
  const result = await operation;
  assert.equal(result.outcome, 'cancelled');
  assert.equal(engine.state.state, 'idle');
  assert.equal(engine.active, null);
});

test('failed recovery journal append closes its child before terminal turn settlement', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-recovery-append-fail-'));
  const provider = { async *stream() { yield { type: 'terminal', finishReason: 'stop' }; } };
  const engine = new RuntimeSessionEngine({
    config: config(root, 'durable'), providerFactory: () => provider,
    storeRoot: join(root, 'sessions'),
  });
  // Why: a durable engine holds an open journal handle. Without a shutdown the
  // handle is reclaimed by garbage collection after the test ends, which the
  // runner reports as an error and which can mask a real failure.
  try {
    await engine.initialize();
    const append = engine.store.append.bind(engine.store);
    engine.store.append = async (type, payload) => {
      if (type === 'recovery_decision') throw new Error('simulated recovery journal failure');
      return append(type, payload);
    };

    const result = await engine.submit({ request_id: 'recovery-append-fail', content: 'Reply.' }, 'operator');

    assert.equal(result.outcome, 'failed');
    assert.equal(engine.state.state, 'idle');
    assert.equal(engine.active, null);
    const lifecycles = engine.lifecycles.snapshot();
    assert.equal(lifecycles.filter((item) => item.outcome === null).length, 0);
    assert.equal(lifecycles.filter((item) => item.kind === 'recovery' && item.outcome === 'failed').length, 1);
    const { records } = await engine.store.readRecords();
    assert.equal(records.filter((item) => item.type === 'turn_outcome').length, 1);
  } finally { await engine.shutdown({ request_id: 'shutdown-append-fail' }).catch(() => undefined); }
});

test('failed recovery start publication closes its child before terminal turn settlement', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-recovery-publish-fail-'));
  const provider = { async *stream() { yield { type: 'terminal', finishReason: 'stop' }; } };
  const engine = new RuntimeSessionEngine({
    config: config(root, 'durable'), providerFactory: () => provider,
    storeRoot: join(root, 'sessions'),
  });
  // Why: a durable engine holds an open journal handle; without a shutdown the
  // handle is reclaimed by garbage collection after the test ends.
  try {
    await engine.initialize();
    const dispatch = engine.events.dispatch.bind(engine.events);
    engine.events.dispatch = async (event, signal) => {
      if (event.event_name === 'recovery.started') throw new Error('simulated recovery publication failure');
      return dispatch(event, signal);
    };

    const result = await engine.submit({ request_id: 'recovery-publish-fail', content: 'Reply.' }, 'operator');

    assert.equal(result.outcome, 'failed');
    assert.equal(engine.state.state, 'idle');
    assert.equal(engine.active, null);
    const lifecycles = engine.lifecycles.snapshot();
    assert.equal(lifecycles.filter((item) => item.outcome === null).length, 0);
    assert.equal(lifecycles.filter((item) => item.kind === 'recovery' && item.outcome === 'failed').length, 1);
    const { records } = await engine.store.readRecords();
    assert.equal(records.filter((item) => item.type === 'turn_outcome').length, 1);
  } finally { await engine.shutdown({ request_id: 'shutdown-publish-fail' }).catch(() => undefined); }
});

test('empty continuation recovery preserves a useful committed checkpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-empty-partial-'));
  await writeFile(join(root, 'target.txt'), 'verified evidence', 'utf8');
  let count = 0;
  const checkpoint = 'Verified checkpoint: the requested target was read successfully. The remaining step is to explain the result to the operator with the evidence already collected.';
  const provider = { async *stream() {
    count += 1;
    if (count === 1) {
      yield { type: 'text', text: checkpoint };
      yield* toolCall('partial-handoff-read', 'target.txt');
      return;
    }
    if (count > 4) yield { type: 'text', text: 'Explanation completed after operator direction.' };
    yield { type: 'terminal' };
  } };
  const output = [];
  const engine = new SessionEngine({
    config: config(root), providerFactory: () => provider,
    output: async (record) => output.push(record),
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'empty-partial-turn', content: 'Read and explain target.txt.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 5);
  assert.equal(output.filter((record) => record.type === 'turn_result').length, 1);
  assert.equal(output.some((record) => record.delta_type === 'recovery_attention'), false);
  assert.ok(engine.transcript.some((record) => record.role === 'assistant' && record.content === checkpoint));
});

test('AC-PROD-03 malformed small-model tool arguments become an in-band repair opportunity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-malformed-repair-'));
  await writeFile(join(root, 'target.txt'), 'verified', 'utf8');
  let count = 0;
  const provider = { async *stream(request) {
    count += 1;
    if (count === 1) {
      yield { type: 'tool_fragment', fragments: [{
        index: 0, id: 'malformed-call', function: { name: 'fs_read_text', arguments: '{"path":' },
      }] };
      yield { type: 'terminal' };
      return;
    }
    if (count === 2) {
      const failure = request.messages.find((item) => item.role === 'tool' && item.tool_call_id === 'malformed-call');
      assert.match(failure.content, /tool_arguments_malformed/u);
      yield* toolCall('corrected-call', 'target.txt');
      return;
    }
    yield { type: 'text', text: 'The corrected read verified the target.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'malformed-repair', content: 'Inspect the requested file.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 3);
  const invalid = engine.transcript.find((item) => item.type === 'tool_result'
    && item.reasonCode === 'tool_arguments_malformed');
  assert.equal(invalid.toolLifecycleStatus, 'invalid_request');
  assert.equal(invalid.reasonCode, 'tool_arguments_malformed');
});

test('output-truncated tool arguments enable one bounded reasoning-off action repair', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-truncated-action-repair-'));
  await writeFile(join(root, 'target.txt'), 'verified', 'utf8');
  const requests = [];
  const provider = { async *stream(request) {
    requests.push(request);
    if (requests.length === 1) {
      yield { type: 'tool_fragment', fragments: [{
        index: 0, id: 'truncated-call', function: { name: 'fs_read_text', arguments: '{"path":' },
      }] };
      yield { type: 'usage', usage: { completion_tokens: 32_000, total_tokens: 32_100 } };
      yield { type: 'terminal', finishReason: 'tool_calls' };
      return;
    }
    if (requests.length === 2) {
      assert.equal(request.reasoningMode, 'off');
      assert.equal(request.maxOutputTokens, 16_000);
      yield* toolCall('corrected-call', 'target.txt');
      return;
    }
    assert.equal(request.reasoningMode, undefined);
    yield { type: 'text', text: 'The corrected read verified the target.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'truncated-action-repair', content: 'Inspect the requested file.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(requests.length, 3);
  const repair = engine.active?.toolConstraints?.find((item) => item.kind === 'action_repair');
  assert.equal(repair, undefined);
  assert.equal(engine.transcript.some((item) => item.reasonCode === 'tool_arguments_truncated'), true);
});

test('AC-PROD-03/AC-TURN-10 truncated useful output is preserved and continued', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-truncated-output-'));
  let count = 0;
  const provider = { async *stream(request) {
    count += 1;
    if (count === 1) {
      yield { type: 'text', text: 'Useful partial analysis: ' };
      yield { type: 'metadata', finishReason: 'length' };
      yield { type: 'terminal' };
      return;
    }
    assert.ok(request.messages.some((item) => item.role === 'assistant' && item.content === 'Useful partial analysis: '));
    yield { type: 'text', text: 'analysis completed.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'truncated-turn', content: 'Analyze this.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 2);
  assert.equal(engine.transcript.some((item) => item.role === 'assistant' && item.partial === true), true);
  assert.equal(result.recovery[0].action, 'retry_continuation');
});

test('AC-PROD-03/AC-TURN-10 prolonged output-ceiling truncation parks in attention instead of consuming the step ceiling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-truncation-bound-'));
  let calls = 0;
  const RESUME = 'Resume from the preserved analysis.';
  const provider = { async *stream(request) {
    calls += 1;
    if (request.messages.some((message) => message.role === 'user' && message.content === RESUME)) {
      yield { type: 'text', text: 'The preserved analysis was resumed and is complete.' };
      yield { type: 'terminal', finishReason: 'stop' };
      return;
    }
    yield { type: 'text', text: `Partial analysis with a distinct discarded tail ${calls}: ${'item'.padEnd(96, '-')}` };
    yield { type: 'metadata', finishReason: 'length' };
    yield { type: 'terminal' };
  } };
  const output = [];
  const engine = new SessionEngine({
    config: config(root, 'ephemeral', {
      recovery: { max_model_steps: 16, local_retry_limit: 3, ladder: ['nudge', 'nudge'] },
    }),
    providerFactory: () => provider,
    output: async (record) => output.push(record),
  });
  await engine.initialize();
  const turn = engine.submit({ request_id: 'truncation-bound-turn', content: 'Analyze the involved services.' }, 'operator');
  await waitForEngineState(engine, 'awaiting_attention');
  const parkedCalls = calls;
  await engine.steer({ request_id: 'truncation-resume', content: RESUME }, 'operator');
  const result = await turn;
  assert.equal(result.outcome, 'completed');
  assert.equal(parkedCalls, 4);
  assert.equal(calls, 5);
  assert.equal(engine.state.transitions.some((item) => item.to === 'awaiting_attention'), true);
  assert.equal(output.some((record) => record.delta_type === 'recovery_attention'), true);
  assert.deepEqual(result.recovery.map((item) => item.action), ['retry_continuation', 'nudge', 'nudge']);
  assert.ok(engine.transcript.some((item) => item.role === 'assistant' && item.partial === true));
});

test('a settled tool turn accepts one clean final response without a declaration round trip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-retained-terminal-response-'));
  await writeFile(join(root, 'target.txt'), 'verified evidence', 'utf8');
  const requests = [];
  const output = [];
  const finalText = 'The requested inspection is complete. The target contains verified evidence.';
  const provider = { async *stream(request) {
    requests.push(request);
    if (requests.length === 1) {
      yield* toolCall('retained-response-read', 'target.txt');
      return;
    }
    if (requests.length === 2) {
      yield { type: 'text', text: finalText };
      yield { type: 'terminal', finishReason: 'stop' };
      return;
    }
    throw new Error('a settled clean response must not trigger another provider request');
  } };
  const engine = new RuntimeSessionEngine({
    config: config(root), providerFactory: () => provider,
    hookRoot: join(root, 'hooks'),
    output: async (record) => output.push(record),
  });
  await engine.initialize();

  const result = await engine.submit({ request_id: 'retained-response', content: 'Inspect target.txt.' }, 'operator');

  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, finalText);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].toolChoice, undefined);
  assert.equal(result.completion_evidence.tool_requests, 1);
  assert.equal(result.completion_evidence.succeeded, 1);
  assert.equal(output.filter((item) => item.type === 'stream_delta'
    && item.text === finalText).length, 1);
  assert.deepEqual(engine.transcript.filter((item) => item.type === 'message'
    && item.role === 'assistant').map((item) => ({ content: item.content, partial: item.partial })), [
    { content: finalText, partial: false },
  ]);
});

test('a provider-mislabeled output ceiling cannot complete on a future-action pledge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-mislabeled-ceiling-'));
  const requests = [];
  const provider = { async *stream(request) {
    requests.push(request);
    if (requests.length === 1) {
      yield { type: 'reasoning', text: 'A long internal plan that consumed the completion allowance.' };
      yield { type: 'text', text: 'Before writing the files, let me verify the exact API details.' };
      yield { type: 'usage', usage: { prompt_tokens: 100, completion_tokens: 32_000, total_tokens: 32_100 } };
      yield { type: 'terminal', finishReason: 'stop' };
      return;
    }
    assert.ok(request.messages.some((item) => item.role === 'assistant'
      && item.content === 'Before writing the files, let me verify the exact API details.'));
    yield { type: 'text', text: 'The requested implementation is complete and verified.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'mislabeled-ceiling', content: 'Build the requested project.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(requests.length, 2);
  assert.equal(engine.transcript.some((item) => item.partial === true
    && item.content === 'Before writing the files, let me verify the exact API details.'), true);
});

test('AC-PROD-03/AC-TURN-10 a completion claim cannot erase unresolved tool failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-premature-completion-'));
  await writeFile(join(root, 'target.txt'), 'available', 'utf8');
  let count = 0;
  const provider = { async *stream() {
    count += 1;
    if (count === 1) {
      yield { type: 'tool_fragment', fragments: [{
        index: 0, id: 'bad-path', function: { name: 'fs_read_text', arguments: '{"path":"missing.txt"}' },
      }] };
      yield { type: 'terminal', finishReason: 'tool_calls' };
      return;
    }
    if (count === 2) {
      yield { type: 'text', text: 'The task is complete.' };
      yield { type: 'terminal', finishReason: 'stop' };
      return;
    }
    if (count === 3) {
      yield* toolCall('good-path', 'target.txt');
      return;
    }
    yield { type: 'text', text: 'The verified read is complete.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'premature-turn', content: 'Read target.txt.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 4);
  assert.equal(engine.transcript.some((item) => item.partial && item.content === 'The task is complete.'), true);
});

test('AC-PROD-03 unchanged malformed calls trigger a call boundary without parking the turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-malformed-loop-'));
  let count = 0;
  const provider = { async *stream() {
    count += 1;
    if (count > 3) yield { type: 'text', text: 'Stopped the malformed call and completed safely.' };
    else yield { type: 'tool_fragment', fragments: [{
      index: 0, id: 'same-malformed-call', function: { name: 'fs_read_text', arguments: '{' },
    }] };
    yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'malformed-loop', content: 'Do not loop.' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 4);
  assert.equal(engine.state.transitions.some((item) => item.to === 'awaiting_attention'), false);
  assert.equal(result.recovery.some((item) => item.action === 'block_exact_request'), true);
});

test('AC-FAIL-06 overflow compaction safely truncates an oversized historical message', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-compact-failure-'));
  let invoked = 0;
  const engine = new SessionEngine({
    config: config(root, 'ephemeral', { context_limit_bytes: 65_536 }),
    providerFactory: () => ({ async *stream() {
      invoked += 1; yield { type: 'text', text: 'Continued from the compacted checkpoint.' }; yield { type: 'terminal' };
    } }),
  });
  await engine.initialize();
  engine.transcript.push({
    type: 'message', role: 'user', content: 'x'.repeat(70_000), trust: 'operator', turnId: 'older-turn',
  });
  const result = await engine.submit({ request_id: 'compact-failure', content: 'Continue' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(invoked, 1);
  assert.equal(engine.state.transitions.filter((item) => item.to === 'compacting_context').length, 1);
});

test('AC-FAIL-13 distinct progressing tool steps continue beyond the legacy ceiling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-horizon-'));
  for (let index = 0; index < 20; index += 1) {
    await writeFile(join(root, `item-${index}.txt`), `unique-${index}`, 'utf8');
  }
  let count = 0;
  const provider = { async *stream() {
    if (count < 20) {
      yield* toolCall(`call-${count}`, `item-${count}.txt`);
      count += 1;
      return;
    }
    yield { type: 'text', text: 'Long task completed.' };
    yield { type: 'terminal' };
    count += 1;
  } };
  const engine = new SessionEngine({
    config: config(root, 'ephemeral', { recovery: { max_model_steps: 32 } }), providerFactory: () => provider,
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'horizon-turn', content: 'Read all item files' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 21);
  assert.equal(engine.lifecycles.snapshot().filter((item) => item.kind === 'model_step').length, 22);
});

test('configured model-step ceiling terminates a still-progressing turn at the declared boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-model-step-limit-'));
  for (let index = 0; index < 20; index += 1) {
    await writeFile(join(root, `bounded-${index}.txt`), `unique-${index}`, 'utf8');
  }
  let count = 0;
  const provider = { async *stream() {
    yield* toolCall(`bounded-call-${count}`, `bounded-${count}.txt`);
    count += 1;
  } };
  const engine = new SessionEngine({
    config: config(root, 'ephemeral', { recovery: { max_model_steps: 16 } }), providerFactory: () => provider,
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'bounded-turn', content: 'Read all bounded files' }, 'operator');
  assert.equal(result.outcome, 'limit_reached');
  assert.equal(count, 16);
  assert.equal(result.failure.exhaustion_category, 'model_step_limit');
  assert.equal(result.failure.exhaustion_count, 16);
  assert.match(result.text, /explicit runtime boundary ended the turn/u);
});

test('configured per-turn wall-clock budget terminates a still-progressing turn at a step boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-wall-clock-'));
  for (let index = 0; index < 8; index += 1) {
    await writeFile(join(root, `wc-${index}.txt`), `unique-${index}`, 'utf8');
  }
  let count = 0;
  const provider = { async *stream() {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    yield* toolCall(`wc-call-${count}`, `wc-${count % 8}.txt`);
    count += 1;
  } };
  const engine = new SessionEngine({
    config: config(root, 'ephemeral', { recovery: { max_model_steps: 64, turn_wall_clock_ms: 1000 } }),
    providerFactory: () => provider,
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'wall-clock-turn', content: 'Read many files' }, 'operator');
  assert.equal(result.outcome, 'limit_reached');
  assert.equal(result.failure.exhaustion_category, 'turn_wall_clock_limit');
  assert.ok(result.failure.exhaustion_count >= 1, 'at least one model step must run before the budget can bind');
  // The typed terminal declaration is also a provider attempt, even though it is not a work step.
  assert.equal(count + 1, result.failure.exhaustion_count);
  assert.match(result.text, /per-turn wall-clock budget was reached/u);
});

test('AC-REV-09 unchanged successful observations trigger a call boundary without parking the turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-churn-'));
  await writeFile(join(root, 'same.txt'), 'unchanged', 'utf8');
  let count = 0;
  const provider = { async *stream() {
    count += 1;
    if (count > 5) {
      yield { type: 'text', text: 'The repeated observation is unchanged; reporting it now.' };
      yield { type: 'terminal' };
      return;
    }
    yield* toolCall(`same-call-${count}`, 'same.txt');
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'churn-turn', content: 'Read same.txt repeatedly' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 6);
  assert.equal(engine.state.transitions.some((item) => item.to === 'awaiting_attention'), false);
  assert.equal(result.recovery.some((item) => item.action === 'block_exact_request'), true);
  assert.equal(engine.transcript.some((item) => item.reasonCode === 'tool_exact_request_blocked'), true);
});

test('monitoring words cannot extend the exact observation retry boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-monitoring-'));
  await writeFile(join(root, 'same.txt'), 'unchanged', 'utf8');
  const requests = [];
  const provider = { async *stream(request) {
    requests.push(request);
    if (requests.length <= 5) {
      yield* toolCall(`monitor-call-${requests.length}`, 'same.txt');
      return;
    }
    yield { type: 'text', text: 'The observation boundary was reached; successful checks returned unchanged content.' };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const result = await engine.submit({
    request_id: 'monitoring-turn', content: 'Monitor same.txt for five checks and report whether it changes.',
  }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(requests.length, 6);
  assert.equal(result.recovery.some((item) => item.action === 'block_exact_request'), true);
  assert.deepEqual(requests.slice(1).map((request) => request.reasoningMode),
    [undefined, undefined, undefined, undefined, undefined]);
});

test('AC-TURN-09/AC-TURN-10 steering overrides a bare completion claim at the supervised checkpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-steer-'));
  let release;
  let count = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const provider = { async *stream(request) {
    count += 1;
    if (count === 1) {
      yield { type: 'text', text: 'The task is complete.' };
      await gate;
      yield { type: 'terminal' };
      return;
    }
    const steering = request.messages.filter((item) => item.role === 'user' && item.content === 'Use the second target');
    assert.equal(steering.length, 1);
    yield { type: 'text', text: 'Steering applied.' };
    yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({ config: config(root), providerFactory: () => provider });
  await engine.initialize();
  const turn = engine.submit({ request_id: 'steer-turn', content: 'Start' }, 'operator');
  while (engine.state.state !== 'streaming_model') await new Promise((resolve) => setTimeout(resolve, 1));
  const accepted = await engine.steer({ request_id: 'steer-1', content: 'Use the second target' }, 'operator');
  release();
  const result = await turn;
  assert.equal(accepted.accepted, true);
  assert.equal(result.outcome, 'completed');
  assert.equal(count, 2);
  assert.equal(engine.transcript.filter((item) => item.steeringId).length, 1);
});

test('concurrent steering admission reserves bounded capacity before journal I/O', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-steering-capacity-'));
  let releaseProvider; let releaseAppend;
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  const appendGate = new Promise((resolve) => { releaseAppend = resolve; });
  const provider = { async *stream() { await providerGate; yield { type: 'text', text: 'Done.' }; yield { type: 'terminal' }; } };
  const base = config(root, 'durable');
  const engine = new SessionEngine({ config: { ...base, limits: { ...base.limits, maxSteering: 1 } }, providerFactory: () => provider, storeRoot: join(root, 'sessions') });
  await engine.initialize();
  const append = engine.store.append.bind(engine.store);
  engine.store.append = async (type, payload) => { if (type === 'steering_accepted') await appendGate; return append(type, payload); };
  const turn = engine.submit({ request_id: 'turn-capacity', content: 'Start' }, 'operator');
  await waitForEngineState(engine, 'streaming_model');
  const first = engine.steer({ request_id: 'steer-first', content: 'First direction' }, 'operator');
  await assert.rejects(engine.steer({ request_id: 'steer-second', content: 'Second direction' }, 'operator'), { code: 'steering_capacity' });
  releaseAppend();
  assert.equal((await first).accepted, true);
  releaseProvider();
  await turn;
  await engine.shutdown({ request_id: 'shutdown-capacity' });
});

test('steering journal append finishing after terminal is rejected and cannot leak to a later turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-steering-late-'));
  let releaseProvider; let releaseAppend;
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  const appendGate = new Promise((resolve) => { releaseAppend = resolve; });
  const provider = { async *stream() { await providerGate; yield { type: 'text', text: 'Done.' }; yield { type: 'terminal' }; } };
  const stores = join(root, 'sessions');
  const engine = new SessionEngine({ config: config(root, 'durable'), providerFactory: () => provider, storeRoot: stores });
  await engine.initialize();
  const append = engine.store.append.bind(engine.store);
  engine.store.append = async (type, payload) => { if (type === 'steering_accepted') await appendGate; return append(type, payload); };
  const turn = engine.submit({ request_id: 'turn-late', content: 'Start' }, 'operator');
  await waitForEngineState(engine, 'streaming_model');
  const pending = engine.steer({ request_id: 'steer-late', content: 'Do not leak' }, 'operator');
  await engine.cancel({ request_id: 'cancel-late' });
  releaseProvider();
  assert.equal((await turn).outcome, 'cancelled');
  releaseAppend();
  assert.deepEqual(await pending, { accepted: false, reason: 'no_active_turn' });
  assert.equal(engine.steering.length, 0);
  await engine.shutdown({ request_id: 'shutdown-late' });
  const reopened = new JournalStore(stores, engine.sessionId);
  const recovered = await reopened.open();
  assert.equal(recovered.records.some((item) => item.type === 'steering_abandoned'), true);
  assert.equal(restoreSessionRecords(recovered.records).steering.length, 0);
  await reopened.close();
});

test('a wall-clock terminal abandons an admission whose journal append finishes later', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-steering-wallclock-late-'));
  let releaseProvider; let releaseAppend;
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  const appendGate = new Promise((resolve) => { releaseAppend = resolve; });
  const provider = { async *stream() { await providerGate; yield { type: 'text', text: 'Done.' }; yield { type: 'terminal' }; } };
  const base = config(root, 'durable');
  const stores = join(root, 'sessions');
  const engine = new SessionEngine({ config: { ...base, limits: { ...base.limits, turnWallClockMs: 1000 } },
    providerFactory: () => provider, storeRoot: stores });
  await engine.initialize();
  const append = engine.store.append.bind(engine.store);
  engine.store.append = async (type, payload) => {
    if (type === 'steering_accepted') await appendGate;
    return append(type, payload);
  };
  const turn = engine.submit({ request_id: 'turn-wallclock-late', content: 'Start' }, 'operator');
  await waitForEngineState(engine, 'streaming_model');
  const pending = engine.steer({ request_id: 'steer-wallclock-late', content: 'Late direction' }, 'operator');
  releaseProvider();
  const result = await Promise.race([
    turn,
    new Promise((_, reject) => setTimeout(() => reject(new Error('wall-clock terminal blocked by steering')), 2000)),
  ]);
  assert.equal(result.outcome, 'limit_reached');
  releaseAppend();
  assert.deepEqual(await pending, { accepted: false, reason: 'no_active_turn' });
  assert.equal(engine.steering.length, 0);
  await engine.shutdown({ request_id: 'shutdown-wallclock-late' });
  const reopened = new JournalStore(stores, engine.sessionId);
  const recovered = await reopened.open();
  assert.equal(recovered.records.some((item) => item.type === 'steering_abandoned'), true);
  assert.equal(restoreSessionRecords(recovered.records).steering.length, 0);
  await reopened.close();
});

test('completion waits for in-flight steering admission and continues with accepted direction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-steering-completion-'));
  let releaseProvider; let releaseAppend;
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  const appendGate = new Promise((resolve) => { releaseAppend = resolve; });
  let calls = 0;
  const provider = { async *stream(request) {
    calls += 1;
    if (calls === 1) await providerGate;
    else assert.equal(request.messages.some((item) => item.role === 'user' && item.content === 'Apply before completing'), true);
    yield { type: 'text', text: 'Done.' }; yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({ config: config(root, 'durable'), providerFactory: () => provider, storeRoot: join(root, 'sessions') });
  await engine.initialize();
  const append = engine.store.append.bind(engine.store);
  engine.store.append = async (type, payload) => { if (type === 'steering_accepted') await appendGate; return append(type, payload); };
  const turn = engine.submit({ request_id: 'turn-completion', content: 'Start' }, 'operator');
  await waitForEngineState(engine, 'streaming_model');
  const pending = engine.steer({ request_id: 'steer-completion', content: 'Apply before completing' }, 'operator');
  releaseProvider();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(engine.active?.finalized, false);
  releaseAppend();
  assert.equal((await pending).accepted, true);
  assert.equal((await turn).outcome, 'completed');
  assert.equal(calls, 2);
  await engine.shutdown({ request_id: 'shutdown-completion' });
});

test('a pending steering status callback cannot hold admission or completion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-steering-output-'));
  let releaseProvider;
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  let calls = 0;
  const provider = { async *stream(request) {
    calls += 1;
    if (calls === 1) await providerGate;
    else assert.equal(request.messages.some((item) => item.role === 'user' && item.content === 'Apply direction'), true);
    yield { type: 'text', text: 'Done.' }; yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({ config: config(root, 'durable'), providerFactory: () => provider, storeRoot: join(root, 'sessions') });
  await engine.initialize();
  const output = engine.output;
  engine.output = (item) => item.type === 'accepted' && item.command_type === 'steer'
    ? new Promise(() => {}) : output(item);
  const turn = engine.submit({ request_id: 'turn-output', content: 'Start' }, 'operator');
  await waitForEngineState(engine, 'streaming_model');
  const accepted = await Promise.race([
    engine.steer({ request_id: 'steer-output', content: 'Apply direction' }, 'operator'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('steering admission remained pending')), 1000)),
  ]);
  assert.equal(accepted.accepted, true);
  releaseProvider();
  assert.equal((await Promise.race([
    turn,
    new Promise((_, reject) => setTimeout(() => reject(new Error('turn completion remained pending')), 1000)),
  ])).outcome, 'completed');
  assert.equal(calls >= 1, true);
  assert.equal(engine.transcript.filter((item) => item.steeringId === accepted.steering_id).length, 1);
  await engine.shutdown({ request_id: 'shutdown-output' });
});

test('an attempted step that crosses the wall clock limit cannot consume queued steering', async () => {
  let consumed = false;
  const engine = {
    config: { limits: { maxModelSteps: 3, turnWallClockMs: 1000 } },
    steering: [{ id: 'steer-after-deadline' }], transcript: [],
    reliability: {
      exhaustionDetail: (_recovery, _transcript, _failures, limit) => limit,
      exhaustionText: () => 'Time limit reached.',
    },
  };
  const active = {
    startedAt: Date.now() - 1100, steeringAdmissionsDone: Promise.resolve(),
    recovery: {}, unresolvedToolFailures: [],
  };
  const result = await runModelStepLoop(engine, active, {}, {
    runModelStep: async () => ({ continue: false, text: 'Completed.' }),
    consumeSteering: async () => { consumed = true; },
    completeFromStep: async () => ({ outcome: 'completed' }),
    finalize: async (outcome, text, detail) => ({ outcome, text, detail }),
  });
  assert.equal(result.outcome, 'limit_reached');
  assert.equal(result.detail.category, 'turn_wall_clock_limit');
  assert.equal(consumed, false);
});

test('completion observes a replacement steering admission promise', async () => {
  let releaseFirst; let releaseSecond;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  const second = new Promise((resolve) => { releaseSecond = resolve; });
  const active = { steeringAdmissions: 1, steeringAdmissionsDone: first, startedAt: Date.now() };
  let completed = false;
  const operation = runModelStepLoop({
    config: { limits: { maxModelSteps: 2, turnWallClockMs: null } }, steering: [],
  }, active, {}, {
    runModelStep: async () => ({ continue: false }),
    completeFromStep: async () => { completed = true; return { outcome: 'completed' }; },
  });
  await new Promise((resolve) => setImmediate(resolve));
  active.steeringAdmissionsDone = second;
  releaseFirst();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, false);
  active.steeringAdmissions = 0;
  releaseSecond();
  assert.equal((await operation).outcome, 'completed');
});

test('a pending steering append cannot hold terminal completion past the wall clock limit', async () => {
  const active = {
    steeringAdmissions: 1, steeringAdmissionsDone: new Promise(() => {}),
    startedAt: Date.now(), recovery: {}, unresolvedToolFailures: [],
    controller: new AbortController(),
  };
  let completed = false;
  const result = await Promise.race([
    runModelStepLoop({
      config: { limits: { maxModelSteps: 2, turnWallClockMs: 25 } }, steering: [], transcript: [],
      reliability: {
        exhaustionDetail: (_recovery, _transcript, _failures, detail) => detail,
        exhaustionText: () => 'Time limit reached.',
      },
    }, active, {}, {
      runModelStep: async () => ({ continue: false }),
      completeFromStep: async () => { completed = true; return { outcome: 'completed' }; },
      finalize: async (outcome, text, detail) => ({ outcome, text, detail }),
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('completion wait exceeded bound')), 500)),
  ]);
  assert.equal(result.outcome, 'limit_reached');
  assert.equal(result.detail.category, 'turn_wall_clock_limit');
  assert.equal(completed, false);
});

test('cancellation releases a terminal completion waiting for steering admission', async () => {
  const controller = new AbortController();
  const active = {
    steeringAdmissions: 1, steeringAdmissionsDone: new Promise(() => {}),
    startedAt: Date.now(), controller,
  };
  const operation = runModelStepLoop({
    config: { limits: { maxModelSteps: 2, turnWallClockMs: null } }, steering: [],
  }, active, {}, {
    runModelStep: async () => ({ continue: false }),
    completeFromStep: async () => ({ outcome: 'completed' }),
  });
  setImmediate(() => controller.abort());
  await assert.rejects(Promise.race([
    operation,
    new Promise((_, reject) => setTimeout(() => reject(new Error('cancellation wait exceeded bound')), 500)),
  ]), { code: 'turn_cancelled' });
});

test('failed steering consumption keeps authority and transcript unmodified', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-steering-consume-fail-'));
  let releaseProvider;
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  const provider = { async *stream() { await providerGate; yield { type: 'text', text: 'Checkpoint.' }; yield { type: 'terminal' }; } };
  const stores = join(root, 'sessions');
  const engine = new SessionEngine({ config: config(root, 'durable'), providerFactory: () => provider, storeRoot: stores });
  await engine.initialize();
  const append = engine.store.append.bind(engine.store);
  engine.store.append = async (type, payload) => {
    if (type === 'steering_consumed') throw new Error('simulated steering journal failure');
    return append(type, payload);
  };
  const turn = engine.submit({ request_id: 'turn-consume-fail', content: 'Start' }, 'operator');
  await waitForEngineState(engine, 'streaming_model');
  assert.equal((await engine.steer({ request_id: 'steer-consume-fail', content: 'Uncommitted direction' }, 'operator')).accepted, true);
  releaseProvider();
  const result = await turn;
  assert.equal(result.outcome, 'failed');
  assert.equal(engine.authority.snapshot(engine.config).intent.some((item) => item.content === 'Uncommitted direction'), false);
  assert.equal(engine.transcript.some((item) => item.steeringId), false);
  assert.equal(engine.steering.length, 0);
  await engine.shutdown({ request_id: 'shutdown-consume-fail' });
  const reopened = new JournalStore(stores, engine.sessionId);
  const recovered = await reopened.open();
  assert.equal(recovered.records.some((item) => item.type === 'steering_consumed'), false);
  assert.equal(restoreSessionRecords(recovered.records).steering.length, 0);
  await reopened.close();
});

test('AC-TURN-07 compacts before provider I/O and records an auditable fact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-compact-'));
  let invoked = 0;
  const provider = { async *stream(request) {
    invoked += 1;
    assert.ok(Buffer.byteLength(JSON.stringify(request.messages)) < 65_536);
    yield { type: 'text', text: 'Compacted safely.' };
    yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({
    config: config(root, 'ephemeral', { context_limit_bytes: 65_536 }),
    providerFactory: () => provider,
  });
  await engine.initialize();
  for (let index = 0; index < 200; index += 1) {
    engine.transcript.push({ type: 'message', role: 'assistant', content: `${index}:${'x'.repeat(1000)}`, trust: 'model' });
  }
  const result = await engine.submit({ request_id: 'compact-turn', content: 'Continue' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(invoked, 1);
  assert.ok(engine.transcript.some((item) => item.type === 'compaction' && item.omitted > 0));
  assert.ok(engine.state.transitions.some((item) => item.to === 'compacting_context'));
});

test('automatic compaction completes a long-horizon turn with cache-hit evidence available', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-cache-aligned-'));
  let ordinaryCalls = 0;
  const provider = {
    runtimeSnapshot: async () => ({ contextWindowTokens: 32_768, contextLimitBytes: 65_536 }),
    async *stream(request) {
      ordinaryCalls += 1;
      if (ordinaryCalls === 1) {
        yield { type: 'usage', usage: {
          prompt_tokens: 256, completion_tokens: 8, total_tokens: 264,
          prompt_cache_hit_tokens: 128,
        } };
      }
      yield { type: 'text', text: ordinaryCalls === 1 ? 'Initial turn.' : 'Continued after compaction.' };
      yield { type: 'terminal' };
    },
  };
  const engine = new SessionEngine({
    config: config(root, 'ephemeral', { context_limit_bytes: 65_536 }),
    providerFactory: () => provider,
  });
  await engine.initialize();
  assert.equal((await engine.submit({ request_id: 'cache-seed', content: 'Establish context' }, 'operator')).outcome, 'completed');
  // 20261025-1 tier-first pressure: completed-turn bulk is demoted by the pressure
  // tiers before full compaction can fire, so the long-horizon refresh boundary is
  // what reaches full compaction: at least eight completed turns whose raw input
  // still measures past the refresh share of the usable window.
  for (let index = 0; index < 9; index += 1) {
    engine.transcript.push({
      type: 'message', role: 'user', content: `Historical request ${index} for the continuing task.`,
      trust: 'operator', turnId: `historical-${index}`,
    });
    engine.transcript.push({
      type: 'message', role: 'assistant', content: `${index}:${'x'.repeat(4_000)}`,
      trust: 'model', turnId: `historical-${index}`,
    });
  }
  const result = await engine.submit({ request_id: 'cache-compact', content: 'Continue the task' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(engine.transcript.filter((item) => item.type === 'compaction').length, 1);
  // The turn continued on the compacted context, not from a fresh cold start.
  assert.equal(ordinaryCalls, 2);
  // Cache alignment of the semantic refinement request is covered directly by the
  // continuation-compaction suite; this end-to-end run only exercises the trigger.
});

test('AC-TURN-07 preflight honors the selected route model limit below the global ceiling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-model-limit-'));
  let requestBytes = 0;
  const provider = { async *stream(request) {
    requestBytes = Buffer.byteLength(JSON.stringify(request.messages));
    yield { type: 'text', text: 'Model-aware compaction completed.' };
    yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({
    config: resolveManifest({
      persistence: 'ephemeral', workspace_root: root, context_limit_bytes: 1_000_000,
      context_compaction_threshold: 0.8,
      provider: {
        id: 'fixture', endpoint: 'http://127.0.0.1:9999/v1', model: 'small-model',
        trust_zone: 'loopback', context_limit_bytes: 65_536,
      },
    }),
    providerFactory: () => provider,
  });
  await engine.initialize();
  for (let index = 0; index < 100; index += 1) {
    engine.transcript.push({ type: 'message', role: 'assistant', content: `${index}:${'x'.repeat(1000)}`, trust: 'model' });
  }
  const result = await engine.submit({ request_id: 'model-limit-turn', content: 'Continue' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.ok(requestBytes < Math.floor(65_536 * 0.8));
  assert.ok(engine.transcript.some((item) => item.type === 'compaction'));
});

test('AC-SESS-07 one live writer rejects a second session owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-lock-'));
  const stores = join(root, 'sessions');
  const reviewers = join(root, 'reviewers');
  const first = new SessionEngine({
    config: config(root, 'durable'), sessionId: 'shared-session',
    storeRoot: stores, reviewerRoot: reviewers,
  });
  await first.initialize();
  const second = new SessionEngine({
    config: config(root, 'durable'), sessionId: 'shared-session',
    storeRoot: stores, reviewerRoot: reviewers,
  });
  await assert.rejects(second.initialize(), { code: 'session_locked' });
  await first.shutdown({ request_id: 'shutdown-lock' });
});

test('AC-SESS-01/AC-SESS-05/AC-SESS-10 resume preserves identity, marks interruption, and consumes saved steering once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-resume-'));
  const stores = join(root, 'sessions');
  const seed = new JournalStore(stores, 'resume-session');
  await seed.open();
  await seed.append('session_created', { sessionId: 'resume-session' });
  await seed.append('turn_accepted', { turnId: 'interrupted-turn', requestId: 'old-request' });
  await seed.append('steering_accepted', {
    id: 'saved-steering', requestId: 'old-steer', content: 'Saved direction',
    principal: 'operator', turnId: 'interrupted-turn', acceptedAt: new Date().toISOString(),
  });
  await seed.close();
  let providerCalls = 0;
  const provider = { async *stream() {
    providerCalls += 1;
    yield { type: 'text', text: providerCalls === 1 ? 'Checkpoint.' : 'Finished after saved steering.' };
    yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({
    config: config(root, 'durable'), sessionId: 'resume-session',
    storeRoot: stores, reviewerRoot: join(root, 'reviewers'), providerFactory: () => provider,
  });
  await engine.initialize();
  assert.equal(providerCalls, 0);
  assert.equal(engine.recoveryNotices.length, 1);
  assert.equal(typeof engine.recoveryNotices[0].detected_at, 'string');
  assert.equal(Object.hasOwn(engine.recoveryNotices[0], 'detectedAt'), false);
  const result = await engine.submit({ request_id: 'resume-turn', content: 'Resume safely' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.equal(providerCalls, 1);
  assert.equal(engine.transcript.filter((item) => item.steeringId === 'saved-steering').length, 1);
  await engine.shutdown({ request_id: 'shutdown-resume' });
  const journal = new JournalStore(stores, 'resume-session');
  const durable = await journal.open();
  const intents = durable.records.filter((item) => item.type === 'authority_intent');
  const submitIntent = intents.find((item) => item.payload.content === 'Resume safely');
  const userMessage = durable.records.find((item) => item.type === 'message' && item.payload.role === 'user');
  assert.equal(submitIntent.payload.turnId, userMessage.payload.turnId);
  const consumedSteering = durable.records.find((item) => item.type === 'steering_consumed');
  assert.equal(consumedSteering.payload.intent.content, 'Saved direction');
  assert.equal(consumedSteering.payload.intent.turnId, consumedSteering.payload.message.turnId);
  await journal.close();
});

test('dual-persisted authority bindings survive the journal and rebind the lane after resume', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-resume-binding-'));
  const stores = join(root, 'sessions');
  const provider = { async *stream() {
    yield { type: 'text', text: 'Bound and durable.' };
    yield { type: 'terminal' };
  } };
  const engine = new SessionEngine({
    config: config(root, 'durable'), sessionId: 'binding-session',
    storeRoot: stores, reviewerRoot: join(root, 'reviewers'), providerFactory: () => provider,
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'binding-turn', content: '  Bind this utterance  ' }, 'operator');
  assert.equal(result.outcome, 'completed');
  await engine.shutdown({ request_id: 'shutdown-binding' });

  const journal = new JournalStore(stores, 'binding-session');
  const durable = await journal.open();
  const intent = durable.records.find((item) => item.type === 'authority_intent').payload;
  const message = durable.records.find((item) => item.type === 'message' && item.payload.role === 'user').payload;
  assert.equal(intent.turnId, message.turnId);
  assert.equal(intent.content, message.content);
  await journal.close();

  const resumed = new SessionEngine({
    config: config(root, 'durable'), sessionId: 'binding-session',
    storeRoot: stores, reviewerRoot: join(root, 'reviewers'), providerFactory: () => provider,
  });
  await resumed.initialize();
  const snapshot = resumed.authority.snapshot(resumed.config);
  assert.equal(snapshot.intent[0].turnId, message.turnId);
  const lane = buildConversationTextLane(resumed.transcript, snapshot.intent);
  assert.equal(lane.items.find((item) => item.role === 'user').authority_sequence, 1);
  await resumed.shutdown({ request_id: 'shutdown-binding-resume' });
});

test('durable recovery retains an authenticated integration principal origin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-resume-integrated-origin-'));
  const stores = join(root, 'sessions');
  const provider = { async *stream() {
    yield { type: 'text', text: 'Completed.' };
    yield { type: 'terminal' };
  } };
  const createEngine = () => new SessionEngine({
    config: config(root, 'durable'), sessionId: 'integrated-origin',
    storeRoot: stores, reviewerRoot: join(root, 'reviewers'), providerFactory: () => provider,
  });
  const principal = Object.freeze({ subjectId: 'integration-local-operator', platformRole: 'operator',
    permissions: ['desktop.read', 'desktop.session.submit'], workspaceIds: ['local'], groupIds: [],
    traceId: 'trace_a', issuedAt: new Date('2026-09-25T00:00:00.000Z'), requestId: 'request_a' });
  const first = createEngine();
  await first.initialize();
  assert.equal((await first.submit({ request_id: 'turn_a', content: 'Reply.' }, principal)).outcome, 'completed');
  await first.shutdown({ request_id: 'shutdown_a' });
  const reopened = createEngine();
  await reopened.initialize();
  assert.equal(reopened.authority.snapshot(reopened.config).intent[0].origin.subjectId, principal.subjectId);
  assert.deepEqual(reopened.authority.snapshot(reopened.config).intent[0].origin.workspaceIds, ['local']);
  await reopened.shutdown({ request_id: 'shutdown_b' });
});

test('resume recovers authority that lives outside the bounded transcript tail', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-resume-authority-'));
  const stores = join(root, 'sessions');
  const seed = new JournalStore(stores, 'resume-authority');
  await seed.open();
  await seed.append('session_created', { sessionId: 'resume-authority' });
  await seed.append('authority_intent', {
    content: 'Browse the local dashboard', origin: 'operator', sequence: 1,
    kind: 'statement', lineageId: 'auth-resume', restrictionVersion: 0,
  });
  await seed.append('conversation_cleared', {});
  await seed.append('authority_intent', {
    content: 'Restated: browse the local dashboard', origin: 'operator', sequence: 2,
    kind: 'statement', lineageId: 'auth-resume-2', restrictionVersion: 0,
  });
  for (let index = 1; index <= 60; index += 1) {
    await seed.append('tool_result', {
      type: 'tool_result', turnId: 'turn-old', providerCallId: `old-call-${index}`,
      toolName: 'fs_read_text', status: 'succeeded', content: `older result ${index}`,
    });
  }
  await seed.close();
  const boundedEngine = () => new SessionEngine({
    config: config(root, 'durable'), sessionId: 'resume-authority',
    storeRoot: stores, reviewerRoot: join(root, 'reviewers'),
    storeFactory: (storeRoot, id, storeOptions) => new JournalStore(storeRoot, id, {
      ...storeOptions, resumeRecordLimit: 8,
    }),
  });
  const engine = boundedEngine();
  await engine.initialize();
  assert.equal(engine.resumeBoundary.hasMore, true);
  const snapshot = engine.authority.snapshot(engine.config);
  assert.equal(snapshot.complete, true);
  assert.deepEqual(snapshot.intent.map((item) => item.content), ['Restated: browse the local dashboard']);
  assert.equal(engine.workStatus().revision, 0);
  assert.equal(engine.workStatus().goal, null);
  await engine.shutdown({ request_id: 'shutdown-authority-resume' });

  const failClosed = new SessionEngine({
    config: config(root, 'durable'), sessionId: 'resume-authority',
    storeRoot: stores, reviewerRoot: join(root, 'reviewers'),
    storeFactory: (storeRoot, id, storeOptions) => new JournalStore(storeRoot, id, {
      ...storeOptions, resumeRecordLimit: 8, controlScanMaxBytes: 64,
    }),
  });
  // Invariant: a bounded tail cannot attest whether an older work state or clear
  // marker exists, so an incomplete genesis scan cannot reset its revision.
  await assert.rejects(failClosed.initialize(), { code: 'work_state_invalid' });
});

test('resume durably balances interrupted tool calls without guessing side effects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-resume-tools-'));
  const stores = join(root, 'sessions');
  const seed = new JournalStore(stores, 'resume-tool-session');
  await seed.open();
  await seed.append('session_created', { sessionId: 'resume-tool-session' });
  await seed.append('turn_accepted', { turnId: 'interrupted-turn', requestId: 'old-request' });
  await seed.append('tool_request', {
    type: 'tool_request', turnId: 'interrupted-turn', stepId: 'step-1',
    requestId: 'not-started', providerCallId: 'call-not-started',
    toolName: 'fs_write_text', args: { path: 'safe.txt', content: 'safe' },
  });
  await seed.append('tool_request', {
    type: 'tool_request', turnId: 'interrupted-turn', stepId: 'step-1',
    requestId: 'started', providerCallId: 'call-started',
    toolName: 'fs_write_text', args: { path: 'unknown.txt', content: 'unknown' },
  });
  await seed.append('lifecycle_event', {
    event_name: 'tool_execution.started', turn_id: 'interrupted-turn',
    tool_request_id: 'started',
  });
  await seed.close();

  const engine = new SessionEngine({
    config: config(root, 'durable'), sessionId: 'resume-tool-session',
    storeRoot: stores, reviewerRoot: join(root, 'reviewers'),
  });
  await engine.initialize();
  const repairs = engine.transcript.filter((item) => item.type === 'tool_result');
  assert.equal(repairs.length, 2);
  assert.equal(repairs.find((item) => item.requestId === 'not-started').effectCertainty, 'none');
  assert.equal(repairs.find((item) => item.requestId === 'started').effectCertainty, 'unknown');
  await engine.shutdown({ request_id: 'shutdown-resume-tools' });

  const reopened = new JournalStore(stores, 'resume-tool-session');
  const recovered = await reopened.open();
  assert.equal(recovered.records.filter((item) => item.type === 'tool_result').length, 2);
  await reopened.close();
});
test('truncated malformed tool arguments are classified separately from ordinary malformed JSON', () => {
  const truncated = new ToolCallAssembler();
  truncated.add([{ index: 0, id: 'truncated-edit', function: { name: 'fs_edit_text', arguments: '{"path":"a.js"' } }]);
  assert.equal(truncated.complete('length')[0].invalid.code, 'tool_arguments_truncated');

  const malformed = new ToolCallAssembler();
  malformed.add([{ index: 0, id: 'malformed-edit', function: { name: 'fs_edit_text', arguments: '{nope}' } }]);
  assert.equal(malformed.complete('tool_calls')[0].invalid.code, 'tool_arguments_malformed');

  const ceiling = new ToolCallAssembler();
  ceiling.add([{ index: 0, id: 'ceiling-edit', function: { name: 'fs_edit_text', arguments: '{"path":"a.js"' } }]);
  assert.equal(ceiling.complete('tool_calls', {
    usage: { completion_tokens: 4096 }, outputLimitTokens: 4096,
  })[0].invalid.code, 'tool_arguments_truncated');
});

test('tool fragment admission distinguishes the wrong container from an oversized batch', () => {
  const assembler = new ToolCallAssembler();
  assert.throws(() => assembler.add({}), {
    code: 'tool_fragments_invalid', message: 'tool fragments must be an array',
  });
  assert.throws(() => assembler.add(Array.from({ length: 65 }, () => ({}))), {
    code: 'tool_fragments_invalid', message: 'tool fragments exceed bounds',
  });
});

test('provider tool arguments accept one parsed JSON object without losing required fields', () => {
  const assembler = new ToolCallAssembler();
  assembler.add([{
    index: 0, id: 'parsed-shell',
    function: { name: 'shell_run', arguments: { script: 'node --version' } },
  }]);
  assert.deepEqual(assembler.complete('tool_calls')[0].args, { script: 'node --version' });
});

test('provider tool arguments reject unsupported or drifting transport shapes', () => {
  const unsupported = new ToolCallAssembler();
  assert.throws(() => unsupported.add([{
    index: 0, id: 'array-shell', function: { name: 'shell_run', arguments: ['node --version'] },
  }]), { code: 'tool_arguments_transport_invalid' });

  const drift = new ToolCallAssembler();
  drift.add([{
    index: 0, id: 'drift-shell', function: { name: 'shell_run', arguments: '{"script":' },
  }]);
  assert.throws(() => drift.add([{
    index: 0, id: 'drift-shell', function: { arguments: { script: 'node --version' } },
  }]), { code: 'tool_arguments_transport_drift' });
});
