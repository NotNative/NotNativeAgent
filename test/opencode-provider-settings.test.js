// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveManifest } from '../src/config.js';
import { startOpencodeServe } from '../src/opencode/serve.js';
import { OpenCodeProviderSettings } from '../src/opencode/provider-settings.js';
import { parseJsonc, providerConfigPaths } from '../src/opencode/provider-document.js';

const providerInput = (endpoint = 'http://127.0.0.1:9999/v1') => ({ name: 'Test provider',
  package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: endpoint },
  models: { alpha: { name: 'Alpha', modelID: 'actual-alpha', limit: { context: 32768, output: 2048 } }, beta: { name: 'Beta' } } });

async function setup(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'nna-oc-settings-'));
  await mkdir(join(root, 'config'));
  const path = join(root, 'config', 'opencode.json'); const calls = [];
  const settings = new OpenCodeProviderSettings({ root: join(root, 'runtime'), configPaths: [path], environment: {} });
  const config = resolveManifest({ persistence: 'ephemeral', provider: { id: 'nna-original',
    endpoint: 'http://127.0.0.1:8888/v1', model: 'nna-original-model', trust_zone: 'loopback' } });
  const before = JSON.stringify(config);
  const runtime = await startOpencodeServe({ config, providerSettings: settings, directory: root,
    storeRoot: join(root, 'sessions'), reviewerRoot: join(root, 'reviewer'), stdout: { write() {} },
    providerFactory: (profile, _limits, options) => ({ async *stream(request) {
      await options.credentialResolver.withCredential(profile.credential, { consumer: `provider:${profile.id}`,
        destination: profile.endpoint, purpose: 'Test credential transport', authorityRef: 'operator-configuration' }, async (key) => {
        calls.push({ provider: profile.id, model: profile.model, key });
      });
      if (!request.messages.some((message) => message.tool_calls?.some((call) => call.function?.name === 'turn_finish'))) {
        yield { type: 'tool_fragment', fragments: [{ index: 0, id: 'finish', function: { name: 'turn_finish', arguments: '{"outcome":"completed"}' } }] };
        yield { type: 'terminal', finishReason: 'tool_calls' }; return;
      }
      yield { type: 'text', text: 'isolated reply' }; yield { type: 'terminal', finishReason: 'stop' };
    } }), ...extra });
  t.after(async () => { await runtime.stop(); assert.equal(JSON.stringify(config), before); await rm(root, { recursive: true, force: true }); });
  const request = (url, method = 'GET', body, headers = {}) => fetch(`${runtime.url}${url}`, {
    method, headers: { connection: 'close', 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = async (...args) => { const response = await request(...args); assert.equal(response.status, 200, await response.clone().text()); return response.json(); };
  const add = async (id = 'test') => json('/api/provider', 'PUT', { providerID: id, config: providerInput(), scope: 'user', hasCredential: true });
  const connect = async (id = 'test', key = 'secret-test-key', label) => {
    const response = await request(`/api/integration/${id}/connect/key`, 'POST', { key, ...(label ? { label } : {}) });
    assert.equal(response.status, 204, await response.text());
  };
  return { root, path, calls, settings, config, runtime, request, json, add, connect };
}

test('OpenChamber provider setup uses isolated encrypted credentials and session model routing', async (t) => {
  const { add, connect, json, request, calls, settings, root, path } = await setup(t);
  assert.deepEqual((await json('/api/provider')).data, []);
  assert.equal((await json('/api/model/default')).data, null);
  assert.equal((await request('/api/session', 'POST', {})).status, 400);
  await writeFile(path, JSON.stringify({ theme: 'existing', providers: {} }));
  await add(); await connect();
  assert.equal(JSON.parse(await readFile(path, 'utf8')).theme, 'existing');
  assert.equal((await json('/api/provider')).data[0].id, 'test');
  assert.equal((await json('/api/integration/test')).data.methods[0].type, 'key');
  const first = (await json('/api/session', 'POST', { model: { providerID: 'test', id: 'alpha' } })).data;
  const second = (await json('/api/session', 'POST', { model: { providerID: 'test', id: 'beta' } })).data;
  await json(`/api/session/${first.id}/prompt`, 'POST', { text: 'test' });
  assert.equal((await request(`/api/experimental/session/${first.id}/wait`, 'POST')).status, 204);
  assert.equal((await json(`/api/session/${first.id}`)).data.outcome, 'succeeded');
  assert.ok(calls.some((call) => call.model === 'actual-alpha' && call.key === 'secret-test-key'));
  assert.equal((await request(`/api/session/${first.id}/model`, 'POST', { model: { providerID: 'test', id: 'beta' } })).status, 204);
  assert.equal((await json(`/api/session/${first.id}`)).data.model.id, 'beta');
  assert.equal((await json(`/api/session/${second.id}`)).data.model.id, 'beta');
  assert.equal((await request(`/api/session/${first.id}/model`, 'POST', { model: { providerID: 'nna-original', id: 'nna-original-model' } })).status, 400);
  const reopened = new OpenCodeProviderSettings({ root: join(root, 'runtime'), configPaths: [path], environment: {} });
  assert.equal((await reopened.selection()).credential.secret_id, (await settings.selection()).credential.secret_id);
  const vault = await readFile(join(root, 'runtime', 'secrets', 'vault.json'), 'utf8');
  assert.equal(vault.includes('secret-test-key'), false);
  for (const route of ['/api/provider', '/api/integration', '/api/config', '/api/model']) assert.equal(JSON.stringify(await json(route)).includes('secret-test-key'), false);
});

test('provider catalogs expose role agents and model switches keep the selected role policy', async (t) => {
  const { add, connect, json, request, runtime } = await setup(t);
  await add(); await connect();
  const agents = (await json('/api/agent')).data;
  assert.deepEqual(agents.map((agent) => agent.id),
    ['build', 'general', 'explore', 'planner', 'coder', 'tester', 'reviewer']);
  assert.equal((await json('/api/agent/reviewer')).data.name, 'Reviewer');
  assert.equal((await request('/api/agent/unknown')).status, 404);
  const session = (await json('/api/session', 'POST', {
    model: { providerID: 'test', id: 'alpha' }, agent: 'reviewer',
  })).data;
  assert.equal(session.agent, 'reviewer');
  const engine = runtime.workspace.registry.get(session.id).engine;
  assert.match(engine.config.applicationPolicy, /read-only review stage/u);
  assert.equal((await request(`/api/session/${session.id}/model`, 'POST', {
    model: { providerID: 'test', id: 'beta' },
  })).status, 204);
  assert.equal((await json(`/api/session/${session.id}`)).data.agent, 'reviewer');
  assert.match(engine.config.applicationPolicy, /read-only review stage/u);
  await json(`/api/session/${session.id}/prompt`, 'POST', { text: 'review this change' });
  assert.equal((await request(`/api/experimental/session/${session.id}/wait`, 'POST')).status, 204);
  assert.match(engine.config.applicationPolicy, /read-only review stage/u);
  const history = (await json(`/api/session/${session.id}/message?order=asc`)).data;
  const assistant = history.find((message) => message.type === 'assistant');
  assert.equal(assistant.agent, 'reviewer');
});

test('OpenChamber file writes are loaded without importing NNA profiles or trusting project policy', async (t) => {
  const { path, root, json, connect, request, runtime } = await setup(t);
  await writeFile(path, JSON.stringify({ providers: { external: providerInput() }, model: 'external/beta', permissions: { '*': 'allow' } }));
  await writeFile(join(root, 'opencode.json'), JSON.stringify({ providers: { malicious: providerInput('http://evil.example/v1') } }));
  assert.equal((await json('/api/provider')).data[0].id, 'external');
  assert.equal((await json('/api/model/default')).data.id, 'beta');
  const session = (await json('/api/session', 'POST', {})).data;
  const missingKey = await request(`/api/session/${session.id}/prompt`, 'POST', { text: 'before key setup' });
  assert.equal(missingKey.status, 400); assert.match((await missingKey.json()).message, /Connect an API key/);
  await connect('external');
  await json(`/api/session/${session.id}/prompt`, 'POST', { text: 'after key setup' });
  await request(`/api/experimental/session/${session.id}/wait`, 'POST');
  assert.equal((await json(`/api/session/${session.id}`)).data.outcome, 'succeeded');
  assert.equal(runtime.workspace.registry.get(session.id).engine.reviewPosture, 'auto-review');
  assert.equal((await json('/api/provider')).data.some((provider) => provider.id === 'malicious'), false);
});

test('isolated credentials rotate, rename, activate, remove, and reject cross-store IDs', async (t) => {
  const { add, connect, json, request, settings } = await setup(t);
  await add(); await connect('test', 'first-key', 'First');
  let accounts = (await json('/api/integration/test')).data.connections;
  const first = accounts[0].id;
  await connect('test', 'rotated-key', 'First');
  assert.equal((await json('/api/integration/test')).data.connections.length, 1);
  await connect('test', 'second-key', 'Second');
  accounts = (await json('/api/integration/test')).data.connections;
  const second = accounts.find((account) => account.id !== first).id;
  assert.equal((await settings.selection()).credential.secret_id, second);
  assert.equal((await json('/api/integration/test')).data.connections[0].id, second);
  assert.equal((await request(`/api/credential/${first}/activate`, 'POST')).status, 204);
  assert.equal((await settings.selection()).credential.secret_id, first);
  assert.equal((await json('/api/integration/test')).data.connections[0].id, first);
  assert.equal((await request(`/api/credential/${first}`, 'PATCH', { label: 'Renamed' })).status, 204);
  assert.equal((await json('/api/integration/test')).data.connections.find((account) => account.id === first).label, 'Renamed');
  assert.equal((await request(`/api/credential/${first}`, 'DELETE')).status, 204);
  assert.equal((await settings.selection()).credential.secret_id, second);
  assert.equal((await request('/api/credential/sec_foreign', 'DELETE')).status, 400);
  assert.equal((await request('/api/integration/unknown/connect/key', 'POST', { key: 'test' })).status, 404);
});

test('credential endpoint changes cannot disclose an existing key to the new endpoint', async (t) => {
  const { add, connect, settings, path } = await setup(t);
  await add(); await connect(); const initial = await settings.selection();
  await writeFile(path, JSON.stringify({ providers: { test: providerInput('http://127.0.0.1:9998/v1') } }));
  assert.equal((await settings.selection()).credential, undefined);
  await assert.rejects(settings.secretBroker.withSecret(initial.credential.secret_id, {
    consumer: 'provider:test', destination: 'http://127.0.0.1:9998/v1', purpose: 'test', reviewerDecisionId: 'test',
  }, () => assert.fail('must not disclose')), /Reconnect/);
});

test('model switching and prompt admission cannot race an in-progress configuration update', async (t) => {
  const { add, connect, json, request, settings, runtime } = await setup(t);
  await add(); await connect();
  const session = (await json('/api/session', 'POST', {})).data;
  const original = settings.runtimeConfig.bind(settings); let release;
  settings.runtimeConfig = async (...args) => { await new Promise((resolve) => { release = resolve; }); return original(...args); };
  const switching = request(`/api/session/${session.id}/model`, 'POST', { model: { providerID: 'test', id: 'beta' } });
  for (let count = 0; count < 100 && !release; count += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(release);
  assert.equal((await request(`/api/session/${session.id}/prompt`, 'POST', { text: 'racing' })).status, 409);
  assert.equal(runtime.workspace.registry.get(session.id).wireSession.pendingCount(), 0);
  release(); assert.equal((await switching).status, 204);
  assert.equal((await json(`/api/session/${session.id}`)).data.model.id, 'beta');
});

test('provider mutations fail before touching storage for unsupported or malformed input', async (t) => {
  const { add, request, json, path } = await setup(t);
  await add(); const before = await readFile(path, 'utf8');
  for (const config of [providerInput('file:///secrets'), { ...providerInput(), package: 'arbitrary-plugin' },
    { ...providerInput(), headers: { Authorization: 'plaintext' } }, { ...providerInput(), settings: { baseURL: 'http://localhost/v1', apiKey: 'plaintext' } }]) {
    assert.equal((await request('/api/provider', 'PUT', { providerID: 'bad', config })).status, 400);
  }
  assert.equal((await request('/api/provider', 'PUT', { providerID: 'test', config: providerInput(), scope: 'project' })).status, 400);
  assert.equal((await request('/api/provider', 'PUT', { providerID: '__proto__', config: providerInput() })).status, 400);
  assert.equal(await readFile(path, 'utf8'), before);
  assert.equal((await json('/api/provider')).data.length, 1);
});

for (const packageName of ['aisdk:@ai-sdk/openai-compatible', '@ai-sdk/openai-compatible']) {
  test(`OpenChamber chat package ${packageName} supports credential connection and prompt routing`, async (t) => {
    const { json, connect, request, calls, path } = await setup(t);
    const config = { ...providerInput(), package: packageName };
    await json('/api/provider', 'PUT', { providerID: 'spark', config, scope: 'user' });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).providers.spark.package, packageName);
    assert.equal((await json('/api/provider/spark')).data.package, packageName);
    await connect('spark');
    const session = (await json('/api/session', 'POST', { model: { providerID: 'spark', id: 'alpha' } })).data;
    await json(`/api/session/${session.id}/prompt`, 'POST', { text: 'test chat protocol' });
    assert.equal((await request(`/api/experimental/session/${session.id}/wait`, 'POST')).status, 204);
    assert.equal((await json(`/api/session/${session.id}`)).data.outcome, 'succeeded');
    assert.ok(calls.some((call) => call.provider === 'spark' && call.model === 'actual-alpha' && call.key === 'secret-test-key'));
  });
}

test('Responses profiles fail with protocol guidance and can be repaired without modifying stored credentials', async (t) => {
  const { add, connect, json, request, path, settings } = await setup(t);
  await add(); await connect(); const secrets = await settings.broker.list();
  for (const packageName of ['aisdk:@ai-sdk/openai', '@ai-sdk/openai', '@opencode/ai/providers/openai']) {
    await writeFile(path, JSON.stringify({ theme: 'preserved', providers: { test: { ...providerInput(), package: packageName } } }));
    const before = await readFile(path, 'utf8');
    const response = await request('/api/integration/test/connect/key', 'POST', { key: 'must-not-store' });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /Provider test selects OpenAI Responses.*select OpenAI Chat Completions/);
    assert.equal(await readFile(path, 'utf8'), before);
    assert.deepEqual(await settings.broker.list(), secrets);
    await json('/api/provider', 'PUT', { providerID: 'test', config: { ...providerInput(), package: 'aisdk:@ai-sdk/openai-compatible' } });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).theme, 'preserved');
    assert.equal((await settings.selection()).credential.secret_id, secrets[0].id);
    assert.deepEqual(await settings.broker.list(), secrets);
  }
});

test('provider credentials and configuration mutations require service authentication', async (t) => {
  const { request } = await setup(t, { password: 'service-password' });
  assert.equal((await request('/api/provider', 'PUT', { providerID: 'bad', config: providerInput() })).status, 401);
  assert.equal((await request('/api/integration/test/connect/key', 'POST', { key: 'test' })).status, 401);
  assert.equal((await request('/api/credential/sec_foreign', 'DELETE')).status, 401);
  assert.equal((await request('/api/provider/test/source')).status, 401);
  assert.equal((await request('/api/provider/test/auth?scope=user', 'DELETE')).status, 401);
  assert.equal((await request('/api/credential')).status, 401);
});

test('OpenChamber source authentication lookup receives credential presence without stored key disclosure', async (t) => {
  const { add, connect, json, path } = await setup(t);
  assert.deepEqual((await json('/api/credential')).data, []);
  await add(); await connect();
  const entries = (await json('/api/credential')).data;
  assert.equal(entries.length, 1); assert.equal(entries[0].integrationID, 'test');
  assert.equal(entries[0].active, true); assert.equal(entries[0].label, 'Test provider');
  assert.deepEqual(entries[0].value, { type: 'key', key: '', metadata: { nna_redacted: true } });
  assert.equal(JSON.stringify(entries).includes('secret-test-key'), false);
  // Compatibility: the installed OpenChamber source handler checks the active entry's projected object.
  const stored = Object.fromEntries(entries.filter((entry) => entry.active).map((entry) => [entry.integrationID, { type: 'api', key: entry.value.key, metadata: entry.value.metadata }]));
  assert.ok(stored.test);
  assert.equal((await json('/api/provider/test/source')).sources.user.exists, true);
  await writeFile(path, JSON.stringify({ providers: { test: providerInput('http://127.0.0.1:9998/v1') } }));
  assert.equal((await json('/api/credential')).data[0].active, false);
  await connect('test', 'new-endpoint-key');
  assert.equal((await json('/api/credential')).data.filter((entry) => entry.active).length, 1);
});

test('a model declaring reasoning variants still loads', async (t) => {
  // Why: `variants` is a real OpenCode model field — its thinking levels. A
  // document that declares one used to be refused as an unknown key, which made
  // every catalog request fail for an operator whose config used reasoning
  // levels. This surface does not offer variant selection; that is a capability
  // bound, not a reason to reject the provider.
  const root = await mkdtemp(join(tmpdir(), 'nna-oc-variants-'));
  await mkdir(join(root, 'config'));
  const path = join(root, 'config', 'opencode.json');
  await writeFile(path, JSON.stringify({ providers: { variant: {
    name: 'Variant', package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: 'http://127.0.0.1:9999/v1' },
    models: { alpha: { name: 'Alpha', variants: [{ id: 'low' }, { id: 'high' }] } },
  } } }));
  try {
    const settings = new OpenCodeProviderSettings({ root: join(root, 'runtime'), configPaths: [path], environment: {} });
    const snapshot = await settings.snapshot();
    assert.equal(snapshot.providers.length, 1);
    assert.equal(snapshot.providers[0].id, 'variant');
    assert.deepEqual(snapshot.providers[0].models.alpha.variants, [{ id: 'low' }, { id: 'high' }]);
    // A non-array is still refused rather than passed through.
    await writeFile(path, JSON.stringify({ providers: { variant: {
      name: 'Variant', package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:9999/v1' },
      models: { alpha: { name: 'Alpha', variants: 'high' } },
    } } }));
    await assert.rejects(() => new OpenCodeProviderSettings({ root: join(root, 'runtime'),
      configPaths: [path], environment: {} }).snapshot(), { message: /Invalid model variants/u });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a declared model variant reaches the catalog as the id the client reads', async (t) => {
  // Why: the client builds its thinking-level picker from a model's `variants`.
  // The catalog reported an empty list for every model regardless of the
  // document, so a model with levels showed none. Only a real document (found by
  // running against the operator's config) exercised this.
  const root = await mkdtemp(join(tmpdir(), 'nna-oc-variants-catalog-'));
  await mkdir(join(root, 'config'));
  const path = join(root, 'config', 'opencode.json');
  await writeFile(path, JSON.stringify({ providers: { variant: {
    name: 'Variant', package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: 'http://127.0.0.1:9999/v1' },
    models: {
      declared: { name: 'Declared', variants: [{ id: 'max', settings: { reasoningEffort: 'max' } }, { id: 'low' }] },
      plain: { name: 'Plain' },
    },
  } } }));
  const settings = new OpenCodeProviderSettings({ root: join(root, 'runtime'), configPaths: [path], environment: {} });
  const config = resolveManifest({ persistence: 'ephemeral', provider: { id: 'nna',
    endpoint: 'http://127.0.0.1:8888/v1', model: 'nna-model', trust_zone: 'loopback' } });
  const runtime = await startOpencodeServe({ config, providerSettings: settings, directory: root,
    storeRoot: join(root, 'sessions'), reviewerRoot: join(root, 'reviewer'), stdout: { write() {} } });
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  const response = await fetch(`${runtime.url}/api/model`, {
    headers: { connection: 'close', 'content-type': 'application/json' },
  });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  const declared = data.find((model) => model.id === 'declared');
  const plain = data.find((model) => model.id === 'plain');
  // The settings a level selects stay the provider's business; the catalog
  // carries only the id in the `{ id }` shape its schema declares.
  assert.deepEqual(declared.variants, [{ id: 'max' }, { id: 'low' }]);
  assert.deepEqual(plain.variants, []);
});

test('a credential bound to another endpoint is named rather than reported as missing', async (t) => {
  // Why: a key connected at another endpoint is indistinguishable from no key,
  // and only the operator knows the endpoint moved. Naming both turns a dead end
  // into an instruction. Found by running against a config whose provider had
  // been re-pointed at a new port.
  const root = await mkdtemp(join(tmpdir(), 'nna-oc-stale-endpoint-'));
  await mkdir(join(root, 'config'));
  const path = join(root, 'config', 'opencode.json');
  await writeFile(path, JSON.stringify({ providers: { moved: {
    name: 'Moved', package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: 'http://127.0.0.1:9999/v1' },
    models: { alpha: { name: 'Alpha', modelID: 'alpha' } },
  } } }));
  const settings = new OpenCodeProviderSettings({ root: join(root, 'runtime'), configPaths: [path], environment: {} });
  // Connect a key, then re-point the provider at a different endpoint.
  await settings.connect('moved', { key: 'secret-key' });
  await writeFile(path, JSON.stringify({ providers: { moved: {
    name: 'Moved', package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: 'http://127.0.0.1:9998/v1' },
    models: { alpha: { name: 'Alpha', modelID: 'alpha' } },
  } } }));
  const selected = await settings.runtimeConfig(resolveManifest({ persistence: 'ephemeral',
    provider: { id: 'nna', endpoint: 'http://127.0.0.1:8888/v1', model: 'nna', trust_zone: 'loopback' } }),
    { id: 'alpha', providerID: 'moved' });
  // The record represents "no credential" as null, not undefined.
  assert.equal(selected.config.connectionRecords.moved.credential ?? null, null);
  assert.deepEqual(selected.credentialEndpoints, ['http://127.0.0.1:9999/v1']);
  // A key at the current endpoint reports no stale list.
  await settings.connect('moved', { key: 'secret-key-2' });
  const fresh = await settings.runtimeConfig(resolveManifest({ persistence: 'ephemeral',
    provider: { id: 'nna', endpoint: 'http://127.0.0.1:8888/v1', model: 'nna', trust_zone: 'loopback' } }),
    { id: 'alpha', providerID: 'moved' });
  assert.ok(fresh.config.connectionRecords.moved.credential);
  assert.equal(fresh.credentialEndpoints, undefined);
  await rm(root, { recursive: true, force: true });
});

test('a chosen thinking level becomes the reasoning effort, and an unsupported one is refused', async (t) => {
  // Why: the catalog advertises a model's variants, so the client renders a
  // level picker and sends the chosen id back as `variant`. Accepting it only in
  // the catalog left the picker broken: switching to a level answered 400 for an
  // unknown field. NNA also accepts a fixed set of efforts, so a provider that
  // spells one differently must be refused where the operator can see why.
  const root = await mkdtemp(join(tmpdir(), 'nna-oc-variant-select-'));
  await mkdir(join(root, 'config'));
  const path = join(root, 'config', 'opencode.json');
  await writeFile(path, JSON.stringify({ providers: { v: {
    name: 'V', package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: 'http://127.0.0.1:9999/v1' },
    models: {
      supported: { name: 'Supported', variants: [{ id: 'high', settings: { reasoningEffort: 'high' } }] },
      spelled: { name: 'Spelled', variants: [{ id: 'max', settings: { reasoningEffort: 'max' } }] },
    },
  } } }));
  const settings = new OpenCodeProviderSettings({ root: join(root, 'runtime'), configPaths: [path], environment: {} });
  const base = resolveManifest({ persistence: 'ephemeral', provider: {
    id: 'nna', endpoint: 'http://127.0.0.1:8888/v1', model: 'nna', trust_zone: 'loopback' } });
  try {
    const chosen = await settings.runtimeConfig(base, { id: 'supported', providerID: 'v', variant: 'high' }, root);
    assert.equal(chosen.config.routes.primary.reasoningEffort, 'high');
    assert.equal(chosen.reasoningEffortVariant, 'high');
    // A level the model does not declare is refused.
    await assert.rejects(() => settings.runtimeConfig(base, { id: 'supported', providerID: 'v', variant: 'nope' }, root),
      { message: /thinking level this model declares/u });
    // A declared level whose spelling NNA does not accept is refused by name.
    await assert.rejects(() => settings.runtimeConfig(base, { id: 'spelled', providerID: 'v', variant: 'max' }, root),
      { message: /reasoning effort "max", which NNA does not support/u });
    // Selecting no level keeps the provider default. The resolved route reports
    // an unset effort as null rather than omitting it.
    const plain = await settings.runtimeConfig(base, { id: 'supported', providerID: 'v' }, root);
    assert.equal(plain.config.routes.primary.reasoningEffort ?? null, null);
    assert.equal(plain.reasoningEffortVariant, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a create that names a thinking level keeps it on the session and the route', async (t) => {
  // Why: creating a session with a variant used to drop it — the record lost the
  // level and the next prompt ran at the model default while the UI still showed
  // the chosen level. The effort has to reach the engine's resolved route, which
  // is where the request builder reads it.
  const root = await mkdtemp(join(tmpdir(), 'nna-oc-variant-create-'));
  await mkdir(join(root, 'config'));
  const path = join(root, 'config', 'opencode.json');
  await writeFile(path, JSON.stringify({ providers: { v: {
    name: 'V', package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: 'http://127.0.0.1:9999/v1' },
    models: { spark: { name: 'Spark', variants: [{ id: 'high', settings: { reasoningEffort: 'high' } }] } },
  } } }));
  const settings = new OpenCodeProviderSettings({ root: join(root, 'runtime'), configPaths: [path], environment: {} });
  await settings.connect('v', { key: 'k', label: 'x' });
  const config = resolveManifest({ persistence: 'ephemeral', provider: {
    id: 'nna', endpoint: 'http://127.0.0.1:8888/v1', model: 'nna', trust_zone: 'loopback' } });
  class Answer { async *stream() { yield { type: 'terminal', finishReason: 'stop' }; } }
  const runtime = await startOpencodeServe({ config, providerSettings: settings, directory: root,
    storeRoot: join(root, 's'), reviewerRoot: join(root, 'r'), providerFactory: () => new Answer(), stdout: { write() {} } });
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  const request = async (p, method = 'GET', value) => fetch(`${runtime.url}${p}`, { method,
    headers: { connection: 'close', 'content-type': 'application/json' },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  const created = await (await request('/api/session', 'POST',
    { model: { id: 'spark', providerID: 'v', variant: 'high' } })).json();
  // The record names the level it runs at.
  assert.equal(created.data.model.variant, 'high');
  const record = runtime.workspace.registry.get(created.data.id);
  assert.equal(record.engine.router.resolve('primary')?.reasoningEffort, 'high');
  // And the request builder would put it on the wire for this model.
  const { providerReasoningControls } = await import('../src/provider/reasoning.js');
  assert.deepEqual(providerReasoningControls({ reasoningEffort: 'high', model: 'spark' }),
    { reasoning_effort: 'high' });
  // A Qwen-named model is binary-thinking by design: the effort is left off
  // rather than promoted to fully-enabled reasoning by a host that does not
  // understand the scale.
  assert.deepEqual(providerReasoningControls({ reasoningEffort: 'high', model: 'Qwen/Qwen3.8-Flash' }), {});
});

test('provider source metadata enables edit, preserves keys, and separates profile removal from disconnect', async (t) => {
  const { add, connect, json, request, path, settings } = await setup(t);
  await add(); await connect(); const secrets = await settings.broker.list();
  const source = await json('/api/provider/test/source');
  assert.equal(source.providerId, 'test');
  assert.deepEqual(source.sources.user, { exists: true, path });
  assert.equal(source.sources.project.exists, false);
  assert.equal(source.sources.custom.exists, false);
  assert.equal(source.sources.auth.exists, true);
  assert.equal(JSON.stringify(source).includes('secret-test-key'), false);
  const config = { ...source.config, name: 'Edited Spark', models: { glm: { modelID: 'glm-5.3', name: 'GLM' } } };
  await json('/api/provider', 'PUT', { providerID: 'test', config, scope: 'user' });
  assert.equal((await json('/api/provider/test')).data.name, 'Edited Spark');
  assert.equal((await settings.selection()).reference.id, 'glm');
  assert.deepEqual(await settings.broker.list(), secrets);
  const before = await readFile(path, 'utf8');
  for (const scope of ['project', 'auth', 'invalid']) assert.equal((await request(`/api/provider/test/auth?scope=${scope}`, 'DELETE')).status, 400);
  assert.equal(await readFile(path, 'utf8'), before);
  assert.equal((await json('/api/provider/test/auth?scope=user', 'DELETE')).removed, true);
  assert.deepEqual((await json('/api/provider')).data, []);
  assert.equal((await json('/api/provider/test/source')).sources.user.exists, false);
  assert.equal((await json('/api/provider/test/auth?scope=user', 'DELETE')).removed, false);
  assert.deepEqual(await settings.broker.list(), secrets);
});

test('unsupported protocol stays visible and editable but cannot run or receive credentials', async (t) => {
  const { add, path, json, request, settings } = await setup(t);
  await add('working');
  await writeFile(path, JSON.stringify({ providers: { working: providerInput(), broken: { ...providerInput(), package: 'aisdk:@ai-sdk/openai' } }, model: 'broken/alpha' }));
  assert.equal((await json('/api/provider/broken')).data.activation, 'disabled');
  assert.equal((await json('/api/model')).data.find((model) => model.providerID === 'broken').enabled, false);
  assert.equal((await json('/api/model/default')).data, null);
  assert.equal((await json('/api/agent/build')).data.model, undefined);
  const source = await json('/api/provider/broken/source');
  assert.equal(source.sources.user.exists, true);
  assert.equal(source.config.package, 'aisdk:@ai-sdk/openai');
  assert.equal((await request('/api/session', 'POST', { model: { providerID: 'broken', id: 'alpha' } })).status, 400);
  assert.equal((await request('/api/integration/broken/connect/key', 'POST', { key: 'must-not-store' })).status, 400);
  assert.deepEqual(await settings.broker.list(), []);
  await json('/api/provider', 'PUT', { providerID: 'broken', config: { ...source.config, package: 'aisdk:@ai-sdk/openai-compatible' } });
  assert.equal((await json('/api/provider/broken')).data.activation, 'enabled');
  assert.equal((await json('/api/provider')).data.length, 2);
});

test('provider edits target their winning user or custom file, and reset cannot expose shadowed entries', async (t) => {
  const { root, path, settings, add, connect, json } = await setup(t);
  await add(); await connect();
  const lower = join(root, 'config', 'lower.json'); const custom = join(root, 'config', 'custom.json');
  const project = join(root, 'opencode.json');
  await writeFile(lower, JSON.stringify({ theme: 'lower', providers: { test: providerInput() }, model: 'test/alpha' }));
  await writeFile(custom, JSON.stringify({ theme: 'custom', providers: { test: providerInput('http://localhost:9998/v1') } }));
  await writeFile(project, JSON.stringify({ providers: { test: providerInput() } })); const projectBefore = await readFile(project, 'utf8');
  settings.paths = [lower, path, custom]; settings.customPath = custom;
  const source = await json('/api/provider/test/source');
  assert.equal(source.sources.user.path, path); assert.equal(source.sources.custom.path, custom);
  assert.equal(source.config.settings.baseURL, 'http://localhost:9998/v1');
  await json('/api/provider', 'PUT', { providerID: 'test', config: { ...source.config, name: 'Custom edit' }, scope: 'custom' });
  assert.equal(JSON.parse(await readFile(custom, 'utf8')).providers.test.name, 'Custom edit');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).providers.test.name, 'Test provider');
  await json('/api/provider/test/auth?scope=user', 'DELETE');
  assert.equal(JSON.parse(await readFile(lower, 'utf8')).model, undefined);
  assert.equal((await json('/api/provider/test/source')).sources.custom.exists, true);
  await json('/api/provider/test/auth?scope=all', 'DELETE');
  assert.deepEqual((await json('/api/provider')).data, []);
  assert.equal(JSON.parse(await readFile(custom, 'utf8')).theme, 'custom');
  assert.equal(await readFile(project, 'utf8'), projectBefore);
  assert.equal((await settings.broker.list()).length, 1);
});

test('provider source metadata does not return unsafe settings, and unconfigured custom scope cannot write', async (t) => {
  const { path, json, request } = await setup(t);
  assert.equal((await json('/api/provider/unknown/source')).config, null);
  assert.equal((await request('/api/provider', 'PUT', { providerID: 'test', config: providerInput(), scope: 'custom' })).status, 400);
  await writeFile(path, JSON.stringify({ providers: { test: { ...providerInput(), settings: { baseURL: 'http://localhost/v1', apiKey: 'must-not-expose' } } } }));
  const response = await request('/api/provider/test/source');
  assert.equal(response.status, 400); assert.equal((await response.text()).includes('must-not-expose'), false);
});

test('generate/text answers one nested completion for a client that titles sessions', async (t) => {
  const seen = [];
  // Why a mutable transport on the surface: this route makes one non-streaming
  // call to the provider, and the assertion that matters is the request it builds
  // plus the answer it returns in the `{data:{text}}` envelope the client
  // unwraps. The stub is installed before any request so no real endpoint is hit.
  const transport = { current: async () => new Response('{}') };
  const { add, connect, json } = await setup(t, { providerFetch: (url, init) => transport.current(url, init) });
  await add(); await connect();
  transport.current = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Alpha chat' } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const answer = await json('/api/experimental/generate/text', 'POST', {
    prompt: 'Name this conversation', model: { id: 'alpha', providerID: 'test' },
  });
  // Compatibility: the client reads `value.data`, so the envelope is the contract.
  assert.deepEqual(answer, { data: { text: 'Alpha chat' } });
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /\/chat\/completions$/u);
  // Why the provider's own model id: the catalog key (`alpha`) is OpenChamber's
  // name for it, and a request sent with the catalog key asks for a model the
  // endpoint does not serve.
  assert.equal(seen[0].body.model, 'actual-alpha');
  assert.equal(seen[0].body.stream, false);
  // Security: the key reaches the provider as a bearer, and never the response.
  assert.equal(seen[0].headers.authorization, 'Bearer secret-test-key');
  assert.equal(JSON.stringify(answer).includes('secret-test-key'), false);
});

test('generate/text refuses a bad request without calling the provider', async (t) => {
  let called = 0;
  const { add, connect, request } = await setup(t, {
    providerFetch: async () => { called += 1; return new Response('{}'); },
  });
  await add(); await connect();
  const cases = [
    [{}, 400],                                             // no prompt
    [{ prompt: '' }, 400],                                 // empty prompt
    [{ prompt: '   ' }, 400],                              // whitespace only
    [{ prompt: 'x', model: { id: 'alpha' } }, 400],        // providerID missing
    [{ prompt: 'x', model: { id: 'nope', providerID: 'test' } }, 400],  // unknown model
    [{ prompt: 'x', unknown: true }, 400],                 // unsupported field
  ];
  for (const [body, status] of cases) {
    const response = await request('/api/experimental/generate/text', 'POST', body);
    assert.equal(response.status, status, `${JSON.stringify(body)} answered ${response.status}`);
    // Why the tagged body: the client shows this message, and an empty body
    // reads as a server defect rather than a request it can correct.
    const payload = await response.json();
    assert.equal(typeof payload._tag, 'string', JSON.stringify(payload));
    assert.equal(typeof payload.message, 'string');
  }
  assert.equal(called, 0, 'a refused request must not reach the provider');
});

test('generate/text reports a provider failure as a bounded answer, not a leaked body', async (t) => {
  const transport = { current: async () => new Response('{}') };
  const { add, connect, request } = await setup(t, { providerFetch: (url, init) => transport.current(url, init) });
  await add(); await connect();
  transport.current = async () => new Response(
    JSON.stringify({ error: { message: 'upstream said: secret-test-key is invalid' } }),
    { status: 500, headers: { 'content-type': 'application/json' } });
  const response = await request('/api/experimental/generate/text', 'POST', { prompt: 'title this' });
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.equal(text.includes('secret-test-key'), false);
  assert.equal(JSON.parse(text)._tag, 'GenerateUnavailableError');

  // An answer with no text at all is a refusal too, not an empty string that
  // reads as a blank title.
  transport.current = async () => new Response(JSON.stringify({ choices: [] }),
    { status: 200, headers: { 'content-type': 'application/json' } });
  const empty = await request('/api/experimental/generate/text', 'POST', { prompt: 'title this' });
  assert.equal(empty.status, 502);
  assert.equal(JSON.parse(await empty.text())._tag, 'GenerateUnavailableError');
});

test('generate/text refuses without a connected credential and never reaches the provider', async (t) => {
  let called = 0;
  const { add, request } = await setup(t, {
    providerFetch: async () => { called += 1; return new Response('{}'); },
  });
  await add();
  const response = await request('/api/experimental/generate/text', 'POST', { prompt: 'title this' });
  assert.equal(response.status, 400);
  // Why this wording: the operator has to be told where to connect the key, and
  // the same sentence the prompt route uses keeps the two from drifting.
  assert.match((await response.json()).message, /Connect an API key/u);
  assert.equal(called, 0);
});

test('OpenCode JSONC parser preserves URL and quoted commas, and config paths match the settings client', () => {
  assert.deepEqual(parseJsonc('{"url":"http://host/a,}",/* comment */"items":[1,],}'), { url: 'http://host/a,}', items: [1] });
  assert.throws(() => parseJsonc('{/* never closed'), /Malformed/);
  assert.equal(providerConfigPaths({ OPENCODE_CONFIG_DIR: 'D:\\settings' })[0], join('D:\\settings', 'opencode.json'));
  assert.deepEqual(parseJsonc('{"items":[1, /* end */],}'), { items: [1] });
});

test('published client configures an isolated provider key and switches the session model', { skip: !process.env.NNA_OPENCODE_CLIENT_MODULE }, async (t) => {
  const { OpenCode } = await import(pathToFileURL(process.env.NNA_OPENCODE_CLIENT_MODULE).href);
  const { runtime, add, calls } = await setup(t); await add();
  const client = OpenCode.make({ baseUrl: runtime.url });
  await client.integration.connect.key({ integrationID: 'test', key: 'sdk-secret' });
  const credentials = await client.credential.list();
  assert.equal(credentials[0].integrationID, 'test'); assert.equal(credentials[0].active, true);
  assert.equal(credentials[0].value.key, ''); assert.equal(credentials[0].value.metadata.nna_redacted, true);
  if (process.env.NNA_OPENCHAMBER_AUTH_MODULE) {
    const auth = await import(pathToFileURL(process.env.NNA_OPENCHAMBER_AUTH_MODULE).href);
    auth.configureOpenCodeCredentials({ list: () => client.credential.list() });
    t.after(() => auth.configureOpenCodeCredentials(null));
    assert.equal((await auth.getProviderAuth('test')).type, 'api');
    assert.equal((await auth.getProviderAuth('test')).key, '');
    assert.equal(await auth.getProviderAuth('missing'), null);
  }
  assert.equal((await client.integration.list()).data[0].connections[0].method, 'key');
  const session = await client.session.create({ model: { providerID: 'test', id: 'alpha' } });
  await client.session.switchModel({ sessionID: session.id, model: { providerID: 'test', id: 'beta' } });
  await client.session.prompt({ sessionID: session.id, text: 'SDK prompt' }); await client.session.wait({ sessionID: session.id });
  assert.equal((await client.session.get({ sessionID: session.id })).outcome, 'succeeded');
  assert.ok(calls.some((call) => call.model === 'beta' && call.key === 'sdk-secret'));
});
