// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopFolderStore } from '../src/desktop/service/folders.js';
import { sidebarModel, visibleSidebarSessions } from '../src/desktop/client/js/sidebar-model.js';
import { installFolderActions } from '../src/desktop/client/js/actions-folders.js';
import { installBulkSessionActions, MAX_BULK_SESSION_SELECTION } from '../src/desktop/client/js/actions-bulk.js';
import {
  folderDropPlacement, readDragData, resolveFolderDrop, resolveFolderRootDrop, writeDragData,
} from '../src/desktop/client/js/sidebar-dnd.js';
import { state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function chatSession(id, extra = {}) {
  return {
    id,
    title: id,
    destination: { kind: 'chats' },
    workState: 'open',
    archivedAt: null,
    folderId: null,
    lastActivityAt: 100,
    updatedAt: 100,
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
  return { providerFactory, release: () => release() };
}

async function createPaths(t) {
  const root = await createScratch('nna-desktop-sidebar-bulk-');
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

async function waitFor(check, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition was not met before timeout');
}

function fakeDataTransfer(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    effectAllowed: 'all',
    dropEffect: 'none',
    types: Object.keys(initial),
    getData(type) {
      return data.get(type) ?? '';
    },
    setData(type, value) {
      data.set(type, String(value));
      this.types = [...data.keys()];
    },
  };
}

test('sidebar drag helpers resolve folder placement, editable payloads, and visible selection order', () => {
  const folders = [
    { id: 'fld_a', name: 'Alpha', parentId: null },
    { id: 'fld_b', name: 'Beta', parentId: null },
    { id: 'fld_c', name: 'Gamma', parentId: null },
    { id: 'fld_a1', name: 'One', parentId: 'fld_a' },
    { id: 'fld_a2', name: 'Two', parentId: 'fld_a' },
  ];
  assert.equal(folderDropPlacement(4, { top: 0, height: 40 }), 'before');
  assert.equal(folderDropPlacement(20, { top: 0, height: 40 }), 'inside');
  assert.equal(folderDropPlacement(38, { top: 0, height: 40 }), 'after');
  assert.equal(folderDropPlacement(10, { top: 10, height: 0 }), 'inside');
  assert.deepEqual(resolveFolderDrop(folders, 'fld_c', 'fld_a', 'before'), {
    parentId: null, beforeId: 'fld_a', changed: true,
  });
  assert.deepEqual(resolveFolderDrop(folders, 'fld_a', 'fld_b', 'after'), {
    parentId: null, beforeId: 'fld_c', changed: true,
  });
  assert.deepEqual(resolveFolderDrop(folders, 'fld_b', 'fld_a', 'inside'), {
    parentId: 'fld_a', beforeId: null, changed: true,
  });
  assert.equal(resolveFolderDrop(folders, 'fld_c', 'fld_c', 'inside'), null);
  assert.equal(resolveFolderDrop(folders, 'fld_a', 'fld_a1', 'inside'), null);
  assert.equal(resolveFolderDrop(folders, 'fld_a', 'fld_a1', 'before'), null);
  assert.equal(resolveFolderDrop(folders, 'fld_missing', 'fld_a', 'before'), null);
  assert.deepEqual(resolveFolderDrop(folders, 'fld_c', 'fld_b', 'after'), {
    parentId: null, beforeId: null, changed: false,
  });
  assert.deepEqual(resolveFolderDrop(folders, 'fld_a2', 'fld_a1', 'after'), {
    parentId: 'fld_a', beforeId: null, changed: false,
  });
  assert.deepEqual(resolveFolderRootDrop(folders, 'fld_a1'), { parentId: null, beforeId: null, changed: true });
  assert.deepEqual(resolveFolderRootDrop(folders, 'fld_c'), { parentId: null, beforeId: null, changed: false });
  assert.equal(resolveFolderRootDrop(folders, 'fld_missing'), null);
  const transfer = fakeDataTransfer();
  writeDragData(transfer, 'folder', 'fld_a1');
  assert.deepEqual(readDragData(transfer), { kind: 'folder', id: 'fld_a1' });
  const fallback = fakeDataTransfer({ 'text/plain': 'session:ses_1' });
  assert.deepEqual(readDragData(fallback), { kind: 'session', id: 'ses_1' });
  assert.equal(readDragData(fakeDataTransfer({ 'text/plain': 'nonsense' })), null);
  const sessions = [
    chatSession('ses_pinned', { pinnedAt: 50 }),
    chatSession('ses_filed', { folderId: 'fld_a', lastActivityAt: 30 }),
    chatSession('ses_active', { destination: { kind: 'project', projectId: 'p1' }, workState: 'open', lastActivityAt: 20 }),
    chatSession('ses_chat', { lastActivityAt: 10 }),
    chatSession('ses_done', { destination: { kind: 'project', projectId: 'p1' }, workState: 'done' }),
    chatSession('ses_archived', { archivedAt: 9 }),
  ];
  const ordered = visibleSidebarSessions(
    sessions, [{ id: 'p1', name: 'One', directory: '/one' }], folders, '',
  ).map((item) => item.id);
  assert.deepEqual(ordered, ['ses_pinned', 'ses_filed', 'ses_active', 'ses_chat', 'ses_done']);
  assert.deepEqual(visibleSidebarSessions(
    sessions, [{ id: 'p1', name: 'One', directory: '/one' }], folders, 'chat',
  ).map((item) => item.id), ['ses_pinned', 'ses_filed', 'ses_chat']);
  const model = sidebarModel(sessions, [{ id: 'p1', name: 'One', directory: '/one' }], folders);
  assert.deepEqual(model.pinned.map((item) => item.id), ['ses_pinned']);
});

test('folder place endpoint reorders, nests, validates hierarchy, and persists across restart', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const unauthenticated = await fetch(`${first.base}/api/folders/fld_missing/place`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const alpha = (await first.api('POST', '/api/folders', { name: 'Alpha' })).value.folder;
  const beta = (await first.api('POST', '/api/folders', { name: 'Beta' })).value.folder;
  const gamma = (await first.api('POST', '/api/folders', { name: 'Gamma' })).value.folder;
  const child = (await first.api('POST', '/api/folders', { name: 'Child', parentId: alpha.id })).value.folder;
  const wrongMethod = await first.api('GET', `/api/folders/${gamma.id}/place`);
  assert.equal(wrongMethod.status, 405);
  const invalidBodies = [
    {},
    { parentId: null },
    { beforeId: null },
    { parentId: null, beforeId: null, extra: true },
    { parentId: 7, beforeId: null },
    { parentId: null, beforeId: 'bad id' },
  ];
  for (const body of invalidBodies) {
    const response = await first.api('POST', `/api/folders/${gamma.id}/place`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_folder_invalid');
  }
  const missingFolder = await first.api('POST', '/api/folders/fld_missing/place', { parentId: null, beforeId: null });
  assert.equal(missingFolder.status, 404);
  assert.equal(missingFolder.value.error.code, 'desktop_folder_missing');
  const missingParent = await first.api('POST', `/api/folders/${gamma.id}/place`, { parentId: 'fld_missing', beforeId: null });
  assert.equal(missingParent.value.error.code, 'desktop_folder_missing');
  const missingBefore = await first.api('POST', `/api/folders/${gamma.id}/place`, { parentId: null, beforeId: 'fld_missing' });
  assert.equal(missingBefore.value.error.code, 'desktop_folder_missing');
  const selfBefore = await first.api('POST', `/api/folders/${gamma.id}/place`, { parentId: null, beforeId: gamma.id });
  assert.equal(selfBefore.status, 400);
  assert.equal(selfBefore.value.error.code, 'desktop_folder_invalid');
  const wrongParentBefore = await first.api('POST', `/api/folders/${gamma.id}/place`, { parentId: null, beforeId: child.id });
  assert.equal(wrongParentBefore.value.error.code, 'desktop_folder_invalid');
  const cycleSelf = await first.api('POST', `/api/folders/${alpha.id}/place`, { parentId: alpha.id, beforeId: null });
  assert.equal(cycleSelf.value.error.code, 'desktop_folder_cycle');
  const cycleChild = await first.api('POST', `/api/folders/${alpha.id}/place`, { parentId: child.id, beforeId: null });
  assert.equal(cycleChild.value.error.code, 'desktop_folder_cycle');
  const events = [];
  const originalPublish = first.service.eventBus.publish.bind(first.service.eventBus);
  first.service.eventBus.publish = (type, payload) => {
    events.push({ type, payload });
    return originalPublish(type, payload);
  };
  const movedBefore = await first.api('POST', `/api/folders/${gamma.id}/place`, { parentId: null, beforeId: alpha.id });
  assert.equal(movedBefore.status, 200);
  assert.equal(movedBefore.value.moved, true);
  assert.deepEqual(
    movedBefore.value.folders.filter((folder) => folder.parentId === null).map((folder) => folder.id),
    [gamma.id, alpha.id, beta.id],
  );
  const unchanged = await first.api('POST', `/api/folders/${gamma.id}/place`, { parentId: null, beforeId: alpha.id });
  assert.equal(unchanged.value.moved, false);
  const afterBeta = await first.api('POST', `/api/folders/${alpha.id}/place`, { parentId: null, beforeId: null });
  assert.equal(afterBeta.value.moved, true);
  assert.deepEqual(
    afterBeta.value.folders.filter((folder) => folder.parentId === null).map((folder) => folder.id),
    [gamma.id, beta.id, alpha.id],
  );
  const nested = await first.api('POST', `/api/folders/${beta.id}/place`, { parentId: alpha.id, beforeId: child.id });
  assert.equal(nested.value.moved, true);
  assert.equal(nested.value.folder.parentId, alpha.id);
  assert.deepEqual(
    nested.value.folders.filter((folder) => folder.parentId === alpha.id).map((folder) => folder.id),
    [beta.id, child.id],
  );
  assert.equal(events.some((event) => event.type === 'folders.changed'), true);
  const folderEvents = events.filter((event) => event.type === 'folders.changed').length;
  await first.api('POST', `/api/folders/${beta.id}/place`, { parentId: alpha.id, beforeId: child.id });
  assert.equal(events.filter((event) => event.type === 'folders.changed').length, folderEvents);
  let cursor = child;
  for (let level = 3; level <= 8; level += 1) {
    const created = await first.api('POST', '/api/folders', { name: `Level ${level}`, parentId: cursor.id });
    cursor = created.value.folder;
  }
  const tooDeep = await first.api('POST', `/api/folders/${gamma.id}/place`, { parentId: cursor.id, beforeId: null });
  assert.equal(tooDeep.status, 400);
  assert.equal(tooDeep.value.error.code, 'desktop_folder_depth');
  await first.service.close();
  const second = await connect(t, paths);
  const listed = await second.api('GET', '/api/folders');
  assert.deepEqual(
    listed.value.folders.filter((folder) => folder.parentId === null).map((folder) => folder.id),
    [gamma.id, alpha.id],
  );
  assert.deepEqual(
    listed.value.folders.filter((folder) => folder.parentId === alpha.id).map((folder) => folder.id).slice(0, 2),
    [beta.id, child.id],
  );
  const stored = JSON.parse(await readFile(paths.desktopFolders, 'utf8'));
  assert.equal(stored.folders.find((folder) => folder.id === beta.id).parentId, alpha.id);
  const storePath = join(dirname(paths.desktopFolders), 'folders-store-test.json');
  const store = await new DesktopFolderStore({ path: storePath }).initialize();
  const one = await store.create('One');
  const two = await store.create('Two');
  await assert.rejects(() => store.place(one.id, { parentId: one.id, beforeId: null }), { code: 'desktop_folder_cycle' });
  const storeMoved = await store.place(two.id, { parentId: null, beforeId: one.id });
  assert.equal(storeMoved.moved, true);
  assert.deepEqual(storeMoved.folders.map((folder) => folder.id), [two.id, one.id]);
});

test('session bulk endpoint validates bounds and applies folder, done, archive, and delete actions with partial failures', async (t) => {
  const { paths } = await createPaths(t);
  const fx = await connect(t, paths);
  const unauthenticated = await fetch(`${fx.base}/api/sessions/bulk`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await fx.api('GET', '/api/sessions/bulk');
  assert.equal(wrongMethod.status, 405);
  const created = [];
  for (const title of ['One', 'Two', 'Three', 'Four']) {
    const response = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title });
    created.push(response.value.session);
  }
  const [one, two, three, four] = created;
  const folder = (await fx.api('POST', '/api/folders', { name: 'Release' })).value.folder;
  const manyIds = Array.from({ length: 101 }, (_, index) => `ses_${index}`);
  const invalidBodies = [
    {},
    { action: 'folder', sessionIds: [] },
    { action: 'bogus', sessionIds: [one.id] },
    { action: 'done', sessionIds: [one.id], extra: true },
    { action: 'done', sessionIds: [one.id, one.id] },
    { action: 'done', sessionIds: ['bad id'] },
    { action: 'done', sessionIds: manyIds },
    { action: 'folder', sessionIds: [one.id] },
    { action: 'folder', sessionIds: [one.id], folderId: 7 },
    { action: 'done', sessionIds: [one.id], folderId: folder.id },
  ];
  for (const body of invalidBodies) {
    const response = await fx.api('POST', '/api/sessions/bulk', body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_session_bulk_invalid');
  }
  const missingFolder = await fx.api('POST', '/api/sessions/bulk', {
    action: 'folder', sessionIds: [one.id], folderId: 'fld_missing',
  });
  assert.equal(missingFolder.status, 404);
  assert.equal(missingFolder.value.error.code, 'desktop_folder_missing');
  const moved = await fx.api('POST', '/api/sessions/bulk', {
    action: 'folder', sessionIds: [one.id, two.id, 'ses_missing'], folderId: folder.id,
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.value.action, 'folder');
  assert.deepEqual(moved.value.results.map((item) => item.ok), [true, true, false]);
  assert.equal(moved.value.results[0].session.folderId, folder.id);
  assert.equal(moved.value.results[1].session.folderId, folder.id);
  assert.equal(moved.value.results[2].error.code, 'desktop_session_missing');
  assert.equal(moved.value.results[2].error.message.length <= 200, true);
  const done = await fx.api('POST', '/api/sessions/bulk', { action: 'done', sessionIds: [one.id, three.id] });
  assert.deepEqual(done.value.results.map((item) => item.session.workState), ['done', 'done']);
  const archived = await fx.api('POST', '/api/sessions/bulk', { action: 'archive', sessionIds: [two.id] });
  assert.equal(Number.isSafeInteger(archived.value.results[0].session.archivedAt), true);
  const cleared = await fx.api('POST', '/api/sessions/bulk', {
    action: 'folder', sessionIds: [one.id], folderId: null,
  });
  assert.equal(cleared.value.results[0].session.folderId, null);
  const deleted = await fx.api('POST', '/api/sessions/bulk', { action: 'delete', sessionIds: [three.id, four.id] });
  assert.deepEqual(deleted.value.results.map((item) => [item.ok, item.deleted]), [[true, true], [true, true]]);
  const listed = await fx.api('GET', '/api/sessions');
  assert.deepEqual(listed.value.sessions.map((session) => session.id).sort(), [one.id, two.id].sort());
  const trash = await fx.api('GET', '/api/trash');
  assert.deepEqual(trash.value.trash.map((item) => item.id).sort(), [three.id, four.id].sort());
  const stored = JSON.parse(await readFile(paths.desktopSessions, 'utf8'));
  assert.equal(stored.sessions.find((session) => session.id === one.id).workState, 'done');
});

test('session bulk delete reports a busy session failure while deleting other selected sessions', async (t) => {
  const { paths } = await createPaths(t);
  const gated = gatedProvider();
  const fx = await connect(t, paths, gated.providerFactory);
  const busy = (await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Busy' })).value.session;
  const idle = (await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Idle' })).value.session;
  const prompt = await fx.api('POST', `/api/sessions/${busy.id}/prompt`, { content: 'Hold the turn open' });
  assert.equal(prompt.status, 202);
  await waitFor(async () => {
    const detail = await fx.api('GET', `/api/sessions/${busy.id}`);
    return detail.value?.session?.status === 'running';
  });
  try {
    const result = await fx.api('POST', '/api/sessions/bulk', { action: 'delete', sessionIds: [busy.id, idle.id] });
    assert.equal(result.status, 200);
    assert.deepEqual(result.value.results.map((item) => item.ok), [false, true]);
    assert.equal(result.value.results[0].error.code, 'desktop_session_busy');
    assert.equal(result.value.results[1].deleted, true);
    const listed = await fx.api('GET', '/api/sessions');
    assert.deepEqual(listed.value.sessions.map((session) => session.id), [busy.id]);
  } finally {
    gated.release();
  }
  await waitFor(async () => {
    const detail = await fx.api('GET', `/api/sessions/${busy.id}/messages`);
    return detail.value?.session?.status === 'idle' && detail.value?.turns?.length > 0;
  });
});

test('client bulk and folder place actions map endpoints, update state, prune selection, and report failures', async () => {
  const prior = {
    folders: state.folders, sessions: state.sessions, dialogs: state.dialogs,
    selectedId: state.selectedId, sessionData: state.sessionData, sidebar: state.sidebar, trash: state.trash,
  };
  const calls = [];
  const toasts = [];
  let rendered = 0;
  let renderedDialogs = 0;
  let trashRefreshed = 0;
  let menuClosed = 0;
  const actions = {
    toast: (message, tone = 'neutral') => toasts.push({ message, tone }),
    async refreshTrash() {
      trashRefreshed += 1;
      state.trash = [];
    },
  };
  const folder = { id: 'fld_alpha', name: 'Alpha', parentId: null };
  const sessions = [
    chatSession('ses_one', { lastActivityAt: 30 }),
    chatSession('ses_two', { lastActivityAt: 20 }),
    chatSession('ses_three', { lastActivityAt: 10, archivedAt: null }),
  ];
  let serverFolders = [folder, { id: 'fld_beta', name: 'Beta', parentId: null }];
  state.folders = serverFolders;
  state.sessions = sessions;
  state.dialogs = null;
  state.selectedId = 'ses_one';
  state.sessionData = new Map();
  state.trash = [];
  state.sidebar = {
    mobileOpen: false, showArchive: false, collapsedProjects: new Set(), collapsedSections: new Set(),
    searchQuery: '', selectionMode: false, selectedSessionIds: new Set(),
  };
  const app = {
    state,
    api: {
      async post(path, body) {
        calls.push(['post', path, body]);
        if (path === '/api/folders/fld_beta/place') {
          if (body.parentId === 'bad') throw new Error('place failed');
          const moved = serverFolders.filter((item) => item.id !== 'fld_beta');
          serverFolders = body.beforeId === null
            ? [...moved, serverFolders.find((item) => item.id === 'fld_beta')]
            : [...moved.slice(0, moved.findIndex((item) => item.id === body.beforeId)),
              serverFolders.find((item) => item.id === 'fld_beta'),
              ...moved.slice(moved.findIndex((item) => item.id === body.beforeId))];
          return { moved: true, folders: serverFolders };
        }
        if (path === '/api/sessions/bulk') {
          if (body.action === 'archive' && body.sessionIds.includes('ses_two')) throw new Error('bulk offline');
          const results = body.sessionIds.map((sessionId) => {
            if (sessionId === 'ses_missing') {
              return { sessionId, ok: false, error: { code: 'desktop_session_missing', message: 'session was not found' } };
            }
            if (body.action === 'folder' && body.folderId === folder.id && sessionId === 'ses_two') {
              return { sessionId, ok: false, error: { code: 'desktop_session_missing', message: 'folder write failed' } };
            }
            const current = state.sessions.find((session) => session.id === sessionId);
            if (body.action === 'delete') return { sessionId, ok: true, deleted: true };
            if (body.action === 'folder') return { sessionId, ok: true, session: { ...current, folderId: body.folderId } };
            if (body.action === 'done') return { sessionId, ok: true, session: { ...current, workState: 'done' } };
            return { sessionId, ok: true, session: { ...current, archivedAt: 999 } };
          });
          return { action: body.action, results };
        }
        return {};
      },
    },
    actions,
    renderAll: () => { rendered += 1; },
    renderSidebar: () => { rendered += 1; },
    renderDialogs: () => { renderedDialogs += 1; },
    renderLayout: () => {},
    closeSessionMenu: () => { menuClosed += 1; },
  };
  installFolderActions(app, actions);
  installBulkSessionActions(app, actions);
  try {
    await actions.placeFolder('fld_beta', { parentId: null, beforeId: folder.id, changed: true });
    assert.deepEqual(calls.at(-1), ['post', '/api/folders/fld_beta/place', { parentId: null, beforeId: 'fld_alpha' }]);
    assert.deepEqual(state.folders.map((item) => item.id), ['fld_beta', 'fld_alpha']);
    assert.deepEqual(toasts.at(-1), { message: 'Folder moved.', tone: 'neutral' });
    const callCount = calls.length;
    await actions.placeFolder('fld_beta', { parentId: null, beforeId: 'fld_alpha', changed: false });
    assert.equal(calls.length, callCount);
    await actions.placeFolder('fld_beta', { parentId: 'bad', beforeId: null, changed: true });
    assert.deepEqual(toasts.at(-1), { message: 'place failed', tone: 'error' });
    actions.toggleSessionSelectionMode();
    assert.equal(state.sidebar.selectionMode, true);
    actions.toggleSessionSelected('ses_one');
    actions.toggleSessionSelected('ses_two');
    assert.deepEqual([...state.sidebar.selectedSessionIds].sort(), ['ses_one', 'ses_two']);
    actions.selectAllVisibleSessions();
    assert.deepEqual([...state.sidebar.selectedSessionIds].sort(), ['ses_one', 'ses_three', 'ses_two']);
    state.sidebar.selectedSessionIds = new Set(['ses_one', 'ses_two']);
    await actions.bulkSetFolder(folder.id);
    assert.deepEqual(calls.at(-1), ['post', '/api/sessions/bulk', {
      action: 'folder', sessionIds: ['ses_one', 'ses_two'], folderId: folder.id,
    }]);
    assert.equal(state.sessions.find((item) => item.id === 'ses_one').folderId, folder.id);
    assert.equal(state.sessions.find((item) => item.id === 'ses_two').folderId, null);
    assert.deepEqual(toasts.at(-2), { message: 'Moved 1 to Alpha.', tone: 'neutral' });
    assert.deepEqual(toasts.at(-1), { message: '1 session failed: folder write failed', tone: 'error' });
    assert.deepEqual([...state.sidebar.selectedSessionIds].sort(), ['ses_one', 'ses_two']);
    await actions.bulkSetFolder(null);
    assert.equal(state.sessions.find((item) => item.id === 'ses_one').folderId, null);
    assert.deepEqual(toasts.at(-1), { message: 'Removed 2 from folder.', tone: 'neutral' });
    state.sidebar.selectedSessionIds = new Set(['ses_one']);
    await actions.bulkSetDone();
    assert.equal(state.sessions.find((item) => item.id === 'ses_one').workState, 'done');
    assert.equal(state.sidebar.selectedSessionIds.size, 0);
    assert.deepEqual(toasts.at(-1), { message: '1 marked done.', tone: 'neutral' });
    state.sidebar.selectedSessionIds = new Set(['ses_one']);
    await actions.bulkArchive();
    assert.equal(state.sessions.find((item) => item.id === 'ses_one').archivedAt, 999);
    assert.equal(state.selectedId, null);
    assert.equal(state.sidebar.selectedSessionIds.size, 0);
    state.sidebar.selectedSessionIds = new Set(['ses_two']);
    await actions.bulkArchive();
    assert.deepEqual(toasts.at(-1), { message: 'bulk offline', tone: 'error' });
    state.sidebar.selectedSessionIds = new Set(['ses_one', 'ses_two']);
    actions.openBulkDeleteDialog();
    assert.equal(state.dialogs.type, 'bulkDeleteSessions');
    assert.equal(state.dialogs.count, 2);
    await actions.bulkDelete();
    assert.equal(state.dialogs, null);
    assert.equal(state.sessions.some((item) => item.id === 'ses_one'), false);
    assert.equal(state.sessions.some((item) => item.id === 'ses_two'), false);
    assert.equal(trashRefreshed, 1);
    assert.deepEqual(toasts.at(-1), { message: '2 deleted.', tone: 'neutral' });
    assert.equal(renderedDialogs >= 1, true);
    assert.equal(rendered > 0, true);
    assert.equal(menuClosed > 0, true);
    const many = Array.from({ length: MAX_BULK_SESSION_SELECTION + 5 }, (_, index) => chatSession(`ses_many_${index}`));
    state.sessions = many;
    maxSelectAll: {
      actions.selectAllVisibleSessions();
      assert.equal(state.sidebar.selectedSessionIds.size, MAX_BULK_SESSION_SELECTION);
    }
  } finally {
    state.folders = prior.folders;
    state.sessions = prior.sessions;
    state.dialogs = prior.dialogs;
    state.selectedId = prior.selectedId;
    state.sessionData = prior.sessionData;
    state.sidebar = prior.sidebar;
    state.trash = prior.trash;
  }
});
