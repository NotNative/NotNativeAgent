// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopSessionStore } from '../src/desktop/service/sessions.js';
import { filterSidebarSessions, isPinnedSession, pinToggleLabel, sidebarModel } from '../src/desktop/client/js/sidebar-model.js';
import { installSessionConfigActions } from '../src/desktop/client/js/actions-session.js';
import { state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function session(id, destination, workState, extra = {}) {
  return {
    id,
    title: id,
    destination,
    workState,
    archivedAt: null,
    lastActivityAt: extra.lastActivityAt ?? 100,
    updatedAt: extra.updatedAt ?? 100,
    ...extra,
  };
}

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t) {
  const root = await createScratch('nna-desktop-pins-');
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

async function connect(t, paths) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory: replyProvider(), engineClass: TypedSessionEngine,
  });
  t.after(() => service.close());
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

test('sidebar pinned section keeps one row per session and restores normal filing on unpin', () => {
  const projects = [
    { id: 'project_a', name: 'Alpha', directory: '/alpha' },
    { id: 'project_b', name: 'Beta', directory: '/beta' },
  ];
  const pinnedChat = session('pinned_chat', { kind: 'chats' }, 'open', { pinnedAt: 300, lastActivityAt: 10 });
  const pinnedProject = session('pinned_project', { kind: 'project', projectId: 'project_a' }, 'done', {
    pinnedAt: 200, lastActivityAt: 20,
  });
  const active = session('alpha_active', { kind: 'project', projectId: 'project_a' }, 'open');
  const archivedPinned = session('archived_pinned', { kind: 'chats' }, 'open', { pinnedAt: 400, archivedAt: 500 });
  const model = sidebarModel([pinnedChat, pinnedProject, active, archivedPinned], projects);
  assert.deepEqual(model.pinned.map((item) => item.id), ['pinned_chat', 'pinned_project']);
  assert.deepEqual(model.active.map((item) => item.id), ['alpha_active']);
  assert.deepEqual(model.chats.map((item) => item.id), []);
  assert.deepEqual(model.projectGroups.map((group) => [group.project.id, group.sessions.map((item) => item.id)]), [
    ['project_a', []],
    ['project_b', []],
  ]);
  assert.deepEqual(model.archived.map((item) => item.id), ['archived_pinned']);
  const visibleIds = [
    ...model.pinned, ...model.active, ...model.chats,
    ...model.projectGroups.flatMap((group) => group.sessions),
  ].map((item) => item.id);
  assert.equal(new Set(visibleIds).size, visibleIds.length);
  const unpinned = sidebarModel([{ ...pinnedChat, pinnedAt: null }, active], projects);
  assert.equal(unpinned.pinned.length, 0);
  assert.deepEqual(unpinned.chats.map((item) => item.id), ['pinned_chat']);
  assert.equal(isPinnedSession(pinnedChat), true);
  assert.equal(isPinnedSession({ ...pinnedChat, pinnedAt: null }), false);
  assert.equal(pinToggleLabel(pinnedChat), 'Unpin session');
  assert.equal(pinToggleLabel({ ...pinnedChat, pinnedAt: null }), 'Pin session');
  assert.deepEqual(filterSidebarSessions([pinnedChat, active], projects, 'pinned').map((item) => item.id), ['pinned_chat']);
});

test('session pin endpoints require auth, persist across restart, and keep trash state', async (t) => {
  const { projectDir, paths } = await createPaths(t);
  const first = await connect(t, paths);
  const project = await first.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const chat = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Chat One' });
  const projectSession = await first.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id }, title: 'Project One',
  });
  const chatId = chat.value.session.id;
  const projectId = projectSession.value.session.id;
  assert.equal(chat.value.session.pinnedAt, null);
  const unauthenticated = await fetch(`${first.base}/api/sessions/${chatId}/pin`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await first.api('GET', `/api/sessions/${chatId}/pin`);
  assert.equal(wrongMethod.status, 405);
  const missing = await first.api('POST', '/api/sessions/ses_missing/pin', {});
  assert.equal(missing.status, 404);
  assert.equal(missing.value.error.code, 'desktop_session_missing');
  const pinned = await first.api('POST', `/api/sessions/${chatId}/pin`, {});
  assert.equal(pinned.status, 200);
  assert.ok(pinned.value.session.pinnedAt > 0);
  const pinnedAgain = await first.api('POST', `/api/sessions/${chatId}/pin`, {});
  assert.equal(pinnedAgain.value.session.pinnedAt, pinned.value.session.pinnedAt);
  const pinnedProject = await first.api('POST', `/api/sessions/${projectId}/pin`);
  assert.ok(pinnedProject.value.session.pinnedAt > 0);
  const trash = await first.api('DELETE', `/api/sessions/${chatId}`);
  assert.equal(trash.status, 200);
  const restored = await first.api('POST', `/api/trash/${chatId}/restore`);
  assert.equal(restored.status, 200);
  assert.equal(restored.value.session.pinnedAt, pinned.value.session.pinnedAt);
  await first.service.close();
  const second = await connect(t, paths);
  const listed = await second.api('GET', '/api/sessions');
  const persistedChat = listed.value.sessions.find((item) => item.id === chatId);
  const persistedProject = listed.value.sessions.find((item) => item.id === projectId);
  assert.equal(persistedChat.pinnedAt, pinned.value.session.pinnedAt);
  assert.ok(persistedProject.pinnedAt > 0);
  const unpinned = await second.api('POST', `/api/sessions/${chatId}/unpin`, {});
  assert.equal(unpinned.status, 200);
  assert.equal(unpinned.value.session.pinnedAt, null);
  const unpinnedAgain = await second.api('POST', `/api/sessions/${chatId}/unpin`, {});
  assert.equal(unpinnedAgain.value.session.pinnedAt, null);
  const stored = JSON.parse(await readFile(paths.desktopSessions, 'utf8'));
  assert.equal(stored.sessions.find((item) => item.id === chatId).pinnedAt, null);
  assert.ok(stored.sessions.find((item) => item.id === projectId).pinnedAt > 0);
});

test('stored session index records without pinnedAt load as unpinned', async (t) => {
  const root = await createScratch('nna-desktop-pins-index-');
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
  assert.equal(store.get('ses_old').pinnedAt, null);
});

test('client pin action maps to pin and unpin endpoints and reports failures', async () => {
  const priorSessions = state.sessions;
  const calls = [];
  const toasts = [];
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  let menuClosed = 0;
  let rendered = 0;
  const pinSession = { id: 'ses_pin', title: 'Pin me', destination: { kind: 'chats' }, workState: 'open', pinnedAt: null };
  state.sessions = [pinSession];
  const app = {
    state,
    api: {
      async post(path, body) {
        calls.push([path, body]);
        if (path.endsWith('/fail/pin')) throw new Error('pin write failed');
        return { session: { ...pinSession, pinnedAt: path.endsWith('/pin') ? 123 : null } };
      },
    },
    actions,
    renderAll: () => { rendered += 1; },
    closeSessionMenu: () => { menuClosed += 1; },
  };
  installSessionConfigActions(app, actions);
  try {
    await actions.setPinned('ses_pin', true);
    assert.deepEqual(calls[0], ['/api/sessions/ses_pin/pin', undefined]);
    assert.equal(state.sessions[0].pinnedAt, 123);
    assert.equal(menuClosed, 1);
    assert.equal(rendered, 1);
    assert.deepEqual(toasts.at(-1), { message: 'Session pinned.', tone: 'neutral' });
    await actions.setPinned('ses_pin', false);
    assert.equal(calls[1][0], '/api/sessions/ses_pin/unpin');
    assert.equal(state.sessions[0].pinnedAt, null);
    assert.deepEqual(toasts.at(-1), { message: 'Session unpinned.', tone: 'neutral' });
    await actions.setPinned('fail', true);
    assert.deepEqual(toasts.at(-1), { message: 'pin write failed', tone: 'error' });
  } finally {
    state.sessions = priorSessions;
  }
});
