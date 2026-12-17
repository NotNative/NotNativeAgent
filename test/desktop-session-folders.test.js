// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopFolderStore } from '../src/desktop/service/folders.js';
import { DesktopSessionStore } from '../src/desktop/service/sessions.js';
import { sidebarModel } from '../src/desktop/client/js/sidebar-model.js';
import { installFolderActions } from '../src/desktop/client/js/actions-folders.js';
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
  const root = await createScratch('nna-desktop-folders-');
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

test('sidebar folders claim assigned sessions while pinned and orphan rules stay intact', () => {
  const projects = [
    { id: 'project_a', name: 'Alpha', directory: '/alpha' },
    { id: 'project_b', name: 'Beta', directory: '/beta' },
  ];
  const folders = [
    { id: 'fld_a', name: 'Alpha folder' },
    { id: 'fld_empty', name: 'Empty folder' },
  ];
  const pinned = session('pinned_filed', { kind: 'chats' }, 'open', { pinnedAt: 50, folderId: 'fld_a' });
  const filedChat = session('filed_chat', { kind: 'chats' }, 'open', { folderId: 'fld_a', lastActivityAt: 10 });
  const filedProject = session('filed_project', { kind: 'project', projectId: 'project_a' }, 'done', {
    folderId: 'fld_a', lastActivityAt: 20,
  });
  const active = session('alpha_active', { kind: 'project', projectId: 'project_a' }, 'open');
  const orphan = session('orphan', { kind: 'chats' }, 'open', { folderId: 'fld_missing' });
  const archived = session('archived_filed', { kind: 'chats' }, 'open', { folderId: 'fld_a', archivedAt: 900 });
  const model = sidebarModel([pinned, filedChat, filedProject, active, orphan, archived], projects, folders);
  assert.deepEqual(model.pinned.map((item) => item.id), ['pinned_filed']);
  assert.deepEqual(model.folderGroups.map((group) => [group.folder.id, group.sessions.map((item) => item.id)]), [
    ['fld_a', ['filed_chat', 'filed_project']],
    ['fld_empty', []],
  ]);
  assert.deepEqual(model.active.map((item) => item.id), ['alpha_active']);
  assert.deepEqual(model.chats.map((item) => item.id), ['orphan']);
  assert.deepEqual(model.projectGroups.map((group) => [group.project.id, group.sessions.map((item) => item.id)]), [
    ['project_a', []],
    ['project_b', []],
  ]);
  assert.deepEqual(model.archived.map((item) => item.id), ['archived_filed']);
  const visibleIds = [
    ...model.pinned, ...model.folderGroups.flatMap((group) => group.sessions), ...model.active, ...model.chats,
    ...model.projectGroups.flatMap((group) => group.sessions),
  ].map((item) => item.id);
  assert.equal(new Set(visibleIds).size, visibleIds.length);
  const unfiled = sidebarModel([{ ...filedChat, folderId: null }], projects, folders);
  assert.equal(unfiled.folderGroups[0].sessions.length, 0);
  assert.deepEqual(unfiled.chats.map((item) => item.id), ['filed_chat']);
  const reordered = sidebarModel([pinned, filedChat, filedProject, active, orphan, archived], projects, [folders[1], folders[0]]);
  assert.deepEqual(reordered.folderGroups.map((group) => group.folder.id), ['fld_empty', 'fld_a']);
});

test('folder endpoints enforce auth, validation, persistence, restart, and unassign on delete', async (t) => {
  const { projectDir, paths } = await createPaths(t);
  const first = await connect(t, paths);
  const project = await first.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const chat = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Chat One' });
  const projectSession = await first.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id }, title: 'Project One',
  });
  const chatId = chat.value.session.id;
  const projectSessionId = projectSession.value.session.id;
  assert.equal(chat.value.session.folderId, null);
  const unauthenticated = await fetch(`${first.base}/api/folders`);
  assert.equal(unauthenticated.status, 401);
  const wrongListMethod = await first.api('DELETE', '/api/folders');
  assert.equal(wrongListMethod.status, 405);
  for (const body of [{}, { name: 'A', extra: true }, { name: '' }, { name: '   ' }, { name: 'A'.repeat(81) }, { name: 'Bad\u0007' }]) {
    const response = await first.api('POST', '/api/folders', body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_folder_invalid');
  }
  const created = await first.api('POST', '/api/folders', { name: 'Release' });
  assert.equal(created.status, 201);
  assert.match(created.value.folder.id, /^fld_/u);
  assert.equal(created.value.folder.name, 'Release');
  assert.equal(created.value.folders.length, 1);
  const folderId = created.value.folder.id;
  const duplicate = await first.api('POST', '/api/folders', { name: ' release ' });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.value.error.code, 'desktop_folder_exists');
  const personal = await first.api('POST', '/api/folders', { name: 'Personal' });
  const personalId = personal.value.folder.id;
  const wrongFolderMethod = await first.api('GET', `/api/folders/${folderId}`);
  assert.equal(wrongFolderMethod.status, 405);
  const missingFolder = await first.api('PATCH', '/api/folders/fld_missing', { name: 'Nope' });
  assert.equal(missingFolder.status, 404);
  assert.equal(missingFolder.value.error.code, 'desktop_folder_missing');
  const conflict = await first.api('PATCH', `/api/folders/${folderId}`, { name: 'PERSONAL' });
  assert.equal(conflict.status, 409);
  const renamed = await first.api('PATCH', `/api/folders/${folderId}`, { name: 'Release 2' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.value.folder.name, 'Release 2');
  const wrongSessionMethod = await first.api('GET', `/api/sessions/${chatId}/folder`);
  assert.equal(wrongSessionMethod.status, 405);
  for (const body of [{}, { folderId: 7 }, { folderId: 'bad id' }, { folderId: folderId, extra: true }]) {
    const response = await first.api('POST', `/api/sessions/${chatId}/folder`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_folder_invalid');
  }
  const missingSession = await first.api('POST', '/api/sessions/ses_missing/folder', { folderId });
  assert.equal(missingSession.status, 404);
  assert.equal(missingSession.value.error.code, 'desktop_session_missing');
  const missingAssignFolder = await first.api('POST', `/api/sessions/${chatId}/folder`, { folderId: 'fld_missing' });
  assert.equal(missingAssignFolder.status, 404);
  assert.equal(missingAssignFolder.value.error.code, 'desktop_folder_missing');
  const assigned = await first.api('POST', `/api/sessions/${chatId}/folder`, { folderId });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.value.session.folderId, folderId);
  const assignedAgain = await first.api('POST', `/api/sessions/${chatId}/folder`, { folderId });
  assert.equal(assignedAgain.value.session.folderId, folderId);
  const pinned = await first.api('POST', `/api/sessions/${chatId}/pin`, {});
  assert.equal(pinned.value.session.folderId, folderId);
  await first.service.close();
  const second = await connect(t, paths);
  const listedFolders = await second.api('GET', '/api/folders');
  assert.deepEqual(listedFolders.value.folders.map((folder) => [folder.name, folder.id]), [
    ['Release 2', folderId], ['Personal', personalId],
  ]);
  let sessions = await second.api('GET', '/api/sessions');
  assert.equal(sessions.value.sessions.find((item) => item.id === chatId).folderId, folderId);
  const unassigned = await second.api('POST', `/api/sessions/${chatId}/folder`, { folderId: null });
  assert.equal(unassigned.value.session.folderId, null);
  const reassigned = await second.api('POST', `/api/sessions/${chatId}/folder`, { folderId });
  assert.equal(reassigned.value.session.folderId, folderId);
  const assignedProject = await second.api('POST', `/api/sessions/${projectSessionId}/folder`, { folderId });
  assert.equal(assignedProject.value.session.folderId, folderId);
  const deleted = await second.api('DELETE', `/api/folders/${folderId}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.value.removed.id, folderId);
  assert.deepEqual(deleted.value.folders.map((folder) => folder.id), [personalId]);
  sessions = await second.api('GET', '/api/sessions');
  assert.equal(sessions.value.sessions.find((item) => item.id === chatId).folderId, null);
  assert.equal(sessions.value.sessions.find((item) => item.id === projectSessionId).folderId, null);
  const stored = JSON.parse(await readFile(paths.desktopFolders, 'utf8'));
  assert.deepEqual(stored.folders.map((folder) => folder.id), [personalId]);
  const storedSessions = JSON.parse(await readFile(paths.desktopSessions, 'utf8'));
  assert.equal(storedSessions.sessions.find((item) => item.id === chatId).folderId, null);
  const deletedAgain = await second.api('DELETE', `/api/folders/${folderId}`);
  assert.equal(deletedAgain.status, 404);
  assert.equal(deletedAgain.value.error.code, 'desktop_folder_missing');
});

test('folder move endpoint reorders folders durably and rejects invalid input', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const unauthenticated = await fetch(`${first.base}/api/folders/fld_missing/move`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const names = ['Alpha', 'Beta', 'Gamma'];
  const created = [];
  for (const name of names) {
    const response = await first.api('POST', '/api/folders', { name });
    assert.equal(response.status, 201);
    created.push(response.value.folder);
  }
  const [alpha, beta, gamma] = created;
  const wrongMethod = await first.api('GET', `/api/folders/${gamma.id}/move`);
  assert.equal(wrongMethod.status, 405);
  const unknownAction = await first.api('POST', `/api/folders/${gamma.id}/rename`);
  assert.equal(unknownAction.status, 404);
  for (const body of [{}, { direction: 'left' }, { direction: 'up', extra: true }]) {
    const response = await first.api('POST', `/api/folders/${gamma.id}/move`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_folder_invalid');
  }
  const missing = await first.api('POST', '/api/folders/fld_missing/move', { direction: 'up' });
  assert.equal(missing.status, 404);
  assert.equal(missing.value.error.code, 'desktop_folder_missing');
  const movedUp = await first.api('POST', `/api/folders/${gamma.id}/move`, { direction: 'up' });
  assert.equal(movedUp.status, 200);
  assert.equal(movedUp.value.moved, true);
  assert.deepEqual(movedUp.value.folders.map((folder) => folder.id), [alpha.id, gamma.id, beta.id]);
  const atTop = await first.api('POST', `/api/folders/${gamma.id}/move`, { direction: 'up' });
  assert.equal(atTop.value.moved, true);
  assert.deepEqual(atTop.value.folders.map((folder) => folder.id), [gamma.id, alpha.id, beta.id]);
  const edge = await first.api('POST', `/api/folders/${gamma.id}/move`, { direction: 'up' });
  assert.equal(edge.status, 200);
  assert.equal(edge.value.moved, false);
  assert.deepEqual(edge.value.folders.map((folder) => folder.id), [gamma.id, alpha.id, beta.id]);
  const movedDown = await first.api('POST', `/api/folders/${alpha.id}/move`, { direction: 'down' });
  assert.equal(movedDown.value.moved, true);
  assert.deepEqual(movedDown.value.folders.map((folder) => folder.id), [gamma.id, beta.id, alpha.id]);
  await first.service.close();
  const second = await connect(t, paths);
  const listed = await second.api('GET', '/api/folders');
  assert.deepEqual(listed.value.folders.map((folder) => folder.id), [gamma.id, beta.id, alpha.id]);
  const stored = JSON.parse(await readFile(paths.desktopFolders, 'utf8'));
  assert.deepEqual(stored.folders.map((folder) => folder.id), [gamma.id, beta.id, alpha.id]);
});

test('folder store bounds names, capacity, corrupt files, and legacy session records', async (t) => {
  const root = await createScratch('nna-desktop-folder-store-');
  t.after(() => disposeScratch(root));
  const foldersPath = join(root, 'sidebar-folders.json');
  const empty = await new DesktopFolderStore({ path: foldersPath }).initialize();
  assert.deepEqual(empty.list(), []);
  const many = Array.from({ length: 100 }, (_, index) => ({
    id: `fld_${index}`, name: `Folder ${index}`, createdAt: 1, updatedAt: 1,
  }));
  await writeFile(foldersPath, JSON.stringify({ version: 1, folders: many }));
  const full = await new DesktopFolderStore({ path: foldersPath }).initialize();
  assert.equal(full.list().length, 100);
  await assert.rejects(() => full.create('One more'), { code: 'desktop_folder_capacity' });
  await assert.rejects(() => full.move('fld_0', 'sideways'), { code: 'desktop_folder_invalid' });
  await assert.rejects(() => full.move('fld_missing', 'up'), { code: 'desktop_folder_missing' });
  const topEdge = await full.move('fld_0', 'up');
  assert.equal(topEdge.moved, false);
  const bottomEdge = await full.move('fld_99', 'down');
  assert.equal(bottomEdge.moved, false);
  const moved = await full.move('fld_1', 'up');
  assert.equal(moved.moved, true);
  assert.deepEqual(moved.folders.slice(0, 3).map((folder) => folder.id), ['fld_1', 'fld_0', 'fld_2']);
  const reloaded = await new DesktopFolderStore({ path: foldersPath }).initialize();
  assert.deepEqual(reloaded.list().slice(0, 3).map((folder) => folder.id), ['fld_1', 'fld_0', 'fld_2']);
  await writeFile(foldersPath, '{ not json');
  await assert.rejects(() => new DesktopFolderStore({ path: foldersPath }).initialize(), { code: 'desktop_folders_invalid' });
  await writeFile(foldersPath, JSON.stringify({ version: 1, folders: [{ id: 'bad id', name: 'X' }] }));
  await assert.rejects(() => new DesktopFolderStore({ path: foldersPath }).initialize(), { code: 'desktop_folders_invalid' });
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
  assert.equal(store.get('ses_old').folderId, null);
});

test('client folder actions map to folder and session endpoints and report failures', async () => {
  const prior = {
    folders: state.folders, sessions: state.sessions, dialogs: state.dialogs,
    selectedId: state.selectedId, sessionData: state.sessionData,
  };
  const calls = [];
  const toasts = [];
  let rendered = 0;
  let menuClosed = 0;
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const folder = { id: 'fld_alpha', name: 'Alpha', createdAt: 1, updatedAt: 1 };
  const sessionOne = { id: 'ses_one', title: 'One', destination: { kind: 'chats' }, workState: 'open', folderId: null };
  const sessionTwo = { id: 'ses_two', title: 'Two', destination: { kind: 'chats' }, workState: 'open', folderId: 'fld_alpha' };
  state.folders = [folder];
  state.sessions = [sessionOne, sessionTwo];
  state.dialogs = null;
  state.selectedId = null;
  state.sessionData = new Map();
  const app = {
    state,
    api: {
      async post(path, body) {
        calls.push(['post', path, body]);
        if (path === '/api/folders') {
          if (body.name === 'Duplicate') throw new Error('a folder with that name already exists');
          return { folder: { ...folder, id: 'fld_beta', name: body.name }, folders: [folder, { ...folder, id: 'fld_beta', name: body.name }] };
        }
        if (body.folderId === 'bad') throw new Error('folder write failed');
        return { session: { ...sessionOne, folderId: body.folderId } };
      },
      async patch(path, body) {
        calls.push(['patch', path, body]);
        return { folder: { ...folder, name: body.name }, folders: [{ ...folder, name: body.name }] };
      },
      async delete(path) {
        calls.push(['delete', path]);
        return { removed: folder, folders: [] };
      },
    },
    actions,
    renderAll: () => { rendered += 1; },
    renderDialogs: () => { rendered += 1; },
    closeSessionMenu: () => { menuClosed += 1; },
  };
  installFolderActions(app, actions);
  try {
    actions.openCreateFolderDialog();
    assert.equal(state.dialogs.type, 'folder');
    assert.equal(state.dialogs.mode, 'create');
    await actions.saveFolderDialog(' Beta ');
    assert.deepEqual(calls[0], ['post', '/api/folders', { name: 'Beta' }]);
    assert.equal(state.folders.length, 2);
    assert.equal(state.dialogs, null);
    assert.deepEqual(toasts.at(-1), { message: 'Folder created.', tone: 'neutral' });
    actions.openCreateFolderDialog();
    await actions.saveFolderDialog('   ');
    assert.deepEqual(toasts.at(-1), { message: 'Enter a folder name.', tone: 'error' });
    await actions.saveFolderDialog('Duplicate');
    assert.deepEqual(toasts.at(-1), { message: 'a folder with that name already exists', tone: 'error' });
    assert.notEqual(state.dialogs, null);
    actions.openRenameFolderDialog('fld_alpha');
    assert.equal(state.dialogs.mode, 'rename');
    assert.equal(state.dialogs.name, 'Alpha');
    await actions.saveFolderDialog('Gamma');
    assert.deepEqual(calls.at(-1), ['patch', '/api/folders/fld_alpha', { name: 'Gamma' }]);
    assert.deepEqual(toasts.at(-1), { message: 'Folder renamed.', tone: 'neutral' });
    const menuBefore = menuClosed;
    const renderBefore = rendered;
    await actions.setSessionFolder('ses_one', 'fld_alpha');
    assert.deepEqual(calls.at(-1), ['post', '/api/sessions/ses_one/folder', { folderId: 'fld_alpha' }]);
    assert.equal(state.sessions[0].folderId, 'fld_alpha');
    assert.equal(menuClosed, menuBefore + 1);
    assert.equal(rendered, renderBefore + 1);
    assert.deepEqual(toasts.at(-1), { message: 'Moved to Gamma.', tone: 'neutral' });
    await actions.setSessionFolder('ses_one', null);
    assert.equal(state.sessions[0].folderId, null);
    assert.deepEqual(toasts.at(-1), { message: 'Removed from folder.', tone: 'neutral' });
    await actions.setSessionFolder('ses_one', 'bad');
    assert.deepEqual(toasts.at(-1), { message: 'folder write failed', tone: 'error' });
    actions.openDeleteFolderDialog('fld_alpha');
    assert.equal(state.dialogs.type, 'deleteFolder');
    assert.equal(state.dialogs.count, 1);
    await actions.deleteFolder('fld_alpha');
    assert.deepEqual(calls.at(-1), ['delete', '/api/folders/fld_alpha']);
    assert.deepEqual(state.folders, []);
    assert.equal(state.sessions.every((item) => item.folderId === null), true);
    assert.equal(state.dialogs, null);
    assert.deepEqual(toasts.at(-1), { message: 'Folder deleted. Sessions moved to their usual sections.', tone: 'neutral' });
  } finally {
    state.folders = prior.folders;
    state.sessions = prior.sessions;
    state.dialogs = prior.dialogs;
    state.selectedId = prior.selectedId;
    state.sessionData = prior.sessionData;
  }
});

test('client folder move action persists order and reports success and failure', async () => {
  const prior = { folders: state.folders };
  const calls = [];
  const toasts = [];
  let menuClosed = 0;
  let rendered = 0;
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const alpha = { id: 'fld_alpha', name: 'Alpha' };
  const beta = { id: 'fld_beta', name: 'Beta' };
  state.folders = [alpha, beta];
  let serverFolders = [alpha, beta];
  const app = {
    state,
    api: {
      async post(path, body) {
        calls.push(['post', path, body]);
        if (body.direction === 'down' && path.endsWith('/fld_beta/move')) throw new Error('move failed');
        const id = path.split('/')[3];
        const index = serverFolders.findIndex((folder) => folder.id === id);
        const target = body.direction === 'up' ? index - 1 : index + 1;
        if (target < 0 || target >= serverFolders.length) return { moved: false, folders: serverFolders };
        const next = [...serverFolders];
        next[index] = serverFolders[target];
        next[target] = serverFolders[index];
        serverFolders = next;
        return { moved: true, folders: serverFolders };
      },
    },
    actions,
    renderAll: () => { rendered += 1; },
    closeSessionMenu: () => { menuClosed += 1; },
  };
  installFolderActions(app, actions);
  try {
    await actions.moveFolder('fld_beta', 'up');
    assert.deepEqual(calls.at(-1), ['post', '/api/folders/fld_beta/move', { direction: 'up' }]);
    assert.deepEqual(state.folders.map((folder) => folder.id), ['fld_beta', 'fld_alpha']);
    assert.equal(menuClosed, 1);
    assert.equal(rendered, 1);
    assert.deepEqual(toasts.at(-1), { message: 'Folder moved up.', tone: 'neutral' });
    await actions.moveFolder('fld_beta', 'up');
    assert.deepEqual(toasts.at(-1), { message: 'Folder is already first.', tone: 'neutral' });
    await actions.moveFolder('fld_beta', 'down');
    assert.deepEqual(toasts.at(-1), { message: 'move failed', tone: 'error' });
    assert.deepEqual(state.folders.map((folder) => folder.id), ['fld_beta', 'fld_alpha']);
    const callCount = calls.length;
    await actions.moveFolder('fld_missing', 'up');
    assert.equal(calls.length, callCount);
  } finally {
    state.folders = prior.folders;
  }
});
