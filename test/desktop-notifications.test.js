// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { attentionKindForOutcome } from '../src/desktop/service/attention.js';
import { DesktopPreferences } from '../src/desktop/service/preferences.js';
import { installNotificationActions } from '../src/desktop/client/js/actions-notifications.js';
import {
  applyAttentionCue, attentionCue, attentionLabel, handleAttentionEvent, notificationContent,
  notificationPermissionStatus, requestNotificationPermission, shouldNotifyBrowser, showAttentionNotification,
} from '../src/desktop/client/js/notifications.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t) {
  const root = await createScratch('nna-desktop-notifications-');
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
  return { root, paths, projectDir };
}

async function exchange(service) {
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
  return { base, headers, api };
}

async function connect(t, paths) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory: replyProvider(), engineClass: TypedSessionEngine,
  });
  t.after(() => service.close().catch(() => undefined));
  const client = await exchange(service);
  return { service, ...client };
}

function captureEvents(service) {
  const events = [];
  const originalPublish = service.eventBus.publish.bind(service.eventBus);
  service.eventBus.publish = (type, payload) => {
    events.push({ type, payload });
    return originalPublish(type, payload);
  };
  return events;
}

async function waitFor(check, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met before timeout');
}

async function createChatSession(client, title) {
  const created = await client.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title });
  assert.equal(created.status, 201);
  return created.value.session;
}

async function submitAndWaitIdle(fx, sessionId) {
  const prompt = await fx.api('POST', `/api/sessions/${sessionId}/prompt`, { content: 'Finish the background turn' });
  assert.equal(prompt.status, 202);
  return waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    if (messages.value?.session?.status !== 'idle') return null;
    if (messages.value?.turns?.at(-1)?.outcome?.outcome !== 'completed') return null;
    return messages.value;
  });
}

async function sessionState(fx, sessionId) {
  const response = await fx.api('GET', '/api/sessions');
  return response.value.sessions.find((session) => session.id === sessionId) ?? null;
}

test('service attention state follows turns, presence, waiting, read, and restart', async (t) => {
  const { paths } = await createPaths(t);
  const fx = await connect(t, paths);
  const events = captureEvents(fx.service);
  assert.equal(attentionKindForOutcome('completed'), 'ready');
  assert.equal(attentionKindForOutcome('failed'), 'error');
  assert.equal(attentionKindForOutcome('cancelled'), null);

  const unauthenticated = await fetch(`${fx.base}/api/attention/presence`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await fx.api('GET', '/api/attention/presence');
  assert.equal(wrongMethod.status, 405);
  for (const body of [{}, { clientId: 'c1', extra: true }, { clientId: 'c1', sessionId: 4 },
    { clientId: 'c1', focused: 'yes' }, { clientId: 'bad id', focused: true }]) {
    const response = await fx.api('POST', '/api/attention/presence', body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_attention_invalid');
  }

  const first = await createChatSession(fx, 'Focused chat');
  const second = await createChatSession(fx, 'Background chat');
  const presence = await fx.api('POST', '/api/attention/presence', {
    clientId: 'client_a', sessionId: first.id, focused: true, visible: true,
  });
  assert.equal(presence.status, 200);
  assert.equal(presence.value.session.id, first.id);
  assert.equal(presence.value.presence.sessionId, first.id);

  await submitAndWaitIdle(fx, first.id);
  const focusedState = await waitFor(async () => {
    const state = await sessionState(fx, first.id);
    return state?.status === 'idle' ? state : null;
  });
  assert.equal(focusedState.unread, false);
  assert.equal(focusedState.attention, null);
  assert.equal(events.some((event) => event.type === 'attention.changed' && event.payload.sessionId === first.id), false);

  await fx.api('POST', '/api/attention/presence', {
    clientId: 'client_a', sessionId: first.id, focused: false, visible: true,
  });
  await submitAndWaitIdle(fx, first.id);
  const readyState = await waitFor(async () => {
    const state = await sessionState(fx, first.id);
    return state?.unread === true ? state : null;
  });
  assert.deepEqual(readyState.attention?.kind, 'ready');
  const readyEvent = await waitFor(() => events.find((event) => event.type === 'attention.changed'
    && event.payload.sessionId === first.id && event.payload.kind === 'ready') ?? null);
  assert.equal(readyEvent.payload.session.unread, true);

  const read = await fx.api('POST', `/api/sessions/${first.id}/read`);
  assert.equal(read.status, 200);
  assert.equal(read.value.session.unread, false);
  assert.equal(read.value.session.attention, null);
  const cleared = await sessionState(fx, first.id);
  assert.equal(cleared.unread, false);
  assert.equal(cleared.attention, null);
  assert.equal(read.value.session.id, first.id);
  const readEvent = events.some((event) => event.type === 'session.updated'
    && event.payload.sessionId === first.id && event.payload.session?.unread === false);
  assert.equal(readEvent, true);
  const missingRead = await fx.api('POST', '/api/sessions/ses_missing/read');
  assert.equal(missingRead.status, 404);
  assert.equal(missingRead.value.error.code, 'desktop_session_missing');

  await fx.service.attention.onWaitingChanged(first.id, true);
  const waitingState = await waitFor(async () => {
    const state = await sessionState(fx, first.id);
    return state?.attention?.kind === 'waiting' ? state : null;
  });
  assert.equal(waitingState.unread, true);
  await fx.service.attention.onWaitingChanged(first.id, false);
  await waitFor(async () => {
    const state = await sessionState(fx, first.id);
    return state?.unread === false && state?.attention === null ? state : null;
  });
  await fx.service.attention.turnSettled(first.id, 'failed');
  const errorState = await waitFor(async () => {
    const state = await sessionState(fx, first.id);
    return state?.attention?.kind === 'error' ? state : null;
  });
  assert.equal(errorState.unread, true);
  const clearPresence = await fx.service.attention.clearPresence('client_a');
  assert.equal(clearPresence.cleared, true);

  await submitAndWaitIdle(fx, second.id);
  await waitFor(async () => {
    const state = await sessionState(fx, second.id);
    return state?.unread === true && state?.attention?.kind === 'ready' ? state : null;
  });
  await fx.service.close();
  const replacement = await connect(t, paths);
  const persisted = await sessionState(replacement, second.id);
  assert.equal(persisted.unread, true);
  assert.equal(persisted.attention.kind, 'ready');
  const persistedFirst = await sessionState(replacement, first.id);
  assert.equal(persistedFirst.unread, true);
  assert.equal(persistedFirst.attention.kind, 'error');
});

test('browser notification preference persists, validates, and accepts legacy preference files', async (t) => {
  const { paths, root } = await createPaths(t);
  const fx = await connect(t, paths);
  const initial = await fx.api('GET', '/api/preferences');
  assert.equal(initial.status, 200);
  assert.equal(initial.value.preferences.browserNotifications, false);
  const updated = await fx.api('PATCH', '/api/preferences', { browserNotifications: true });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.preferences.browserNotifications, true);
  const invalid = await fx.api('PATCH', '/api/preferences', { browserNotifications: 'yes' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.value.error.code, 'desktop_preferences_invalid');
  await fx.service.close();
  const replacement = await connect(t, paths);
  const persisted = await replacement.api('GET', '/api/preferences');
  assert.equal(persisted.value.preferences.browserNotifications, true);

  const legacyPath = join(root, 'legacy-preferences.json');
  await writeFile(legacyPath, JSON.stringify({
    version: 1,
    preferences: { theme: 'dark', density: 'compact', reduceMotion: true },
  }));
  const legacy = await new DesktopPreferences(legacyPath).initialize();
  assert.equal(legacy.get().browserNotifications, false);
  assert.equal(legacy.get().theme, 'dark');
});

test('client notification helpers model content, cues, permission, suppression, and click focus', async (t) => {
  assert.equal(attentionLabel('waiting'), 'Waiting on you');
  assert.equal(attentionLabel('error'), 'Turn needs attention');
  assert.equal(attentionLabel('ready'), 'Turn completed');
  const content = notificationContent({ id: 'ses_1', title: `  ${'Long '.repeat(40)}  ` }, 'waiting');
  assert.equal(content.body, 'Waiting on you');
  assert.equal(content.tag, 'nna-session-ses_1');
  assert.ok(content.title.length <= 120);

  const unreadState = {
    selectedId: 'ses_a', newSession: null,
    sessions: [
      { id: 'ses_a', title: 'Alpha', unread: true, attention: { kind: 'waiting', at: 1 } },
      { id: 'ses_b', title: 'Beta', unread: true, attention: { kind: 'ready', at: 2 } },
      { id: 'ses_c', title: 'Gamma', unread: false },
      { id: 'ses_d', title: 'Old', unread: true, archivedAt: 3 },
    ],
  };
  const cue = attentionCue(unreadState);
  assert.equal(cue.unread, 2);
  assert.equal(cue.title, '(2) Alpha — NNA Desktop');
  assert.equal(cue.favicon, '/favicon-attention.svg');
  const fakeDoc = {
    title: 'NNA Desktop',
    link: null,
    querySelector(selector) {
      if (selector !== 'link[rel="icon"]') return null;
      this.link ??= {
        href: '/favicon.svg',
        getAttribute() { return this.href; },
        setAttribute(name, value) { if (name === 'href') this.href = value; },
      };
      return this.link;
    },
  };
  applyAttentionCue(unreadState, fakeDoc);
  assert.equal(fakeDoc.title, '(2) Alpha — NNA Desktop');
  assert.equal(fakeDoc.link.href, '/favicon-attention.svg');
  applyAttentionCue({ selectedId: null, newSession: null, sessions: [{ id: 'x', title: 'X' }] }, fakeDoc);
  assert.equal(fakeDoc.title, 'NNA Desktop');
  assert.equal(fakeDoc.link.href, '/favicon.svg');

  assert.equal(notificationPermissionStatus(null), 'unsupported');
  assert.equal(notificationPermissionStatus({ permission: 'default' }), 'default');
  assert.equal(notificationPermissionStatus({ permission: 'denied' }), 'denied');
  assert.equal(notificationPermissionStatus({ permission: 'granted' }), 'granted');
  assert.equal(await requestNotificationPermission(null), 'unsupported');
  assert.equal(await requestNotificationPermission({ permission: 'granted' }), 'granted');
  assert.equal(await requestNotificationPermission({
    permission: 'denied', async requestPermission() { return 'granted'; },
  }), 'denied');
  assert.equal(await requestNotificationPermission({
    permission: 'default', async requestPermission() { return 'granted'; },
  }), 'granted');
  assert.equal(await requestNotificationPermission({
    permission: 'default', async requestPermission() { throw new Error('blocked prompt'); },
  }), 'default');

  class FakeNotification {
    static permission = 'granted';
    static instances = [];
    constructor(title, options) {
      this.title = title;
      this.options = options;
      this.closed = false;
      FakeNotification.instances.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  const environment = { Notification: FakeNotification, visible: true, focused: true, focusWindow() { this.focusedCalled = true; } };
  const baseState = {
    preferences: { browserNotifications: true }, selectedId: 'ses_other', newSession: null,
    sessions: [{ id: 'ses_b', title: 'Beta', unread: true, attention: { kind: 'waiting', at: 1 } }],
  };
  assert.equal(shouldNotifyBrowser({ ...baseState, preferences: { browserNotifications: false } }, 'ses_b', environment), false);
  assert.equal(shouldNotifyBrowser({ ...baseState, preferences: { browserNotifications: true } }, 'ses_b', {
    ...environment, Notification: { permission: 'denied' },
  }), false);
  assert.equal(shouldNotifyBrowser({ ...baseState, selectedId: 'ses_b' }, 'ses_b', environment), false);
  assert.equal(shouldNotifyBrowser({ ...baseState, selectedId: 'ses_b' }, 'ses_b', { ...environment, focused: false }), true);
  assert.equal(shouldNotifyBrowser(baseState, 'ses_b', environment), true);

  const selectedSession = [];
  const app = {
    state: baseState,
    actions: {
      selectSession(sessionId) { selectedSession.push(sessionId); return Promise.resolve(); },
      reportPresence() { this.reported = true; },
    },
  };
  const event = { sessionId: 'ses_b', unread: true, kind: 'waiting', session: baseState.sessions[0] };
  const notification = showAttentionNotification(app, event, environment);
  assert.ok(notification);
  assert.equal(FakeNotification.instances.length, 1);
  assert.equal(notification.title, 'Beta');
  assert.equal(notification.options.body, 'Waiting on you');
  assert.equal(notification.options.tag, 'nna-session-ses_b');
  notification.onclick();
  assert.equal(notification.closed, true);
  assert.equal(environment.focusedCalled, true);
  assert.deepEqual(selectedSession, ['ses_b']);

  const readApp = { state: { ...baseState, selectedId: 'ses_b' }, actions: { reportPresence() { this.reported = true; } } };
  assert.equal(handleAttentionEvent(readApp, event, environment), null);
  assert.equal(readApp.actions.reported, true);
  assert.equal(showAttentionNotification(app, event, { ...environment, Notification: { permission: 'denied' } }), null);

  const previousNotification = globalThis.Notification;
  t.after(() => {
    if (previousNotification === undefined) delete globalThis.Notification;
    else globalThis.Notification = previousNotification;
  });
  const actions = {};
  let preferenceUpdates = [];
  const actionApp = {
    state: { preferences: { browserNotifications: false } },
    api: { async patch(path, body) { return { path, preferences: { ...actionApp.state.preferences, ...body } }; } },
    renderDialogs() { this.rendered = (this.rendered ?? 0) + 1; },
    applyPreferences() {},
    renderAll() {},
    renderSidebar() {},
    renderTopbar() {},
    renderDialogsCount() {},
  };
  actionApp.actions = actions;
  actions.updatePreferences = async (changes) => {
    preferenceUpdates.push(changes);
    actionApp.state.preferences = { ...actionApp.state.preferences, ...changes };
  };
  const toasts = [];
  actions.toast = (message, tone) => toasts.push({ message, tone });
  installNotificationActions(actionApp, actions);

  globalThis.Notification = undefined;
  await actions.setBrowserNotifications(true);
  assert.equal(toasts.at(-1).tone, 'warning');
  assert.deepEqual(preferenceUpdates, []);

  globalThis.Notification = class {
    static permission = 'default';
    static async requestPermission() { return 'granted'; }
  };
  await actions.setBrowserNotifications(true);
  assert.deepEqual(preferenceUpdates.at(-1), { browserNotifications: true });

  globalThis.Notification = class {
    static permission = 'denied';
    static async requestPermission() { return 'denied'; }
  };
  await actions.setBrowserNotifications(true);
  assert.equal(toasts.at(-1).message, 'Notifications are blocked in this browser.');
  assert.deepEqual(preferenceUpdates.at(-1), { browserNotifications: false });
});
