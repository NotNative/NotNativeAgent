// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopFolderStore, folderMatchesSession } from '../src/desktop/service/folders.js';
import { sidebarModel, visibleSidebarSessions } from '../src/desktop/client/js/sidebar-model.js';
import { installFolderActions } from '../src/desktop/client/js/actions-folders.js';
import {
  folderAppliesToSession, folderPath, folderProjectId, folderSelectChoices, foldersForSession,
  foldersForSessions, flattenFolders,
} from '../src/desktop/client/js/folders-model.js';
import { resolveFolderDrop, resolveFolderRootDrop } from '../src/desktop/client/js/sidebar-dnd.js';
import { renderDialogs } from '../src/desktop/client/js/dialogs.js';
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
  const root = await createScratch('nna-desktop-project-folders-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  const secondDir = join(root, 'second');
  await mkdir(projectDir, { recursive: true });
  await mkdir(secondDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1,
    persistence: 'durable',
    workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  return { root, projectDir, secondDir, paths };
}

async function connect(t, paths) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory: replyProvider(), engineClass: TypedSessionEngine,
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

function createFakeDom() {
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super();
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.disabled = false;
      this.innerHTML = '';
      this.style = { setProperty() {} };
      const setClasses = (classes) => {
        this.className = [...classes].join(' ');
      };
      const getClasses = () => new Set(String(this.className).split(/\s+/u).filter(Boolean));
      this.classList = {
        add: (...names) => {
          const classes = getClasses();
          for (const name of names) classes.add(name);
          setClasses(classes);
        },
        remove: (...names) => {
          const classes = getClasses();
          for (const name of names) classes.delete(name);
          setClasses(classes);
        },
        toggle: (name, force) => {
          const classes = getClasses();
          const active = force === undefined ? !classes.has(name) : Boolean(force);
          if (active) classes.add(name);
          else classes.delete(name);
          setClasses(classes);
          return active;
        },
        contains: (name) => getClasses().has(name),
      };
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    querySelector() {
      return null;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    createElement: (tag) => new FakeElement(tag),
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

test('project-scoped folders stay scoped in sidebar model, helpers, and drag placement', () => {
  const projects = [
    { id: 'project_a', name: 'Alpha', directory: '/alpha' },
    { id: 'project_b', name: 'Beta', directory: '/beta' },
  ];
  const folders = [
    { id: 'fld_global', name: 'Global', parentId: null },
    { id: 'fld_legacy', name: 'Legacy' },
    { id: 'fld_a', name: 'Release', parentId: null, projectId: 'project_a' },
    { id: 'fld_a_child', name: 'Child', parentId: 'fld_a', projectId: 'project_a' },
    { id: 'fld_b', name: 'Release', parentId: null, projectId: 'project_b' },
    { id: 'fld_orphan', name: 'Orphan', parentId: null, projectId: 'project_missing' },
  ];
  const sessions = [
    session('global_chat', { kind: 'chats' }, 'open', { folderId: 'fld_global' }),
    session('a_open', { kind: 'project', projectId: 'project_a' }, 'open', { folderId: 'fld_a' }),
    session('a_child', { kind: 'project', projectId: 'project_a' }, 'done', { folderId: 'fld_a_child' }),
    session('a_done', { kind: 'project', projectId: 'project_a' }, 'done'),
    session('a_active', { kind: 'project', projectId: 'project_a' }, 'open'),
    session('b_done', { kind: 'project', projectId: 'project_b' }, 'done', { folderId: 'fld_b' }),
    session('chat_misfiled', { kind: 'chats' }, 'open', { folderId: 'fld_a' }),
    session('orphan_scope', { kind: 'project', projectId: 'project_a' }, 'open', { folderId: 'fld_orphan' }),
  ];
  const model = sidebarModel(sessions, projects, folders);
  assert.deepEqual(model.folderGroups.map((group) => group.folder.id), ['fld_global', 'fld_legacy']);
  assert.deepEqual(model.folderGroups[0].sessions.map((item) => item.id), ['global_chat']);
  assert.deepEqual(model.projectGroups.map((group) => group.project.id), ['project_a', 'project_b']);
  assert.deepEqual(
    model.projectGroups[0].folderGroups.map((group) => [group.folder.id, group.sessions.map((item) => item.id)]),
    [['fld_a', ['a_open']]],
  );
  assert.deepEqual(
    model.projectGroups[0].folderGroups[0].children.map((group) => [group.folder.id, group.sessions.map((item) => item.id)]),
    [['fld_a_child', ['a_child']]],
  );
  assert.deepEqual(model.projectGroups[0].sessions.map((item) => item.id), ['a_done']);
  assert.deepEqual(model.projectGroups[1].folderGroups[0].sessions.map((item) => item.id), ['b_done']);
  assert.deepEqual(model.active.map((item) => item.id).sort(), ['a_active', 'orphan_scope']);
  assert.deepEqual(model.chats.map((item) => item.id), ['chat_misfiled']);
  const visibleIds = visibleSidebarSessions(sessions, projects, folders).map((item) => item.id);
  assert.equal(new Set(visibleIds).size, visibleIds.length);
  assert.equal(visibleIds.includes('a_open'), true);
  assert.equal(visibleIds.includes('b_done'), true);
  assert.equal(folderProjectId(folders[0]), null);
  assert.equal(folderProjectId(folders[2]), 'project_a');
  assert.equal(folderAppliesToSession(folders[2], sessions[2]), true);
  assert.equal(folderAppliesToSession(folders[2], sessions[6]), false);
  assert.equal(folderMatchesSession({ projectId: 'project_a' }, sessions[2]), true);
  assert.equal(folderMatchesSession({ projectId: 'project_a' }, sessions[6]), false);
  assert.deepEqual(foldersForSession(folders, sessions[2]).map((folder) => folder.id), [
    'fld_global', 'fld_legacy', 'fld_a', 'fld_a_child',
  ]);
  assert.deepEqual(foldersForSessions(folders, [sessions[2], sessions[5]]).map((folder) => folder.id), [
    'fld_global', 'fld_legacy',
  ]);
  assert.deepEqual(folderSelectChoices(folders, new Set(), 'project_a').map((item) => item.label), [
    'Release', 'Release / Child',
  ]);
  assert.deepEqual(folderSelectChoices(folders).map((item) => item.label), ['Global', 'Legacy']);
  assert.equal(folderPath(folders, 'fld_a_child'), 'Release / Child');
  assert.deepEqual(flattenFolders(folders.filter((folder) => folderProjectId(folder) === 'project_b')).map((item) => item.folder.id), ['fld_b']);
  assert.deepEqual(resolveFolderDrop(folders, 'fld_a', 'fld_global', 'before'), null);
  assert.deepEqual(resolveFolderDrop(folders, 'fld_a_child', 'fld_a', 'after'), {
    parentId: null, beforeId: null, changed: true,
  });
  assert.equal(resolveFolderRootDrop(folders, 'fld_a', null), null);
  assert.deepEqual(resolveFolderRootDrop(folders, 'fld_a', 'project_a'), { parentId: null, beforeId: null, changed: false });
});

test('project folder endpoints enforce scope, validation, bulk failures, cascade cleanup, and restart', async (t) => {
  const { projectDir, secondDir, paths } = await createPaths(t);
  const first = await connect(t, paths);
  const p1 = (await first.api('POST', '/api/projects', { directory: projectDir, name: 'One' })).value.project;
  const p2 = (await first.api('POST', '/api/projects', { directory: secondDir, name: 'Two' })).value.project;
  const unauthenticated = await fetch(`${first.base}/api/folders`);
  assert.equal(unauthenticated.status, 401);
  for (const body of [
    { name: 'Bad', projectId: 'bad id' },
    { name: 'Bad', projectId: 7 },
    { name: 'Bad', projectId: null, extra: true },
  ]) {
    const response = await first.api('POST', '/api/folders', body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_folder_invalid');
  }
  const unknownProject = await first.api('POST', '/api/folders', { name: 'Bad', projectId: 'project_missing' });
  assert.equal(unknownProject.status, 404);
  assert.equal(unknownProject.value.error.code, 'desktop_project_missing');
  const globalFolder = (await first.api('POST', '/api/folders', { name: 'Release' })).value.folder;
  assert.equal(globalFolder.projectId, null);
  const a1Res = await first.api('POST', '/api/folders', { name: 'Release', projectId: p1.id });
  assert.equal(a1Res.status, 201);
  assert.equal(a1Res.value.folder.projectId, p1.id);
  const a1 = a1Res.value.folder;
  const duplicate = await first.api('POST', '/api/folders', { name: ' release ', projectId: p1.id });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.value.error.code, 'desktop_folder_exists');
  const b1 = (await first.api('POST', '/api/folders', { name: 'Release', projectId: p2.id })).value.folder;
  assert.equal(b1.projectId, p2.id);
  const a2 = (await first.api('POST', '/api/folders', { name: 'Ship', projectId: p1.id })).value.folder;
  const child = await first.api('POST', '/api/folders', { name: 'Child', parentId: a1.id });
  assert.equal(child.status, 201);
  assert.equal(child.value.folder.projectId, p1.id);
  const explicitChild = await first.api('POST', '/api/folders', {
    name: 'Child Two', parentId: a1.id, projectId: p1.id,
  });
  assert.equal(explicitChild.value.folder.projectId, p1.id);
  const wrongChildScope = await first.api('POST', '/api/folders', {
    name: 'Cross', parentId: a1.id, projectId: p2.id,
  });
  assert.equal(wrongChildScope.status, 400);
  assert.equal(wrongChildScope.value.error.code, 'desktop_folder_scope');
  const globalParentScoped = await first.api('POST', '/api/folders', {
    name: 'Cross Two', parentId: globalFolder.id, projectId: p1.id,
  });
  assert.equal(globalParentScoped.value.error.code, 'desktop_folder_scope');
  const wrongReparent = await first.api('POST', `/api/folders/${a2.id}/parent`, { parentId: b1.id });
  assert.equal(wrongReparent.status, 400);
  assert.equal(wrongReparent.value.error.code, 'desktop_folder_scope');
  const wrongPlaceParent = await first.api('POST', `/api/folders/${a2.id}/place`, { parentId: b1.id, beforeId: null });
  assert.equal(wrongPlaceParent.value.error.code, 'desktop_folder_scope');
  const wrongPlaceBefore = await first.api('POST', `/api/folders/${a2.id}/place`, {
    parentId: null, beforeId: globalFolder.id,
  });
  assert.equal(wrongPlaceBefore.status, 400);
  assert.equal(wrongPlaceBefore.value.error.code, 'desktop_folder_invalid');
  const movedUp = await first.api('POST', `/api/folders/${a2.id}/move`, { direction: 'up' });
  assert.equal(movedUp.value.moved, true);
  assert.deepEqual(
    movedUp.value.folders.filter((folder) => folder.parentId === null && folder.projectId === p1.id).map((folder) => folder.id),
    [a2.id, a1.id],
  );
  assert.deepEqual(
    movedUp.value.folders.filter((folder) => folder.parentId === null && folder.projectId === null).map((folder) => folder.id),
    [globalFolder.id],
  );
  const chat = (await first.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Chat' })).value.session;
  const one = (await first.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: p1.id }, title: 'One',
  })).value.session;
  const two = (await first.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: p2.id }, title: 'Two',
  })).value.session;
  const chatScoped = await first.api('POST', `/api/sessions/${chat.id}/folder`, { folderId: a1.id });
  assert.equal(chatScoped.status, 400);
  assert.equal(chatScoped.value.error.code, 'desktop_folder_scope');
  const wrongProject = await first.api('POST', `/api/sessions/${two.id}/folder`, { folderId: a1.id });
  assert.equal(wrongProject.status, 400);
  assert.equal(wrongProject.value.error.code, 'desktop_folder_scope');
  const assigned = await first.api('POST', `/api/sessions/${one.id}/folder`, { folderId: a1.id });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.value.session.folderId, a1.id);
  const globalAssigned = await first.api('POST', `/api/sessions/${chat.id}/folder`, { folderId: globalFolder.id });
  assert.equal(globalAssigned.status, 200);
  const bulk = await first.api('POST', '/api/sessions/bulk', {
    action: 'folder', sessionIds: [one.id, chat.id, two.id], folderId: a1.id,
  });
  assert.equal(bulk.status, 200);
  assert.deepEqual(bulk.value.results.map((item) => item.ok), [true, false, false]);
  assert.equal(bulk.value.results[1].error.code, 'desktop_folder_scope');
  assert.equal(bulk.value.results[2].error.code, 'desktop_folder_scope');
  const events = [];
  const originalPublish = first.service.eventBus.publish.bind(first.service.eventBus);
  first.service.eventBus.publish = (type, payload) => {
    events.push({ type, payload });
    return originalPublish(type, payload);
  };
  const removed = await first.api('DELETE', `/api/projects/${p1.id}`);
  assert.equal(removed.status, 200);
  const afterDelete = await first.api('GET', '/api/folders');
  assert.deepEqual(
    afterDelete.value.folders.map((folder) => [folder.id, folder.projectId]),
    [[globalFolder.id, null], [b1.id, p2.id]],
  );
  const sessionsAfter = await first.api('GET', '/api/sessions');
  assert.equal(sessionsAfter.value.sessions.find((item) => item.id === one.id).folderId, null);
  assert.equal(sessionsAfter.value.sessions.find((item) => item.id === chat.id).folderId, globalFolder.id);
  assert.equal(events.some((event) => event.type === 'folders.changed'), true);
  await first.service.close();
  const second = await connect(t, paths);
  const listed = await second.api('GET', '/api/folders');
  assert.deepEqual(
    listed.value.folders.map((folder) => [folder.id, folder.projectId]),
    [[globalFolder.id, null], [b1.id, p2.id]],
  );
  const stored = JSON.parse(await readFile(paths.desktopFolders, 'utf8'));
  assert.equal(stored.folders.find((folder) => folder.id === b1.id).projectId, p2.id);
  assert.equal(stored.folders.find((folder) => folder.id === globalFolder.id).projectId, null);
});

test('folder store loads legacy scopes, rejects corrupt scope data, and removes project scopes', async (t) => {
  const root = await createScratch('nna-desktop-project-folder-store-');
  t.after(() => disposeScratch(root));
  const foldersPath = join(root, 'sidebar-folders.json');
  await writeFile(foldersPath, JSON.stringify({
    version: 1,
    folders: [{ id: 'fld_legacy', name: 'Legacy', createdAt: 1, updatedAt: 1 }],
  }));
  const legacy = await new DesktopFolderStore({ path: foldersPath }).initialize();
  assert.equal(legacy.list()[0].projectId, null);
  const store = await new DesktopFolderStore({ path: join(root, 'fresh.json') }).initialize();
  const global = await store.create('Release');
  const scoped = await store.create('Release', null, 'project_a');
  const other = await store.create('Release', null, 'project_b');
  assert.equal(scoped.projectId, 'project_a');
  assert.equal(other.projectId, 'project_b');
  await assert.rejects(() => store.create('Release', null, 'project_a'), { code: 'desktop_folder_exists' });
  const child = await store.create('Child', scoped.id);
  assert.equal(child.projectId, 'project_a');
  await assert.rejects(() => store.create('Bad', scoped.id, 'project_b'), { code: 'desktop_folder_scope' });
  await assert.rejects(() => store.setParent(other.id, scoped.id), { code: 'desktop_folder_scope' });
  await assert.rejects(() => store.place(other.id, { parentId: scoped.id, beforeId: null }), { code: 'desktop_folder_scope' });
  await assert.rejects(() => store.place(other.id, { parentId: null, beforeId: global.id }), { code: 'desktop_folder_invalid' });
  await assert.rejects(() => store.create('Bad', null, 'bad id'), { code: 'desktop_folder_invalid' });
  const removed = await store.removeProject('project_a');
  assert.deepEqual(removed.removedIds.sort(), [scoped.id, child.id].sort());
  assert.deepEqual(store.list().map((folder) => folder.id), [global.id, other.id]);
  const reloaded = await new DesktopFolderStore({ path: join(root, 'fresh.json') }).initialize();
  assert.deepEqual(reloaded.list().map((folder) => folder.id), [global.id, other.id]);
  const corruptCases = [
    [{ id: 'fld_a', name: 'A', projectId: 'bad id' }],
    [{ id: 'fld_a', name: 'A', projectId: 7 }],
    [{ id: 'fld_a', name: 'A', projectId: 'project_a', parentId: 'fld_g', createdAt: 1, updatedAt: 1 },
      { id: 'fld_g', name: 'G', projectId: null }],
  ];
  for (const [index, folders] of corruptCases.entries()) {
    const path = join(root, `corrupt-${index}.json`);
    await writeFile(path, JSON.stringify({ version: 1, folders }));
    await assert.rejects(() => new DesktopFolderStore({ path }).initialize(), { code: 'desktop_folders_invalid' });
  }
});

test('client folder actions and dialogs stay within the selected project scope', async () => {
  const prior = {
    folders: state.folders, sessions: state.sessions, dialogs: state.dialogs,
    projects: state.projects, selectedId: state.selectedId, sessionData: state.sessionData,
  };
  const dom = createFakeDom();
  const calls = [];
  const toasts = [];
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const globalFolder = { id: 'fld_global', name: 'Global', parentId: null, projectId: null };
  const aRoot = { id: 'fld_a', name: 'Release', parentId: null, projectId: 'project_a' };
  const aChild = { id: 'fld_a_child', name: 'Child', parentId: 'fld_a', projectId: 'project_a' };
  const bRoot = { id: 'fld_b', name: 'Release', parentId: null, projectId: 'project_b' };
  state.projects = [
    { id: 'project_a', name: 'Alpha', directory: '/alpha' },
    { id: 'project_b', name: 'Beta', directory: '/beta' },
  ];
  state.folders = [globalFolder, aRoot, aChild, bRoot];
  state.sessions = [
    session('ses_a', { kind: 'project', projectId: 'project_a' }, 'open'),
  ];
  state.dialogs = null;
  state.selectedId = null;
  state.sessionData = new Map();
  const app = {
    state,
    api: {
      async post(path, body) {
        calls.push(['post', path, body]);
        if (path === '/api/folders') {
          const folder = { id: 'fld_new', name: body.name, parentId: body.parentId ?? null, projectId: body.projectId ?? null };
          return { folder, folders: [...state.folders, folder] };
        }
        return { session: { ...state.sessions[0], folderId: body.folderId } };
      },
      async patch(path, body) {
        calls.push(['patch', path, body]);
        return { folder: { ...aRoot, name: body.name }, folders: state.folders };
      },
      async delete(path) {
        calls.push(['delete', path]);
        return { removed: globalFolder, folders: [] };
      },
    },
    actions,
    renderAll() {},
    renderDialogs() {},
    closeSessionMenu() {},
  };
  installFolderActions(app, actions);
  try {
    actions.openCreateFolderDialog(null, 'project_a');
    assert.equal(state.dialogs.projectId, 'project_a');
    await actions.saveFolderDialog('New');
    assert.deepEqual(calls.at(-1), ['post', '/api/folders', { name: 'New', projectId: 'project_a' }]);
    actions.openCreateFolderDialog(aRoot.id);
    assert.equal(state.dialogs.projectId, 'project_a');
    await actions.saveFolderDialog('Sub');
    assert.deepEqual(calls.at(-1), ['post', '/api/folders', {
      name: 'Sub', parentId: 'fld_a', projectId: 'project_a',
    }]);
    actions.openCreateFolderDialog();
    assert.equal(state.dialogs.projectId, null);
    await actions.saveFolderDialog('Plain');
    assert.deepEqual(calls.at(-1), ['post', '/api/folders', { name: 'Plain' }]);
    state.folders = [globalFolder, aRoot, aChild, bRoot];
    state.dialogs = { type: 'folder', mode: 'create', name: '', parentId: null, projectId: 'project_a' };
    const dialogRoot = dom.createElement('div');
    renderDialogs(dialogRoot, app);
    const optionValues = findAll(dialogRoot, (node) => node.tagName === 'option').map((node) => node.value);
    assert.deepEqual(optionValues, ['', 'fld_a', 'fld_a_child']);
    state.dialogs = { type: 'moveFolder', folderId: 'fld_a_child', name: 'Child', parentId: 'fld_a' };
    const moveRoot = dom.createElement('div');
    renderDialogs(moveRoot, app);
    const moveOptions = findAll(moveRoot, (node) => node.tagName === 'option').map((node) => node.value);
    assert.deepEqual(moveOptions, ['', 'fld_a']);
  } finally {
    state.folders = prior.folders;
    state.sessions = prior.sessions;
    state.dialogs = prior.dialogs;
    state.projects = prior.projects;
    state.selectedId = prior.selectedId;
    state.sessionData = prior.sessionData;
    dom.restore();
  }
  assert.equal(toasts.some((toast) => toast.tone === 'error'), false);
});
