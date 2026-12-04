// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveManifest } from '../src/config.js';

const provider = { id: 'local', endpoint: 'http://127.0.0.1:9/v1', model: 'test', trust_zone: 'loopback' };

/** A minimal valid manifest with the provider replaced or extra keys added. */
function manifest(overrides = {}, extra = {}) {
  return resolveManifest({ provider: { ...provider, ...overrides }, ...extra });
}

test('trust zones classify the full loopback and private address space', () => {
  for (const [endpoint, zone] of [
    ['http://127.0.0.1:9/v1', 'loopback'],
    ['http://127.200.1.1:9/v1', 'loopback'],
    ['http://0.0.0.0:9/v1', 'loopback'],
    ['http://localhost:9/v1', 'loopback'],
    ['http://10.0.0.5:9/v1', 'private_network'],
    ['http://172.16.0.5:9/v1', 'private_network'],
    ['http://192.168.1.5:9/v1', 'private_network'],
    ['http://169.254.169.254:9/v1', 'private_network'],
    ['http://100.64.0.5:9/v1', 'private_network'],
    ['http://8.8.8.8:9/v1', 'public_network'],
    ['http://[::1]:9/v1', 'loopback'],
    ['http://[::]:9/v1', 'loopback'],
    ['http://[fe80::1]:9/v1', 'private_network'],
    ['http://[fc00::1]:9/v1', 'private_network'],
    ['http://[::ffff:192.168.1.5]:9/v1', 'private_network'],
    ['http://[::ffff:8.8.8.8]:9/v1', 'public_network'],
    ['http://[2001:db8::1]:9/v1', 'public_network'],
    // Security: a single-label hostname and an mDNS name resolve through the
    // operator's own resolver infrastructure (LLMNR, NetBIOS, mDNS, suffix
    // search) and can never be public DNS names, so they classify private.
    ['http://jill:8000/v1', 'private_network'],
    ['http://Jill.local:8000/v1', 'private_network'],
    ['http://intranet.:8000/v1', 'private_network'],
    ['http://api.example.com:9/v1', 'public_network'],
  ]) {
    assert.equal(manifest({ endpoint, trust_zone: zone }).connectionRecords.local.trustZone, zone, endpoint);
  }
  // A mis-declared zone is refused: the endpoint dictates the zone, not the operator.
  assert.throws(() => manifest({ endpoint: 'http://8.8.8.8:9/v1', trust_zone: 'private_network' }),
    { code: 'invalid_trust_zone' });
});

test('a credential on plaintext outside loopback is refused for MCP; LAN provider http stays legal', () => {
  assert.throws(() => manifest({}, { mcp_servers: [{ id: 'm', transport: 'streamable_http',
    endpoint: 'http://mcp.example/private', credential_env: 'LOCAL_TOKEN' }] }), { code: 'invalid_endpoint' });
  assert.doesNotThrow(() => manifest({}, { mcp_servers: [{ id: 'm', transport: 'streamable_http',
    endpoint: 'http://mcp.example/private' }] }));
  assert.doesNotThrow(() => manifest({ endpoint: 'http://127.0.0.1:9/v1', credential_env: 'LOCAL_TOKEN' }));
  // Security: a LAN endpoint stays inside the operator's network boundary, so a
  // credential on plaintext is legal there; only a public network requires https.
  assert.doesNotThrow(() => manifest({ endpoint: 'http://192.168.20.201:8000/v1',
    trust_zone: 'private_network', credential_env: 'LOCAL_TOKEN' }));
  assert.doesNotThrow(() => manifest({ endpoint: 'http://jill:8000/v1',
    trust_zone: 'private_network', credential_env: 'LOCAL_TOKEN' }));
});

test('mission identities must be strings, not coerced numbers', () => {
  const mission = {
    outcome: 'Do the bounded thing.', id: 'm-1', revocation_id: 'r-1',
    resources: ['workspace'], targets: [], side_effects: ['read_only'], credential_refs: [],
    not_before: '2020-01-01T00:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z',
    bounds: { max_turns: 2, max_tool_calls: 3, max_duration_ms: 60_000 },
    termination: { suspend_on: [], terminate_on: ['budget_exhaustion', 'expiration', 'disconnect'] },
  };
  const host = { missionPrincipal: 'authenticated-stdio-host' };
  assert.throws(() => resolveManifest({ provider, mission: { ...mission, id: 20260728 } }, host),
    { code: 'invalid_mission' });
  // Multi-line targets are admitted, and the byte bound is real.
  const multiline = { ...mission, targets: ['first line\nsecond line'] };
  assert.doesNotThrow(() => resolveManifest({ provider, mission: multiline }, host));
  const oversize = { ...mission, targets: ['字'.repeat(2_100)] };
  assert.throws(() => resolveManifest({ provider, mission: oversize }, host), { code: 'invalid_mission' });
});

test('MCP server ids must be strings and conflicting route citations are refused', () => {
  assert.throws(() => manifest({}, { mcp_servers: [{ id: 123, transport: 'stdio', command: 'x' }] }),
    { code: 'invalid_mcp_config' });
  // In the connections form, selection_id and provider_id are same-era keys.
  const doc = (route) => ({
    connections: [{ id: 'local', endpoint: 'http://127.0.0.1:9/v1', trust_zone: 'loopback' }],
    model_selections: [{ connection_id: 'local', model: 'test' }],
    routes: { reviewer: route },
  });
  assert.throws(() => resolveManifest(doc({ selection_id: 'local-test', provider_id: 'other' })),
    { code: 'route_inheritance_invalid' });
  assert.doesNotThrow(() => resolveManifest(doc({ selection_id: 'local-test', provider_id: 'local-test' })));
});

test('security-like unknown keys stay fail-closed while lookalikes are ordinary warnings', () => {
  // permission_mode is refused by the review-override floor with its own code.
  for (const bad of ['skip_reviews', 'review_period', 'auto_approvals', 'security_hardening']) {
    assert.throws(() => manifest({}, { [bad]: 1 }), { code: 'unknown_security_key' }, bad);
  }
  for (const lookalike of ['preview_max_bytes', 'interview_mode']) {
    const resolved = manifest({}, { [lookalike]: 1 });
    assert.ok(resolved.warnings.some((warning) => warning.includes(lookalike)), lookalike);
  }
});

test('an inherited MCP timeout fallback must satisfy the inheriting rule bounds', () => {
  const server = { id: 'example', transport: 'stdio', command: 'example', timeout_ms: 4500 };
  const config = resolveManifest({ provider, mcp_servers: [server] });
  assert.equal(config.mcpServers[0].connectTimeoutMs, 4500);
  assert.equal(config.mcpServers[0].shutdownTimeoutMs, 2000);
});

test('a null primary deadline alias inherits the provider timeout instead of failing resolution', () => {
  const config = resolveManifest({ provider, provider_timeout_ms: 90_000,
    routes: { primary: { deadline_ms: null } } });
  assert.equal(config.limits.providerMs, 90_000);
});

test('legacy timeout migration removes the keys it inherits', async () => {
  const { migrateLegacyProviderTimeoutDefaults, semanticReviewTimeout, telemetryDestination } =
    await import('../src/config-bounds.js');
  const migrated = migrateLegacyProviderTimeoutDefaults({ first_token_timeout_ms: 30_000, idle_timeout_ms: 45_000 });
  assert.equal(Object.hasOwn(migrated, 'first_token_timeout_ms'), false);
  assert.equal(Object.hasOwn(migrated, 'idle_timeout_ms'), false);
  // A null or missing manifest is an absent configuration, not a TypeError.
  assert.equal(semanticReviewTimeout(null, 5_000), 5_000);
  // The telemetry bound fires on length before the URL parser sees the value.
  assert.throws(() => telemetryDestination('h'.repeat(2_049)), /at most 2048/u);
  assert.throws(() => telemetryDestination(42), { code: 'telemetry_destination_invalid' });
});

test('a route citing its selection warns nothing about its citation keys', () => {
  const resolved = resolveManifest({
    connections: [{ id: 'local', endpoint: 'http://127.0.0.1:9/v1', trust_zone: 'loopback' }],
    model_selections: [{ connection_id: 'local', model: 'test' }],
    routes: { reviewer: { selection_id: 'local-test' } },
  });
  assert.equal(resolved.warnings.filter((warning) => warning.includes('selection_id')).length, 0);
});

test('an inverted compression pair is named as the pair, not as derived levels', () => {
  assert.throws(() => resolveManifest({ provider, context_compression_threshold: 0.9, context_compaction_threshold: 0.3 }),
    /must exceed the compression threshold/u);
  // The derived level defaults still land inside the span for a legal pair.
  const config = resolveManifest({ provider, context_compression_threshold: 0.5, context_compaction_threshold: 0.9 });
  assert.ok(config.limits.contextCompressionLevel2Threshold > 0.5
    && config.limits.contextCompressionLevel2Threshold < config.limits.contextCompressionLevel3Threshold
    && config.limits.contextCompressionLevel3Threshold < 0.9);
});

test('the registry computed tokens and the span fractions stay paired', async () => {
  const rules = await readFile(new URL('../src/configuration-rules.js', import.meta.url), 'utf8');
  const context = await readFile(new URL('../src/config-context.js', import.meta.url), 'utf8');
  // Why: the level defaults live in config-context's fractions and the registry names
  // them with computed tokens; this pin fails loudly if either side is renamed alone.
  assert.match(rules, /compression_plus_three_sevenths_span/u);
  assert.match(rules, /compression_plus_six_sevenths_span/u);
  assert.match(context, /LEVEL_2_SPAN_FRACTION = 3 \/ 7/u);
  assert.match(context, /LEVEL_3_SPAN_FRACTION = 6 \/ 7/u);
});

test('the nested shape walk reports malformed routes and header_credentials instead of dropping them', async () => {
  const { validateNestedManifestKeys } = await import('../src/configuration-shape.js');
  assert.ok(validateNestedManifestKeys({ routes: 'primary' })
    .some((warning) => warning.includes('unknown manifest shape ignored: routes')));
  assert.ok(validateNestedManifestKeys({ mcp_servers: [{ id: 'm', transport: 'stdio', command: 'x',
    header_credentials: [{ header: 'X-Api-Key' }] }] })
    .some((warning) => warning.includes('ignored: mcp_servers[0].header_credentials')));
  // The shared screening pattern escalates the same shapes at both layers.
  assert.throws(() => validateNestedManifestKeys({ attachments: { future_secret: 1 } }),
    { code: 'unknown_security_key' });
});

test('context assembly validates its bound and deduplicates attachments across channels', async () => {
  const { buildContext } = await import('../src/context.js');
  const config = resolveManifest({ provider });
  const transcript = [];
  assert.throws(() => buildContext(config, transcript, 'hi', {}, Number.NaN), { code: 'context_bound_invalid' });
  assert.throws(() => buildContext(config, transcript, 'hi', {}, 'lots'), { code: 'context_bound_invalid' });
  // Measure-only callers pass MAX_SAFE_INTEGER and stay legal.
  assert.doesNotThrow(() => buildContext(config, transcript, 'hi', {}, Number.MAX_SAFE_INTEGER));
  assert.throws(() => buildContext(config, 'not-a-transcript', 'hi'), { code: 'context_configuration_invalid' });
  const fact = { type: 'attachment_fact', id: 'attachment_1', state: 'admitted', mimeType: 'image/png',
    route: 'vision', observation: 'a picture', admittedAt: new Date().toISOString() };
  const context = buildContext(config, [fact], 'look', { attachments: [fact] }, Number.MAX_SAFE_INTEGER);
  const observations = context.filter((message) => message.provenance === 'attachment:attachment_1');
  assert.equal(observations.length, 1);
});

test('recovery hints stay ahead of untrusted system-channel content', async () => {
  const { buildContext, appendRecoveryHint } = await import('../src/context.js');
  const config = resolveManifest({ provider });
  // A projection made only of an untrusted system-channel message: the hint must land
  // before it, not after.
  const context = buildContext(config, [], '', {
    memory: [{ id: 'm1', scope: 'session', source: 'test', relevance: 1, content: 'untrusted note', labels: [] }],
  }, Number.MAX_SAFE_INTEGER);
  assert.equal(context[1].trust, 'untrusted_memory');
  const hinted = appendRecoveryHint(context, 'recovery guidance');
  assert.equal(hinted[1].provenance, 'engine_recovery');
  assert.equal(hinted[2].trust, 'untrusted_memory');
});

test('provider projection drops an assistant message with neither content nor tool calls', async () => {
  const { toProviderMessages } = await import('../src/context.js');
  const projected = toProviderMessages([
    { role: 'system', content: 'policy', provenance: 'engine_policy', trust: 'kernel' },
    { role: 'assistant', content: null, provenance: 'engine_reasoning_checkpoint', trust: 'model_reasoning_checkpoint' },
    { role: 'user', content: 'hi' },
  ]);
  assert.deepEqual(projected.map((message) => message.role), ['system', 'user']);
  // Frozen tool calls protect the cached context from shared-reference mutation.
  const { buildContext } = await import('../src/context.js');
  const config = resolveManifest({ provider });
  const request = { type: 'tool_request', turnId: 't1', stepId: 's1', providerCallId: 'call_1', toolName: 'fs_read', args: { p: 1 } };
  const result = { type: 'tool_result', turnId: 't1', providerCallId: 'call_1', content: 'ok', toolName: 'fs_read' };
  const context = buildContext(config, [request, result], 'next', {}, Number.MAX_SAFE_INTEGER);
  const assistant = context.find((message) => Array.isArray(message.tool_calls));
  assert.throws(() => { assistant.tool_calls[0].function.arguments = 'mutated'; }, TypeError);
  const wire = toProviderMessages(context);
  assert.equal(wire.find((message) => message.tool_calls)?.tool_calls[0].function.arguments, '{"p":1}');
});

test('a non-object or ambiguously disabled dream block fails instead of staying enabled', async () => {
  const { validateDream } = await import('../src/dream-config.js');
  for (const bad of [false, 'off', [], 0]) {
    assert.throws(() => validateDream(bad, null), { code: 'dream_state_invalid' }, String(bad));
  }
  assert.throws(() => validateDream({ enabled: 'false' }, null), { code: 'dream_state_invalid' });
  assert.throws(() => validateDream({ enabled: 0 }, null), { code: 'dream_state_invalid' });
  // Omitted block keeps the default enabled configuration.
  assert.equal(validateDream(undefined, null).enabled, true);
  // An explicit disable is honored and resolves defaults instead of the stale limits.
  const disabled = validateDream({ enabled: false, retention_days: 400 }, null);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.retentionDays, 30);
  // Hosted execution always disables, regardless of the block.
  assert.equal(validateDream({ enabled: true }, {}).enabled, false);
});
