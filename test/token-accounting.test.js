// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveManifest } from '../src/config.js';
import { TypedSessionEngine as SessionEngine } from './typed-provider-fixture.js';
import { ContractError } from '../src/ids.js';
import {
  aggregateTokenReceipts, assertProviderEnvelopeFits, cacheHitRate, createProviderTokenReceipt,
  measureProviderEnvelope, normalizedCacheUsage,
} from '../src/reliability/token-accounting.js';
import { JournalStore } from '../src/store.js';
import { detailedTokenText, receiptTokenText, statusTokenText } from '../src/experience/token-accounting.js';
import { providerRequest } from '../src/engine/runtime-helpers.js';
import { attachProviderRequestMetadata } from '../src/provider/request-metadata.js';
import { sanitizeProviderUsage } from '../src/provider/event-shape.js';

test('complete provider envelope inventories prompt sections, schemas, configuration, and output reserve', () => {
  const context = [{ role: 'user', content: 'inspect', provenance: 'transcript' }];
  const request = {
    model: 'generic-reasoning-model', messages: [{ role: 'system', content: 'dialect' }, ...context],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    temperature: 0, maxOutputTokens: 2048, reasoningEffort: 'medium', enableThinking: true,
  };
  attachProviderRequestMetadata(request, { injectedMessageIndexes: [0] });
  const envelope = measureProviderEnvelope(request, context, { outputReserveTokens: 1024 });
  assert.equal(envelope.reserved_total_tokens, envelope.estimated_input_tokens + 1024);
  assert.deepEqual(envelope.sections.map((item) => item.id), [
    'request.injected_system', 'context.transcript', 'request.framing',
    'request.tool_schemas', 'request.configuration',
  ]);
  assert.ok(envelope.sections.every((item) => item.bytes > 0 && item.estimated_tokens > 0));
  assert.deepEqual(envelope.configuration, {
    temperature: { sent: true, value: 0 },
    max_output_tokens: { sent: true, value: 2048 },
    reasoning_effort: { sent: true, value: 'medium' },
    enable_thinking: { sent: true, value: true },
    reasoning_mode: { sent: false, value: null },
    tool_choice: 'auto',
    tool_call_mode: 'single',
    parallel_tool_calls: { sent: false, value: null },
  });
  assert.deepEqual(envelope.shape.message_roles, { system: 1, user: 1 });
  assert.equal(envelope.shape.tool_schema_count, 1);
  assert.equal(envelope.shape.tools[0].name, 'read');
  assert.ok(envelope.shape.tools[0].schema_bytes > 0);
  assert.equal(envelope.shape.tool_call_count, 0);
  assert.throws(() => assertProviderEnvelopeFits(envelope, { scaledTokens: 1 }), { code: 'context_too_large' });
  assert.equal(assertProviderEnvelopeFits(envelope, { scaledTokens: 100_000, windowTokens: 100_000 }), true);
});

test('provider envelope rejects an omitted tools collection at the contract boundary', () => {
  assert.throws(() => measureProviderEnvelope({ model: 'qwen', messages: [] }), {
    code: 'provider_envelope_invalid',
  });
});

test('generated system guidance follows identity while retaining injected envelope attribution', () => {
  const context = [
    { role: 'system', content: 'identity', provenance: 'engine_policy' },
    { role: 'system', content: 'volatile work state', provenance: 'conversation_work' },
    { role: 'user', content: 'inspect', provenance: 'transcript', trust: 'operator' },
  ];
  const request = providerRequest({
    reliability: { instructions: () => 'dialect guidance' },
    tools: {
      providerSurface: () => ({
        definitions: [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }],
        receipt: null,
      }),
      catalogSnapshot: () => [{ name: 'fs_read' }, { name: 'tool_search' }],
    },
  }, { model: 'fixture', maxOutputTokens: 1024 }, context);
  assert.equal(request.messages.length, 3);
  assert.equal(request.messages[0].role, 'system');
  assert.match(request.messages[0].content, /^identity\n\ndialect guidance/iu);
  assert.match(request.messages[0].content, /^identity\n\ndialect guidance\n\nInstalled tool names/iu);
  assert.equal(request.messages[1].role, 'user');
  assert.match(request.messages[1].content, /nna-context-notice[^]*volatile work state/iu);
  assert.equal(request.messages[2].content, 'inspect');
  assert.equal(request.messages.filter((item) => item.role === 'system').length, 1);
  const envelope = measureProviderEnvelope(request, context);
  assert.equal(envelope.sections.find((item) => item.id === 'request.injected_system').items, 2);
  assert.equal(envelope.sections.find((item) => item.id === 'context.engine_policy').items, 1);
  assert.equal(envelope.sections.find((item) => item.id === 'context.conversation_work').items, 1);
  assert.equal(envelope.sections.find((item) => item.id === 'context.transcript').items, 1);
});

test('ordinary conversation retains its foundational tool surface and one system message', () => {
  const context = [
    { role: 'system', content: 'identity', provenance: 'engine_policy' },
    { role: 'user', content: 'What makes cooperative board games fun?', provenance: 'transcript', trust: 'operator' },
  ];
  const request = providerRequest({
    reliability: { instructions: () => 'tool dialect' },
    tools: {
      providerSurface: () => ({ definitions: ['foundation'], receipt: null }),
      catalogSnapshot: () => [{ name: 'tool_search' }],
    },
  }, { model: 'fixture', maxOutputTokens: 32_000 }, context);
  assert.equal(request.messages.filter((item) => item.role === 'system').length, 1);
  assert.deepEqual(request.tools, ['foundation']);
  assert.match(request.messages[0].content, /tool dialect/iu);
  assert.equal(request.maxOutputTokens, 32_000);
  assert.equal(request.toolCallMode, 'single');
  assert.equal(request.parallelToolCalls, false);
  const batch = providerRequest({
    reliability: { instructions: () => 'tool dialect' },
    tools: {
      providerSurface: () => ({ definitions: ['foundation'], receipt: null }),
      catalogSnapshot: () => [{ name: 'tool_search' }],
    },
  }, { model: 'fixture', maxOutputTokens: 32_000, profile: { toolCallMode: 'batch' } }, context);
  assert.equal(batch.toolCallMode, 'batch');
  assert.equal(Object.hasOwn(batch, 'parallelToolCalls'), false);
});

test('provider envelope reports the controls actually sent for Qwen models', () => {
  const envelope = measureProviderEnvelope({
    model: 'qwen3.8-27b@q6_k_xl', messages: [], tools: [], reasoningEffort: 'low',
  });
  assert.deepEqual(envelope.configuration.reasoning_effort, { sent: false, value: null });
  assert.deepEqual(envelope.configuration.enable_thinking, { sent: false, value: null });

  const disabled = measureProviderEnvelope({
    model: 'qwen3.8-27b@q6_k_xl', messages: [], tools: [], reasoningMode: 'off',
  });
  assert.deepEqual(disabled.configuration.reasoning_effort, { sent: true, value: 'none' });
  assert.deepEqual(disabled.configuration.enable_thinking, { sent: true, value: false });
});

test('provider envelope reports canonical multi-call message shape without retaining content or arguments', () => {
  const secret = 'must-not-enter-redacted-envelope';
  const request = {
    model: 'qwen', temperature: null, maxOutputTokens: null,
    messages: [
      { role: 'assistant', content: secret, tool_calls: [
        { id: 'call-a', type: 'function', function: { name: 'fs_read', arguments: JSON.stringify({ path: secret }) } },
        { id: 'call-b', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: secret }) } },
      ] },
      { role: 'tool', tool_call_id: 'call-a', content: secret },
      { role: 'tool', tool_call_id: 'call-b', content: secret },
    ],
    tools: [
      { type: 'function', function: { name: 'fs_read', description: secret, parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'web_search', description: secret, parameters: { type: 'object' } } },
    ],
  };
  const envelope = measureProviderEnvelope(request, request.messages);
  assert.deepEqual(envelope.shape.message_roles, { assistant: 1, tool: 2 });
  assert.equal(envelope.shape.assistant_tool_call_messages, 1);
  assert.equal(envelope.shape.tool_call_count, 2);
  assert.equal(envelope.shape.max_tool_calls_per_message, 2);
  assert.deepEqual(envelope.shape.tools.map((item) => item.name), ['fs_read', 'web_search']);
  assert.equal(envelope.configuration.temperature.sent, false);
  assert.equal(JSON.stringify({ configuration: envelope.configuration, shape: envelope.shape }).includes(secret), false);
});

test('token receipts keep provider measurements separate from estimates for unreported attempts', () => {
  const manifest = { requestFingerprint: 'a'.repeat(64), envelope: {
    schema: 'nna.provider-envelope.v1', estimated_input_tokens: 100,
  } };
  const active = { turnId: 'turn', stepId: 'step', providerResource: 'local', modelName: 'qwen' };
  const measured = createProviderTokenReceipt(manifest, active, {
    attemptId: 'attempt-1', outcome: 'completed', usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 },
    eventShape: {
      transport_activity_events: 2, transport_bytes: 240,
      text_events: 0, text_bytes: 0, reasoning_events: 0, reasoning_bytes: 0,
      tool_fragment_events: 0, tool_fragment_count: 0, usage_events: 1,
      metadata_events: 1, terminal_events: 1, unrecognized_delta_events: 1,
      unrecognized_delta_fields: new Set(['analysis']),
    }, finishReason: 'stop',
  });
  const estimated = createProviderTokenReceipt(manifest, active, {
    attemptId: 'attempt-2', outcome: 'failed', outputBytes: 30,
  });
  const total = aggregateTokenReceipts([measured, estimated]);
  assert.equal(measured.accounting.measurement, 'provider');
  assert.deepEqual(measured.event_shape, {
    transport_activity_events: 2, transport_bytes: 240,
    text_events: 0, text_bytes: 0, reasoning_events: 0, reasoning_bytes: 0,
    tool_fragment_events: 0, tool_fragment_count: 0, usage_events: 1,
    metadata_events: 1, terminal_events: 1, unrecognized_delta_events: 1,
    unrecognized_delta_fields: ['analysis'], finish_reason: 'stop', usage_present: true,
  });
  assert.equal(estimated.accounting.measurement, 'estimated');
  assert.equal(total.measured_total_tokens, 100);
  assert.equal(total.estimated_unreported_tokens, 110);
  assert.equal(total.accounted_total_tokens, 210);
  assert.equal(total.measurement, 'mixed');
  const record = { usage: { total_tokens: 100 }, token_accounting: total };
  assert.equal(receiptTokenText(record), '100+~110 tokens');
  assert.equal(detailedTokenText(record), '100 measured tokens + ~110 unreported');
  assert.equal(statusTokenText(record.usage, total), '100+~110 tokens');
});

test('partial provider usage derives its missing component from the measured total', () => {
  const manifest = { envelope: { estimated_input_tokens: 80 } };
  const inputOnly = createProviderTokenReceipt(manifest, {}, {
    usage: { prompt_tokens: 40, total_tokens: 100 }, outputBytes: 900,
  });
  const outputOnly = createProviderTokenReceipt(manifest, {}, {
    usage: { completion_tokens: 30, total_tokens: 100 }, outputBytes: 900,
  });
  for (const receipt of [inputOnly, outputOnly]) {
    assert.equal(receipt.accounting.measurement, 'mixed');
    assert.equal(receipt.accounting.component_measurement, 'derived');
    assert.equal(receipt.accounting.accounted_input_tokens + receipt.accounting.accounted_output_tokens, 100);
    assert.equal(receipt.accounting.accounted_total_tokens, 100);
  }
  assert.deepEqual([inputOnly.accounting.accounted_input_tokens, inputOnly.accounting.accounted_output_tokens], [40, 60]);
  assert.deepEqual([outputOnly.accounting.accounted_input_tokens, outputOnly.accounting.accounted_output_tokens], [70, 30]);
  const aggregate = aggregateTokenReceipts([inputOnly, outputOnly]);
  assert.equal(aggregate.accounted_input_tokens + aggregate.accounted_output_tokens, aggregate.accounted_total_tokens);
});

test('negative and unsafe provider usage is not counted as measured tokens', () => {
  for (const count of [-1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => sanitizeProviderUsage({ total_tokens: count }), { code: 'provider_usage_invalid' });
  }
  const receipt = createProviderTokenReceipt({ envelope: { estimated_input_tokens: 80 } }, {}, {
    usage: { prompt_tokens: -20, completion_tokens: Number.MAX_SAFE_INTEGER + 1, total_tokens: -1 },
    outputBytes: 30,
  });
  assert.equal(receipt.reported_usage, null);
  assert.equal(receipt.accounting.measurement, 'estimated');
  assert.deepEqual([receipt.accounting.accounted_input_tokens, receipt.accounting.accounted_output_tokens], [80, 10]);
  const contradictory = createProviderTokenReceipt({ envelope: { estimated_input_tokens: 80 } }, {}, {
    usage: { prompt_tokens: 40, total_tokens: 10 }, outputBytes: 30,
  });
  assert.equal(contradictory.accounting.accounted_total_tokens, 50);
  assert.equal(contradictory.accounting.accounted_input_tokens + contradictory.accounting.accounted_output_tokens, 50);
  const inconsistentTotal = createProviderTokenReceipt({ envelope: { estimated_input_tokens: 80 } }, {}, {
    usage: { prompt_tokens: 80, completion_tokens: 80, total_tokens: 100 },
  });
  assert.equal(inconsistentTotal.accounting.accounted_total_tokens, 160);
  assert.equal(inconsistentTotal.accounting.accounted_input_tokens
    + inconsistentTotal.accounting.accounted_output_tokens, 160);
});

test('all-zero provider usage falls back to observed nonempty request and output estimates', () => {
  const receipt = createProviderTokenReceipt({ envelope: { estimated_input_tokens: 80 } }, {}, {
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, outputBytes: 300,
  });
  assert.equal(receipt.reported_usage, null);
  assert.equal(receipt.accounting.measurement, 'estimated');
  assert.deepEqual([receipt.accounting.accounted_input_tokens, receipt.accounting.accounted_output_tokens], [80, 100]);
  assert.equal(receipt.accounting.accounted_total_tokens, 180);
});

test('provider envelope folds excess section identities without dropping their token weight', () => {
  const context = Array.from({ length: 70 }, (_, index) => ({
    role: 'system', content: `section-${index}`, provenance: `unique_${index}`,
  }));
  const envelope = measureProviderEnvelope({ model: 'qwen', messages: context, tools: [] }, context);
  assert.equal(envelope.sections.length, 64);
  assert.equal(envelope.sections.at(-1).id, 'context.other');
  assert.equal(envelope.estimated_input_tokens,
    envelope.sections.reduce((total, section) => total + section.estimated_tokens, 0));
});

test('failed retry usage and successful usage both produce durable attempt receipts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-token-receipts-'));
  const stores = join(root, 'sessions');
  let attempt = 0;
  const provider = { async *stream() {
    attempt += 1;
    if (attempt === 1) {
      yield { type: 'usage', usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } };
      throw new ContractError('provider_transient', 'retry fixture', true);
    }
    yield { type: 'text', text: 'Completed.' };
    yield { type: 'usage', usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } };
    yield { type: 'terminal', finishReason: 'stop' };
  } };
  const engine = new SessionEngine({
    config: resolveManifest({
      persistence: 'durable', workspace_root: root,
      provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9999/v1', model: 'fixture', trust_zone: 'loopback' },
    }),
    sessionId: 'token-session', storeRoot: stores,
    reviewerRoot: join(root, 'reviewers'), providerFactory: () => provider,
  });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'token-turn', content: 'Complete this' }, 'operator');
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.usage, { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32 });
  assert.equal(result.token_accounting.attempts, 3);
  assert.equal(result.token_accounting.measured_total_tokens, 32);
  assert.ok(result.token_accounting.estimated_unreported_tokens > 0);
  await engine.shutdown({ request_id: 'token-shutdown' });

  const store = new JournalStore(stores, 'token-session');
  const recovered = await store.open();
  const receipts = recovered.records.filter((item) => item.type === 'provider_token_receipt');
  assert.equal(receipts.length, 3);
  assert.deepEqual(receipts.map((item) => item.payload.outcome), ['failed', 'completed', 'completed']);
  assert.deepEqual(receipts.map((item) => item.payload.event_shape?.usage_events), [1, 1, 0]);
  assert.deepEqual(receipts.map((item) => item.payload.event_shape?.text_events), [0, 0, 1]);
  assert.deepEqual(receipts.map((item) => item.payload.event_shape?.terminal_events), [0, 1, 1]);
  assert.ok(receipts.every((item) => /^[a-f0-9]{64}$/u.test(item.payload.receipt_id)));
  await store.close();
});

test('an idle auxiliary provider receipt is durable without adopting a later turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-idle-receipt-'));
  const stores = join(root, 'sessions');
  const engine = new SessionEngine({
    config: resolveManifest({ persistence: 'durable', workspace_root: root,
      provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9999/v1', model: 'fixture', trust_zone: 'loopback' } }),
    sessionId: 'idle-receipt', storeRoot: stores, reviewerRoot: join(root, 'reviewers'),
  });
  await engine.initialize();
  try {
    const route = engine.router.resolve('primary');
    const request = { model: route.model, messages: [{ role: 'user', content: 'Create a handoff.' }],
      tools: [], maxOutputTokens: 64 };
    const receipt = await engine.recordProviderAttempt({ request, context: request.messages, route,
      receiptOwner: engine.captureProviderAttemptOwner(), role: 'semantic_handoff', attemptId: 'handoff-idle',
      outcome: 'completed', usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } });
    assert.equal(receipt.turn_id, null);
    assert.equal(receipt.step_id, null);
    assert.equal(receipt.accounting.accounted_total_tokens, 10);
    const records = (await engine.store.readRecords()).records
      .filter((entry) => entry.type === 'provider_token_receipt');
    assert.equal(records.length, 1);
    assert.equal(records[0].payload.turn_id, null);
    assert.equal(records[0].payload.role, 'semantic_handoff');
  } finally { await engine.shutdown({ request_id: 'stop-idle-receipt' }); }
});

test('cache evidence preserves the difference between an unreported and a missed cache', () => {
  // Why: a host that reports no cache fields never measured prefix reuse, while a
  // host that reports zeros measured a total miss. Collapsing both to zero would
  // let an operator trust a rate the provider never produced.
  assert.equal(normalizedCacheUsage({ prompt_tokens: 500 }), null);
  assert.deepEqual(normalizedCacheUsage({ prompt_tokens: 500, cached_tokens: 0 }),
    { cache_read_tokens: 0, cache_write_tokens: 0 });
  assert.equal(normalizedCacheUsage(null), null);
  assert.equal(normalizedCacheUsage('unavailable'), null);
  // An unmeasured rate is null, never zero.
  assert.equal(cacheHitRate({ accounted_input_tokens: 100 }), null);
  assert.equal(cacheHitRate({ cache_read_tokens: 0, accounted_input_tokens: 100 }), null);
});

test('cache evidence reads every supported provider reporting shape', () => {
  assert.deepEqual(normalizedCacheUsage({ prompt_tokens: 500, prompt_tokens_details: { cached_tokens: 90_000 } }),
    { cache_read_tokens: 90_000, cache_write_tokens: 0 });
  assert.deepEqual(normalizedCacheUsage({ input_tokens: 400, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 2_500 }),
    { cache_read_tokens: 80_000, cache_write_tokens: 2_500 });
  assert.deepEqual(normalizedCacheUsage({ prompt_tokens: 300, cache_read_tokens: 70_000 }),
    { cache_read_tokens: 70_000, cache_write_tokens: 0 });
  assert.deepEqual(normalizedCacheUsage({ prompt_cache_hit_tokens: 2_048 }),
    { cache_read_tokens: 2_048, cache_write_tokens: 0 });
});

test('the provider token receipt and its aggregate carry measured cache evidence', () => {
  const manifest = { envelope: { estimated_input_tokens: 1_000 } };
  const cached = createProviderTokenReceipt(manifest, { turnId: 't1' }, {
    outcome: 'completed',
    usage: { prompt_tokens: 400, completion_tokens: 50, total_tokens: 450,
      cache_read_input_tokens: 80_000, cache_creation_input_tokens: 2_500 },
  });
  assert.deepEqual(cached.cache_usage, { cache_read_tokens: 80_000, cache_write_tokens: 2_500 });
  const total = aggregateTokenReceipts([cached]);
  assert.equal(total.cache_read_tokens, 80_000);
  assert.equal(total.cache_write_tokens, 2_500);
  assert.equal(total.cache_observed_attempts, 1);
  // 80000 / (400 + 80000 + 2500): the denominator is the processed window.
  assert.ok(Math.abs(total.cache_hit_rate - 0.965018) < 1e-5, `rate: ${total.cache_hit_rate}`);
});

test('a receipt without cache reporting contributes no cache evidence', () => {
  const plain = createProviderTokenReceipt({}, { turnId: 't2' }, {
    outcome: 'completed', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  assert.equal(plain.cache_usage, null);
  const total = aggregateTokenReceipts([plain]);
  // Why absent instead of zero: an unreported host must not read as a total miss.
  assert.equal('cache_read_tokens' in total, false);
  assert.equal(total.cache_hit_rate, undefined);
  assert.equal(total.accounted_total_tokens, 15);
});
