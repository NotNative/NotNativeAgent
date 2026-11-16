// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import { createScratchSync } from './scratch.js';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createIntegrationEngineHost, integrationSecretRealm, runIntegrationCommand } from '../src/integration-cli.js';
import { validateNnoIntegrationActivation } from '../src/nno-integration-activation.js';
import { SecretBroker } from '../src/secret-broker.js';
import { trustWorkspace } from '../src/experience/trust.js';
import { ProviderProfileStore } from '../src/provider/profile-store.js';
import { ToolRegistry } from '../src/tool-registry.js';
import { primaryIntegrationWorkspaceBinding } from '../src/integration-workspace-binding.js';

test('integration and standalone browser catalogs stay separate even with integration installed', async () => {
  const root = createScratchSync('nna-browser-surfaces-');
  const callback = { url: 'http://127.0.0.1:4172/api/browser-control/request', token: 's'.repeat(43) };
  const standalone = new ToolRegistry(root, { integrationBrowserCallback: callback });
  const integration = new ToolRegistry(root, { browserSurface: 'desktop', integrationBrowserCallback: callback });
  const integrationWithoutController = new ToolRegistry(root, { browserSurface: 'desktop' });
  await Promise.all([standalone.initialize(), integration.initialize(), integrationWithoutController.initialize()]);
  try {
    assert.ok(standalone.definition('web_browse'));
    assert.equal(standalone.definition('desktop_browser'), undefined);
    assert.ok(integration.definition('desktop_browser'));
    assert.equal(integration.definition('web_browse'), undefined);
    assert.equal(integrationWithoutController.definition('desktop_browser'), undefined);
    assert.equal(integrationWithoutController.definition('web_browse'), undefined);
  } finally {
    await Promise.all([standalone.close(), integration.close(), integrationWithoutController.close()]);
  }
});

test('integration sessions resolve the existing local provider secret, including delegated engines', async () => {
  assert.equal(integrationSecretRealm('nno', 'deployment-a'), 'nno:deployment-a');
  const root = createScratchSync('nna-integration-secret-route-');
  const paths = {
    root, config: join(root, 'config'), sessions: join(root, 'sessions'),
    reviewerLedger: join(root, 'reviewer'), hooks: join(root, 'hooks'),
    secretVault: join(root, 'secrets', 'vault.json'),
    secretKey: join(root, 'secrets', 'key.json'), secretAudit: join(root, 'secrets', 'audit.ndjson'),
  };
  await mkdir(paths.config, { recursive: true });
  const broker = new SecretBroker({ vaultPath: paths.secretVault, keyPath: paths.secretKey, auditPath: paths.secretAudit });
  const secret = await broker.create({ label: 'Configured provider', kind: 'api_key', fields: { api_key: 'test-only-provider-token' } });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'ephemeral', workspace_root: root,
    providers: [{ id: 'primary', endpoint: 'http://127.0.0.1:1234/v1', model: 'test', trust_zone: 'loopback',
      credential: { source: 'secret', secret_id: secret.id, field: 'api_key' } }],
    routes: { primary: { provider_id: 'primary', model: 'test' } },
  }));
  const host = await createIntegrationEngineHost(paths, { secretBroker: broker });
  const principal = { subjectId: 'operator', workspaceIds: [(await primaryIntegrationWorkspaceBinding(root)).id] };
  try {
    const context = await host.create('session_secret', principal);
    const profile = context.engine.config.connectionRecords.primary;
    const token = await context.engine.credentialResolver.withCredential(profile.credential, {
      consumer: 'provider:primary', destination: profile.endpoint, purpose: 'test provider dispatch',
    }, (value) => value);
    assert.equal(token, 'test-only-provider-token');
    assert.equal(context.engine.subagentOptions.secretBroker, broker);
  } finally { await host.shutdown(); }
});

test('integration child emits one atomic protocol-only readiness frame', async () => {
  const root = createScratchSync('nna-integration-cli-');
  const installRoot = join(root, 'nno');
  const integrationRoot = join(installRoot, 'nna-integration', 'nno-hosted');
  const configRoot = join(root, 'config');
  await mkdir(integrationRoot, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  await writeFile(join(integrationRoot, 'integration.json'), JSON.stringify({
    id: 'nno-hosted', ownership: 'nno', scope: 'nno-child-only',
    nna_integration_protocol: '1.0', deployment_id: 'test-deployment',
  }));
  await writeFile(join(configRoot, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'durable', workspace_root: root,
    providers: [{ id: 'primary', display_name: 'Primary', endpoint: 'http://127.0.0.1:1234/v1', model: 'test', trust_zone: 'loopback' }],
    routes: { primary: { provider_id: 'primary', model: 'test' } },
  }));
  const controller = new AbortController();
  const writes = [];
  const output = { write(value) { writes.push(value); queueMicrotask(() => controller.abort()); return true; } };
  await runIntegrationCommand(['serve'], {
    root, config: configRoot, sessions: join(root, 'sessions'),
    secretVault: join(root, 'secrets', 'vault.json'),
    secretKey: join(root, 'secrets', 'key.json'),
    secretAudit: join(root, 'secrets', 'audit.ndjson'),
  }, {
    environment: { NNA_NNO_INSTALL_ROOT: installRoot }, output, signal: controller.signal,
  });

  assert.equal(writes.length, 1);
  assert.match(writes[0], /\n$/u);
  const frame = JSON.parse(writes[0]);
  assert.deepEqual(Object.keys(frame).sort(), ['endpoint', 'instance_id', 'protocol', 'token', 'type']);
  assert.equal(frame.type, 'ready');
  assert.equal(frame.protocol, (await validateNnoIntegrationActivation(installRoot)).protocol);
  assert.match(frame.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.match(frame.instance_id, /^nna_[0-9a-f-]+$/u);
  assert.ok(frame.token.length >= 43);
});

test('legacy broker-only activation cannot start the unified authority', async () => {
  const root = createScratchSync('nna-integration-legacy-');
  const installRoot = join(root, 'nno');
  const integrationRoot = join(installRoot, 'nna-integration', 'nno-hosted');
  await mkdir(integrationRoot, { recursive: true });
  await writeFile(join(integrationRoot, 'integration.json'), JSON.stringify({
    id: 'nno-hosted', ownership: 'nno', scope: 'nno-child-only', nna_secret_broker_protocol: '1.0',
  }));
  await assert.rejects(runIntegrationCommand(['serve'], {
    config: join(root, 'config'), secretVault: 'unused', secretKey: 'unused', secretAudit: 'unused',
  }, { environment: { NNA_NNO_INSTALL_ROOT: installRoot }, output: { write() { return true; } } }), {
    code: 'nno_integration_activation_incompatible',
  });
});

test('integration integration host builds governed engines from the trusted manifest', async () => {
  const root = createScratchSync('nna-integration-host-');
  const configRoot = join(root, 'config');
  await mkdir(configRoot, { recursive: true });
  await writeFile(join(configRoot, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'ephemeral', workspace_root: root,
    providers: [{ id: 'primary', display_name: 'Primary', endpoint: 'http://127.0.0.1:1234/v1', model: 'test', trust_zone: 'loopback' }],
    routes: { primary: { provider_id: 'primary', model: 'test' } },
  }));
  const skillRoot = join(root, 'skills');
  await mkdir(join(skillRoot, 'review'), { recursive: true });
  await writeFile(join(skillRoot, 'review', 'SKILL.md'), [
    '---', 'id: integration-review', 'version: 1', 'description: Review a change',
    'invocation: both', '---', 'Review the requested change.',
  ].join('\n'));
  const host = await createIntegrationEngineHost({ root, config: configRoot, sessions: join(root, 'sessions'), reviewerLedger: join(root, 'reviewer'), hooks: join(root, 'hooks'), skills: skillRoot }, {
    integrationBrowserCallback: { url: 'http://127.0.0.1:4172/api/browser-control/request', token: 's'.repeat(43) },
    integrationAgentToolCallback: { url: 'http://127.0.0.1:4173/api/agent-tool/callback', token: 'a'.repeat(43) },
  });
  assert.equal(host.workspaceRoot, root);
  assert.deepEqual(host.integrationModel, { providerID: 'primary', modelID: 'test' });
  const initialSkills = await host.readIntegrationSkillsInventory();
  assert.ok(initialSkills.skills.some((skill) => skill.id === 'integration-review'));
  assert.equal(JSON.stringify(initialSkills).includes('SKILL.md'), false);
  assert.equal(JSON.stringify(initialSkills).includes('Review the requested change.'), false);
  const principal = { subjectId: 'operator', workspaceIds: [(await primaryIntegrationWorkspaceBinding(root)).id] };
  const context = await host.create('session_a', principal);
  assert.equal(context.engine.sessionId, 'session_a');
  assert.equal(context.engine.emitContextStatus, true);
  assert.equal(context.engine.surface, 'desktop');
  assert.equal(context.engine.tools.definition('desktop_browser')?.scope, 'browser');
  assert.equal(context.engine.tools.definition('openchamber_memory')?.scope, 'memory');
  assert.equal(context.engine.tools.definition('web_browse'), undefined);
  assert.ok(context.engine.skills.catalog().some((skill) => skill.id === 'integration-review'));
  await writeFile(join(skillRoot, 'review', 'SKILL.md'), [
    '---', 'id: integration-review', 'version: 2', 'description: Review a newer change',
    'invocation: both', '---', 'Review the newer requested change.',
  ].join('\n'));
  const refreshedSkills = await host.readIntegrationSkillsInventory();
  assert.equal(refreshedSkills.skills.find((skill) => skill.id === 'integration-review').version, '2');
  assert.equal(context.engine.skills.catalog().find((skill) => skill.id === 'integration-review').version, '1');
  const failedSkillRoot = join(root, 'bad-bundled');
  await mkdir(join(failedSkillRoot, 'invalid'), { recursive: true });
  await writeFile(join(failedSkillRoot, 'invalid', 'SKILL.md'), 'invalid skill file');
  const failedHost = await createIntegrationEngineHost({
    root, config: configRoot, sessions: join(root, 'failed-sessions'), reviewerLedger: join(root, 'failed-reviewer'),
    hooks: join(root, 'hooks'), skills: skillRoot,
  }, { skillRoots: [{ scope: 'bundled', path: failedSkillRoot }] });
  await assert.rejects(failedHost.readIntegrationSkillsInventory(), (error) => {
    assert.equal(error.code, 'desktop_skills_unavailable');
    assert.equal(error.message.includes('SKILL.md'), false);
    assert.equal(error.message.includes(root), false);
    return true;
  });
  await failedHost.shutdown();
  const events = [];
  host.eventBus = { publishSession: (event) => events.push(event) };
  let release;
  context.engine.submit = async () => new Promise((resolve) => { release = resolve; });
  assert.equal(host.submitAsync('session_a', { version: '1.0', type: 'submit', request_id: 'prompt_a', content: 'hello' }, principal).accepted, true);
  await context.engine.output({ type: 'stream_delta', session_id: 'session_a', turn_id: 'turn_a', text: 'Live answer' });
  assert.equal(events.find((event) => event.type === 'message.part.updated').properties.part.text, 'Live answer');
  release({ accepted: true });
  await new Promise((resolve) => setImmediate(resolve));
  await host.close('session_a', principal);
});

test('an admitted alternate workspace stays untrusted when the trust store path is absent', async () => {
  const root = createScratchSync('nna-integration-alternate-trust-');
  const alternate = join(root, 'alternate');
  const configRoot = join(root, 'config');
  await Promise.all([mkdir(configRoot, { recursive: true }), mkdir(alternate)]);
  const alternateSkill = join(alternate, '.nna', 'skills', 'alternate-review');
  await mkdir(alternateSkill, { recursive: true });
  await writeFile(join(alternateSkill, 'SKILL.md'), [
    '---', 'id: alternate-review', 'version: 1', 'description: Alternate workspace skill',
    'invocation: both', '---', 'This skill requires workspace trust.',
  ].join('\n'));
  await writeFile(join(configRoot, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'ephemeral', workspace_root: root,
    providers: [{ id: 'primary', endpoint: 'http://127.0.0.1:1234/v1', model: 'test', trust_zone: 'loopback' }],
    routes: { primary: { provider_id: 'primary', model: 'test' } },
  }));
  const [primaryBinding, alternateBinding] = await Promise.all([
    primaryIntegrationWorkspaceBinding(root), primaryIntegrationWorkspaceBinding(alternate),
  ]);
  const host = await createIntegrationEngineHost({ root, config: configRoot,
    sessions: join(root, 'sessions'), reviewerLedger: join(root, 'reviewer'), hooks: join(root, 'hooks') }, {
    workspaceAdmissionService: { inventory: async () => ({ attached: primaryBinding, admitted: [alternateBinding] }) },
  });
  try {
    const context = await host.create('alternate_session', {
      subjectId: 'operator', workspaceIds: [alternateBinding.id],
    }, { workspace_id: alternateBinding.id });
    assert.equal(context.engine.config.workspaceRoot, alternate);
    assert.equal(context.engine.skills.catalog().some((skill) => skill.id === 'alternate-review'), false);
  } finally { await host.shutdown(); }
});

test('provider route activation changes future integration sessions without mutating existing engines', async () => {
  const root = createScratchSync('nna-route-activation-');
  const configRoot = join(root, 'config');
  await mkdir(configRoot, { recursive: true });
  const document = { format_version: 1, persistence: 'ephemeral', workspace_root: root,
    providers: [
      { id: 'old', endpoint: 'http://127.0.0.1:1234/v1', model: 'old-model', trust_zone: 'loopback' },
      { id: 'new', endpoint: 'http://127.0.0.1:2234/v1', model: 'new-model', trust_zone: 'loopback' },
    ], routes: { primary: { provider_id: 'old', model: 'old-model' } } };
  const manifestPath = join(configRoot, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(document));
  const host = await createIntegrationEngineHost({ root, config: configRoot, sessions: join(root, 'sessions'),
    reviewerLedger: join(root, 'reviewer'), hooks: join(root, 'hooks') });
  const profiles = new ProviderProfileStore({ configRoot });
  const principal = { subjectId: 'operator', workspaceIds: [(await primaryIntegrationWorkspaceBinding(root)).id] };
  try {
    assert.equal((await profiles.inventory(host.providerRoutingPending)).provider_routing_pending, false);
    const before = await host.create('session_before', principal);
    document.routes.primary = { provider_id: 'new', model: 'new-model' };
    document.routes.subagent = { provider_id: 'new', model: 'new-model' };
    document.providers = [document.providers[1]];
    await writeFile(manifestPath, JSON.stringify(document));
    assert.equal((await profiles.inventory(host.providerRoutingPending)).provider_routing_pending, true);
    assert.deepEqual(await host.activateProviderRoute(), { providerID: 'new', modelID: 'new-model' });
    assert.equal((await profiles.inventory(host.providerRoutingPending)).provider_routing_pending, false);
    const after = await host.create('session_after', principal);
    assert.equal(before.engine.config.routes.primary.providerId, 'old');
    assert.equal(after.engine.config.routes.primary.providerId, 'new');
    assert.equal(after.engine.config.routes.subagent.providerId, 'new');
    assert.equal(after.engine.config.connectionRecords.old, undefined);
    assert.ok(before.engine.config.connectionRecords.old);
    assert.deepEqual(host.integrationAgentInventory.route, { providerID: 'new', modelID: 'new-model' });
    document.providers.push({ id: 'third', endpoint: 'http://127.0.0.1:3234/v1', model: 'third-model', trust_zone: 'loopback' });
    document.routes.subagent = { provider_id: 'third', model: 'third-model' };
    await writeFile(manifestPath, JSON.stringify(document));
    assert.equal((await profiles.inventory(host.providerRoutingPending)).provider_routing_pending, true);
    assert.deepEqual((await profiles.inventory(host.providerRoutingPending)).configured_primary_route,
      { providerID: 'new', modelID: 'new-model' });
    await host.activateProviderRoute();
    assert.deepEqual(host.integrationAgentInventory.route, { providerID: 'third', modelID: 'third-model' });
    assert.equal((await profiles.inventory(host.providerRoutingPending)).provider_routing_pending, false);
    assert.deepEqual(host.get('session_before', principal).metadata.desktop.configuredModel,
      { providerID: 'old', modelID: 'old-model' });
    assert.deepEqual(host.get('session_after', principal).metadata.desktop.configuredModel,
      { providerID: 'new', modelID: 'new-model' });
    document.workspace_root = join(root, 'other');
    await writeFile(manifestPath, JSON.stringify(document));
    await assert.rejects(host.activateProviderRoute(), { code: 'desktop_manifest_invalid' });
    assert.deepEqual(host.integrationModel, { providerID: 'new', modelID: 'new-model' });
  } finally { await host.shutdown(); }
});

test('integration integration bounds manifest bytes on startup and route refresh', async () => {
  const root = createScratchSync('nna-integration-manifest-bound-');
  const configRoot = join(root, 'config');
  const manifestPath = join(configRoot, 'manifest.json');
  const paths = { root, config: configRoot, sessions: join(root, 'sessions'),
    reviewerLedger: join(root, 'reviewer'), hooks: join(root, 'hooks') };
  await mkdir(configRoot, { recursive: true });
  await writeFile(manifestPath, ' '.repeat(1_048_577));
  await assert.rejects(createIntegrationEngineHost(paths), { code: 'manifest_too_large' });
  await writeFile(manifestPath, JSON.stringify({ format_version: 1, persistence: 'ephemeral', workspace_root: root,
    providers: [{ id: 'local', endpoint: 'http://127.0.0.1:1234/v1', model: 'fixture', trust_zone: 'loopback' }],
    routes: { primary: { provider_id: 'local', model: 'fixture' } } }));
  const host = await createIntegrationEngineHost(paths);
  try {
    await writeFile(manifestPath, ' '.repeat(1_048_577));
    await assert.rejects(host.activateProviderRoute(), { code: 'manifest_too_large' });
    await writeFile(manifestPath, Buffer.from([0xff]));
    await assert.rejects(host.activateProviderRoute(), { code: 'desktop_manifest_invalid' });
    await rm(manifestPath);
    await mkdir(manifestPath);
    await assert.rejects(host.activateProviderRoute(), { code: 'desktop_manifest_invalid' });
  } finally { await host.shutdown(); }
});

test('integration integration rejects a named-pipe manifest without blocking startup', { skip: process.platform === 'win32' }, async () => {
  const root = createScratchSync('nna-integration-manifest-pipe-');
  const configRoot = join(root, 'config');
  await mkdir(configRoot, { recursive: true });
  execFileSync('mkfifo', [join(configRoot, 'manifest.json')]);
  const paths = { root, config: configRoot, sessions: join(root, 'sessions'),
    reviewerLedger: join(root, 'reviewer'), hooks: join(root, 'hooks') };
  await assert.rejects(createIntegrationEngineHost(paths), { code: 'desktop_manifest_invalid' });
});

test('integration skills include project roots only after workspace trust', async () => {
  const root = createScratchSync('nna-integration-project-skills-');
  const configRoot = join(root, 'config');
  const projectSkills = join(root, '.nna', 'skills', 'project-review');
  const trustPath = join(root, 'trust.json');
  await mkdir(configRoot, { recursive: true });
  await mkdir(projectSkills, { recursive: true });
  await writeFile(join(configRoot, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'ephemeral', workspace_root: root,
    providers: [{ id: 'primary', endpoint: 'http://127.0.0.1:1234/v1', model: 'test', trust_zone: 'loopback' }],
    routes: { primary: { provider_id: 'primary', model: 'test' } },
  }));
  await writeFile(join(projectSkills, 'SKILL.md'), [
    '---', 'id: project-review', 'version: 1', 'description: Review project code',
    'invocation: both', '---', 'Project instructions.',
  ].join('\n'));
  const paths = { root, config: configRoot, sessions: join(root, 'sessions'), reviewerLedger: join(root, 'reviewer'),
    hooks: join(root, 'hooks'), trustedWorkspaces: trustPath };
  const before = await createIntegrationEngineHost(paths);
  assert.equal((await before.readIntegrationSkillsInventory()).skills.some((skill) => skill.id === 'project-review'), false);
  await before.shutdown();
  await trustWorkspace(trustPath, root);
  const after = await createIntegrationEngineHost(paths);
  assert.equal((await after.readIntegrationSkillsInventory()).skills.some((skill) => skill.id === 'project-review'), true);
  await after.shutdown();
});

test('integration activation rejects an invalid deployment identifier', async () => {
  const root = createScratchSync('nna-integration-invalid-deployment-');
  const installRoot = join(root, 'nno');
  const integrationRoot = join(installRoot, 'nna-integration', 'nno-hosted');
  await mkdir(integrationRoot, { recursive: true });
  await writeFile(join(integrationRoot, 'integration.json'), JSON.stringify({
    id: 'nno-hosted', ownership: 'nno', scope: 'nno-child-only',
    nna_integration_protocol: '1.0', deployment_id: '../outside',
  }));
  await assert.rejects(runIntegrationCommand(['serve'], {
    config: join(root, 'config'), secretVault: 'unused', secretKey: 'unused', secretAudit: 'unused',
  }, { environment: { NNA_NNO_INSTALL_ROOT: installRoot }, output: { write() { return true; } } }), {
    code: 'nno_integration_activation_invalid',
  });
});
