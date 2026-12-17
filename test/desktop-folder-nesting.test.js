// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopFolderStore } from '../src/desktop/service/folders.js';
import { sidebarModel } from '../src/desktop/client/js/sidebar-model.js';
import { installFolderActions } from '../src/desktop/client/js/actions-folders.js';
import { folderPath, folderSelectChoices, folderSubtreeIds, flattenFolders } from '../src/desktop/client/js/folders-model.js';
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
  const root = await createScratch('nna-desktop-folder-nesting-');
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

test('sidebar model nests folders, keeps one-row filing, and handles orphan and cycle data', () => {
  const folders = [
    { id: 'fld_a', name: 'Alpha', parentId: null },
    { id: 'fld_child', name: 'Child', parentId: 'fld_a' },
    { id: 'fld_grand', name: 'Grand', parentId: 'fld_child' },
    { id: 'fld_b', name: 'Beta', parentId: null },
    { id: 'fld_orphan', name: 'Orphan', parentId: 'fld_missing' },
    { id: 'fld_c1', name: 'Cycle 1', parentId: 'fld_c2' },
    { id: 'fld_c2', name: 'Cycle 2', parentId: 'fld_c1' },
  ];
  const inRoot = session('in_root', { kind: 'chats' }, 'open', { folderId: 'fld_a' });
  const inChild = session('in_child', { kind: 'chats' }, 'open', { folderId: 'fld_child' });
  const inGrand = session('in_grand', { kind: 'project', projectId: 'p1' }, 'done', { folderId: 'fld_grand' });
  const pinned = session('pinned', { kind: 'chats' }, 'open', { folderId: 'fld_child', pinnedAt: 10 });
  const model = sidebarModel([inRoot, inChild, inGrand, pinned], [{ id: 'p1', name: 'One' }], folders);
  assert.deepEqual(model.folderGroups.map((group) => group.folder.id), [
    'fld_a', 'fld_b', 'fld_orphan', 'fld_c1',
  ]);
  assert.deepEqual(model.folderGroups[3].children.map((group) => group.folder.id), ['fld_c2']);
  const alpha = model.folderGroups[0];
  assert.deepEqual(alpha.sessions.map((item) => item.id), ['in_root']);
  assert.deepEqual(alpha.children.map((group) => group.folder.id), ['fld_child']);
  assert.deepEqual(alpha.children[0].sessions.map((item) => item.id), ['in_child']);
  assert.deepEqual(alpha.children[0].children[0].sessions.map((item) => item.id), ['in_grand']);
  assert.deepEqual(model.pinned.map((item) => item.id), ['pinned']);
  const visibleIds = [
    ...model.pinned, ...model.active, ...model.chats,
    ...flattenFolderSessionIds(model.folderGroups),
  ];
  assert.equal(new Set(visibleIds).size, visibleIds.length);
  assert.equal(visibleIds.includes('in_child'), true);
  assert.equal(visibleIds.includes('in_grand'), true);
  assert.deepEqual(flattenFolders(folders).map((item) => [item.folder.id, item.depth])[1], ['fld_child', 1]);
  assert.equal(folderPath(folders, 'fld_grand'), 'Alpha / Child / Grand');
  assert.deepEqual([...folderSubtreeIds(folders, 'fld_a')].sort(), ['fld_a', 'fld_child', 'fld_grand']);
  assert.deepEqual(
    folderSelectChoices(folders, folderSubtreeIds(folders, 'fld_a')).map((item) => item.label),
    ['Beta', 'Orphan', 'Cycle 1', 'Cycle 1 / Cycle 2'],
  );
});

function flattenFolderSessionIds(groups) {
  const ids = [];
  const stack = [...groups];
  while (stack.length > 0) {
    const group = stack.pop();
    for (const item of group.sessions) {
      ids.push(item.id);
    }
    stack.push(...(group.children ?? []));
  }
  return ids;
}

test('nested folder endpoints validate parents, cycles, depth, sibling order, cascade delete, and restart', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const unauthenticated = await fetch(`${first.base}/api/folders/fld_missing/parent`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const alphaRes = await first.api('POST', '/api/folders', { name: 'Alpha' });
  assert.equal(alphaRes.status, 201);
  assert.equal(alphaRes.value.folder.parentId, null);
  const alpha = alphaRes.value.folder;
  for (const body of [{ name: 'X', parentId: 'bad id' }, { name: 'X', parentId: 7 }, { name: 'X', extra: true }]) {
    const response = await first.api('POST', '/api/folders', body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_folder_invalid');
  }
  const missingParent = await first.api('POST', '/api/folders', { name: 'X', parentId: 'fld_missing' });
  assert.equal(missingParent.status, 404);
  assert.equal(missingParent.value.error.code, 'desktop_folder_missing');
  const childRes = await first.api('POST', '/api/folders', { name: 'Child', parentId: alpha.id });
  assert.equal(childRes.status, 201);
  assert.equal(childRes.value.folder.parentId, alpha.id);
  const child = childRes.value.folder;
  const grandRes = await first.api('POST', '/api/folders', { name: 'Grand', parentId: child.id });
  assert.equal(grandRes.status, 201);
  const grand = grandRes.value.folder;
  const beta = (await first.api('POST', '/api/folders', { name: 'Beta' })).value.folder;
  const gamma = (await first.api('POST', '/api/folders', { name: 'Gamma' })).value.folder;
  const movedRoot = await first.api('POST', `/api/folders/${gamma.id}/move`, { direction: 'up' });
  assert.equal(movedRoot.status, 200);
  assert.equal(movedRoot.value.moved, true);
  assert.deepEqual(
    movedRoot.value.folders.filter((folder) => folder.parentId === null).map((folder) => folder.id),
    [alpha.id, gamma.id, beta.id],
  );
  const edgeChild = await first.api('POST', `/api/folders/${child.id}/move`, { direction: 'down' });
  assert.equal(edgeChild.value.moved, false);
  const childTwo = (await first.api('POST', '/api/folders', { name: 'Child Two', parentId: alpha.id })).value.folder;
  const movedSibling = await first.api('POST', `/api/folders/${child.id}/move`, { direction: 'down' });
  assert.equal(movedSibling.value.moved, true);
  assert.deepEqual(
    movedSibling.value.folders.filter((folder) => folder.parentId === alpha.id).map((folder) => folder.id),
    [childTwo.id, child.id],
  );
  const wrongParentMethod = await first.api('GET', `/api/folders/${child.id}/parent`);
  assert.equal(wrongParentMethod.status, 405);
  for (const body of [{}, { parentId: 'bad id' }, { parentId: null, extra: true }]) {
    const response = await first.api('POST', `/api/folders/${child.id}/parent`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_folder_invalid');
  }
  const missingFolder = await first.api('POST', '/api/folders/fld_missing/parent', { parentId: null });
  assert.equal(missingFolder.status, 404);
  assert.equal(missingFolder.value.error.code, 'desktop_folder_missing');
  const missingParentUpdate = await first.api('POST', `/api/folders/${child.id}/parent`, { parentId: 'fld_missing' });
  assert.equal(missingParentUpdate.status, 404);
  const selfParent = await first.api('POST', `/api/folders/${alpha.id}/parent`, { parentId: alpha.id });
  assert.equal(selfParent.status, 400);
  assert.equal(selfParent.value.error.code, 'desktop_folder_cycle');
  const cycle = await first.api('POST', `/api/folders/${alpha.id}/parent`, { parentId: grand.id });
  assert.equal(cycle.status, 400);
  assert.equal(cycle.value.error.code, 'desktop_folder_cycle');
  const reparented = await first.api('POST', `/api/folders/${beta.id}/parent`, { parentId: alpha.id });
  assert.equal(reparented.status, 200);
  assert.equal(reparented.value.moved, true);
  assert.equal(reparented.value.folder.parentId, alpha.id);
  const sameParent = await first.api('POST', `/api/folders/${beta.id}/parent`, { parentId: alpha.id });
  assert.equal(sameParent.value.moved, false);
  const topLevel = await first.api('POST', `/api/folders/${beta.id}/parent`, { parentId: null });
  assert.equal(topLevel.value.moved, true);
  assert.equal(topLevel.value.folder.parentId, null);
  let chainParent = grand;
  let deepest = grand;
  for (let level = 4; level <= 8; level += 1) {
    const created = await first.api('POST', '/api/folders', { name: `Level ${level}`, parentId: chainParent.id });
    assert.equal(created.status, 201);
    chainParent = created.value.folder;
    deepest = created.value.folder;
  }
  const tooDeep = await first.api('POST', '/api/folders', { name: 'Level 9', parentId: chainParent.id });
  assert.equal(tooDeep.status, 400);
  assert.equal(tooDeep.value.error.code, 'desktop_folder_depth');
  const sessions = [];
  for (const folderId of [alpha.id, child.id, grand.id, deepest.id]) {
    const created = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: `Chat ${folderId}` });
    const sessionId = created.value.session.id;
    const assigned = await first.api('POST', `/api/sessions/${sessionId}/folder`, { folderId });
    assert.equal(assigned.value.session.folderId, folderId);
    sessions.push(sessionId);
  }
  const deleted = await first.api('DELETE', `/api/folders/${alpha.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.value.removed.id, alpha.id);
  assert.equal(deleted.value.removedIds.includes(childTwo.id), true);
  assert.equal(deleted.value.removedIds.includes(deepest.id), true);
  assert.deepEqual(deleted.value.folders.map((folder) => folder.id), [gamma.id, beta.id]);
  const listedSessions = await first.api('GET', '/api/sessions');
  for (const sessionId of sessions) {
    assert.equal(listedSessions.value.sessions.find((item) => item.id === sessionId).folderId, null);
  }
  const parent = await first.api('POST', '/api/folders', { name: 'Parent' });
  const nested = await first.api('POST', '/api/folders', { name: 'Nested', parentId: parent.value.folder.id });
  assert.equal(nested.status, 201);
  await first.service.close();
  const second = await connect(t, paths);
  const listedFolders = await second.api('GET', '/api/folders');
  assert.equal(listedFolders.value.folders.find((folder) => folder.id === nested.value.folder.id).parentId, parent.value.folder.id);
  const stored = JSON.parse(await readFile(paths.desktopFolders, 'utf8'));
  assert.equal(stored.folders.find((folder) => folder.id === nested.value.folder.id).parentId, parent.value.folder.id);
});

test('folder store rejects invalid hierarchies, loads legacy files, and enforces depth and cycle bounds', async (t) => {
  const root = await createScratch('nna-desktop-folder-nesting-store-');
  t.after(() => disposeScratch(root));
  const foldersPath = join(root, 'sidebar-folders.json');
  await writeFile(foldersPath, JSON.stringify({
    version: 1,
    folders: [{ id: 'fld_legacy', name: 'Legacy', createdAt: 1, updatedAt: 1 }],
  }));
  const legacy = await new DesktopFolderStore({ path: foldersPath }).initialize();
  assert.equal(legacy.list()[0].parentId, null);
  const store = await new DesktopFolderStore({ path: join(root, 'fresh.json') }).initialize();
  const first = await store.create('Root');
  const child = await store.create('Child', first.id);
  const grand = await store.create('Grand', child.id);
  assert.equal(grand.parentId, child.id);
  await assert.rejects(() => store.setParent(first.id, 'fld_missing'), { code: 'desktop_folder_missing' });
  await assert.rejects(() => store.setParent(first.id, 'bad id'), { code: 'desktop_folder_invalid' });
  await assert.rejects(() => store.setParent(first.id, first.id), { code: 'desktop_folder_cycle' });
  await assert.rejects(() => store.setParent(first.id, grand.id), { code: 'desktop_folder_cycle' });
  const noop = await store.setParent(child.id, first.id);
  assert.equal(noop.moved, false);
  let cursor = grand;
  for (let level = 4; level <= 8; level += 1) {
    cursor = await store.create(`Level ${level}`, cursor.id);
  }
  await assert.rejects(() => store.create('Level 9', cursor.id), { code: 'desktop_folder_depth' });
  const extraRoot = await store.create('Other Root');
  await assert.rejects(() => store.setParent(extraRoot.id, cursor.id), { code: 'desktop_folder_depth' });
  const anotherRoot = await store.create('Move Root');
  await assert.rejects(() => store.setParent(anotherRoot.id, cursor.id), { code: 'desktop_folder_depth' });
  const corruptCases = [
    { version: 1, folders: [{ id: 'fld_a', name: 'A', parentId: 'fld_missing' }] },
    { version: 1, folders: [{ id: 'fld_a', name: 'A', parentId: 'fld_a' }] },
    {
      version: 1,
      folders: [
        { id: 'fld_a', name: 'A', parentId: 'fld_b' },
        { id: 'fld_b', name: 'B', parentId: 'fld_a' },
      ],
    },
    { version: 1, folders: [{ id: 'fld_a', name: 'A', parentId: 'bad id' }] },
    {
      version: 1,
      folders: Array.from({ length: 9 }, (_, index) => ({
        id: `fld_${index}`,
        name: `Folder ${index}`,
        parentId: index === 0 ? null : `fld_${index - 1}`,
      })),
    },
  ];
  for (const [index, corrupt] of corruptCases.entries()) {
    const path = join(root, `corrupt-${index}.json`);
    await writeFile(path, JSON.stringify(corrupt));
    await assert.rejects(
      () => new DesktopFolderStore({ path }).initialize(),
      { code: 'desktop_folders_invalid' },
    );
  }
});

test('client folder actions create nested folders, reparent, move to top, and clear nested assignments on delete', async () => {
  const prior = {
    folders: state.folders, sessions: state.sessions, dialogs: state.dialogs,
    selectedId: state.selectedId, sessionData: state.sessionData,
  };
  const calls = [];
  const toasts = [];
  let rendered = 0;
  let menuClosed = 0;
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const alpha = { id: 'fld_alpha', name: 'Alpha', parentId: null };
  const child = { id: 'fld_child', name: 'Child', parentId: 'fld_alpha' };
  const grand = { id: 'fld_grand', name: 'Grand', parentId: 'fld_child' };
  let serverFolders = [alpha, child, grand];
  const sessions = [
    { id: 'ses_root', title: 'Root', destination: { kind: 'chats' }, workState: 'open', folderId: 'fld_alpha' },
    { id: 'ses_child', title: 'Child', destination: { kind: 'chats' }, workState: 'open', folderId: 'fld_child' },
    { id: 'ses_grand', title: 'Grand', destination: { kind: 'chats' }, workState: 'open', folderId: 'fld_grand' },
    { id: 'ses_none', title: 'None', destination: { kind: 'chats' }, workState: 'open', folderId: null },
  ];
  state.folders = serverFolders;
  state.sessions = sessions;
  state.dialogs = null;
  state.selectedId = null;
  state.sessionData = new Map();
  const app = {
    state,
    api: {
      async post(path, body) {
        calls.push(['post', path, body]);
        if (path === '/api/folders') {
          const folder = { id: 'fld_new', name: body.name, parentId: body.parentId ?? null };
          serverFolders = [...serverFolders, folder];
          return { folder, folders: serverFolders };
        }
        if (path === '/api/folders/fld_child/parent') {
          if (body.parentId === 'bad') throw new Error('parent failed');
          const target = body.parentId === null ? null : body.parentId;
          const prior = serverFolders.find((folder) => folder.id === 'fld_child');
          const moved = prior.parentId !== target;
          serverFolders = serverFolders.map((folder) => (
            folder.id === 'fld_child' ? { ...folder, parentId: target } : folder
          ));
          return { moved, folder: serverFolders.find((folder) => folder.id === 'fld_child'), folders: serverFolders };
        }
        return { moved: true, folders: serverFolders };
      },
      async delete(path) {
        calls.push(['delete', path]);
        return { removed: alpha, removedIds: ['fld_alpha', 'fld_child', 'fld_grand'], folders: [] };
      },
    },
    actions,
    renderAll: () => { rendered += 1; },
    renderDialogs: () => { rendered += 1; },
    closeSessionMenu: () => { menuClosed += 1; },
  };
  installFolderActions(app, actions);
  try {
    actions.openCreateFolderDialog('fld_alpha');
    assert.equal(state.dialogs.type, 'folder');
    assert.equal(state.dialogs.parentId, 'fld_alpha');
    await actions.saveFolderDialog('New Child');
    assert.deepEqual(calls.at(-1), ['post', '/api/folders', { name: 'New Child', parentId: 'fld_alpha' }]);
    assert.deepEqual(toasts.at(-1), { message: 'Folder created.', tone: 'neutral' });
    actions.openMoveFolderDialog('fld_child');
    assert.equal(state.dialogs.type, 'moveFolder');
    assert.equal(state.dialogs.parentId, 'fld_alpha');
    await actions.saveMoveFolderDialog(null);
    assert.deepEqual(calls.at(-1), ['post', '/api/folders/fld_child/parent', { parentId: null }]);
    assert.equal(state.dialogs, null);
    assert.equal(serverFolders.find((folder) => folder.id === 'fld_child').parentId, null);
    assert.deepEqual(toasts.at(-1), { message: 'Folder moved to top level.', tone: 'neutral' });
    actions.openMoveFolderDialog('fld_child');
    await actions.saveMoveFolderDialog('bad');
    assert.deepEqual(toasts.at(-1), { message: 'parent failed', tone: 'error' });
    assert.notEqual(state.dialogs, null);
    state.dialogs = null;
    const menuBefore = menuClosed;
    await actions.moveFolderToTop('fld_child');
    assert.deepEqual(calls.at(-1), ['post', '/api/folders/fld_child/parent', { parentId: null }]);
    assert.equal(menuClosed, menuBefore + 1);
    actions.openMoveFolderDialog('fld_child');
    await actions.saveMoveFolderDialog('fld_alpha');
    assert.deepEqual(toasts.at(-1), { message: 'Folder moved.', tone: 'neutral' });
    actions.openDeleteFolderDialog('fld_alpha');
    assert.equal(state.dialogs.type, 'deleteFolder');
    assert.equal(state.dialogs.count, 3);
    assert.equal(state.dialogs.childCount, 3);
    await actions.deleteFolder('fld_alpha');
    assert.deepEqual(calls.at(-1), ['delete', '/api/folders/fld_alpha']);
    assert.deepEqual(state.folders, []);
    assert.equal(state.sessions.every((item) => item.folderId === null), true);
    assert.deepEqual(toasts.at(-1), {
      message: 'Folder deleted. Sessions moved to their usual sections.', tone: 'neutral',
    });
  } finally {
    state.folders = prior.folders;
    state.sessions = prior.sessions;
    state.dialogs = prior.dialogs;
    state.selectedId = prior.selectedId;
    state.sessionData = prior.sessionData;
  }
});
