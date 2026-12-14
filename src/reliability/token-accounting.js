// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { ContractError } from '../ids.js';
import { providerReasoningControls } from '../provider/reasoning.js';
import { providerRequestMetadata } from '../provider/request-metadata.js';
import { estimateTokenValue } from './context-token-measurement.js';
import { positiveInteger } from '../values.js';

const TOKEN_BYTE_RATIO = 3;
const MAX_SECTIONS = 64;

export function measureProviderEnvelope(request, context = [], options = {}) {
  validateRequest(request);
  const messages = request.messages ?? [];
  const sections = new Map();
  const metadata = providerRequestMetadata(request);
  let provenanceStatus = 'available';
  if (Array.isArray(metadata?.accountingSections) && metadata.accountingSections.length > 0) {
    for (const item of metadata.accountingSections) addSection(sections, item.id, item.message);
  } else {
    const injectedCount = Math.max(0, messages.length - context.length);
    const declaredInjected = metadata?.injectedMessageIndexes;
    const injectedIndexes = new Set(declaredInjected ?? []);
    const aligned = messages.length >= context.length && injectedIndexes.size === injectedCount
      && (declaredInjected === undefined || declaredInjected.length === injectedIndexes.size)
      && [...injectedIndexes].every((index) => Number.isSafeInteger(index) && index >= 0 && index < messages.length);
    if (!aligned) provenanceStatus = 'unavailable';
    let contextIndex = 0;
    for (let index = 0; index < messages.length; index += 1) {
      const injected = injectedIndexes.has(index);
      const provenance = !aligned ? 'request.unattributed' : injected ? 'request.injected_system'
        : `context.${sectionLabel(context[contextIndex]?.provenance)}`;
      addSection(sections, provenance, messages[index]);
      if (!injected) contextIndex += 1;
    }
  }
  addSection(sections, 'request.framing', { messages: [], tools: [] });
  addSection(sections, 'request.tool_schemas', request.tools ?? []);
  addSection(sections, 'request.configuration', requestConfiguration(request));
  const inventory = boundedInventory(sections);
  let inputTokens = inventory.reduce((total, item) => total + item.estimated_tokens, 0);
  let degraded = false;
  if (typeof options.requestTokenCounter === 'function') {
    try {
      const counted = options.requestTokenCounter(request);
      if (!Number.isSafeInteger(counted) || counted < 0) throw new Error('invalid token count');
      inputTokens = counted;
    } catch {
      degraded = true;
    }
  }
  const outputReserve = positiveInteger(options.outputReserveTokens) ?? 0;
  return Object.freeze({
    schema: 'nna.provider-envelope.v1', measurement: options.requestTokenCounter && !degraded && options.tokenizerExact ? 'measured' : 'estimated',
    tokenizer_identity: options.requestTokenCounter && !degraded ? options.tokenizerIdentity ?? 'custom_request_counter' : 'semantic_text_script_aware_v3',
    tokenizer_degraded: degraded,
    provenance_status: provenanceStatus,
    estimator: 'semantic_text_script_aware_v3',
    estimated_input_tokens: inputTokens,
    reserved_output_tokens: outputReserve,
    reserved_total_tokens: inputTokens + outputReserve,
    configured_output_limit_tokens: positiveInteger(request.maxOutputTokens),
    configuration: providerConfiguration(request),
    shape: providerRequestShape(request),
    sections: Object.freeze(inventory),
  });
}

export function assertProviderEnvelopeFits(envelope, budget) {
  if (!envelope || envelope.schema !== 'nna.provider-envelope.v1') {
    throw new ContractError('provider_envelope_invalid', 'provider envelope measurement is invalid');
  }
  if (positiveInteger(budget?.scaledTokens) && envelope.estimated_input_tokens > budget.scaledTokens) {
    throw new ContractError('context_too_large', 'complete provider request exceeds conservative input threshold');
  }
  if (positiveInteger(budget?.windowTokens) && envelope.reserved_total_tokens > budget.windowTokens) {
    throw new ContractError('context_too_large', 'complete provider request plus output reserve exceeds model context window');
  }
  return true;
}

export function createProviderTokenReceipt(manifest, active, detail = {}) {
  const observedUsage = normalizedUsage(detail.usage);
  const cacheUsage = normalizedCacheUsage(detail.usage);
  const estimatedInput = manifest?.envelope?.estimated_input_tokens ?? null;
  const estimatedOutput = estimateBytes(detail.outputBytes ?? 0);
  // Why: some OpenAI-compatible hosts emit an all-zero usage object when usage
  // accounting is unavailable. A nonempty dispatched request cannot consume zero tokens.
  const reported = observedUsage && Object.values(observedUsage).every((value) => value === null || value === 0)
    && ((estimatedInput ?? 0) > 0 || estimatedOutput > 0) ? null : observedUsage;
  const accounting = reconcile(reported, estimatedInput, estimatedOutput);
  const core = {
    schema: 'nna.provider-token-receipt.v1', turn_id: active?.turnId ?? null,
    step_id: active?.stepId ?? null, attempt_id: detail.attemptId ?? active?.attemptId ?? null,
    logical_request_id: detail.logicalRequestId ?? active?.logicalRequestId ?? null,
    role: detail.role ?? 'primary',
    provider_profile: detail.providerProfile ?? active?.providerResource ?? null,
    model: detail.model ?? active?.modelName ?? null,
    // Security: a reviewer call that inherits the primary selection reviews the agent's own
    // request. The receipt keeps that condition so durable evidence never hides it.
    self_review: detail.self_review === true,
    request_fingerprint: manifest?.requestFingerprint ?? null,
    outcome: detail.outcome ?? 'failed', reason_code: detail.reasonCode ?? null,
    duration_ms: finiteNonnegative(detail.durationMs), dispatch: 'attempted',
    event_shape: providerEventShape(detail.eventShape, detail.finishReason ?? active?.finishReason),
    envelope: manifest?.envelope ?? null, reported_usage: reported, cache_usage: cacheUsage, accounting,
  };
  return Object.freeze({
    ...core, receipt_id: digest(core), recorded_at: new Date().toISOString(),
  });
}

function providerEventShape(value, finishReason) {
  if (!value || typeof value !== 'object') return null;
  const count = (key) => Number.isSafeInteger(value[key]) && value[key] >= 0 ? value[key] : 0;
  const fields = value.unrecognized_delta_fields instanceof Set
    ? [...value.unrecognized_delta_fields]
    : Array.isArray(value.unrecognized_delta_fields) ? value.unrecognized_delta_fields : [];
  return Object.freeze({
    transport_activity_events: count('transport_activity_events'), transport_bytes: count('transport_bytes'),
    text_events: count('text_events'), text_bytes: count('text_bytes'),
    reasoning_events: count('reasoning_events'), reasoning_bytes: count('reasoning_bytes'),
    tool_fragment_events: count('tool_fragment_events'), tool_fragment_count: count('tool_fragment_count'),
    usage_events: count('usage_events'), metadata_events: count('metadata_events'),
    terminal_events: count('terminal_events'), unrecognized_delta_events: count('unrecognized_delta_events'),
    unrecognized_delta_fields: Object.freeze(fields.slice(0, 16)),
    finish_reason: typeof finishReason === 'string' ? finishReason.slice(0, 128) : null,
    usage_present: count('usage_events') > 0,
  });
}

export function aggregateTokenReceipts(receipts = []) {
  const valid = receipts.filter((item) => item?.schema === 'nna.provider-token-receipt.v1');
  const totals = valid.reduce((result, item) => {
    const value = item.accounting ?? {};
    result.measured += value.measured_total_tokens ?? 0;
    result.estimated += value.estimated_unreported_tokens ?? 0;
    result.input += value.accounted_input_tokens ?? 0;
    result.output += value.accounted_output_tokens ?? 0;
    result.cacheRead += item.cache_usage?.cache_read_tokens ?? 0;
    result.cacheWrite += item.cache_usage?.cache_write_tokens ?? 0;
    if (item.cache_usage) result.cacheAttempts += 1;
    result.measuredAttempts += value.measurement === 'provider' ? 1 : 0;
    result.estimatedAttempts += value.measurement === 'estimated' ? 1 : 0;
    result.mixedAttempts += value.measurement === 'mixed' ? 1 : 0;
    return result;
  }, { measured: 0, estimated: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheAttempts: 0,
    measuredAttempts: 0, estimatedAttempts: 0, mixedAttempts: 0 });
  return Object.freeze({
    schema: 'nna.token-accounting.v1', attempts: valid.length,
    measured_attempts: totals.measuredAttempts, estimated_attempts: totals.estimatedAttempts,
    mixed_attempts: totals.mixedAttempts, measured_total_tokens: totals.measured,
    estimated_unreported_tokens: totals.estimated,
    accounted_input_tokens: totals.input, accounted_output_tokens: totals.output,
    accounted_total_tokens: totals.measured + totals.estimated,
    measurement: aggregateMeasurement(totals),
    ...cacheAccounting(totals),
    by_role: roleAccounting(valid),
  });
}

export function combineTokenAccounting(summaries = []) {
  const valid = summaries.filter((item) => item?.schema === 'nna.token-accounting.v1');
  const fields = [
    'attempts', 'measured_attempts', 'estimated_attempts', 'mixed_attempts',
    'measured_total_tokens', 'estimated_unreported_tokens',
    'accounted_input_tokens', 'accounted_output_tokens', 'accounted_total_tokens',
    'cache_read_tokens', 'cache_write_tokens', 'cache_observed_attempts',
  ];
  const result = { schema: 'nna.token-accounting.v1' };
  for (const key of fields) result[key] = valid.reduce((total, item) => total + (item[key] ?? 0), 0);
  result.measurement = result.mixed_attempts > 0 ? 'mixed' : result.estimated_unreported_tokens > 0
    ? (result.measured_total_tokens > 0 ? 'mixed' : 'estimated')
    : result.measured_total_tokens > 0 ? 'provider' : 'unavailable';
  result.cache_hit_rate = cacheHitRate(result);
  result.by_role = mergeRoleAccounting(valid.map((item) => item.by_role));
  return Object.freeze(result);
}

/**
 * Cache read as a share of the input the provider actually processed.
 *
 * Why the denominator: a cached prompt is still billed as input, so `read / input`
 * can exceed 1 on hosts that report `prompt_tokens` as the uncached remainder.
 * Adding the cache counts gives the true processed window and matches the rate the
 * OpenChamber pane computes from the wire payload, so both surfaces agree.
 */
export function cacheHitRate(value) {
  const read = nonnegative(value?.cache_read_tokens);
  if (read === null || read === 0) return null;
  const input = nonnegative(value?.accounted_input_tokens) ?? nonnegative(value?.input_tokens) ?? 0;
  const write = nonnegative(value?.cache_write_tokens) ?? 0;
  const processed = input + read + write;
  return processed > 0 ? Math.min(1, read / processed) : null;
}

function cacheAccounting(totals) {
  // Why: a host that never reported cache fields contributes no cache evidence.
  // Emitting zero would read as a measured total miss in every downstream meter.
  if (totals.cacheAttempts === 0) return {};
  return {
    cache_read_tokens: totals.cacheRead, cache_write_tokens: totals.cacheWrite,
    cache_observed_attempts: totals.cacheAttempts,
    cache_hit_rate: cacheHitRate({
      cache_read_tokens: totals.cacheRead, cache_write_tokens: totals.cacheWrite,
      accounted_input_tokens: totals.input,
    }),
  };
}

function nonnegative(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The cache fields a request's telemetry carries, when the provider reported any.
 *
 * Why here rather than in the provider runner: the prefix-reuse rate decides whether
 * a step rewrote the cached head, and it must be computed with the same keys and the
 * same denominator as the durable receipt. Empty means the host reported no cache
 * fields at all, which is different from a measured total miss.
 */
export function cacheTelemetryDetail(usage) {
  const evidence = normalizedCacheUsage(usage);
  if (!evidence) return {};
  const promptTokens = nonnegative(usage?.prompt_tokens) ?? nonnegative(usage?.input_tokens) ?? 0;
  return {
    cache_read_tokens: evidence.cache_read_tokens,
    cache_write_tokens: evidence.cache_write_tokens,
    cache_hit_rate: cacheHitRate({
      cache_read_tokens: evidence.cache_read_tokens, cache_write_tokens: evidence.cache_write_tokens,
      accounted_input_tokens: promptTokens,
    }),
  };
}

function roleAccounting(receipts) {
  const roles = {};
  for (const receipt of receipts) {
    const role = sectionLabel(receipt.role ?? 'primary');
    const current = roles[role] ?? { attempts: 0, measured_total_tokens: 0, estimated_unreported_tokens: 0 };
    current.attempts += 1;
    current.measured_total_tokens += receipt.accounting?.measured_total_tokens ?? 0;
    current.estimated_unreported_tokens += receipt.accounting?.estimated_unreported_tokens ?? 0;
    roles[role] = current;
  }
  return Object.freeze(Object.fromEntries(Object.entries(roles).map(([key, value]) => [key, Object.freeze({
    ...value, accounted_total_tokens: value.measured_total_tokens + value.estimated_unreported_tokens,
  })])));
}

function mergeRoleAccounting(values) {
  const roles = {};
  for (const value of values.filter(Boolean)) for (const [role, accounting] of Object.entries(value)) {
    const current = roles[role] ?? { attempts: 0, measured_total_tokens: 0, estimated_unreported_tokens: 0 };
    for (const key of Object.keys(current)) current[key] += accounting[key] ?? 0;
    roles[role] = current;
  }
  return Object.freeze(Object.fromEntries(Object.entries(roles).map(([key, value]) => [key, Object.freeze({
    ...value, accounted_total_tokens: value.measured_total_tokens + value.estimated_unreported_tokens,
  })])));
}

function reconcile(reported, estimatedInput, estimatedOutput) {
  const measuredInput = reported?.input_tokens ?? null;
  const measuredOutput = reported?.output_tokens ?? null;
  const reportedTotal = reported?.total_tokens ?? null;
  // Compatibility: preserve valid components when a provider reports an impossible smaller total.
  const componentTotal = sumKnown(measuredInput, measuredOutput);
  const providerTotal = reportedTotal !== null
    && (measuredInput !== null && measuredInput > reportedTotal
      || measuredOutput !== null && measuredOutput > reportedTotal
      || componentTotal !== null && componentTotal > reportedTotal)
    ? componentTotal : reportedTotal ?? componentTotal;
  if (providerTotal !== null && measuredInput === null && measuredOutput === null) {
    const estimatedTotal = (estimatedInput ?? 0) + estimatedOutput;
    const input = estimatedTotal > 0 ? Math.round(providerTotal * ((estimatedInput ?? 0) / estimatedTotal)) : providerTotal;
    return Object.freeze({ measurement: 'mixed', component_measurement: 'estimated',
      accounted_input_tokens: input, accounted_output_tokens: providerTotal - input,
      accounted_total_tokens: providerTotal, measured_total_tokens: providerTotal, estimated_unreported_tokens: 0 });
  }
  if (providerTotal !== null && (measuredInput === null) !== (measuredOutput === null)) {
    const known = measuredInput ?? measuredOutput;
    if (known <= providerTotal) {
      // Invariant: a provider total owns the missing component; an independent estimate cannot change that total.
      const input = measuredInput ?? providerTotal - known;
      const output = measuredOutput ?? providerTotal - known;
      return Object.freeze({ measurement: 'mixed', component_measurement: 'derived',
        accounted_input_tokens: input, accounted_output_tokens: output,
        accounted_total_tokens: providerTotal, measured_total_tokens: providerTotal, estimated_unreported_tokens: 0 });
    }
  }
  const input = measuredInput ?? estimatedInput ?? 0;
  const output = measuredOutput ?? estimatedOutput;
  const measuredPortion = providerTotal ?? (measuredInput ?? 0) + (measuredOutput ?? 0);
  const estimatedMissing = providerTotal !== null ? 0
    : (measuredInput === null ? input : 0) + (measuredOutput === null ? output : 0);
  const measurement = providerTotal !== null ? 'provider'
    : measuredInput !== null || measuredOutput !== null ? 'mixed' : 'estimated';
  return Object.freeze({
    measurement, accounted_input_tokens: input, accounted_output_tokens: output,
    accounted_total_tokens: providerTotal ?? measuredPortion + estimatedMissing,
    measured_total_tokens: measuredPortion,
    estimated_unreported_tokens: estimatedMissing,
  });
}

function normalizedUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const input = firstInteger(usage, ['prompt_tokens', 'input_tokens', 'inputTokens']);
  const output = firstInteger(usage, ['completion_tokens', 'output_tokens', 'outputTokens']);
  const total = firstInteger(usage, ['total_tokens', 'totalTokens']);
  if (input === null && output === null && total === null) return null;
  return Object.freeze({ input_tokens: input, output_tokens: output, total_tokens: total });
}

// Why a shared reader: provider hosts disagree on cache reporting. OpenAI-compatible
// servers nest the count in `prompt_tokens_details.cached_tokens`, Anthropic-style
// servers report flat `cache_read_input_tokens`/`cache_creation_input_tokens`, and
// some report flat `cache_read_tokens`. Cache evidence decides the prefix-reuse
// rate, so a single normalizer keeps the receipt, the reliability engine, and the
// OpenChamber wire view from disagreeing about the same provider answer.
const CACHE_READ_KEYS = Object.freeze([
  'cache_read_tokens', 'cacheReadTokens', 'prompt_cache_hit_tokens', 'cached_tokens', 'cache_read_input_tokens',
]);
const CACHE_WRITE_KEYS = Object.freeze([
  'cache_write_tokens', 'cacheWriteTokens', 'cache_creation_input_tokens',
]);

export function normalizedCacheUsage(usage) {
  // Security: an absent breakdown and an all-zero breakdown are different facts.
  // Reporting zero read tokens for a host that never reported cache fields would
  // claim a total cache miss the provider never measured.
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const read = maximumInteger(usage, CACHE_READ_KEYS, usage?.prompt_tokens_details);
  const write = maximumInteger(usage, CACHE_WRITE_KEYS, null);
  if (read === null && write === null) return null;
  return Object.freeze({ cache_read_tokens: read ?? 0, cache_write_tokens: write ?? 0 });
}

function maximumInteger(value, keys, nested) {
  let maximum = null;
  const consider = (candidate) => {
    if (Number.isSafeInteger(candidate) && candidate >= 0 && (maximum === null || candidate > maximum)) maximum = candidate;
  };
  for (const key of keys) consider(value[key]);
  if (nested && typeof nested === 'object') for (const key of keys) consider(nested[key]);
  return maximum;
}

function addSection(sections, id, value) {
  const serialized = serializedValue(value);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  const current = sections.get(id) ?? { bytes: 0, tokens: 0, items: 0 };
  current.bytes += bytes;
  current.tokens += estimateTokenValue(value);
  current.items += 1;
  sections.set(id, current);
}

function boundedInventory(sections) {
  const entries = [...sections.entries()];
  if (entries.length <= MAX_SECTIONS) return Object.freeze(entries.map(inventoryItem));
  const retained = entries.slice(0, MAX_SECTIONS - 1).map(inventoryItem);
  const overflow = entries.slice(MAX_SECTIONS - 1).reduce((total, [, value]) => ({
    bytes: total.bytes + value.bytes, tokens: total.tokens + value.tokens, items: total.items + value.items,
  }), { bytes: 0, tokens: 0, items: 0 });
  return Object.freeze([...retained, inventoryItem(['context.other', overflow])]);
}

function inventoryItem([id, value]) {
  return Object.freeze({ id, bytes: value.bytes, estimated_tokens: value.tokens, items: value.items });
}

function requestConfiguration(request) {
  const { messages: _messages, tools: _tools, ...configuration } = request;
  return configuration;
}

function providerConfiguration(request) {
  const reasoning = providerReasoningControls(request);
  const effortSent = Object.hasOwn(reasoning, 'reasoning_effort');
  const thinkingSent = typeof reasoning.chat_template_kwargs?.enable_thinking === 'boolean';
  return Object.freeze({
    temperature: fieldState(Number.isFinite(request.temperature), request.temperature),
    max_output_tokens: fieldState(positiveInteger(request.maxOutputTokens) !== null, positiveInteger(request.maxOutputTokens)),
    reasoning_effort: fieldState(effortSent, reasoning.reasoning_effort),
    enable_thinking: fieldState(thinkingSent, reasoning.chat_template_kwargs?.enable_thinking),
    reasoning_mode: fieldState(typeof request.reasoningMode === 'string', request.reasoningMode),
    tool_choice: request.tools.length > 0 ? request.toolChoice ?? 'auto' : null,
    tool_call_mode: request.toolCallMode ?? 'single',
    parallel_tool_calls: fieldState(
      request.tools.length > 0 && typeof request.parallelToolCalls === 'boolean',
      request.parallelToolCalls,
    ),
  });
}

function fieldState(sent, value) {
  return Object.freeze({ sent, value: sent ? value : null });
}

function providerRequestShape(request) {
  const roles = {};
  let assistantToolCallMessages = 0;
  let toolCalls = 0;
  let maxToolCallsPerMessage = 0;
  for (const message of request.messages) {
    const role = sectionLabel(message?.role ?? 'unknown');
    roles[role] = (roles[role] ?? 0) + 1;
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls.length : 0;
    if (calls > 0) assistantToolCallMessages += 1;
    toolCalls += calls;
    maxToolCallsPerMessage = Math.max(maxToolCallsPerMessage, calls);
  }
  const tools = request.tools.slice(0, 128).map((tool) => Object.freeze({
    name: boundedToolName(tool?.function?.name), schema_bytes: serializedBytes(tool),
  }));
  return Object.freeze({
    message_count: request.messages.length,
    message_roles: Object.freeze(roles),
    assistant_tool_call_messages: assistantToolCallMessages,
    tool_call_count: toolCalls,
    max_tool_calls_per_message: maxToolCallsPerMessage,
    tool_schema_count: request.tools.length,
    tool_schema_bytes: request.tools.reduce((total, tool) => total + serializedBytes(tool), 0),
    tools: Object.freeze(tools),
  });
}

function boundedToolName(value) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 128) : 'unnamed';
}

function validateRequest(request) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.messages)
    || !Array.isArray(request.tools)) {
    throw new ContractError('provider_envelope_invalid', 'provider envelope requires messages and tools');
  }
}

function sectionLabel(value) {
  const label = typeof value === 'string' ? value : 'unattributed';
  return label.split(':', 1)[0].replace(/[^a-z0-9_.-]/giu, '_').slice(0, 64) || 'unattributed';
}

function serializedBytes(value) {
  return Buffer.byteLength(serializedValue(value), 'utf8');
}
function serializedValue(value) {
  try {
    return JSON.stringify(value ?? null);
  }
  catch {
    throw new ContractError('provider_envelope_invalid', 'provider envelope contains a non-JSON value');
  }
}
function estimateBytes(bytes) {
  return Math.ceil(Math.max(0, bytes) / TOKEN_BYTE_RATIO);
}
function finiteNonnegative(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}
function firstInteger(value, keys) {
  return keys.map((key) => value[key]).find((item) => Number.isSafeInteger(item) && item >= 0) ?? null;
}
function sumKnown(left, right) {
  return left !== null && right !== null ? left + right : null;
}
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function aggregateMeasurement(value) {
  if (value.estimated === 0 && value.mixedAttempts === 0) return value.measuredAttempts > 0 ? 'provider' : 'unavailable';
  if (value.measured === 0 && value.mixedAttempts === 0) return 'estimated';
  return 'mixed';
}
