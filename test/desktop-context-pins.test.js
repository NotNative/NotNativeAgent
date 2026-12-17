// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopSessionStore } from '../src/desktop/service/sessions.js';
import { buildContext } from '../src/context.js';
import { normalizePinnedContext } from '../src/pinned-context.js';
import { contextPinLabel, messagePinFor } from '../src/desktop/client/js/context-pins.js';
import { installContextPinActions } from '../src/desktop/client/js/actions-context-pins.js';
import { state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

function captureProvider(requests) {
  return () => ({
    async *stream(request) {
      requests.push(request.messages.map((message) => structuredClone(message)));
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t, prefix = 'nna-desktop-context-pins-') {
  const root = await createScratch(prefix);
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

async function connect(t, paths, providerFactory = replyProvider()) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory, engineClass: TypedSessionEngine,
  });
  t.after(() => service.close().catch(() => undefined));
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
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
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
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
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met before timeout');
}

async function sendAndWait(api, sessionId, content) {
  const prompt = await api('POST', `/api/sessions/${sessionId}/prompt`, { content });
  assert.equal(prompt.status, 202);
  return waitFor(async () => {
    const messages = await api('GET', `/api/sessions/${sessionId}/messages`);
    const last = messages.value.turns.at(-1);
    if (messages.value.session.status === 'idle' && last?.finalAnswer?.content === 'Fixture reply.') return messages.value;
    return null;
  });
}

test('pinned context normalizes bounds and survives compaction projection', () => {
  const config = { workspaceRoot: process.cwd(), limits: { maxContextBytes: 1_048_576 } };
  const pins = normalizePinnedContext([
    { id: 'pin_note', kind: 'note', role: null, content: ' Remember cobalt-42. ', createdAt: 10 },
    { id: 'pin_message', kind: 'message', role: 'user', content: 'Original question', createdAt: 11 },
  ]);
  assert.equal(pins[0].content, 'Remember cobalt-42.');
  assert.equal(Object.isFrozen(pins), true);
  const compaction = { type: 'compaction', summary: 'Earlier summary.', retainedRecords: [] };
  const context = buildContext(
    config,
    [{ type: 'message', role: 'user', content: 'Old question', trust: 'operator' }, compaction],
    'Continue.',
    { pinnedContext: pins },
    Number.MAX_SAFE_INTEGER,
  );
  const injected = context.filter((item) => item.provenance?.startsWith('pinned_context:'));
  assert.equal(injected.length, 2);
  assert.match(injected[0].content, /Remember cobalt-42\./u);
  assert.match(injected[1].content, /user message/u);
  assert.match(injected[1].content, /Original question/u);
  assert.equal(injected[0].trust, 'pinned_context');
  assert.equal(context.some((item) => item.content === 'Old question'), false);
  assert.equal(context.some((item) => item.content === 'Earlier summary.'), true);
  const cleared = buildContext(config, [compaction], 'Continue.', { pinnedContext: [] }, Number.MAX_SAFE_INTEGER);
  assert.equal(cleared.some((item) => item.provenance?.startsWith('pinned_context:')), false);
  assert.throws(() => normalizePinnedContext([
    { id: 'pin_1', kind: 'note', content: 'One' },
    { id: 'pin_1', kind: 'note', content: 'Two' },
  ]), { code: 'context_pin_invalid' });
  assert.throws(() => normalizePinnedContext([
    { id: 'pin_1', kind: 'message', role: 'system', content: 'Bad' },
  ]), { code: 'context_pin_invalid' });
  assert.throws(() => normalizePinnedContext([
    { id: 'pin_1', kind: 'note', content: 'x'.repeat(4001) },
  ]), { code: 'context_pin_invalid' });
  assert.throws(() => normalizePinnedContext(
    Array.from({ length: 17 }, (_, index) => ({ id: `pin_${index}`, kind: 'note', content: 'x' })),
  ), { code: 'context_pin_invalid' });
  assert.throws(() => normalizePinnedContext(
    Array.from({ length: 5 }, (_, index) => ({ id: `pin_${index}`, kind: 'note', content: 'x'.repeat(3300) })),
  ), { code: 'context_pin_invalid' });
  assert.throws(() => normalizePinnedContext([
    { id: 'pin_1', kind: 'note', content: 'bad\u0000text' },
  ]), { code: 'context_pin_invalid' });
});

test('context pin endpoints require auth, validate bounds, persist across restart, and publish events', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const created = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Pinned context' });
  const sessionId = created.value.session.id;
  const unauthenticated = await fetch(`${first.base}/api/sessions/${sessionId}/context-pins`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await first.api('PATCH', `/api/sessions/${sessionId}/context-pins`, {})).status, 405);
  assert.equal((await first.api('GET', '/api/sessions/ses_missing/context-pins')).status, 404);
  const missingSession = await first.api('POST', '/api/sessions/ses_missing/context-pins', { kind: 'note', content: 'Note' });
  assert.equal(missingSession.status, 404);
  assert.equal(missingSession.value.error.code, 'desktop_session_missing');
  const invalidBodies = [
    {}, { kind: 'bad' }, { kind: 'note' }, { kind: 'note', content: '' }, { kind: 'note', content: '   ' },
    { kind: 'note', content: 'x'.repeat(4001) }, { kind: 'note', content: 'bad\u0000' },
    { kind: 'note', content: 'Ok', extra: true }, { kind: 'message', itemIndex: -1 },
    { kind: 'message', itemIndex: 0 }, { kind: 'message', itemIndex: '0' },
  ];
  for (const body of invalidBodies) {
    const response = await first.api('POST', `/api/sessions/${sessionId}/context-pins`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_context_pin_invalid');
  }
  const note = await first.api('POST', `/api/sessions/${sessionId}/context-pins`, {
    kind: 'note', content: '  Remember cobalt-42.  ',
  });
  assert.equal(note.status, 201);
  assert.match(note.value.pin.id, /^pin_/u);
  assert.equal(note.value.pin.kind, 'note');
  assert.equal(note.value.pin.role, null);
  assert.equal(note.value.pin.content, 'Remember cobalt-42.');
  assert.equal(note.value.pin.truncated, false);
  assert.equal(note.value.pins.length, 1);
  assert.equal(first.service.eventBus.events.at(-1).type, 'context.pins.changed');
  const messages = await sendAndWait(first.api, sessionId, 'First question');
  const userIndex = messages.transcript.findIndex((item) => item.type === 'message' && item.role === 'user');
  const assistantIndex = messages.transcript.findIndex((item) => item.type === 'message' && item.role === 'assistant');
  const messagePin = await first.api('POST', `/api/sessions/${sessionId}/context-pins`, {
    kind: 'message', itemIndex: userIndex,
  });
  assert.equal(messagePin.status, 201);
  assert.equal(messagePin.value.pin.kind, 'message');
  assert.equal(messagePin.value.pin.role, 'user');
  assert.equal(messagePin.value.pin.content, 'First question');
  assert.equal(messagePin.value.pin.source.itemIndex, userIndex);
  const longAssistant = await first.api('POST', `/api/sessions/${sessionId}/context-pins`, {
    kind: 'message', itemIndex: assistantIndex,
  });
  assert.equal(longAssistant.status, 201);
  assert.equal(longAssistant.value.pin.content, 'Fixture reply.');
  const listed = await first.api('GET', `/api/sessions/${sessionId}/context-pins`);
  assert.equal(listed.value.pins.length, 3);
  const context = await first.api('GET', `/api/sessions/${sessionId}/context`);
  assert.equal(context.value.pins.length, 3);
  assert.equal(context.value.pins[0].content, 'Remember cobalt-42.');
  await first.service.close();
  const second = await connect(t, paths);
  const reloaded = await second.api('GET', `/api/sessions/${sessionId}/context-pins`);
  assert.deepEqual(reloaded.value.pins.map((pin) => pin.id), listed.value.pins.map((pin) => pin.id));
  const stored = JSON.parse(await readFile(paths.desktopSessions, 'utf8'));
  assert.equal(stored.sessions.find((item) => item.id === sessionId).contextPins.length, 3);
  const removed = await second.api('DELETE', `/api/sessions/${sessionId}/context-pins/${note.value.pin.id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.value.removed.id, note.value.pin.id);
  assert.equal(removed.value.pins.length, 2);
  assert.equal(second.service.eventBus.events.at(-1).type, 'context.pins.changed');
  const removedAgain = await second.api('DELETE', `/api/sessions/${sessionId}/context-pins/${note.value.pin.id}`);
  assert.equal(removedAgain.status, 404);
  assert.equal(removedAgain.value.error.code, 'desktop_context_pin_missing');
  assert.equal((await second.api('DELETE', '/api/sessions/ses_missing/context-pins/pin_x')).status, 404);
  assert.equal((await second.api('GET', `/api/sessions/${sessionId}/context-pins`)).value.pins.length, 2);
});

test('pinned context is injected into provider requests across compaction and restart, and removal stops injection', async (t) => {
  const { paths } = await createPaths(t, 'nna-desktop-context-inject-');
  const requests = [];
  const providerFactory = captureProvider(requests);
  const first = await connect(t, paths, providerFactory);
  const created = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const sessionId = created.value.session.id;
  const firstMessages = await sendAndWait(first.api, sessionId, 'First question');
  const userIndex = firstMessages.transcript.findIndex((item) => item.type === 'message' && item.role === 'user');
  const note = await first.api('POST', `/api/sessions/${sessionId}/context-pins`, {
    kind: 'note', content: 'Remember cobalt-42.',
  });
  const messagePin = await first.api('POST', `/api/sessions/${sessionId}/context-pins`, {
    kind: 'message', itemIndex: userIndex,
  });
  assert.equal(note.status, 201);
  assert.equal(messagePin.status, 201);
  await sendAndWait(first.api, sessionId, 'Second question');
  const secondText = systemText(requests.at(-1));
  assert.equal(pinnedOccurrences(secondText), 2);
  assert.equal(secondText.includes('Remember cobalt-42.'), true);
  assert.equal(secondText.includes('First question'), true);
  const compacted = await first.api('POST', `/api/sessions/${sessionId}/compact`);
  assert.equal(compacted.status, 200);
  const afterCompact = await first.api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(afterCompact.value.transcript.some((item) => item.type === 'compaction'), true);
  await sendAndWait(first.api, sessionId, 'Third question');
  const compactedText = systemText(requests.at(-1));
  assert.equal(pinnedOccurrences(compactedText), 2);
  assert.equal(compactedText.includes('Remember cobalt-42.'), true);
  await first.service.close();
  const second = await connect(t, paths, providerFactory);
  await sendAndWait(second.api, sessionId, 'Fourth question');
  const restartedText = systemText(requests.at(-1));
  assert.equal(pinnedOccurrences(restartedText), 2);
  assert.equal(restartedText.includes('Remember cobalt-42.'), true);
  const removed = await second.api('DELETE', `/api/sessions/${sessionId}/context-pins/${note.value.pin.id}`);
  assert.equal(removed.status, 200);
  await sendAndWait(second.api, sessionId, 'Fifth question');
  const afterRemoval = systemText(requests.at(-1));
  assert.equal(pinnedOccurrences(afterRemoval), 1);
  assert.equal(afterRemoval.includes('Remember cobalt-42.'), false);
});

function systemText(request) {
  return request.filter((message) => message.role === 'system' && typeof message.content === 'string')
    .map((message) => message.content).join('\n');
}

function pinnedOccurrences(text) {
  return text.match(/Operator-pinned session context \(/gu)?.length ?? 0;
}

test('context pin capacity is bounded and legacy session records load without pins', async (t) => {
  const { paths } = await createPaths(t, 'nna-desktop-context-capacity-');
  const first = await connect(t, paths);
  const created = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const sessionId = created.value.session.id;
  for (let index = 0; index < 16; index += 1) {
    const response = await first.api('POST', `/api/sessions/${sessionId}/context-pins`, {
      kind: 'note', content: `Note ${index}`,
    });
    assert.equal(response.status, 201);
  }
  const full = await first.api('POST', `/api/sessions/${sessionId}/context-pins`, { kind: 'note', content: 'Overflow' });
  assert.equal(full.status, 429);
  assert.equal(full.value.error.code, 'desktop_context_pin_capacity');
  const other = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const otherId = other.value.session.id;
  for (let index = 0; index < 4; index += 1) {
    const response = await first.api('POST', `/api/sessions/${otherId}/context-pins`, {
      kind: 'note', content: `${index}${'x'.repeat(3999)}`,
    });
    assert.equal(response.status, 201);
  }
  const textFull = await first.api('POST', `/api/sessions/${otherId}/context-pins`, { kind: 'note', content: 'x' });
  assert.equal(textFull.status, 429);
  assert.equal(textFull.value.error.code, 'desktop_context_pin_capacity');
  await first.service.close();
  const root = await createScratch('nna-desktop-context-legacy-');
  t.after(() => disposeScratch(root));
  const sessionsPath = join(root, 'sessions.json');
  await writeFile(sessionsPath, JSON.stringify({
    version: 1,
    sessions: [{
      id: 'ses_old', title: 'Legacy chat', destination: { kind: 'chats' }, directory: root,
      model: null, reviewPosture: 'auto-review', workState: 'open', activeAt: null, archivedAt: null,
      draft: false, parentSessionId: null, createdAt: 1, updatedAt: 2, lastActivityAt: 3,
    }],
  }));
  const store = await new DesktopSessionStore({ sessionsPath, trashRoot: join(root, 'trash') }).initialize();
  assert.deepEqual(store.get('ses_old').contextPins, []);
  await writeFile(sessionsPath, JSON.stringify({
    version: 1,
    sessions: [{
      id: 'ses_bad', title: 'Bad pins', destination: { kind: 'chats' }, directory: root,
      model: null, reviewPosture: 'auto-review', workState: 'open', activeAt: null, archivedAt: null,
      contextPins: [{ id: 'bad id', kind: 'note', content: 'Bad' }],
      draft: false, parentSessionId: null, createdAt: 1, updatedAt: 2, lastActivityAt: 3,
    }],
  }));
  await assert.rejects(
    () => new DesktopSessionStore({ sessionsPath, trashRoot: join(root, 'trash') }).initialize(),
    { code: 'desktop_sessions_invalid' },
  );
});

test('client context pin actions map to endpoints, toggle message pins, and report failures', async () => {
  const prior = {
    selectedId: state.selectedId, view: state.view, sessionData: state.sessionData,
    contextPopoverOpen: state.contextPopoverOpen, newSession: state.newSession,
  };
  const calls = [];
  const toasts = [];
  let rendered = 0;
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  let serverPins = [];
  const data = {
    session: { id: 'ses_pin' }, status: 'idle', contextLoaded: true, context: { pins: [] },
  };
  state.selectedId = 'ses_pin';
  state.view = 'context';
  state.newSession = null;
  state.contextPopoverOpen = false;
  state.sessionData = new Map([['ses_pin', data]]);
  const app = {
    state,
    api: {
      async post(path, body) {
        calls.push(['post', path, body]);
        if (body.content === 'Fail note') throw new Error('pin write failed');
        const pin = body.kind === 'note'
          ? { id: 'pin_note', kind: 'note', role: null, content: body.content, createdAt: 1, source: null, truncated: false }
          : { id: 'pin_message', kind: 'message', role: 'user', content: 'Message', createdAt: 2, source: { itemIndex: body.itemIndex }, truncated: false };
        serverPins = [...serverPins, pin];
        return { pin, pins: serverPins };
      },
      async delete(path) {
        calls.push(['delete', path]);
        const removed = serverPins.find((pin) => path.endsWith(`/${pin.id}`));
        if (!removed) throw new Error('pin delete failed');
        serverPins = serverPins.filter((pin) => pin !== removed);
        return { removed, pins: serverPins };
      },
    },
    actions,
    renderCenterView: () => { rendered += 1; },
    renderTranscript: () => { rendered += 1; },
    renderPopover: () => { rendered += 1; },
  };
  installContextPinActions(app, actions);
  try {
    assert.deepEqual(contextPinLabel({ kind: 'note' }), 'Note');
    assert.equal(contextPinLabel({ kind: 'message', role: 'assistant' }), 'Assistant message');
    assert.equal(messagePinFor([{ kind: 'message', source: { itemIndex: 2 } }], 2).source.itemIndex, 2);
    assert.equal(messagePinFor([{ kind: 'message', source: { itemIndex: 2 } }], 3), null);
    assert.equal(await actions.pinContextNote('ses_pin', '   '), null);
    assert.deepEqual(toasts.at(-1), { message: 'Write a note to pin.', tone: 'error' });
    const note = await actions.pinContextNote('ses_pin', '  Remember cobalt  ');
    assert.equal(note.id, 'pin_note');
    assert.deepEqual(calls.at(-1), ['post', '/api/sessions/ses_pin/context-pins', {
      kind: 'note', content: 'Remember cobalt',
    }]);
    assert.equal(data.context.pins.length, 1);
    assert.deepEqual(toasts.at(-1), { message: 'Note pinned to context.', tone: 'neutral' });
    const message = await actions.pinContextMessage('ses_pin', 2);
    assert.equal(message.id, 'pin_message');
    assert.deepEqual(calls.at(-1), ['post', '/api/sessions/ses_pin/context-pins', {
      kind: 'message', itemIndex: 2,
    }]);
    assert.equal(data.context.pins.length, 2);
    const removed = await actions.toggleContextMessagePin('ses_pin', 2);
    assert.equal(removed.id, 'pin_message');
    assert.deepEqual(calls.at(-1), ['delete', '/api/sessions/ses_pin/context-pins/pin_message']);
    assert.equal(data.context.pins.length, 1);
    assert.deepEqual(toasts.at(-1), { message: 'Unpinned from context.', tone: 'neutral' });
    await actions.pinContextNote('ses_pin', 'Fail note');
    assert.deepEqual(toasts.at(-1), { message: 'pin write failed', tone: 'error' });
    assert.equal(data.context.pins.length, 1);
    await actions.unpinContext('ses_pin', 'pin_missing');
    assert.deepEqual(toasts.at(-1), { message: 'pin delete failed', tone: 'error' });
    assert.ok(rendered > 0);
  } finally {
    state.selectedId = prior.selectedId;
    state.view = prior.view;
    state.sessionData = prior.sessionData;
    state.contextPopoverOpen = prior.contextPopoverOpen;
    state.newSession = prior.newSession;
  }
});
