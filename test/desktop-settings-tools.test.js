// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { TypedSessionEngine, isOperatorUserMessage } from './typed-provider-fixture.js';
import { SecretBroker } from '../src/secret-broker.js';

async function startProviderlessFixture(t, options = {}) {
  const root = await createScratch('nna-desktop-providers-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  const fetchCalls = [];
  const providerFetch = async (url) => {
    fetchCalls.push(String(url));
    return new Response(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const requests = [];
  const providerFactory = options.providerFactory ?? (() => ({
    async *stream(request) {
      requests.push(request);
      yield { type: 'text', text: 'Provider reply.' };
      yield { type: 'terminal' };
    },
  }));
  const service = await startDesktopService({
    paths, port: 0, providerFetch, providerFactory, engineClass: TypedSessionEngine,
    environment: { ...process.env, LOCAL_MODEL_KEY: 'fixture-secret' },
  });
  t.after(() => service.close());
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: service.auth.launchToken }),
  }).then((response) => response.json());
  const headers = {
    authorization: `Bearer ${exchanged.credential}`, 'content-type': 'application/json',
    'x-nna-csrf': exchanged.csrfToken, origin: base,
  };
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: response.status, value: await response.json().catch(() => null) };
  };
  return { root, paths, projectDir, service, base, fetchCalls, requests, api };
}

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met before timeout');
}

test('provider settings onboard a provider, discover models, test it, and edit shared settings', async (t) => {
  const fx = await startProviderlessFixture(t);
  const initial = await fx.api('GET', '/api/providers');
  assert.equal(initial.value.providerless, true);
  assert.deepEqual(initial.value.profiles, []);
  const created = await fx.api('POST', '/api/providers', {
    profile_id: 'local', display_name: 'Local', endpoint: 'http://127.0.0.1:9/v1', model: 'model-a',
    credential_env: 'LOCAL_MODEL_KEY', context_limit_bytes: 262144,
  });
  assert.equal(created.status, 201);
  assert.equal(created.value.profile.profile_id, 'local');
  assert.deepEqual((await fx.api('GET', '/api/providers')).value.primary, { providerId: 'local', model: 'model-a' });
  const discovered = await fx.api('POST', '/api/providers/local/discover');
  assert.equal(discovered.status, 200);
  assert.deepEqual(discovered.value.models, ['model-a', 'model-b']);
  assert.equal(fx.fetchCalls[0], 'http://127.0.0.1:9/v1/models');
  const tested = await fx.api('POST', '/api/providers/local/test');
  assert.equal(tested.value.status, 'ready');
  const updated = await fx.api('PATCH', '/api/providers/local', { display_name: 'Local Renamed', model: 'model-b' });
  assert.equal(updated.value.profile.display_name, 'Local Renamed');
  assert.equal(updated.value.profile.model, 'model-b');
  const settings = await fx.api('PATCH', '/api/settings', { attachments_enabled: false, memory_enabled: false });
  assert.equal(settings.status, 200);
  assert.equal(settings.value.settings.attachments.enabled, false);
  assert.equal(settings.value.settings.memory.enabled, false);
  const second = await fx.api('POST', '/api/providers', {
    profile_id: 'secondary', endpoint: 'http://127.0.0.1:10/v1', model: 'model-a',
  });
  assert.equal(second.status, 201);
  assert.equal((await fx.api('PUT', '/api/providers/primary', { providerId: 'secondary', model: 'model-a' })).status, 200);
  assert.deepEqual((await fx.api('GET', '/api/providers')).value.primary, { providerId: 'secondary', model: 'model-a' });
  assert.equal((await fx.api('DELETE', '/api/providers/local')).status, 200);
  assert.equal((await fx.api('GET', '/api/providers')).value.profiles.length, 1);
});

test('each session keeps its own provider route selection across primary route changes', async (t) => {
  const fx = await startProviderlessFixture(t);
  await fx.api('POST', '/api/providers', { profile_id: 'alpha', endpoint: 'http://127.0.0.1:9/v1', model: 'model-a' });
  await fx.api('POST', '/api/providers', { profile_id: 'beta', endpoint: 'http://127.0.0.1:10/v1', model: 'model-b' });
  const first = (await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } })).value.session;
  assert.deepEqual(first.model, { providerId: 'alpha', model: 'model-a' });
  await fx.api('PUT', '/api/providers/primary', { providerId: 'beta', model: 'model-b' });
  const second = (await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } })).value.session;
  assert.deepEqual(second.model, { providerId: 'beta', model: 'model-b' });
  assert.deepEqual((await fx.api('GET', '/api/sessions/' + first.id + '/context')).value.route.model, 'model-a');
  const changed = await fx.api('PUT', `/api/sessions/${first.id}/model`, { providerId: 'beta', model: 'model-b' });
  assert.equal(changed.status, 200);
  const context = await fx.api('GET', `/api/sessions/${first.id}/context`);
  assert.equal(context.value.route.providerId, 'beta');
  assert.equal(context.value.route.model, 'model-b');
});

test('text attachments upload through the session and reach the engine turn', async (t) => {
  const fx = await startProviderlessFixture(t);
  await fx.api('POST', '/api/providers', { profile_id: 'local', endpoint: 'http://127.0.0.1:9/v1', model: 'model-a' });
  const session = (await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } })).value.session;
  const encoded = Buffer.from('Attachment contents for review', 'utf8').toString('base64');
  const upload = await fx.api('POST', `/api/sessions/${session.id}/attachments`, {
    upload_id: 'up_test_attachment', filename: 'note.txt', mime_type: 'text/plain',
    data_url: `data:text/plain;base64,${encoded}`,
  });
  assert.equal(upload.status, 201);
  assert.equal(upload.value.filename, 'note.txt');
  const invalid = await fx.api('POST', `/api/sessions/${session.id}/attachments`, {
    upload_id: 'up_bad', filename: 'note.bin', mime_type: 'application/zip', data_url: 'data:application/zip;base64,AAAA',
  });
  assert.equal(invalid.status, 400);
  const prompt = await fx.api('POST', `/api/sessions/${session.id}/prompt`, {
    content: 'Review the note', attachments: [{ upload_id: 'up_test_attachment', mime_type: 'text/plain', filename: 'note.txt' }],
  });
  assert.equal(prompt.status, 202);
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${session.id}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.equal(finished.value.turns[0].prompt.attachments[0].filename, 'note.txt');
  assert.equal(fx.requests.length > 0, true);
});

test('successful file tools expose changed-file metadata and recorded diffs', async (t) => {
  const fx = await startProviderlessFixture(t, {
    providerFactory: () => ({
      async *stream(request) {
        if (!request.tools || request.tools.length === 0) {
          const reviewInput = JSON.parse(request.messages.find((message) => message.role === 'user').content);
          const anchors = (reviewInput.authenticatedIntent ?? []).map((item) => item.sequence).filter((value) => Number.isSafeInteger(value)).slice(0, 1);
          yield { type: 'text', text: JSON.stringify({ outcome: 'approve', confidence: 0.95, reason_code: 'fixture_semantic_approval', authority_anchors: anchors }) };
          yield { type: 'terminal' };
          return;
        }
        const lastUserIndex = request.messages.findLastIndex(isOperatorUserMessage);
        const hasTool = request.messages.slice(lastUserIndex + 1).some((message) => message.role === 'tool');
        if (!hasTool) {
          yield {
            type: 'tool_fragment',
            fragments: [{ index: 0, id: 'call_write', function: { name: 'fs_write_text', arguments: JSON.stringify({ path: 'notes.txt', content: 'hello\nworld\n' }) } }],
          };
          yield { type: 'terminal', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'text', text: 'Created notes.txt.' };
        yield { type: 'terminal' };
      },
    }),
  });
  const project = await fx.api('POST', '/api/projects', { directory: fx.projectDir, name: 'Tools' });
  await fx.api('POST', '/api/providers', { profile_id: 'local', endpoint: 'http://127.0.0.1:9/v1', model: 'model-a' });
  const session = (await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id },
  })).value.session;
  await fx.api('POST', `/api/sessions/${session.id}/prompt`, { content: 'Create notes.txt with hello and world' });
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${session.id}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  const turn = finished.value.turns[0];
  assert.equal(turn.calls.length, 1);
  assert.equal(turn.calls[0].phase, 'edit');
  assert.equal(turn.calls[0].status, 'succeeded');
  assert.equal(turn.calls[0].changedFiles[0].path, 'notes.txt');
  assert.equal(turn.calls[0].changedFiles[0].additions, 2);
  assert.equal(turn.changedFiles[0].additions, 2);
  assert.equal(await readFile(join(fx.projectDir, 'notes.txt'), 'utf8'), 'hello\nworld\n');
  const recorded = await fx.api('GET', `/api/sessions/${session.id}/recorded/diff?path=notes.txt`);
  assert.match(recorded.value.diff, /\+hello/u);
  const changes = await fx.api('GET', `/api/sessions/${session.id}/changes`);
  assert.equal(changes.value.recorded.some((entry) => entry.path === 'notes.txt'), true);
});

test('secret-broker-backed provider credentials resolve for discovery and turns', async (t) => {
  const fx = await startProviderlessFixture(t);
  const broker = new SecretBroker({
    vaultPath: fx.paths.secretVault, keyPath: fx.paths.secretKey, auditPath: fx.paths.secretAudit,
  });
  const secret = await broker.create({ label: 'Desktop provider key', kind: 'api_key', fields: { api_key: 'vault-secret-value' } });
  const created = await fx.api('POST', '/api/providers', {
    profile_id: 'vault-local', endpoint: 'http://127.0.0.1:9/v1', model: 'model-a',
    credential: { source: 'secret', secret_id: secret.id, field: 'api_key' },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.value.profile.credential, { source: 'secret', secret_id: secret.id, field: 'api_key' });
  assert.equal((await fx.api('POST', '/api/providers/vault-local/discover')).status, 200);
  const session = (await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } })).value.session;
  const prompt = await fx.api('POST', `/api/sessions/${session.id}/prompt`, { content: 'Hello with a vault key' });
  assert.equal(prompt.status, 202);
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${session.id}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.equal(finished.value.turns[0].finalAnswer.content, 'Provider reply.');
  assert.equal(finished.value.turns[0].outcome.outcome, 'completed');
});
