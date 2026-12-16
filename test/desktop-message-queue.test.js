// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { composerAction } from '../src/desktop/client/js/composer.js';
import { newSessionData, state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

async function createPaths(t) {
  const root = await createScratch('nna-desktop-queue-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1,
    persistence: 'durable',
    workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  return { root, projectDir, paths };
}

function replyProvider(label = 'Fixture reply.') {
  return () => ({
    async *stream() {
      yield { type: 'text', text: label };
      yield { type: 'terminal' };
    },
  });
}

async function connect(t, paths, options = {}) {
  const service = await startDesktopService({
    paths,
    port: 0,
    providerFactory: options.providerFactory ?? replyProvider(),
    engineClass: TypedSessionEngine,
    ...options,
  });
  t.after(() => service.close());
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: service.auth.launchToken }),
  });
  assert.equal(exchanged.status, 200);
  const auth = await exchanged.json();
  const headers = {
    authorization: `Bearer ${auth.credential}`,
    'content-type': 'application/json',
    'x-nna-csrf': auth.csrfToken,
    origin: base,
  };
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const value = await response.json().catch(() => null);
    return { status: response.status, value };
  };
  return { service, base, headers, api };
}

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition was not met before timeout');
}

function gatedProvider() {
  let release = null;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const providerFactory = () => ({
    async *stream() {
      calls += 1;
      const call = calls;
      if (call === 1) await gate;
      yield { type: 'text', text: `Reply ${call}.` };
      yield { type: 'terminal' };
    },
  });
  return { providerFactory, release: () => release(), calls: () => calls };
}

test('queue endpoints validate bounded input, ordering, remove, clear, and capacity', async (t) => {
  const { paths } = await createPaths(t);
  const fx = await connect(t, paths);
  const unauthenticated = await fetch(`${fx.base}/api/sessions/ses_missing/queue`);
  assert.equal(unauthenticated.status, 401);
  const created = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  assert.equal(created.status, 201);
  const sessionId = created.value.session.id;
  fx.service.messageQueue.stop();
  const invalidBodies = [
    {},
    { content: '' },
    { content: '   ' },
    { content: 'x'.repeat(131073) },
    { content: 'hello', extra: true },
    { content: 'hello', attachments: [{ upload_id: 'bad id', mime_type: 'text/plain', filename: 'a.txt' }] },
    { content: 'hello', attachments: [{ upload_id: 'up_1', mime_type: 'application/pdf', filename: 'a.pdf' }] },
    { content: 'hello', attachments: [{ upload_id: 'up_1', mime_type: 'text/plain', filename: '../a.txt' }] },
    { content: 'hello', attachments: Array.from({ length: 17 }, (_, index) => ({
      upload_id: `up_${index}`, mime_type: 'text/plain', filename: `f${index}.txt`,
    })) },
  ];
  for (const body of invalidBodies) {
    const response = await fx.api('POST', `/api/sessions/${sessionId}/queue`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_queue_invalid');
  }
  const first = await fx.api('POST', `/api/sessions/${sessionId}/queue`, {
    content: 'First queued',
    attachments: [{ upload_id: 'up_1', mime_type: 'text/plain', filename: 'note.txt' }],
  });
  assert.equal(first.status, 201);
  assert.equal(first.value.item.content, 'First queued');
  assert.equal(first.value.item.attachments[0].filename, 'note.txt');
  assert.equal(first.value.item.status, 'queued');
  const second = await fx.api('POST', `/api/sessions/${sessionId}/queue`, { content: 'Second queued' });
  assert.deepEqual(second.value.queue.items.map((item) => item.content), ['First queued', 'Second queued']);
  const removed = await fx.api('DELETE', `/api/sessions/${sessionId}/queue/${first.value.item.id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.value.removed.id, first.value.item.id);
  assert.deepEqual(removed.value.queue.items.map((item) => item.content), ['Second queued']);
  const missingItem = await fx.api('DELETE', `/api/sessions/${sessionId}/queue/dq_missing`);
  assert.equal(missingItem.status, 404);
  assert.equal(missingItem.value.error.code, 'desktop_queue_item_missing');
  const cleared = await fx.api('DELETE', `/api/sessions/${sessionId}/queue`);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.value.removed.length, 1);
  assert.equal(cleared.value.queue.items.length, 0);
  for (let index = 0; index < 20; index += 1) {
    const filled = await fx.api('POST', `/api/sessions/${sessionId}/queue`, { content: `Queued ${index}` });
    assert.equal(filled.status, 201);
  }
  const full = await fx.api('POST', `/api/sessions/${sessionId}/queue`, { content: 'Too many' });
  assert.equal(full.status, 429);
  assert.equal(full.value.error.code, 'desktop_queue_capacity');
  const unknownSession = await fx.api('GET', '/api/sessions/ses_missing/queue');
  assert.equal(unknownSession.status, 404);
  assert.equal(unknownSession.value.error.code, 'desktop_session_missing');
  const wrongMethod = await fx.api('PUT', `/api/sessions/${sessionId}/queue`, {});
  assert.equal(wrongMethod.status, 405);
  const listed = await fx.api('GET', `/api/sessions/${sessionId}/queue`);
  assert.equal(listed.value.queue.items.length, 20);
});

test('queued follow-ups wait for the active turn and dispatch once in order', async (t) => {
  const { paths } = await createPaths(t);
  const gate = gatedProvider();
  const fx = await connect(t, paths, { providerFactory: gate.providerFactory });
  const created = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const sessionId = created.value.session.id;
  const started = await fx.api('POST', `/api/sessions/${sessionId}/prompt`, { content: 'Prompt one' });
  assert.equal(started.value.accepted, true);
  await waitFor(() => gate.calls() === 1);
  const queuedOne = await fx.api('POST', `/api/sessions/${sessionId}/queue`, { content: 'Queued one' });
  const queuedTwo = await fx.api('POST', `/api/sessions/${sessionId}/queue`, { content: 'Queued two' });
  assert.equal(queuedOne.status, 201);
  assert.equal(queuedTwo.status, 201);
  assert.equal(queuedTwo.value.queue.items.length, 2);
  gate.release();
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    return messages.value.turns.length === 3 && messages.value.session.status === 'idle' ? messages : null;
  });
  assert.deepEqual(finished.value.turns.map((turn) => turn.prompt.content), ['Prompt one', 'Queued one', 'Queued two']);
  assert.deepEqual(finished.value.turns.map((turn) => turn.finalAnswer.content), ['Reply 1.', 'Reply 2.', 'Reply 3.']);
  assert.equal(finished.value.queue.items.length, 0);
  assert.equal(gate.calls(), 3);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const after = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(after.value.turns.length, 3);
});

test('removing a queued follow-up before the turn settles prevents dispatch', async (t) => {
  const { paths } = await createPaths(t);
  const gate = gatedProvider();
  const fx = await connect(t, paths, { providerFactory: gate.providerFactory });
  const created = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const sessionId = created.value.session.id;
  await fx.api('POST', `/api/sessions/${sessionId}/prompt`, { content: 'Prompt one' });
  await waitFor(() => gate.calls() === 1);
  const keep = await fx.api('POST', `/api/sessions/${sessionId}/queue`, { content: 'Keep me' });
  const drop = await fx.api('POST', `/api/sessions/${sessionId}/queue`, { content: 'Drop me' });
  const removed = await fx.api('DELETE', `/api/sessions/${sessionId}/queue/${drop.value.item.id}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.value.queue.items.map((item) => item.id), [keep.value.item.id]);
  gate.release();
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    return messages.value.turns.length === 2 && messages.value.session.status === 'idle' ? messages : null;
  });
  assert.deepEqual(finished.value.turns.map((turn) => turn.prompt.content), ['Prompt one', 'Keep me']);
  assert.equal(gate.calls(), 2);
});

test('queued follow-ups survive service restart and dispatch once from the stored file', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const created = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const sessionId = created.value.session.id;
  first.service.messageQueue.stop();
  const queued = await first.api('POST', `/api/sessions/${sessionId}/queue`, { content: 'After restart' });
  assert.equal(queued.status, 201);
  const stored = JSON.parse(await readFile(paths.desktopMessageQueue, 'utf8'));
  assert.equal(stored.version, 1);
  assert.equal(stored.sessions[0].sessionId, sessionId);
  assert.equal(stored.sessions[0].items[0].content, 'After restart');
  await first.service.close();
  const second = await connect(t, paths, { providerFactory: replyProvider('Restarted reply.') });
  const finished = await waitFor(async () => {
    const messages = await second.api('GET', `/api/sessions/${sessionId}/messages`);
    return messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.equal(finished.value.turns[0].prompt.content, 'After restart');
  assert.equal(finished.value.turns[0].finalAnswer.content, 'Restarted reply.');
  assert.equal(finished.value.queue.items.length, 0);
  const after = await waitFor(async () => {
    const queue = await second.api('GET', `/api/sessions/${sessionId}/queue`);
    return queue.value.queue.items.length === 0 ? queue : null;
  });
  assert.deepEqual(after.value.queue.items, []);
  const persisted = JSON.parse(await readFile(paths.desktopMessageQueue, 'utf8'));
  assert.equal(persisted.sessions.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const messages = await second.api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(messages.value.turns.length, 1);
});

test('failed queue dispatch records a bounded error and stops after five attempts', async (t) => {
  const { paths } = await createPaths(t);
  const fx = await connect(t, paths, { queueRetryMs: 15 });
  const created = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const sessionId = created.value.session.id;
  await writeFile(join(paths.config, 'manifest.json'), '{ broken json');
  const queued = await fx.api('POST', `/api/sessions/${sessionId}/queue`, { content: 'Will fail' });
  assert.equal(queued.status, 201);
  const failed = await waitFor(async () => {
    const queue = await fx.api('GET', `/api/sessions/${sessionId}/queue`);
    const item = queue.value.queue.items[0];
    return item?.status === 'failed' ? item : null;
  });
  assert.equal(failed.attempts, 5);
  assert.match(failed.lastError, /desktop_configuration_invalid/u);
  assert.match(failed.lastError, /provider configuration could not be read/u);
  const removed = await fx.api('DELETE', `/api/sessions/${sessionId}/queue/${failed.id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.value.queue.items.length, 0);
});

test('composer action mapping keeps steer, queue, and send distinct', () => {
  assert.equal(composerAction(false, 'queue'), 'send');
  assert.equal(composerAction(false, 'steer'), 'send');
  assert.equal(composerAction(true, 'queue'), 'queue');
  assert.equal(composerAction(true, 'steer'), 'steer');
  assert.equal(composerAction(true, undefined), 'steer');
  assert.deepEqual(newSessionData().queue, []);
  assert.equal(state.composer.modes instanceof Map, true);
});
