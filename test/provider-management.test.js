// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import { createScratchSync } from './scratch.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateManifestDocument, resolveManifest } from '../src/config.js';
import {
  manifestFromConfig, persistManifest, withGlobalSpecialistRoutes, withProvider, withRoleRoute, withRouteDeadline,
  withUpdatedProvider, withoutProvider, withoutRoleRoute,
} from '../src/provider/route-configuration.js';
import { ExperienceEngine as InteractiveWorkspace } from '../src/experience-engine.js';
import { prepareEngineConfiguration } from '../src/runtime-config.js';
import { handleProviderCommand } from '../src/tui/provider-command.js';
import { TuiRenderer } from '../src/tui/renderer.js';

function configuration(root) {
  return resolveManifest({
    persistence: 'ephemeral', workspace_root: root, memory: { enabled: false },
    providers: [
      { id: 'one', endpoint: 'http://127.0.0.1:1/v1', model: 'old', trust_zone: 'loopback', context_limit_bytes: 200_000, output_limit_tokens: 4096 },
      { id: 'two', endpoint: 'http://127.0.0.1:2/v1', model: 'other', trust_zone: 'loopback' },
    ],
    routes: {
      primary: { provider_id: 'one', model: 'old' },
      reviewer: { provider_id: 'two', model: 'reviewer-override' },
    },
  });
}

test('provider edit updates matching default routes but preserves explicit model overrides', () => {
  const current = configuration(process.cwd());
  const next = withUpdatedProvider(current, 'one', {
    endpoint: 'http://192.168.1.20:1234/v1', model: 'new', credentialEnv: 'NNA_KEY',
  });
  assert.equal(next.config.connectionRecords.one.model, 'new');
  assert.equal(next.config.connectionRecords.one.trustZone, 'private_network');
  assert.equal(next.config.routes.primary.model, 'new');
  assert.equal(next.config.routes.reviewer.model, 'reviewer-override');
  assert.equal(next.config.connectionRecords.one.contextLimitBytes, null);
  assert.equal(next.config.connectionRecords.one.outputLimitTokens, null);
  const limited = withUpdatedProvider(next.config, 'one', { contextLimitBytes: 300_000, outputLimitTokens: 8192 });
  assert.equal(limited.config.connectionRecords.one.contextLimitBytes, 300_000);
  assert.equal(limited.config.connectionRecords.one.outputLimitTokens, 8192);
});

test('provider tool-call mode is validated and retained by configuration round trips', () => {
  const current = configuration(process.cwd());
  assert.equal(current.connectionRecords.one.toolCallMode, 'single');
  const updated = withUpdatedProvider(current, 'one', { toolCallMode: 'batch' });
  assert.equal(updated.config.connectionRecords.one.toolCallMode, 'batch');
  const selection = (manifest) => manifest.model_selections.find((item) => item.id === 'one');
  assert.equal(selection(updated.manifest).tool_call_mode, 'batch');
  const qualified = withUpdatedProvider(updated.config, 'one', { capabilities: { tools: true, images: false } });
  assert.deepEqual(selection(qualified.manifest).capabilities, { tools: true, images: false });
  assert.throws(() => resolveManifest({ provider: {
    id: 'bad', endpoint: 'http://127.0.0.1:1/v1', model: 'model', trust_zone: 'loopback',
    tool_call_mode: 'automatic',
  } }), { code: 'provider_tool_call_mode_invalid' });
});

test('provider credential edits switch cleanly between Secret Broker and environment bindings', () => {
  const current = resolveManifest({ provider: {
    id: 'one', endpoint: 'http://127.0.0.1:1/v1', model: 'old', trust_zone: 'loopback',
    credential: { source: 'secret', secret_id: 'sec_123', field: 'api_key' },
  } });
  const preserved = withUpdatedProvider(current, 'one', { model: 'new' }).config.connectionRecords.one;
  assert.equal(preserved.credential.source, 'secret');
  const switched = withUpdatedProvider(current, 'one', { credentialEnv: 'NNA_KEY' }).config.connectionRecords.one;
  assert.equal(switched.credential.source, 'environment');
  assert.equal(switched.credentialEnv, 'NNA_KEY');
});

test('provider command preserves credentials when an edit omits the optional binding', async () => {
  const edits = [];
  const workspace = {
    editProvider: async (id, input) => edits.push({ id, input }),
    projection: { showNotice() {} },
  };
  await handleProviderCommand('edit one http://127.0.0.1:2/v1 new-model', workspace, {});
  await handleProviderCommand('edit one http://127.0.0.1:3/v1 next-model -', workspace, {});
  assert.deepEqual(edits, [
    { id: 'one', input: { endpoint: 'http://127.0.0.1:2/v1', model: 'new-model' } },
    { id: 'one', input: { endpoint: 'http://127.0.0.1:3/v1', model: 'next-model', credentialEnv: null } },
  ]);
});

test('provider deletion refuses assigned and final profiles', () => {
  const current = configuration(process.cwd());
  assert.throws(() => withoutProvider(current, 'one'), { code: 'provider_in_use' });
  const only = resolveManifest({ provider: {
    id: 'one', endpoint: 'http://127.0.0.1:1/v1', model: 'old', trust_zone: 'loopback',
  } });
  assert.throws(() => withoutProvider(only, 'one'), { code: 'provider_last_profile' });
});

test('cleared specialist assignment remains unassigned and follows Primary', () => {
  const current = configuration(process.cwd());
  const cleared = withoutRoleRoute(current, 'reviewer');
  assert.equal(cleared.config.routes.reviewer.assigned, false);
  assert.equal(cleared.config.routes.reviewer.providerId, 'one');
  assert.equal(manifestFromConfig(cleared.config).routes.reviewer.connection_id, undefined);
  const changed = withRoleRoute(cleared.config, 'primary', 'two', 'other');
  assert.equal(changed.config.routes.reviewer.assigned, false);
  assert.equal(changed.config.routes.reviewer.providerId, 'two');
  assert.equal(changed.config.routes.reviewer.model, 'other');
  assert.throws(() => withoutRoleRoute(changed.config, 'primary'), { code: 'primary_route_required' });
});

test('global specialist synchronization preserves a conversation primary route', () => {
  const global = configuration(process.cwd());
  const conversation = withRoleRoute(withRoleRoute(global, 'primary', 'two', 'tab-model').config, 'reviewer', 'one', 'stale-reviewer').config;
  const synchronized = withGlobalSpecialistRoutes(conversation, global).config;
  assert.equal(synchronized.routes.primary.providerId, 'two');
  assert.equal(synchronized.routes.primary.model, 'tab-model');
  assert.equal(synchronized.routes.reviewer.providerId, 'two');
  assert.equal(synchronized.routes.reviewer.model, 'reviewer-override');
});

test('providerless configuration keeps deferred setup through manifest round trips', async () => {
  const root = createScratchSync('nna-providerless-roundtrip-');
  try {
    const providerless = resolveManifest({
      persistence: 'ephemeral', provider_setup: 'deferred', workspace_root: root, dream: { enabled: false },
    });
    assert.equal(providerless.providerless, true);
    assert.equal(manifestFromConfig(providerless).provider_setup, 'deferred');
    const synchronized = withGlobalSpecialistRoutes(providerless, providerless);
    assert.equal(synchronized.config.providerless, true);
    assert.equal(synchronized.manifest.provider_setup, 'deferred');
    const added = withProvider(providerless, {
      id: 'local', endpoint: 'http://127.0.0.1:1234/v1', model: 'model',
    });
    assert.equal(added.config.providerless, false);
    assert.equal(added.manifest.provider_setup, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('providerless workspace creates and initializes the Main conversation', async () => {
  const root = createScratchSync('nna-providerless-workspace-');
  const workspace = new InteractiveWorkspace({
    config: resolveManifest({
      persistence: 'ephemeral', provider_setup: 'deferred', workspace_root: root, dream: { enabled: false },
    }),
    dataPaths: { root: join(root, 'data') },
  });
  try {
    await workspace.create('Main', 'main');
    assert.equal(workspace.projection.active().id, 'main');
    assert.equal(workspace.activeConfig().providerless, true);
    const frame = new TuiRenderer().frame(workspace.projection, { width: 100, height: 30, color: false });
    assert.match(frame, /Provider {3}provider --/u);
    assert.match(frame, /Model {6}model --/u);
    const added = await workspace.addProvider({
      id: 'local', endpoint: 'http://127.0.0.1:1234/v1', model: 'model',
    });
    assert.equal(added.id, 'local');
    assert.equal(workspace.activeConfig().providerless, false);
    assert.equal(workspace.activeConfig().routes.primary.providerId, 'local');
    assert.equal(workspace.activeConfig().routes.primary.model, 'model');
  } finally { await workspace.shutdown(); }
});

test('Primary owns the provider deadline while specialist overrides return to Primary', () => {
  const current = configuration(process.cwd());
  assert.equal(current.routes.primary.deadlineOverrideMs, null);
  assert.equal(current.routes.primary.deadlineMs, current.limits.providerMs);
  const overridden = withRouteDeadline(current, 'primary', 600_000);
  assert.equal(overridden.config.limits.providerOverrideMs, 600_000);
  assert.equal(overridden.config.routes.primary.deadlineOverrideMs, null);
  assert.equal(overridden.manifest.provider_timeout_ms, 600_000);
  assert.equal(overridden.manifest.routes.primary.deadline_ms, undefined);
  const inherited = withRouteDeadline(overridden.config, 'primary', null);
  assert.equal(inherited.config.limits.providerOverrideMs, null);
  assert.equal(inherited.config.routes.primary.deadlineOverrideMs, null);
  assert.equal(inherited.config.routes.primary.deadlineMs, current.limits.providerMs);
  assert.equal(inherited.manifest.routes.primary.deadline_ms, undefined);
  const specialist = withRouteDeadline(current, 'reviewer', 600_000);
  assert.equal(specialist.config.routes.reviewer.deadlineOverrideMs, 600_000);
  assert.equal(specialist.manifest.routes.reviewer.deadline_ms, 600_000);
  const primary = withRouteDeadline(specialist.config, 'reviewer', null);
  assert.equal(primary.config.routes.reviewer.deadlineOverrideMs, null);
  assert.equal(primary.config.routes.reviewer.deadlineMs, current.routes.primary.deadlineMs);
});

test('restored conversation configuration discards stale specialist assignments', async () => {
  const root = createScratchSync('nna-provider-role-migration-');
  const global = withoutRoleRoute(configuration(root), 'reviewer').config;
  const stale = withRoleRoute(global, 'reviewer', 'two', 'stale-reviewer').config;
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: global, configPath: join(root, 'settings.json'),
    providerFactory: () => ({ async *stream() { yield { type: 'terminal' }; } }),
  });
  await workspace.create('Main', 'main');
  const restored = await workspace.create('Restored', 'restored', { role: 'standard', config: stale });
  assert.equal(workspace.sessions.get(restored).engine.config.routes.reviewer.assigned, false);
  workspace.projection.activate('main');
  await workspace.deleteProvider('two');
  assert.equal(workspace.config.connectionRecords.two, undefined);
  await workspace.shutdown();
});

test('legacy auto-discovered specialist defaults migrate back to Primary inheritance', () => {
  const legacy = {
    format_version: 1,
    providers: [{
      id: 'auto-discovered-local', endpoint: 'http://127.0.0.1:1234/v1', model: 'stale-default', trust_zone: 'loopback',
    }],
    routes: {
      primary: { provider_id: 'auto-discovered-local', model: 'active-primary' },
      reviewer: { provider_id: 'auto-discovered-local', model: 'stale-default', temperature: 0 },
      subagent: { provider_id: 'auto-discovered-local', model: 'stale-default' },
      vision: { provider_id: 'auto-discovered-local', model: 'explicit-vision' },
    },
  };
  const migrated = migrateManifestDocument(legacy);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.manifest.routing_inheritance_version, 1);
  assert.equal(migrated.manifest.routes.reviewer.provider_id, undefined);
  assert.equal(migrated.manifest.routes.reviewer.model, undefined);
  assert.equal(migrated.manifest.routes.reviewer.temperature, 0);
  assert.equal(migrated.manifest.routes.subagent.provider_id, undefined);
  assert.equal(migrated.manifest.routes.vision.model, 'explicit-vision');
  const config = resolveManifest(migrated.manifest);
  assert.equal(config.routes.reviewer.assigned, false);
  assert.equal(config.routes.reviewer.model, 'active-primary');
  assert.equal(config.routes.subagent.model, 'active-primary');
  assert.equal(config.routes.vision.model, 'explicit-vision');
});

test('legacy local profile defaults migrate to reasoning-safe output headroom once', () => {
  const legacy = {
    format_version: 1, routing_inheritance_version: 1,
    provider: {
      id: 'local', endpoint: 'http://127.0.0.1:1234/v1', model: 'qwen', trust_zone: 'loopback',
      output_limit_tokens: 16_384,
    },
  };
  const migrated = migrateManifestDocument(legacy);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.manifest.output_headroom_version, 1);
  assert.equal(migrated.manifest.model_selections[0].output_limit_tokens, 32_000);
  assert.equal(migrateManifestDocument(migrated.manifest).migrated, false);

  const publicLegacy = {
    ...legacy,
    provider: { ...legacy.provider, endpoint: 'https://example.test/v1', trust_zone: 'public_network' },
  };
  assert.equal(migrateManifestDocument(publicLegacy).manifest.model_selections[0].output_limit_tokens, 16_384);
});

test('manifest persistence retains a last-known-good backup', async () => {
  const root = createScratchSync('nna-manifest-backup-');
  const path = join(root, 'settings.json');
  const first = await persistManifest(path, { marker: 'before' });
  await persistManifest(path, { marker: 'after' }, { expectedRevision: first.persistedRevision });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).marker, 'after');
  assert.equal(JSON.parse(await readFile(`${path}.bak`, 'utf8')).marker, 'before');
});

test('Main provider manager edits, tests, and deletes unused profiles durably', async () => {
  const root = createScratchSync('nna-provider-manager-');
  const configPath = join(root, 'settings.json');
  const providerFactory = (profile) => ({
    async capabilities() { return { models: [profile.model, 'catalog-model'], tools: true }; },
    async qualification() {
      return { chat: true, images: false, tools: true, singleToolCalls: false, batchToolCalls: true, toolCallMode: 'batch' };
    },
    async *stream() { yield { type: 'terminal' }; },
  });
  const workspace = new InteractiveWorkspace({ initializeManifest: true, config: configuration(root), configPath, providerFactory });
  await workspace.create('Main', 'main');
  await workspace.editProvider('two', { endpoint: 'http://127.0.0.1:9/v1', model: 'edited' });
  assert.equal(workspace.config.connectionRecords.two.model, 'edited');
  const checked = await workspace.testProvider('two');
  assert.equal(checked.ready, true);
  assert.deepEqual(checked.models, ['edited', 'catalog-model']);
  assert.equal(checked.tool_call_compatibility.supported_mode, 'batch');
  assert.equal(checked.chat, true);
  assert.equal(checked.tools, true);
  assert.equal(checked.images, false);
  assert.equal(checked.request_compatibility.batch_tool, true);
  assert.equal(checked.tool_call_compatibility.configured_mode, 'batch');
  assert.equal(checked.tool_call_compatibility.recommendation, null);
  assert.equal(checked.configuration.applied, true);
  assert.equal(workspace.config.connectionRecords.two.toolCallMode, 'batch');
  assert.equal(workspace.config.connectionRecords.two.capabilities.tools, true);
  assert.equal(workspace.config.connectionRecords.two.capabilities.images, false);
  await workspace.clearProviderForRole('reviewer');
  assert.equal(workspace.config.routes.reviewer.assigned, false);
  await workspace.deleteProvider('two');
  assert.equal(workspace.config.connectionRecords.two, undefined);
  // Why: the stored document keeps one selection per model, and a connection outlives its
  // selections, so deleting one model leaves the stored provider count at one selection.
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).model_selections.length, 1);
  await workspace.shutdown();
});

test('first saved profile replaces the auto-discovered bootstrap and becomes active in Main', async () => {
  const root = createScratchSync('nna-provider-bootstrap-');
  const initial = resolveManifest({
    persistence: 'ephemeral', workspace_root: root,
    provider: {
      id: 'auto-discovered-local', display_name: 'Default provider',
      endpoint: 'http://127.0.0.1:1234/v1', model: 'bootstrap-model', trust_zone: 'loopback',
    },
  });
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: initial, configPath: join(root, 'settings.json'),
    providerFactory: () => ({ async *stream() { yield { type: 'terminal' }; } }),
  });
  const main = await workspace.create('Main', 'main');
  const previous = await workspace.create('Previous Main', 'previous');
  workspace.projection.activate(main);
  await workspace.addProvider({
    id: 'lm-studio', displayName: 'LM Studio', endpoint: 'http://127.0.0.1:1234/v1', model: 'qwen',
  });
  assert.equal(workspace.config.routes.primary.providerId, 'lm-studio');
  assert.equal(workspace.config.connectionRecords['auto-discovered-local'], undefined);
  assert.equal(workspace.sessions.get(main).engine.config.routes.primary.providerId, 'lm-studio');
  assert.equal(workspace.sessions.get(main).engine.config.connectionRecords['auto-discovered-local'], undefined);
  assert.equal(workspace.sessions.get(previous).engine.config.routes.primary.providerId, 'auto-discovered-local');
  assert.ok(workspace.sessions.get(previous).engine.config.connectionRecords['lm-studio']);
  await workspace.shutdown();
});

test('provider catalog publication preserves each open conversation immutable scope', async () => {
  const root = createScratchSync('nna-provider-catalog-main-');
  const otherRoot = createScratchSync('nna-provider-catalog-other-');
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: configuration(root), configPath: join(root, 'settings.json'),
    providerFactory: () => ({ async *stream() { yield { type: 'terminal' }; } }),
  });
  const main = await workspace.create('Main', 'main');
  const other = await workspace.create('Other workspace', 'other', { config: configuration(otherRoot) });
  workspace.projection.activate(main);

  await workspace.addProvider({
    id: 'three', displayName: 'Third provider', endpoint: 'http://127.0.0.1:3/v1', model: 'third-model',
  });

  assert.equal(workspace.sessions.get(main).engine.config.workspaceRoot, root);
  assert.equal(workspace.sessions.get(other).engine.config.workspaceRoot, otherRoot);
  assert.ok(workspace.sessions.get(main).engine.config.connectionRecords.three);
  assert.ok(workspace.sessions.get(other).engine.config.connectionRecords.three);
  await workspace.shutdown();
});

test('provider discovery requests v1/models with optional authentication', async () => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: 'qwen-discovered' }, { id: 'vision-discovered' }] }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const previous = process.env.NNA_DISCOVERY_TEST_KEY;
  process.env.NNA_DISCOVERY_TEST_KEY = 'redacted-test-secret';
  const root = createScratchSync('nna-provider-discovery-');
  const workspace = new InteractiveWorkspace({ initializeManifest: true, config: configuration(root) });
  try {
    await workspace.create('Main', 'main');
    const result = await workspace.discoverProviderModels({
      displayName: 'Local Lab', endpoint: `http://127.0.0.1:${address.port}/v1`,
      credentialEnv: 'NNA_DISCOVERY_TEST_KEY',
    });
    assert.deepEqual(result.models, ['qwen-discovered', 'vision-discovered']);
    const localResult = await workspace.discoverProviderModels({
      displayName: 'Unauthenticated LM Studio', endpoint: `http://127.0.0.1:${address.port}/v1`, credentialEnv: '',
    });
    assert.deepEqual(localResult.models, ['qwen-discovered', 'vision-discovered']);
    assert.deepEqual(requests, [
      { url: '/v1/models', authorization: 'Bearer redacted-test-secret' },
      { url: '/v1/models', authorization: undefined },
    ]);
  } finally {
    await workspace.shutdown();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.NNA_DISCOVERY_TEST_KEY;
    else process.env.NNA_DISCOVERY_TEST_KEY = previous;
  }
});

test('AC-CONF-02/AC-CONF-07 persistence failure publishes no global runtime change', async () => {
  const root = createScratchSync('nna-config-atomic-write-');
  let failWrite = false;
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: configuration(root), configPath: join(root, 'settings.json'),
    manifestWriter: async () => {
      if (failWrite) throw Object.assign(new Error('simulated manifest storage failure'), { code: 'manifest_write_failed' });
    },
    providerFactory: () => ({ async *stream() { yield { type: 'terminal' }; } }),
  });
  const main = await workspace.create('Main', 'main');
  const other = await workspace.create('Other', 'other');
  failWrite = true;

  await assert.rejects(workspace.toggleConfigSetting('memory.enabled'), { code: 'manifest_write_failed' });
  assert.equal(workspace.config.memory.enabled, false);
  assert.equal(workspace.sessions.get(main).engine.config.memory.enabled, false);
  assert.equal(workspace.sessions.get(other).engine.config.memory.enabled, false);
  failWrite = false;
  await workspace.shutdown();
});

test('AC-CONF-07 validates every session before persisting or publishing a global change', async () => {
  const root = createScratchSync('nna-config-atomic-validation-');
  let writes = 0;
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: configuration(root), configPath: join(root, 'settings.json'),
    manifestWriter: async () => { writes += 1; },
    configurationPreparer: (engine, manifest) => {
      if (engine.sessionId === 'other') {
        throw Object.assign(new Error('simulated incompatible session'), { code: 'configuration_incompatible' });
      }
      return prepareEngineConfiguration(engine, manifest);
    },
    providerFactory: () => ({ async *stream() { yield { type: 'terminal' }; } }),
  });
  const main = await workspace.create('Main', 'main');
  const other = await workspace.create('Other', 'other');

  await assert.rejects(workspace.toggleConfigSetting('memory.enabled'), { code: 'configuration_incompatible' });
  assert.equal(writes, 0);
  assert.equal(workspace.config.memory.enabled, false);
  assert.equal(workspace.sessions.get(main).engine.config.memory.enabled, false);
  assert.equal(workspace.sessions.get(other).engine.config.memory.enabled, false);
  await Promise.all([...workspace.sessions.values()].map((session) => session.engine.shutdown({ request_id: `cleanup-${session.id}` })));
});

test('AC-CONF-07 workspace configuration versions advance and seed new conversations', async () => {
  const root = createScratchSync('nna-config-version-');
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: configuration(root), configPath: join(root, 'settings.json'),
    manifestWriter: async () => undefined,
    providerFactory: () => ({ async *stream() { yield { type: 'terminal' }; } }),
  });
  const main = await workspace.create('Main', 'main');
  assert.equal(workspace.config.version, 1);
  await workspace.toggleConfigSetting('memory.enabled');
  await workspace.toggleConfigSetting('memory.enabled');
  assert.equal(workspace.config.version, 3);
  assert.equal(workspace.sessions.get(main).engine.config.version, 3);

  const later = await workspace.create('Later', 'later');
  assert.equal(workspace.sessions.get(later).engine.config.version, 3);
  await workspace.shutdown();
});

test('provider profiles publish with the production default provider factory', async () => {
  const root = createScratchSync('nna-provider-default-factory-');
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: configuration(root), configPath: join(root, 'settings.json'),
    manifestWriter: async () => undefined,
  });
  const main = await workspace.create('Main', 'main');

  await workspace.addProvider({
    id: 'three', displayName: 'Third', endpoint: 'http://127.0.0.1:3/v1', model: 'new-model',
    credentialEnv: '', trustZone: 'loopback',
  });

  assert.equal(workspace.config.connectionRecords.three.model, 'new-model');
  assert.equal(typeof workspace.sessions.get(main).engine.router.providerFactory, 'function');
  await workspace.shutdown();
});

test('provider menus hard-timeout uncooperative capability discovery', async () => {
  const root = createScratchSync('nna-provider-capability-timeout-');
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: configuration(root), providerCapabilityDeadlineMs: 20,
    providerFactory: () => ({
      capabilities: async () => new Promise(() => undefined),
      async *stream() { yield { type: 'terminal' }; },
    }),
  });
  await workspace.create('Main', 'main');
  const started = Date.now();
  await assert.rejects(workspace.availableModels(), { code: 'provider_capabilities_timeout' });
  await assert.rejects(workspace.testProvider('one'), { code: 'provider_capabilities_timeout' });
  assert.ok(Date.now() - started < 250);
  await workspace.shutdown();
});

test('provider menus bound and validate third-party capability records', async () => {
  const root = createScratchSync('nna-provider-capability-shape-');
  const workspace = new InteractiveWorkspace({ initializeManifest: true,
    config: configuration(root),
    providerFactory: () => ({
      async capabilities() { return { models: Array.from({ length: 5000 }, (_, index) => `model-${index}`), tools: true }; },
      async *stream() { yield { type: 'terminal' }; },
    }),
  });
  await workspace.create('Main', 'main');
  assert.equal((await workspace.availableModels()).length, 4096);
  await workspace.shutdown();
});
