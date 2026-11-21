// SPDX-License-Identifier: Apache-2.0
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveManifest } from '../src/config.js';
import { OpenAICompatibleProvider } from '../src/provider.js';
import { ToolCallAssembler } from '../src/reliability/tool-call-assembler.js';
import { VERSION } from '../src/product.js';

// Why: the prompt, the tool definition and the assertion in consume() must name the same
// tool and sentinel, so a rename cannot silently fail every provider probe.
const TOOL_NAME = 'nna_conformance_echo';
const TOOL_EXPECTED_TEXT = 'provider-ok';
const CONFORMANCE_STREAM_BYTES = 2_097_152;
const TOOL = Object.freeze({
  type: 'function', function: {
    name: TOOL_NAME, description: 'Return the supplied text.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['text'],
      properties: { text: { type: 'string' } },
    },
  },
});
const TOOL_SYSTEM_PROMPT = `Call ${TOOL_NAME} exactly once with text set to ${TOOL_EXPECTED_TEXT}. Do not answer in prose.`;
const TOOL_USER_PROMPT = 'Run the conformance tool now.';
const TEXT_SYSTEM_PROMPT = 'Reply with a brief plain-text acknowledgement.';
const TEXT_USER_PROMPT = 'Provider conformance check.';

export async function runProviderConformance(document, options = {}) {
  const input = validateDocument(document);
  const measuredAt = (options.now ?? (() => new Date()))().toISOString();
  const providers = await Promise.all(input.providers.map(
    (candidate) => probeProvider(candidate, options).catch((error) => failedProbe(candidate, error)),
  ));
  return Object.freeze({
    schema_version: 1, product_version: VERSION, measured_at: measuredAt,
    evidence_kind: 'live_provider_neutrality', content_retained: false,
    independent_implementation_claim: 'operator_declared',
    passed: providers.every((item) => item.passed), providers,
  });
}

async function probeProvider(candidate, options) {
  const config = resolveManifest({ persistence: 'ephemeral', provider: {
    id: candidate.id, endpoint: candidate.endpoint, model: candidate.model,
    trust_zone: candidate.trust_zone, credential_env: candidate.credential_env,
    tool_call_mode: candidate.tool_call_mode,
    capabilities: { streaming: true, tools: true },
  } });
  const profile = config.connectionRecords[candidate.id];
  // Why: resolveManifest keys records by connection id, and a record can be absent when an
  // id collides with a manifest default. Failing loudly here yields one failed provider
  // record rather than a half-built adapter that throws from inside a case.
  if (!profile) throw coded('provider_conformance_profile_missing');
  const adapter = new OpenAICompatibleProvider(profile, {
    // The adapter honours maxOutputBytes only as a floor above its own minimum; the deadline
    // that actually bounds a case is the AbortController in measuredCase.
    maxOutputBytes: CONFORMANCE_STREAM_BYTES,
    // Why: omitting fetch lets the adapter choose its production transport. Forcing
    // globalThis.fetch would send loopback and private-network probes through undici instead
    // of localProviderFetch, so the evidence would describe a transport production never uses.
  }, options.fetch ? { fetch: options.fetch } : {});
  const cases = [];
  cases.push(await measuredCase('model_enumeration', candidate.timeout_ms, async (signal) => {
    const capabilities = await adapter.capabilities(signal);
    if (!capabilities.models.includes(candidate.model)) throw coded('selected_model_missing');
    return { model_count: capabilities.models.length };
  }));
  cases.push(await measuredCase('streaming_text', candidate.timeout_ms, async (signal) => {
    const result = await consume(adapter, request(candidate.model, false), signal);
    if (result.text_bytes === 0) throw coded('provider_empty_text');
    return result;
  }));
  cases.push(await measuredCase('streaming_tool_call', candidate.timeout_ms, async (signal) => {
    const result = await consume(adapter, request(candidate.model, true, profile.toolCallMode), signal);
    if (!result.valid_tool_call) throw coded('provider_tool_call_missing');
    return result;
  }));
  return Object.freeze({
    id: candidate.id, implementation: candidate.implementation,
    implementation_version: candidate.implementation_version,
    endpoint_origin: new URL(profile.endpoint).origin, model: candidate.model,
    tool_call_mode: profile.toolCallMode,
    passed: cases.every((item) => item.passed), cases,
  });
}

function request(model, tools, toolCallMode = 'single') {
  return Object.freeze({
    model, temperature: 0, maxOutputTokens: 256,
    messages: tools ? [
      { role: 'system', content: TOOL_SYSTEM_PROMPT },
      { role: 'user', content: TOOL_USER_PROMPT },
    ] : [
      { role: 'system', content: TEXT_SYSTEM_PROMPT },
      { role: 'user', content: TEXT_USER_PROMPT },
    ],
    tools: tools ? [TOOL] : [],
    toolCallMode,
    ...(tools && toolCallMode === 'single' ? { parallelToolCalls: false } : {}),
  });
}

async function consume(adapter, providerRequest, signal) {
  const assembler = new ToolCallAssembler();
  let textBytes = 0; let reasoningBytes = 0; let usageEvents = 0; let terminalEvents = 0;
  for await (const item of adapter.stream(providerRequest, signal)) {
    if (terminalEvents > 0) throw coded('provider_conflicting_terminal');
    if (item.type === 'text') textBytes += Buffer.byteLength(item.text, 'utf8');
    else if (item.type === 'reasoning') reasoningBytes += Buffer.byteLength(item.text, 'utf8');
    else if (item.type === 'tool_fragment') assembler.add(item.fragments);
    else if (item.type === 'usage') usageEvents += 1;
    else if (item.type === 'terminal') terminalEvents += 1;
  }
  if (terminalEvents !== 1) throw coded('provider_terminal_count_invalid');
  const calls = assembler.complete();
  const valid = calls.length === 1 && !calls[0].invalid && calls[0].name === TOOL_NAME
    && calls[0].args?.text === TOOL_EXPECTED_TEXT;
  return {
    text_bytes: textBytes, reasoning_bytes: reasoningBytes, usage_events: usageEvents,
    terminal_events: terminalEvents, tool_call_count: calls.length, valid_tool_call: valid,
  };
}

async function measuredCase(name, timeoutMs, operation) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  try {
    const metrics = await operation(controller.signal);
    return Object.freeze({ name, passed: true, elapsed_ms: round(performance.now() - started), ...metrics });
  } catch (error) {
    return Object.freeze({
      name, passed: false, elapsed_ms: round(performance.now() - started),
      error_code: safeCode(controller.signal.aborted ? 'provider_conformance_timeout' : error?.code),
    });
  } finally { clearTimeout(timer); }
}

function failedProbe(candidate, error) {
  // Why: an unusable entry must cost only its own row. Letting the throw escape would void
  // the whole report, leaving no per-provider evidence for the providers that did respond.
  return Object.freeze({
    id: candidate?.id ?? 'unknown', implementation: candidate?.implementation ?? 'unknown',
    implementation_version: candidate?.implementation_version ?? 'unknown',
    endpoint_origin: safeOrigin(candidate?.endpoint), model: candidate?.model ?? 'unknown',
    tool_call_mode: candidate?.tool_call_mode ?? 'single',
    passed: false,
    cases: [Object.freeze({ name: 'provider_configuration', passed: false, error_code: safeCode(error?.code) })],
  });
}

function safeOrigin(value) {
  try { return new URL(value).origin; } catch { return 'invalid'; }
}

function validateDocument(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema_version !== 1
    || !Array.isArray(value.providers) || value.providers.length < 2 || value.providers.length > 8) {
    throw coded('provider_conformance_config_invalid');
  }
  const ids = new Set(); const implementations = new Set();
  const providers = value.providers.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(item.id ?? '')
      || !isValidBoundedText(item.implementation, 128) || !isValidBoundedText(item.implementation_version, 128)
      || !isValidBoundedText(item.endpoint, 2048) || !isValidBoundedText(item.model, 256)
      || (item.tool_call_mode !== undefined && !['single', 'batch'].includes(item.tool_call_mode))
      || !['loopback', 'private_network', 'public_network'].includes(item.trust_zone)
      || (item.credential_env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(item.credential_env))) {
      throw coded('provider_conformance_config_invalid');
    }
    if (ids.has(item.id) || implementations.has(item.implementation)) {
      throw coded('provider_conformance_independence_invalid');
    }
    ids.add(item.id); implementations.add(item.implementation);
    return { ...item, timeout_ms: boundedTimeout(item.timeout_ms), tool_call_mode: item.tool_call_mode ?? 'single' };
  });
  return Object.freeze({ providers });
}

function boundedTimeout(value) {
  if (value === undefined) return 60_000;
  if (!Number.isInteger(value) || value < 1_000 || value > 300_000) throw coded('provider_conformance_config_invalid');
  return value;
}

function isValidBoundedText(value, maximum) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum;
}

function coded(code) {
  return Object.assign(new Error(code), { code });
}

function safeCode(value) {
  return typeof value === 'string' && /^[a-z0-9_.-]{1,128}$/u.test(value) ? value : 'provider_conformance_failed';
}

function round(value) { return Math.round(value * 1000) / 1000; }

async function main() {
  const configPath = optionValue('--config', true); const outputPath = optionValue('--output', false);
  const document = JSON.parse(await readFile(resolve(configPath), 'utf8'));
  const report = await runProviderConformance(document);
  const encoded = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) await writeFile(resolve(outputPath), encoded, { encoding: 'utf8', mode: 0o600 });
  else process.stdout.write(encoded);
  if (!report.passed) process.exitCode = 1;
}

function optionValue(name, required) {
  const index = process.argv.indexOf(name);
  if (index < 0) {
    if (required) throw coded('provider_conformance_config_required');
    return null;
  }
  // Why: a trailing flag, or a flag taken as the value, must fail instead of silently
  // discarding the requested 0600 evidence file or creating a file named after another flag.
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw coded('provider_conformance_argument_invalid');
  return value;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${safeCode(error?.code)}\n`); process.exitCode = 1;
  });
}
