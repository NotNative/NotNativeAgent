// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import http from 'node:http';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

async function startFixture(t, options = {}) {
  const root = await createScratch('nna-desktop-service-');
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
  const provider = options.provider ?? (() => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  }));
  const service = await startDesktopService({
    paths, port: 0, providerFactory: options.providerFactory ?? (() => provider()),
    engineClass: TypedSessionEngine, ...options.serviceOptions,
  });
  t.after(() => service.close());
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: service.auth.launchToken }),
  });
  assert.equal(exchanged.status, 200);
  const auth = await exchanged.json();
  const cookie = exchanged.headers.get('set-cookie')?.split(';')[0] ?? '';
  const headers = {
    authorization: `Bearer ${auth.credential}`,
    'content-type': 'application/json',
    'x-nna-csrf': auth.csrfToken,
    origin: base,
  };
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const value = await response.json().catch(() => null);
    return { status: response.status, value };
  };
  return { root, paths, projectDir, service, base, auth, cookie, headers, api };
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

test('desktop service authenticates loopback requests and enforces Host, Origin, CSRF, and JSON content type', async (t) => {
  const fx = await startFixture(t);
  assert.equal((await fx.api('GET', '/api/info')).value.name, 'NNA Desktop');
  const unauthenticated = await fetch(`${fx.base}/api/info`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await fx.api('GET', '/api/auth/session')).value.principal.id, 'local-operator');
  const cookieInfo = await fetch(`${fx.base}/api/info`, { headers: { cookie: fx.cookie } });
  assert.equal(cookieInfo.status, 200);
  const noCsrf = await fetch(`${fx.base}/api/preferences`, {
    method: 'PATCH', headers: { cookie: fx.cookie, origin: fx.base, 'content-type': 'application/json' },
    body: JSON.stringify({ theme: 'dark' }),
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json()).error.code, 'desktop_csrf_invalid');
  const wrongOrigin = await fetch(`${fx.base}/api/preferences`, {
    method: 'PATCH',
    headers: { ...fx.headers, origin: 'http://127.0.0.1:1' },
    body: JSON.stringify({ theme: 'dark' }),
  });
  assert.equal(wrongOrigin.status, 403);
  assert.equal((await wrongOrigin.json()).error.code, 'desktop_origin_invalid');
  const wrongContent = await fetch(`${fx.base}/api/preferences`, {
    method: 'PATCH', headers: { ...fx.headers, 'content-type': 'text/plain' },
    body: JSON.stringify({ theme: 'dark' }),
  });
  assert.equal(wrongContent.status, 415);
  const wrongHost = await hostRequest(fx.base, '/api/info', { authorization: `Bearer ${fx.auth.credential}`, host: 'evil.example' });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.value.error.code, 'desktop_host_invalid');
  const invalidToken = await fetch(`${fx.base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: fx.base },
    body: JSON.stringify({ token: 'wrong-token-wrong-token-wrong-token' }),
  });
  assert.equal(invalidToken.status, 401);
  const updated = await fx.api('PATCH', '/api/preferences', { theme: 'dark', density: 'compact' });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.preferences.theme, 'dark');
  assert.equal((await fx.api('GET', '/api/preferences')).value.preferences.density, 'compact');
});

test('desktop service serves static UI assets with security headers and blocks traversal', async (t) => {
  const fx = await startFixture(t);
  const index = await fetch(`${fx.base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy'), /default-src 'self'/u);
  assert.match(await index.text(), /NNA Desktop/u);
  const script = await fetch(`${fx.base}/js/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /javascript/u);
  const traversal = await fetch(`${fx.base}/..%2fserver.js`);
  assert.equal(traversal.status, 400);
});

test('desktop service enforces one service per data root and releases the lock on close', async (t) => {
  const fx = await startFixture(t);
  const second = startDesktopService({ paths: fx.paths, port: 0 });
  await assert.rejects(second, { code: 'desktop_service_running' });
  await fx.service.close();
  const replacement = await startDesktopService({ paths: fx.paths, port: 0, providerFactory: () => ({
    async *stream() { yield { type: 'text', text: 'replacement' }; yield { type: 'terminal' }; },
  }) });
  t.after(() => replacement.close());
  assert.equal(replacement.address.port > 0, true);
});

test('desktop SSE replays from a cursor and requests resync when a cursor is out of range', async (t) => {
  const fx = await startFixture(t);
  await fx.api('POST', '/api/projects', { directory: fx.projectDir, name: 'Demo' });
  const controller = new AbortController();
  const response = await fetch(`${fx.base}/api/events?cursor=0`, {
    headers: { authorization: `Bearer ${fx.auth.credential}` }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/u);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('event: projects.changed')) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  controller.abort();
  assert.match(text, /event: projects\.changed/u);
  assert.match(text, /"sequence":\d+/u);
  const resyncController = new AbortController();
  const resync = await fetch(`${fx.base}/api/events?cursor=999999`, {
    headers: { authorization: `Bearer ${fx.auth.credential}` }, signal: resyncController.signal,
  });
  const resyncReader = resync.body.getReader();
  let resyncText = '';
  while (!resyncText.includes('event: resync')) {
    const { value, done } = await resyncReader.read();
    if (done) break;
    resyncText += decoder.decode(value, { stream: true });
  }
  resyncController.abort();
  assert.match(resyncText, /"reason":"cursor_out_of_range"/u);
});

test('desktop projects and sessions support drafts, goals, prompts, model, posture, and work filing', async (t) => {
  const fx = await startFixture(t);
  const project = await fx.api('POST', '/api/projects', { directory: fx.projectDir, name: 'Demo' });
  assert.equal(project.status, 201);
  assert.equal(project.value.project.trusted, true);
  assert.equal((await fx.api('POST', '/api/projects', { directory: fx.projectDir })).value.error.code, 'desktop_project_exists');
  assert.equal((await fx.api('PATCH', `/api/projects/${project.value.project.id}`, { name: 'Renamed' })).value.project.name, 'Renamed');
  const created = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id },
    goal: 'Finish the desktop slice',
    reviewPosture: 'auto-review',
  });
  assert.equal(created.status, 201);
  const session = created.value.session;
  assert.equal(session.draft, true);
  assert.equal(session.model.model, 'fixture-model');
  assert.equal(session.directory, fx.projectDir);
  const moved = await fx.api('PATCH', `/api/sessions/${session.id}`, { destination: { kind: 'chats' } });
  assert.equal(moved.value.session.destination.kind, 'chats');
  assert.notEqual(moved.value.session.directory, fx.projectDir);
  assert.equal((await fx.api('PUT', `/api/sessions/${session.id}/model`, { providerId: 'fixture', model: 'fixture-model' })).status, 200);
  assert.equal((await fx.api('PUT', `/api/sessions/${session.id}/posture`, { posture: 'prompt' })).value.session.reviewPosture, 'prompt');
  assert.equal((await fx.api('PUT', `/api/sessions/${session.id}/posture`, { posture: 'auto-review' })).status, 200);
  const work = await fx.api('GET', `/api/sessions/${session.id}/work`);
  assert.equal(work.value.work.goal.objective, 'Finish the desktop slice');
  const task = await fx.api('POST', `/api/sessions/${session.id}/work/tasks`, { title: 'Build transcript' });
  const taskId = task.value.work.tasks[0].id;
  const updatedTask = await fx.api('PATCH', `/api/sessions/${session.id}/work/tasks/${taskId}`, { status: 'in_progress', detail: 'working' });
  assert.equal(updatedTask.value.work.tasks[0].status, 'in_progress');
  const prompt = await fx.api('POST', `/api/sessions/${session.id}/prompt`, { content: 'Say hello' });
  assert.equal(prompt.status, 202);
  assert.equal(prompt.value.accepted, true);
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${session.id}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.equal(finished.value.turns[0].prompt.content, 'Say hello');
  assert.equal(finished.value.turns[0].finalAnswer.content, 'Fixture reply.');
  assert.equal(finished.value.turns[0].calls.length, 0);
  assert.equal(finished.value.session.title, 'Say hello');
  assert.equal(finished.value.session.draft, false);
  assert.equal((await fx.api('PATCH', `/api/sessions/${session.id}`, { destination: { kind: 'chats' } })).value.error.code, 'desktop_destination_locked');
  const active = await fx.api('POST', `/api/sessions/${session.id}/active`);
  assert.ok(active.value.session.activeAt > 0);
  const done = await fx.api('POST', `/api/sessions/${session.id}/done`);
  assert.equal(done.value.session.workState, 'done');
  assert.equal((await fx.api('POST', `/api/sessions/${session.id}/reopen`)).value.session.workState, 'open');
  const projectDraft = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id },
  });
  await fx.api('POST', `/api/sessions/${projectDraft.value.session.id}/done`);
  const tracked = await fx.api('POST', `/api/sessions/${projectDraft.value.session.id}/track`);
  assert.equal(tracked.value.session.workState, 'open');
  assert.ok(tracked.value.session.activeAt > 0);
  const archived = await fx.api('POST', `/api/sessions/${session.id}/archive`, { archived: true });
  assert.ok(archived.value.session.archivedAt > 0);
  const unarchived = await fx.api('POST', `/api/sessions/${session.id}/unarchive`);
  assert.equal(unarchived.value.session.archivedAt, null);
  const context = await fx.api('GET', `/api/sessions/${session.id}/context`);
  assert.equal(context.status, 200);
  assert.equal(context.value.work.goal.objective, 'Finish the desktop slice');
  const trajectory = await fx.api('GET', `/api/sessions/${session.id}/trajectory`);
  assert.equal(trajectory.status, 200);
  assert.ok(Array.isArray(trajectory.value.records));
  assert.equal(trajectory.value.outcome.outcome, 'completed');
});

test('desktop sessions fork, revert, unrevert, compact, and recover from trash', async (t) => {
  const fx = await startFixture(t);
  const created = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const session = created.value.session;
  for (const content of ['First question', 'Second question']) {
    await fx.api('POST', `/api/sessions/${session.id}/prompt`, { content });
    await waitFor(async () => {
      const messages = await fx.api('GET', `/api/sessions/${session.id}/messages`);
      return messages.value.session.status === 'idle' && messages.value.turns.at(-1)?.finalAnswer?.content === 'Fixture reply.' ? messages : null;
    });
  }
  const forked = await fx.api('POST', `/api/sessions/${session.id}/fork`, {});
  assert.equal(forked.status, 201);
  assert.equal(forked.value.session.parentSessionId, session.id);
  assert.match(forked.value.session.title, /fork/u);
  const childMessages = await fx.api('GET', `/api/sessions/${forked.value.session.id}/messages`);
  assert.ok(childMessages.value.turns.length >= 1);
  const reverted = await fx.api('POST', `/api/sessions/${session.id}/revert`, {});
  assert.equal(reverted.status, 200);
  assert.ok(reverted.value.reverted_turn_ids.length >= 1);
  const afterRevert = await fx.api('GET', `/api/sessions/${session.id}/messages`);
  assert.equal(afterRevert.value.turns.length, 1);
  const restored = await fx.api('POST', `/api/sessions/${session.id}/unrevert`);
  assert.equal(restored.status, 200);
  const afterUnrevert = await fx.api('GET', `/api/sessions/${session.id}/messages`);
  assert.equal(afterUnrevert.value.turns.length, 2);
  const compacted = await fx.api('POST', `/api/sessions/${session.id}/compact`);
  assert.equal(compacted.status, 200);
  const deleted = await fx.api('DELETE', `/api/sessions/${session.id}`);
  assert.equal(deleted.status, 200);
  assert.equal((await fx.api('GET', `/api/sessions/${session.id}`)).status, 404);
  const trash = await fx.api('GET', '/api/trash');
  assert.equal(trash.value.trash.length, 1);
  const restoredTrash = await fx.api('POST', `/api/trash/${session.id}/restore`);
  assert.equal(restoredTrash.status, 200);
  const recovered = await fx.api('GET', `/api/sessions/${session.id}/messages`);
  assert.equal(recovered.value.turns.length, 2);
});

test('desktop prompt waits for a prompt-posture permission decision and answers questions indefinitely', async (t) => {
  const fx = await startFixture(t, {
    providerFactory: () => {
      const provider = {
        async *stream(request) {
          const lastUserIndex = request.messages.findLastIndex((message) => message.role === 'user');
          const lastUser = request.messages[lastUserIndex]?.content ?? '';
          const hasTool = request.messages.slice(lastUserIndex + 1).some((message) => message.role === 'tool');
          if (lastUser.includes('QUESTION')) {
            if (!hasTool) {
              yield { type: 'tool_fragment', fragments: [{ index: 0, id: `call_question_${request.messages.length}`, function: { name: 'question', arguments: JSON.stringify({ questions: [{ question: 'Which channel?', options: [{ label: 'stable' }, { label: 'beta' }] }] }) } }] };
              yield { type: 'terminal', finishReason: 'tool_calls' };
              return;
            }
            yield { type: 'text', text: 'Question answered.' };
            yield { type: 'terminal' };
            return;
          }
          if (!hasTool) {
            yield { type: 'tool_fragment', fragments: [{ index: 0, id: 'call_write', function: { name: 'fs_list', arguments: JSON.stringify({ path: '.' }) } }] };
            yield { type: 'terminal', finishReason: 'tool_calls' };
            return;
          }
          yield { type: 'text', text: 'Listing approved.' };
          yield { type: 'terminal' };
        },
      };
      return provider;
    },
  });
  const project = await fx.api('POST', '/api/projects', { directory: fx.projectDir });
  const created = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id }, reviewPosture: 'prompt',
  });
  const id = created.value.session.id;
  await fx.api('POST', `/api/sessions/${id}/prompt`, { content: 'Please write a file' });
  const waiting = await waitFor(async () => {
    const response = await fx.api('GET', `/api/sessions/${id}/waiting`);
    return response.value.waiting[0]?.kind === 'permission' ? response.value.waiting : null;
  });
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].tool, 'fs_list');
  assert.equal(waiting[0].expiresAt, null);
  assert.equal(waiting[0].reasonCode, 'prompt_posture_operator_decision');
  assert.equal((await fx.api('GET', `/api/sessions/${id}`)).value.session.status, 'waiting');
  const decided = await fx.api('POST', `/api/sessions/${id}/waiting/${waiting[0].id}/decision`, {
    choice: 'allow_once', tool_request_id: waiting[0].toolRequestId,
  });
  assert.equal(decided.status, 200);
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${id}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.equal(finished.value.turns[0].finalAnswer.content, 'Listing approved.');
  const writeCall = finished.value.turns[0].calls.find((call) => call.tool === 'fs_list');
  assert.equal(writeCall.status, 'succeeded');
  await fx.api('PUT', `/api/sessions/${id}/posture`, { posture: 'auto-review' });
  await fx.api('POST', `/api/sessions/${id}/prompt`, { content: 'QUESTION pick a channel' });
  const asked = await waitFor(async () => {
    const response = await fx.api('GET', `/api/sessions/${id}/waiting`);
    return response.value.waiting[0]?.kind === 'question' ? response.value.waiting : null;
  });
  assert.equal(asked[0].questions[0].question, 'Which channel?');
  const answered = await fx.api('POST', `/api/sessions/${id}/waiting/${asked[0].id}/question`, { answers: [['stable']] });
  assert.equal(answered.status, 200);
  const secondFinished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${id}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns.at(-1)?.finalAnswer ? messages : null;
  });
  assert.equal(secondFinished.value.turns.at(-1).finalAnswer.content, 'Question answered.');
  const cancelPrompt = await fx.api('POST', `/api/sessions/${id}/prompt`, { content: 'QUESTION then cancel' });
  assert.equal(cancelPrompt.status, 202);
  const cancelWaiting = await waitFor(async () => {
    const response = await fx.api('GET', `/api/sessions/${id}/waiting`);
    return response.value.waiting[0]?.kind === 'question' ? response.value.waiting : null;
  });
  assert.equal(cancelWaiting[0].expiresAt, null);
  const interrupted = await fx.api('POST', `/api/sessions/${id}/interrupt`);
  assert.equal(interrupted.status, 200);
  const cancelled = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${id}/messages`);
    return messages.value.session.status === 'idle' && messages.value.session.waiting.length === 0
      && messages.value.turns.at(-1)?.outcome?.outcome === 'cancelled' ? messages : null;
  });
  assert.equal(cancelled.value.turns.at(-1).outcome.outcome, 'cancelled');
});

function hostRequest(base, path, headers) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: url.hostname, port: url.port, path, method: 'GET', headers }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, value: JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end();
  });
}
