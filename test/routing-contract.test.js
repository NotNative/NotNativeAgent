// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveManifest } from '../src/config.js';
import { ModelRouter } from '../src/provider/router.js';
import { manifestFromConfig, withProvider } from '../src/provider/route-configuration.js';
import { TypedSessionEngine as SessionEngine } from './typed-provider-fixture.js';
import { EventHub } from '../src/events.js';
import { CapabilityCache } from '../src/capability-cache.js';
import { declaredSubscription } from './event-fixture.js';

const providers = [
  {
    id: 'lan', endpoint: 'http://192.168.1.10:1234/v1', model: 'general', trust_zone: 'private_network',
    capabilities: { tools: true, images: false, structured_output: true },
  },
  {
    id: 'local-vision', endpoint: 'http://127.0.0.1:1234/v1', model: 'vision', trust_zone: 'loopback',
    capabilities: { tools: false, images: true },
  },
  {
    id: 'public', endpoint: 'https://models.example.test/v1', model: 'remote', trust_zone: 'public_network',
    capabilities: { tools: true, images: true },
  },
];

test('model-only specialist route inherits the selected Primary provider', () => {
  const config = resolveManifest({ providers, routes: {
    primary: { provider_id: 'public' },
    reviewer: { model: 'review-model' },
  } });
  assert.equal(config.routes.reviewer.providerId, 'public');
  assert.equal(new ModelRouter(config).resolve('reviewer').profile.endpoint, providers[2].endpoint);
  assert.equal(new ModelRouter(config).resolve('reviewer').model, 'review-model');
});

test('trust zones distinguish IPv6 loopback and complete private IP literals from DNS names', () => {
  const loopback = resolveManifest({ provider: {
    id: 'ipv6', endpoint: 'http://[::1]:8000/v1', model: 'local', trust_zone: 'loopback',
  } });
  assert.equal(loopback.connectionRecords.ipv6.trustZone, 'loopback');
  assert.throws(() => resolveManifest({ provider: {
    id: 'spoof', endpoint: 'https://10.0.0.1.attacker.example/v1', model: 'remote', trust_zone: 'private_network',
  } }), { code: 'invalid_trust_zone' });
  const publicHost = resolveManifest({ provider: {
    id: 'spoof', endpoint: 'https://10.0.0.1.attacker.example/v1', model: 'remote', trust_zone: 'public_network',
  } });
  assert.equal(publicHost.connectionRecords.spoof.trustZone, 'public_network');
  assert.equal(resolveManifest({ provider: providers[0] }).connectionRecords.lan.trustZone, 'private_network');
});

test('provider profile ids accept valid own names and reject empty or malformed ids', () => {
  for (const id of ['constructor', 'toString', '__proto__']) {
    const provider = { ...providers[0], id };
    const config = resolveManifest({ providers: [provider] });
    assert.equal(config.connectionRecords[id].id, id);
    assert.equal(config.routes.primary.providerId, id);
    assert.equal(manifestFromConfig(config).model_selections[0].id, id);
    assert.throws(() => resolveManifest({ providers: [provider, provider] }), { code: 'duplicate_provider' });
    const added = withProvider(resolveManifest({ providers: [providers[0]] }), provider);
    assert.equal(added.config.connectionRecords[id].id, id);
  }
  for (const id of ['', 'bad space', null, 4]) {
    assert.throws(() => resolveManifest({ providers: [{ ...providers[0], id }] }), { code: 'provider_id_invalid' });
  }
});

test('AC-ROUTE-01 validates role settings and returns bounded capability-eligible candidates', () => {
  const config = resolveManifest({ providers, routes: {
    primary: {
      provider_id: 'lan', required_capabilities: ['tools'], temperature: 0.3, budget: 4,
      reasoning_effort: 'xhigh', enable_thinking: false,
    },
    vision: {
      provider_id: 'local-vision', required_capabilities: ['images'],
      reasoning_effort: 'xhigh', enable_thinking: false,
    },
    subagent: { provider_id: 'local-vision' },
  } });
  const candidates = new ModelRouter(config).candidates('vision', { logicalRequestId: 'logical-1' });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].profile.id, 'local-vision');
  assert.equal(candidates[0].logicalRequestId, 'logical-1');
  assert.equal(config.routes.primary.temperature, 0.3);
  assert.equal(config.routes.primary.budget, 4);
  assert.equal(config.routes.primary.reasoningEffort, 'xhigh');
  assert.equal(config.routes.primary.enableThinking, false);
  assert.equal(candidates[0].reasoningEffort, 'xhigh');
  assert.equal(candidates[0].enableThinking, false);
  assert.equal(manifestFromConfig(config).routes.primary.reasoning_effort, 'xhigh');
  assert.equal(manifestFromConfig(config).routes.primary.enable_thinking, false);
  assert.deepEqual(manifestFromConfig(config).routes.vision.required_capabilities, ['images']);
});

test('AC-TURN-07 route and provider context limits survive configuration round trips', () => {
  const config = resolveManifest({
    context_limit_bytes: 1_000_000,
    context_compression_threshold: 0.35,
    context_compression_level_2_threshold: 0.50,
    context_compression_level_3_threshold: 0.68,
    context_compaction_threshold: 0.8,
    providers: [{ ...providers[0], context_limit_bytes: 400_000, output_limit_tokens: 4096 }],
    routes: { primary: { provider_id: 'lan', context_limit_bytes: 250_000 } },
  });
  const candidate = new ModelRouter(config).resolve('primary');
  assert.equal(candidate.contextLimitBytes, 250_000);
  const manifest = manifestFromConfig(config);
  assert.equal(manifest.context_compression_threshold, 0.35);
  assert.equal(manifest.context_compression_level_2_threshold, 0.50);
  assert.equal(manifest.context_compression_level_3_threshold, 0.68);
  assert.equal(manifest.context_compaction_threshold, 0.8);
  assert.equal(manifest.model_selections[0].context_limit_bytes, 400_000);
  assert.equal(manifest.model_selections[0].output_limit_tokens, 4096);
  assert.equal(manifest.routes.primary.context_limit_bytes, 250_000);
  assert.equal(candidate.maxOutputTokens, 4096);
});

test('legacy two-boundary context settings derive ordered compression levels', () => {
  const config = resolveManifest({
    context_compression_threshold: 0.30,
    context_compaction_threshold: 0.79,
    providers,
  });
  assert.equal(config.limits.contextCompressionLevel2Threshold, 0.51);
  assert.equal(config.limits.contextCompressionLevel3Threshold, 0.72);
  assert.throws(() => resolveManifest({
    context_compression_threshold: 0.40,
    context_compression_level_2_threshold: 0.69,
    context_compression_level_3_threshold: 0.60,
    context_compaction_threshold: 0.75,
    providers,
  }), { code: 'context_thresholds_invalid' });
});

test('AC-FAIL-02/AC-PERF-05 runtime deadlines and concurrency are independently bounded and durable', () => {
  const config = resolveManifest({
    providers, provider_connect_timeout_ms: 2500, semantic_review_timeout_ms: 3000,
    approval_timeout_ms: 90_000, provider_concurrency: 2, provider_queue_limit: 64,
    tool_concurrency: 3,
  });
  assert.deepEqual({
    connect: config.limits.connectMs, reviewer: config.limits.semanticReviewMs,
    approval: config.limits.approvalMs, providers: config.limits.providerConcurrency,
    queue: config.limits.providerQueueLimit, tools: config.limits.toolConcurrency,
  }, { connect: 2500, reviewer: 3000, approval: 90_000, providers: 2, queue: 64, tools: 3 });
  const manifest = manifestFromConfig(config);
  assert.equal(manifest.provider_connect_timeout_ms, 2500);
  assert.equal(manifest.tool_concurrency, 3);
  let adapterLimits;
  const router = new ModelRouter(config, (_profile, limits) => { adapterLimits = limits; return {}; });
  router.provider(router.resolve('primary'));
  assert.equal(adapterLimits.connectMs, 2500);
  assert.throws(() => resolveManifest({ providers, tool_concurrency: 17 }), { code: 'invalid_limit' });
});

test('Primary deadline values canonicalize to the provider timeout setting', () => {
  const config = resolveManifest({
    providers, provider_timeout_ms: 120_000, first_token_timeout_ms: 30_000, idle_timeout_ms: 45_000,
    routes: { primary: { deadline_ms: 120_000 } },
  });
  assert.equal(config.limits.providerMs, 120_000);
  assert.equal(config.limits.providerOverrideMs, 120_000);
  assert.equal(manifestFromConfig(config).provider_timeout_ms, 120_000);
  assert.equal(config.limits.firstTokenMs, 600_000);
  assert.equal(config.limits.idleMs, 300_000);
  assert.equal(config.routes.primary.deadlineMs, 120_000);
  assert.equal(config.routes.primary.deadlineOverrideMs, null);
  assert.equal(manifestFromConfig(config).routes.primary.deadline_ms, undefined);
  const custom = resolveManifest({
    providers, provider_timeout_ms: 121_000, first_token_timeout_ms: 30_000, idle_timeout_ms: 45_000,
  });
  assert.equal(custom.limits.providerMs, 121_000);
  assert.equal(custom.limits.firstTokenMs, 600_000);
  assert.equal(custom.limits.idleMs, 300_000);
  const customRoute = resolveManifest({
    providers, provider_timeout_ms: 1_800_000, routes: { primary: { deadline_ms: 121_000 } },
  });
  assert.equal(customRoute.limits.providerMs, 121_000);
  assert.equal(customRoute.limits.providerOverrideMs, 121_000);
  assert.equal(customRoute.routes.primary.deadlineMs, 121_000);
  assert.equal(customRoute.routes.primary.deadlineOverrideMs, null);
  assert.equal(manifestFromConfig(customRoute).provider_timeout_ms, 121_000);
  assert.equal(manifestFromConfig(customRoute).routes.primary.deadline_ms, undefined);
  const fullyCustom = resolveManifest({
    providers, provider_timeout_ms: 121_000, first_token_timeout_ms: 31_000, idle_timeout_ms: 46_000,
  });
  assert.equal(fullyCustom.limits.providerMs, 121_000);
  assert.equal(fullyCustom.limits.firstTokenMs, 31_000);
  assert.equal(fullyCustom.limits.idleMs, 46_000);
});

test('trusted local inference defaults to operator-cancelled deadlines while public routes stay bounded', () => {
  const local = resolveManifest({ providers, routes: { primary: { provider_id: 'lan' } } });
  assert.equal(local.limits.firstTokenOverrideMs, null);
  assert.equal(local.limits.idleOverrideMs, null);
  assert.equal(new ModelRouter(local).resolve('primary').deadlineMs, null);
  const persisted = manifestFromConfig(local);
  assert.equal(persisted.provider_timeout_ms, undefined);
  assert.equal(persisted.first_token_timeout_ms, undefined);
  assert.equal(persisted.idle_timeout_ms, undefined);

  const remote = resolveManifest({ providers, routes: { primary: { provider_id: 'public' } } });
  assert.equal(new ModelRouter(remote).resolve('primary').deadlineMs, 1_800_000);

  const explicit = resolveManifest({
    providers, provider_timeout_ms: 7_200_000,
    first_token_timeout_ms: 3_600_000, idle_timeout_ms: 1_800_000,
    routes: { primary: { provider_id: 'lan' } },
  });
  assert.equal(explicit.limits.firstTokenOverrideMs, 3_600_000);
  assert.equal(explicit.limits.idleOverrideMs, 1_800_000);
  assert.equal(new ModelRouter(explicit).resolve('primary').deadlineMs, 7_200_000);
  assert.equal(manifestFromConfig(explicit).first_token_timeout_ms, 3_600_000);
  assert.equal(manifestFromConfig(explicit).idle_timeout_ms, 1_800_000);
});

test('explicit zero disables every provider deadline for any trust zone', () => {
  const config = resolveManifest({
    providers, provider_timeout_ms: 0, first_token_timeout_ms: 0, idle_timeout_ms: 0,
    routes: { primary: { provider_id: 'public' } },
  });
  assert.equal(config.limits.providerMs, null);
  assert.equal(config.limits.firstTokenMs, null);
  assert.equal(config.limits.idleMs, null);
  assert.equal(config.limits.firstTokenOverrideMs, 0);
  assert.equal(config.limits.idleOverrideMs, 0);
  assert.equal(new ModelRouter(config).resolve('primary').deadlineMs, null);
  const persisted = manifestFromConfig(config);
  assert.equal(persisted.provider_timeout_ms, 0);
  assert.equal(persisted.first_token_timeout_ms, 0);
  assert.equal(persisted.idle_timeout_ms, 0);
});

test('zero removes provider route limits without inventing legacy defaults', () => {
  const config = resolveManifest({
    providers, provider_timeout_ms: 0,
    routes: { primary: { deadline_ms: 0, temperature: 0, max_output_tokens: 0, budget: 0 } },
  });
  assert.equal(config.limits.providerMs, null);
  assert.equal(config.limits.providerOverrideMs, 0);
  assert.equal(config.routes.primary.deadlineMs, null);
  assert.equal(config.routes.primary.deadlineOverrideMs, null);
  assert.equal(config.routes.primary.temperature, null);
  assert.equal(config.routes.primary.temperatureOverride, 0);
  assert.equal(config.routes.primary.maxOutputTokens, null);
  assert.equal(config.routes.primary.budget, null);
  const manifest = manifestFromConfig(config);
  assert.equal(manifest.provider_timeout_ms, 0);
  assert.equal(manifest.routes.primary.deadline_ms, undefined);
  assert.equal(manifest.routes.primary.temperature, 0);
  assert.equal(manifest.routes.primary.max_output_tokens, null);
  assert.equal(manifest.routes.primary.budget, null);
  const candidate = new ModelRouter(config).resolve('primary');
  assert.equal(candidate.deadlineMs, null);
  assert.equal(candidate.temperature, null);
  assert.equal(candidate.maxOutputTokens, 32_000);
  assert.equal(candidate.budget, null);
  assert.equal(new ModelRouter(config).candidates('primary').length, 1);
});

test('semantic review inherits the provider deadline and migrates the legacy fifteen-second default', () => {
  const defaults = resolveManifest({ providers });
  assert.equal(defaults.limits.providerOverrideMs, null);
  assert.equal(defaults.routes.primary.temperature, null);
  assert.equal(defaults.routes.primary.temperatureOverride, null);
  assert.equal(manifestFromConfig(defaults).provider_timeout_ms, undefined);
  assert.equal(defaults.limits.semanticReviewMs, defaults.limits.providerMs);
  assert.equal(defaults.limits.semanticReviewMs, 1_800_000);

  const migrated = resolveManifest({ providers, semantic_review_timeout_ms: 15_000 });
  assert.equal(migrated.limits.semanticReviewMs, 1_800_000);

  const explicit = resolveManifest({ providers, semantic_review_timeout_ms: 15_001 });
  assert.equal(explicit.limits.semanticReviewMs, 15_001);
});

test('AC-ROUTE-06 capability cache invalidates on endpoint, model, override, and configuration version', () => {
  const cache = new CapabilityCache();
  const base = { profile: { id: 'primary', endpoint: 'http://127.0.0.1:1/v1' }, model: 'model-a' };
  cache.record(base, 'image_input', 1, false);
  assert.equal(cache.get(base, 'image_input', 1), false);
  assert.equal(cache.get({ ...base, model: 'model-b' }, 'image_input', 1), 'unknown');
  assert.equal(cache.get({ ...base, profile: { ...base.profile, endpoint: 'http://127.0.0.1:2/v1' } }, 'image_input', 1), 'unknown');
  assert.equal(cache.get(base, 'image_input', 2), 'unknown');
  cache.invalidate();
  assert.equal(cache.get(base, 'image_input', 1), 'unknown');
});

test('capability cache evicts least recently used route records under configuration churn', () => {
  const cache = new CapabilityCache();
  const route = { profile: { id: 'primary', endpoint: 'http://127.0.0.1:1/v1' }, model: 'model-a' };
  for (let version = 0; version < 256; version += 1) cache.record(route, 'image_input', version, true);
  assert.equal(cache.get(route, 'image_input', 0), true);
  cache.record(route, 'image_input', 256, false);
  assert.equal(cache.get(route, 'image_input', 0), true);
  assert.equal(cache.get(route, 'image_input', 1), 'unknown');
  assert.equal(cache.get(route, 'image_input', 256), false);
});

test('capability keys distinguish absent identity fields from explicit nulls', () => {
  const cache = new CapabilityCache();
  const absent = { profile: { id: 'p', endpoint: 'http://127.0.0.1:1/v1' }, model: undefined };
  const nulled = { profile: { id: 'p', endpoint: 'http://127.0.0.1:1/v1' }, model: null };
  const settled = { profile: { id: 'p', endpoint: 'http://127.0.0.1:1/v1' }, model: 'model-a' };
  cache.record(absent, 'image_input', 1, true);
  cache.record(nulled, 'image_input', 1, false);
  assert.equal(cache.get(absent, 'image_input', 1), true);
  assert.equal(cache.get(nulled, 'image_input', 1), false);
  assert.equal(cache.get(settled, 'image_input', 1), 'unknown');
});

test('capability verdicts and identities are validated on write', () => {
  const cache = new CapabilityCache();
  const route = { profile: { id: 'primary', endpoint: 'http://127.0.0.1:1/v1' }, model: 'model-a' };
  assert.throws(() => cache.record(route, 'image_input', 1, 'nope'), { code: 'capability_cache_invalid' });
  assert.throws(() => cache.record({ profile: null }, 'image_input', 1, true), { code: 'capability_cache_invalid' });
  assert.throws(() => cache.record(route, '', 1, true), { code: 'capability_cache_invalid' });
  assert.equal(cache.get({ profile: {} }, 'image_input', 1), 'unknown');
  cache.record(route, 'image_input', 1, true);
  assert.equal(cache.get(route, 'image_input', 1), true);
});

test('AC-ROUTE-02 a route never resolves outside its own assignment or the primary', () => {
  const config = resolveManifest({ providers, routes: {
    primary: { provider_id: 'local-vision', required_capabilities: ['tools'] },
    reviewer: { provider_id: 'public' },
  } });
  // Why: no fallback list exists, so an ineligible primary has no alternate provider to cross into.
  assert.throws(() => new ModelRouter(config).resolve('primary'), { code: 'route_capability_unavailable' });
  assert.equal(new ModelRouter(config).resolve('reviewer').profile.id, 'public');
  const inherited = resolveManifest({ providers, routes: { primary: { provider_id: 'lan' } } });
  assert.equal(new ModelRouter(inherited).resolve('vision').profile.id, 'lan');
  assert.deepEqual(new ModelRouter(inherited).candidates('reviewer').map((item) => item.targetRole), ['reviewer']);
});

test('AC-ROUTE-01 rejects malformed capability requirements and ignores a stale fallback list', () => {
  assert.throws(() => resolveManifest({ providers, routes: {
    primary: { provider_id: 'lan', required_capabilities: ['telepathy'] },
  } }), { code: 'invalid_route_capability' });
  // Compatibility: the reader ignores a stored fallback list instead of failing on it.
  const config = resolveManifest({ providers, routes: {
    primary: { provider_id: 'lan' },
    reviewer: { provider_id: 'public', fallbacks: ['vision'] },
  } });
  assert.equal(new ModelRouter(config).candidates('reviewer').length, 1);
  assert.equal(manifestFromConfig(config).routes.reviewer.fallbacks, undefined);
});

test('reasoning route settings reject values outside their documented closed sets', () => {
  assert.throws(() => resolveManifest({ providers, routes: { primary: { reasoning_effort: 'a smidge' } } }), {
    code: 'provider_reasoning_effort_invalid',
  });
  assert.throws(() => resolveManifest({ providers, routes: { primary: { enable_thinking: 'sometimes' } } }), {
    code: 'provider_thinking_mode_invalid',
  });
});

test('AC-ROUTE-05 a classified failure does not cross into another role and reports one cause', async () => {
  const fallbackProvider = { ...providers[1], capabilities: { tools: true, images: true } };
  const config = resolveManifest({ persistence: 'ephemeral', providers: [providers[0], fallbackProvider], routes: {
    primary: { provider_id: 'lan', required_capabilities: ['tools'], budget: 2 },
    subagent: { provider_id: 'local-vision' },
  } });
  const calls = [];
  const events = [];
  const hub = new EventHub();
  hub.register(declaredSubscription({
    id: 'attempt-observer', category: 'provider_attempt', phase: 'active', blocking: true,
    priority: 100, timeoutMs: 1000, failurePolicy: 'continue',
  }), async (event) => { events.push(event); return { decision: 'continue' }; });
  const engine = new SessionEngine({ config, events: hub, providerFactory: (profile) => ({
    async *stream() {
      calls.push(profile.id);
      if (profile.id === 'lan') throw Object.assign(new Error('temporary'), { code: 'provider_transient', retryable: true });
      yield { type: 'text', text: 'fallback complete' };
      yield { type: 'terminal' };
    },
  }) });
  await engine.initialize();
  const result = await engine.submit({ request_id: 'route-fallback', content: 'Complete the task.' }, 'operator');
  assert.notEqual(result.outcome, 'completed');
  // Why: the subagent selection still works; only the primary chain failed, so one cause is reported.
  assert.deepEqual(calls, ['lan', 'lan', 'lan']);
  assert.equal(new ModelRouter(config).resolve('subagent').profile.id, 'local-vision');
  await engine.shutdown({ request_id: 'shutdown' });
});
