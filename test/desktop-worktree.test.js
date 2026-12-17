// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopSessionStore } from '../src/desktop/service/sessions.js';
import { installWorktreeActions } from '../src/desktop/client/js/actions-worktree.js';
import { renderChanges } from '../src/desktop/client/js/panels.js';
import { renderSidebar } from '../src/desktop/client/js/sidebar.js';
import { sessionWorktreeLabel, sidebarModel } from '../src/desktop/client/js/sidebar-model.js';
import { state } from '../src/desktop/client/js/state.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function startWorktreeFixture(t, options = {}) {
  const root = await createScratch('nna-desktop-worktree-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'durable', workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  const service = await startDesktopService({ paths, port: 0, providerFactory: replyProvider(), ...options });
  t.after(() => service.close().catch(() => undefined));
  const apiClient = await exchangeApi(service);
  const project = await apiClient.api('POST', '/api/projects', { directory: projectDir, name: 'Workspace' });
  return { root, paths, projectDir, service, apiClient, project: project.value.project };
}

async function exchangeApi(service) {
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
  return { base, headers, api };
}

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepo(cwd) {
  assert.equal(git(cwd, ['init', '-q']).status, 0);
  assert.equal(git(cwd, ['config', 'user.email', 'desktop@example.test']).status, 0);
  assert.equal(git(cwd, ['config', 'user.name', 'Desktop Test']).status, 0);
}

async function initCommittedRepo(cwd) {
  assert.equal(git(cwd, ['init', '-q']).status, 0);
  assert.equal(git(cwd, ['config', 'user.email', 'desktop@example.test']).status, 0);
  assert.equal(git(cwd, ['config', 'user.name', 'Desktop Test']).status, 0);
  await writeFile(join(cwd, 'README.md'), '# Base\n');
  assert.equal(git(cwd, ['add', '.']).status, 0);
  assert.equal(git(cwd, ['commit', '-qm', 'initial commit']).status, 0);
}

test('worktree sessions create, list, and expose workspace metadata for new and existing sessions', async (t) => {
  const fx = await startWorktreeFixture(t);
  await initCommittedRepo(fx.projectDir);
  const events = [];
  const originalPublish = fx.service.eventBus.publish.bind(fx.service.eventBus);
  fx.service.eventBus.publish = (type, payload) => {
    events.push({ type, payload });
    return originalPublish(type, payload);
  };
  const created = await fx.apiClient.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: fx.project.id }, worktree: { branch: 'feature/first' },
  });
  assert.equal(created.status, 201);
  const session = created.value.session;
  assert.equal(session.worktree.branch, 'feature/first');
  assert.equal(session.worktree.repository, fx.projectDir);
  assert.equal(session.worktree.createdBranch, true);
  assert.equal(session.directory, session.worktree.path);
  assert.equal(git(fx.projectDir, ['branch', '--list', 'feature/first']).stdout.includes('feature/first'), true);
  const listedText = git(fx.projectDir, ['worktree', 'list']).stdout.replaceAll('\\', '/').toLowerCase();
  assert.equal(listedText.includes(session.worktree.path.replaceAll('\\', '/').toLowerCase()), true);
  const listed = await fx.apiClient.api('GET', `/api/sessions/${session.id}/worktree`);
  assert.equal(listed.status, 200);
  assert.equal(listed.value.worktree.branch, 'feature/first');
  assert.equal(listed.value.repository, true);
  const normalizedSessionPath = session.worktree.path.replaceAll('\\', '/').toLowerCase();
  assert.ok(listed.value.worktrees.some((entry) => (
    entry.path.replaceAll('\\', '/').toLowerCase() === normalizedSessionPath
  )));
  const changes = await fx.apiClient.api('GET', `/api/sessions/${session.id}/changes`);
  assert.equal(changes.value.worktree.branch, 'feature/first');
  assert.equal(changes.value.branch, 'feature/first');

  const existing = await fx.apiClient.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: fx.project.id },
  });
  const existingId = existing.value.session.id;
  assert.equal(existing.value.session.worktree, null);
  assert.equal(existing.value.session.directory, fx.projectDir);
  const attached = await fx.apiClient.api('POST', `/api/sessions/${existingId}/worktree`, {});
  assert.equal(attached.status, 201);
  assert.equal(attached.value.session.worktree.branch, `nna/${existingId}`);
  assert.equal(attached.value.session.directory, attached.value.session.worktree.path);
  assert.equal(events.some((event) => event.type === 'workspace.changed'
    && event.payload.resource === 'worktree' && event.payload.action === 'create'), true);
  const second = await fx.apiClient.api('POST', `/api/sessions/${existingId}/worktree`, { branch: 'another' });
  assert.equal(second.status, 409);
  assert.equal(second.value.error.code, 'desktop_worktree_exists');
  const locked = await fx.apiClient.api('PATCH', `/api/sessions/${existingId}`, {
    destination: { kind: 'chats' },
  });
  assert.equal(locked.status, 400);
  assert.equal(locked.value.error.code, 'desktop_worktree_locked');
  assert.equal(git(attached.value.session.directory, ['branch', '--show-current']).stdout.trim(), `nna/${existingId}`);
});

test('worktree endpoints validate auth, methods, destinations, repositories, branches, and trust', async (t) => {
  const fx = await startWorktreeFixture(t);
  const session = await fx.apiClient.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: fx.project.id },
  });
  const id = session.value.session.id;
  const unauthenticated = await fetch(`${fx.apiClient.base}/api/sessions/${id}/worktree`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await fx.apiClient.api('PUT', `/api/sessions/${id}/worktree`, {});
  assert.equal(wrongMethod.status, 405);
  const nonRepo = await fx.apiClient.api('POST', `/api/sessions/${id}/worktree`, {});
  assert.equal(nonRepo.status, 409);
  assert.equal(nonRepo.value.error.code, 'desktop_git_not_repository');
  const chat = await fx.apiClient.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const chatWorktree = await fx.apiClient.api('POST', `/api/sessions/${chat.value.session.id}/worktree`, {});
  assert.equal(chatWorktree.status, 400);
  assert.equal(chatWorktree.value.error.code, 'desktop_worktree_invalid');
  const chatCreate = await fx.apiClient.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, worktree: true,
  });
  assert.equal(chatCreate.status, 400);
  assert.equal(chatCreate.value.error.code, 'desktop_worktree_invalid');

  const unbornDir = join(fx.root, 'unborn');
  await mkdir(unbornDir, { recursive: true });
  initRepo(unbornDir);
  const unbornProject = await fx.apiClient.api('POST', '/api/projects', { directory: unbornDir, name: 'Unborn' });
  const unbornSession = await fx.apiClient.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: unbornProject.value.project.id }, worktree: true,
  });
  assert.equal(unbornSession.status, 409);
  assert.equal(unbornSession.value.error.code, 'desktop_worktree_unborn');

  await initCommittedRepo(fx.projectDir);
  const badBranch = await fx.apiClient.api('POST', `/api/sessions/${id}/worktree`, { branch: 'bad..branch' });
  assert.equal(badBranch.status, 400);
  assert.equal(badBranch.value.error.code, 'desktop_worktree_branch_invalid');
  const blankBranch = await fx.apiClient.api('POST', `/api/sessions/${id}/worktree`, { branch: 'bad branch' });
  assert.equal(blankBranch.status, 400);
  assert.equal(blankBranch.value.error.code, 'desktop_worktree_invalid');
  const unknownField = await fx.apiClient.api('POST', `/api/sessions/${id}/worktree`, { mode: 'existing' });
  assert.equal(unknownField.status, 400);
  assert.equal(unknownField.value.error.code, 'desktop_worktree_invalid');
  const created = await fx.apiClient.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: fx.project.id }, worktree: { branch: 'taken' },
  });
  assert.equal(created.status, 201);
  const duplicateBranch = await fx.apiClient.api('POST', `/api/sessions/${id}/worktree`, { branch: 'taken' });
  assert.equal(duplicateBranch.status, 409);
  assert.equal(duplicateBranch.value.error.code, 'desktop_worktree_branch_exists');

  fx.service.projects.projects = fx.service.projects.projects.map((project) => (
    project.id === fx.project.id ? { ...project, trusted: false } : project
  ));
  const untrusted = await fx.apiClient.api('POST', `/api/sessions/${id}/worktree`, {});
  assert.equal(untrusted.status, 403);
  assert.equal(untrusted.value.error.code, 'desktop_workspace_untrusted');
  const badRemoval = await fx.apiClient.api('DELETE', `/api/sessions/${created.value.session.id}/worktree`, {
    force: 'yes',
  });
  assert.equal(badRemoval.status, 400);
  assert.equal(badRemoval.value.error.code, 'desktop_worktree_invalid');
  const unknownRemoval = await fx.apiClient.api('DELETE', `/api/sessions/${created.value.session.id}/worktree`, {
    wipe: true,
  });
  assert.equal(unknownRemoval.status, 400);
  assert.equal(unknownRemoval.value.error.code, 'desktop_worktree_invalid');
});

test('worktree cleanup blocks dirty checkouts, supports force and merged branch deletion, and survives restart', async (t) => {
  const fx = await startWorktreeFixture(t);
  await initCommittedRepo(fx.projectDir);
  const created = await fx.apiClient.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: fx.project.id }, worktree: { branch: 'clean/remove' },
  });
  const session = created.value.session;
  await writeFile(join(session.worktree.path, 'dirty.txt'), 'dirty\n');
  const dirty = await fx.apiClient.api('DELETE', `/api/sessions/${session.id}/worktree`, {});
  assert.equal(dirty.status, 409);
  assert.equal(dirty.value.error.code, 'desktop_worktree_dirty');
  const noWorktree = await fx.apiClient.api('DELETE', '/api/sessions/ses_missing/worktree', {});
  assert.equal(noWorktree.status, 404);
  await fx.service.close();
  const replacement = await startDesktopService({ paths: fx.paths, port: 0, providerFactory: replyProvider() });
  t.after(() => replacement.close().catch(() => undefined));
  const client = await exchangeApi(replacement);
  const restored = await client.api('GET', `/api/sessions/${session.id}`);
  assert.equal(restored.value.session.worktree.branch, 'clean/remove');
  assert.equal(restored.value.session.directory, session.worktree.path);
  const forced = await client.api('DELETE', `/api/sessions/${session.id}/worktree`, {
    force: true, deleteBranch: true,
  });
  assert.equal(forced.status, 200);
  assert.equal(forced.value.removal.removed, true);
  assert.equal(forced.value.removal.branchDeleted, true);
  assert.equal(forced.value.session.worktree, null);
  assert.equal(forced.value.session.directory, fx.projectDir);
  assert.equal(git(fx.projectDir, ['branch', '--list', 'clean/remove']).stdout.trim(), '');
  const afterRemoval = await client.api('DELETE', `/api/sessions/${session.id}/worktree`, {});
  assert.equal(afterRemoval.status, 409);
  assert.equal(afterRemoval.value.error.code, 'desktop_worktree_missing');

  const unmerged = await client.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: fx.project.id }, worktree: { branch: 'unmerged/work' },
  });
  const unmergedSession = unmerged.value.session;
  await writeFile(join(unmergedSession.worktree.path, 'work.txt'), 'work\n');
  assert.equal(git(unmergedSession.worktree.path, ['add', '.']).status, 0);
  assert.equal(git(unmergedSession.worktree.path, ['commit', '-qm', 'work']).status, 0);
  const kept = await client.api('DELETE', `/api/sessions/${unmergedSession.id}/worktree`, {
    deleteBranch: true,
  });
  assert.equal(kept.status, 200);
  assert.equal(kept.value.removal.branchDeleted, false);
  assert.match(kept.value.removal.branchKeptReason, /not merged/u);
  assert.ok(git(fx.projectDir, ['branch', '--list', 'unmerged/work']).stdout.includes('unmerged/work'));
});

test('session store loads legacy records without worktrees and rejects invalid metadata', async (t) => {
  const root = await createScratch('nna-desktop-worktree-store-');
  t.after(() => disposeScratch(root));
  const sessionsPath = join(root, 'sessions.json');
  const legacy = {
    version: 1,
    sessions: [{
      id: 'ses_legacy', title: 'Legacy', destination: { kind: 'project', projectId: 'project_a' },
      directory: '/tmp/project', model: null, reviewPosture: 'auto-review', workState: 'open',
      activeAt: null, archivedAt: null, pinnedAt: null, folderId: null, contextPins: [], draft: false,
      parentSessionId: null, createdAt: 1, updatedAt: 1, lastActivityAt: 1,
    }],
  };
  await writeFile(sessionsPath, JSON.stringify(legacy));
  const store = await new DesktopSessionStore({ sessionsPath, trashRoot: join(root, 'trash') }).initialize();
  assert.equal(store.get('ses_legacy').worktree, null);
  await assert.rejects(
    store.patch('ses_legacy', { worktree: { repository: '', path: 'x', branch: 'b', createdAt: 1 } }),
    { code: 'desktop_session_invalid' },
  );
  const patched = await store.patch('ses_legacy', {
    worktree: { repository: '/repo', path: '/wt', branch: 'nna/ses', createdAt: 10, createdBranch: true },
  });
  assert.equal(patched.worktree.branch, 'nna/ses');
});

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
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
      this._firstChild = null;
    }

    appendChild(child) {
      this.children.push(child);
      this._firstChild = this.children[0] ?? null;
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      this._firstChild = this.children[0] ?? null;
      return child;
    }

    get firstChild() {
      return this._firstChild;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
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
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

test('worktree client model, actions, sidebar, and Changes panel expose worktree sessions', async () => {
  const worktree = {
    repository: '/repo', path: '/nna/worktrees/ses_wt', branch: 'feature/wt',
    createdAt: 10, createdBranch: true,
  };
  const projectSession = {
    id: 'ses_wt', title: 'Worktree chat', destination: { kind: 'project', projectId: 'p1' },
    worktree, workState: 'open', lastActivityAt: 10, archivedAt: null,
  };
  assert.equal(sessionWorktreeLabel(projectSession), 'Worktree · feature/wt');
  assert.equal(sessionWorktreeLabel({ worktree: null }), null);
  const model = sidebarModel([projectSession], [{ id: 'p1', name: 'Project' }]);
  assert.equal(model.active.length, 1);
  assert.equal(model.active[0].worktree.branch, 'feature/wt');
  const doneModel = sidebarModel([{ ...projectSession, workState: 'done' }], [{ id: 'p1', name: 'Project' }]);
  assert.equal(doneModel.projectGroups[0].sessions.length, 1);
  const pinnedModel = sidebarModel([{ ...projectSession, pinnedAt: 5 }], [{ id: 'p1', name: 'Project' }]);
  assert.equal(pinnedModel.pinned.length, 1);
  assert.equal(pinnedModel.active.length, 0);

  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, sessions: state.sessions,
    projects: state.projects, sessionData: state.sessionData, dialogs: state.dialogs,
    right: { ...state.right }, terminal: { ...state.terminal },
    sidebar: { ...state.sidebar, collapsedSections: new Set(), collapsedProjects: new Set() },
  };
  const dom = createFakeDom();
  try {
    state.selectedId = 'ses_wt';
    state.newSession = null;
    state.sessions = [projectSession];
    state.projects = [{ id: 'p1', name: 'Project', directory: '/repo' }];
    state.sessionData = new Map();
    state.dialogs = null;
    const calls = { post: [], delete: [], toasts: [], renderAll: 0, loadRightTab: 0 };
    const responses = new Map();
    const app = {
      state,
      api: {
        post(path, body) {
          calls.post.push({ path, body });
          const next = responses.get(path);
          if (next instanceof Error) return Promise.reject(next);
          return Promise.resolve(next);
        },
        delete(path, body) {
          calls.delete.push({ path, body });
          const next = responses.get(path);
          if (next instanceof Error) return Promise.reject(next);
          return Promise.resolve(next);
        },
      },
      closeSessionMenu() {},
      renderDialogs() {},
      renderAll() { calls.renderAll += 1; },
    };
    const actions = {
      toast(message, tone) { calls.toasts.push({ message, tone }); },
      async loadRightTab() { calls.loadRightTab += 1; },
    };
    installWorktreeActions(app, actions);
    Object.assign(state.right, { open: true, files: null, changes: null, diff: null, openFile: null });
    responses.set('/api/sessions/ses_wt/worktree', {
      session: { ...projectSession, directory: worktree.path },
    });
    const created = await actions.createSessionWorktree('ses_wt', ' feature/wt ');
    assert.equal(created.worktree.branch, 'feature/wt');
    assert.deepEqual(calls.post[0], {
      path: '/api/sessions/ses_wt/worktree', body: { branch: 'feature/wt' },
    });
    assert.equal(state.sessions[0].worktree.branch, 'feature/wt');
    assert.equal(calls.loadRightTab, 1);
    assert.deepEqual(calls.toasts.at(-1), { message: 'Worktree ready on feature/wt.', tone: 'success' });

    responses.set('/api/sessions/ses_wt/worktree', {
      session: { ...projectSession, worktree: null, directory: '/repo' },
      removal: { branch: 'feature/wt', branchDeleted: true, removed: true },
    });
    const removed = await actions.removeSessionWorktree('ses_wt', { force: true, deleteBranch: true });
    assert.equal(removed.session.worktree, null);
    assert.deepEqual(calls.delete[0], {
      path: '/api/sessions/ses_wt/worktree', body: { force: true, deleteBranch: true },
    });
    assert.match(calls.toasts.at(-1).message, /Branch feature\/wt deleted/u);
    responses.set('/api/sessions/ses_wt/worktree', Object.assign(new Error('Worktree has uncommitted changes'), {
      code: 'desktop_worktree_dirty',
    }));
    state.sessions = [projectSession];
    assert.equal(await actions.removeSessionWorktree('ses_wt', {}), null);
    assert.deepEqual(calls.toasts.at(-1), {
      message: 'Worktree has uncommitted changes', tone: 'error',
    });

    state.sessions = [projectSession];
    state.projects = [{ id: 'p1', name: 'Project', directory: '/repo' }];
    state.folders = [];
    state.trash = [];
    const sidebarApp = {
      state,
      actions: { selectSession() {}, setPinned() {}, setDone() {}, trackSession() {}, openSessionMenu() {} },
    };
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, sidebarApp);
    assert.match(textOf(sidebarRoot), /Worktree · feature\/wt/u);
    assert.ok(findAll(sidebarRoot, (node) => node.className === 'session-worktree-mark').length === 1);

    const panelCalls = [];
    const panelApp = {
      state,
      actions: {
        refreshChanges() {},
        openRemoveWorktreeDialog(sessionId) { panelCalls.push(sessionId); },
        openDiff() {},
        openRecordedDiff() {},
        stageFile() {},
        unstageFile() {},
        stageAll() {},
        unstageAll() {},
        commitChanges() {},
        setCommitMessage() {},
      },
    };
    Object.assign(state.right, {
      changes: { repository: true, branch: 'feature/wt', worktree, files: [], recorded: [] },
      diff: null, commitMessage: '', gitBusy: false, gitError: null,
    });
    const panel = renderChanges(panelApp);
    assert.match(textOf(panel), /Worktree · feature\/wt/u);
    const removeButton = findAll(panel, (node) => node.attributes['aria-label'] === 'Remove worktree')[0];
    assert.ok(removeButton);
    removeButton.listeners.get('click')();
    assert.deepEqual(panelCalls, ['ses_wt']);
  } finally {
    dom.restore();
    Object.assign(state, {
      selectedId: prior.selectedId, newSession: prior.newSession, sessions: prior.sessions,
      projects: prior.projects, sessionData: prior.sessionData, dialogs: prior.dialogs,
      sidebar: prior.sidebar,
    });
    Object.assign(state.right, prior.right);
    Object.assign(state.terminal, prior.terminal);
  }
});
