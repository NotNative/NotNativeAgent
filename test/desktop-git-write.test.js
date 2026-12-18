// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { installDiffActions, installGitWriteActions } from '../src/desktop/client/js/actions-workspace.js';
import { renderChanges } from '../src/desktop/client/js/panels.js';
import { routeEvent } from '../src/desktop/client/js/events.js';
import { state } from '../src/desktop/client/js/state.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function startGitFixture(t, options = {}) {
  const root = await createScratch('nna-desktop-git-');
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
  const project = await api('POST', '/api/projects', { directory: projectDir, name: 'Workspace' });
  const session = await api('POST', '/api/sessions', { destination: { kind: 'project', projectId: project.value.project.id } });
  return {
    root, paths, projectDir, service, base, headers, api,
    project: project.value.project, session: session.value.session,
    git: (args, cwd = projectDir) => spawnSync('git', args, { cwd, encoding: 'utf8' }),
    events: [],
  };
}

function captureEvents(fx) {
  const originalPublish = fx.service.eventBus.publish.bind(fx.service.eventBus);
  fx.service.eventBus.publish = (type, payload) => {
    fx.events.push({ type, payload });
    return originalPublish(type, payload);
  };
}

function initRepo(fx, cwd = fx.projectDir) {
  assert.equal(fx.git(['init', '-q'], cwd).status, 0);
  assert.equal(fx.git(['config', 'user.email', 'desktop@example.test'], cwd).status, 0);
  assert.equal(fx.git(['config', 'user.name', 'Desktop Test'], cwd).status, 0);
}

test('git write endpoints stage, unstage, and commit with literal paths and validation', async (t) => {
  const fx = await startGitFixture(t);
  captureEvents(fx);
  initRepo(fx);
  await writeFile(join(fx.projectDir, 'README.md'), '# Base\n');
  assert.equal(fx.git(['add', '.']).status, 0);
  assert.equal(fx.git(['commit', '-qm', 'initial commit']).status, 0);
  await writeFile(join(fx.projectDir, 'README.md'), '# Base\nAdded line\n');
  await writeFile(join(fx.projectDir, 'untracked.txt'), 'fresh\n');
  await writeFile(join(fx.projectDir, 'a[1].txt'), 'special\n');
  await writeFile(join(fx.projectDir, 'a1.txt'), 'plain\n');
  const id = fx.session.id;
  const unauthenticated = await fetch(`${fx.base}/api/sessions/${id}/git/stage`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await fx.api('GET', `/api/sessions/${id}/git/stage`);
  assert.equal(wrongMethod.status, 405);
  for (const body of [{}, { paths: [] }, { paths: Array.from({ length: 201 }, () => 'a.txt') }]) {
    const response = await fx.api('POST', `/api/sessions/${id}/git/stage`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_git_invalid');
  }
  for (const badPath of ['../outside.txt', '.']) {
    const response = await fx.api('POST', `/api/sessions/${id}/git/stage`, { paths: [badPath] });
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_path_invalid');
  }
  const stagedSpecial = await fx.api('POST', `/api/sessions/${id}/git/stage`, { paths: ['a[1].txt'] });
  assert.equal(stagedSpecial.status, 200);
  assert.deepEqual(stagedSpecial.value.paths, ['a[1].txt']);
  const special = stagedSpecial.value.changes.files.find((file) => file.path === 'a[1].txt');
  const plain = stagedSpecial.value.changes.files.find((file) => file.path === 'a1.txt');
  assert.equal(special.staged, true);
  assert.equal(plain.staged, false);
  assert.equal(plain.status, '??');
  const event = fx.events.find((item) => item.type === 'workspace.changed');
  assert.deepEqual(event.payload, { sessionId: id, resource: 'changes', action: 'stage' });
  const staged = await fx.api('POST', `/api/sessions/${id}/git/stage`, {
    paths: ['README.md', 'untracked.txt', 'a1.txt', 'README.md'],
  });
  assert.equal(staged.status, 200);
  assert.deepEqual(staged.value.paths, ['README.md', 'untracked.txt', 'a1.txt']);
  const unstagedUntracked = await fx.api('POST', `/api/sessions/${id}/git/unstage`, { paths: ['a1.txt'] });
  assert.equal(unstagedUntracked.status, 200);
  const plainAgain = unstagedUntracked.value.changes.files.find((file) => file.path === 'a1.txt');
  assert.equal(plainAgain.staged, false);
  assert.equal(plainAgain.status, '??');
  assert.equal(await readFile(join(fx.projectDir, 'a1.txt'), 'utf8'), 'plain\n');
  const unstagedReadme = await fx.api('POST', `/api/sessions/${id}/git/unstage`, { paths: ['README.md'] });
  assert.equal(unstagedReadme.status, 200);
  const readme = unstagedReadme.value.changes.files.find((file) => file.path === 'README.md');
  assert.equal(readme.staged, false);
  assert.equal(readme.unstaged, true);
  const missingPath = await fx.api('POST', `/api/sessions/${id}/git/stage`, { paths: ['missing.txt'] });
  assert.equal(missingPath.status, 409);
  assert.equal(missingPath.value.error.code, 'desktop_git_failed');
  assert.match(missingPath.value.error.message, /Stage failed/u);
  const restaged = await fx.api('POST', `/api/sessions/${id}/git/stage`, { paths: ['README.md'] });
  assert.equal(restaged.status, 200);
  for (const body of [{}, { message: '   ' }, { message: 'x'.repeat(4001) }, { message: 7 }]) {
    const response = await fx.api('POST', `/api/sessions/${id}/git/commit`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_git_invalid');
  }
  const committed = await fx.api('POST', `/api/sessions/${id}/git/commit`, { message: 'Add line and untracked' });
  assert.equal(committed.status, 200);
  assert.match(committed.value.commit.hash, /^[0-9a-f]{40}$/u);
  assert.equal(committed.value.commit.subject, 'Add line and untracked');
  assert.equal(fx.git(['log', '-1', '--pretty=format:%s']).stdout, 'Add line and untracked');
  assert.equal(fx.git(['rev-parse', 'HEAD']).stdout.trim(), committed.value.commit.hash);
  assert.equal(committed.value.changes.files.some((file) => file.path === 'README.md'), false);
  const commitEvent = fx.events.filter((item) => item.type === 'workspace.changed').at(-1);
  assert.deepEqual(commitEvent.payload, { sessionId: id, resource: 'changes', action: 'commit' });
  const emptyCommit = await fx.api('POST', `/api/sessions/${id}/git/commit`, { message: 'Nothing staged' });
  assert.equal(emptyCommit.status, 409);
  assert.equal(emptyCommit.value.error.code, 'desktop_git_nothing_staged');
});

test('git write endpoints handle unborn branches, conflicts, identity errors, and untrusted workspaces', async (t) => {
  const fx = await startGitFixture(t);
  const unbornDir = join(fx.root, 'unborn');
  await mkdir(unbornDir, { recursive: true });
  const unbornRepo = {
    git: (args) => fx.git(args, unbornDir),
  };
  initRepo(unbornRepo, unbornDir);
  await writeFile(join(unbornDir, 'first.txt'), 'first\n');
  const unbornProject = await fx.api('POST', '/api/projects', { directory: unbornDir, name: 'Unborn' });
  const unbornSession = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: unbornProject.value.project.id },
  });
  const unbornId = unbornSession.value.session.id;
  const stagedFirst = await fx.api('POST', `/api/sessions/${unbornId}/git/stage`, { paths: ['first.txt'] });
  assert.equal(stagedFirst.status, 200);
  assert.equal(stagedFirst.value.changes.files[0].staged, true);
  const unstagedFirst = await fx.api('POST', `/api/sessions/${unbornId}/git/unstage`, { paths: ['first.txt'] });
  assert.equal(unstagedFirst.status, 200);
  assert.equal(unstagedFirst.value.changes.files[0].status, '??');
  assert.equal(await readFile(join(unbornDir, 'first.txt'), 'utf8'), 'first\n');
  await fx.api('POST', `/api/sessions/${unbornId}/git/stage`, { paths: ['first.txt'] });
  const initialCommit = await fx.api('POST', `/api/sessions/${unbornId}/git/commit`, { message: 'Initial commit' });
  assert.equal(initialCommit.status, 200);
  assert.equal(unbornRepo.git(['log', '-1', '--pretty=format:%s']).stdout, 'Initial commit');

  initRepo(fx);
  await writeFile(join(fx.projectDir, 'conflict.txt'), 'base\n');
  assert.equal(fx.git(['add', '.']).status, 0);
  assert.equal(fx.git(['commit', '-qm', 'base']).status, 0);
  const baseBranch = fx.git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  assert.equal(fx.git(['checkout', '-qb', 'other']).status, 0);
  await writeFile(join(fx.projectDir, 'conflict.txt'), 'other\n');
  assert.equal(fx.git(['commit', '-qam', 'other change']).status, 0);
  assert.equal(fx.git(['checkout', '-q', baseBranch]).status, 0);
  await writeFile(join(fx.projectDir, 'conflict.txt'), 'main\n');
  assert.equal(fx.git(['commit', '-qam', 'main change']).status, 0);
  assert.notEqual(fx.git(['merge', 'other']).status, 0);
  const id = fx.session.id;
  const conflicted = await fx.api('GET', `/api/sessions/${id}/changes`);
  const conflictedFile = conflicted.value.files.find((file) => file.path === 'conflict.txt');
  assert.equal(conflictedFile.conflicted, true);
  const conflictCommit = await fx.api('POST', `/api/sessions/${id}/git/commit`, { message: 'Resolve conflict' });
  assert.equal(conflictCommit.status, 409);
  assert.equal(conflictCommit.value.error.code, 'desktop_git_conflict');
  await writeFile(join(fx.projectDir, 'conflict.txt'), 'resolved\n');
  assert.equal((await fx.api('POST', `/api/sessions/${id}/git/stage`, { paths: ['conflict.txt'] })).status, 200);
  const resolved = await fx.api('POST', `/api/sessions/${id}/git/commit`, { message: 'Resolve conflict' });
  assert.equal(resolved.status, 200);

  await writeFile(join(fx.projectDir, 'identity.txt'), 'identity\n');
  assert.equal((await fx.api('POST', `/api/sessions/${id}/git/stage`, { paths: ['identity.txt'] })).status, 200);
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
  const savedSystem = process.env.GIT_CONFIG_SYSTEM;
  const savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  const emptyConfig = join(fx.root, 'empty.gitconfig');
  await writeFile(emptyConfig, '');
  assert.equal(fx.git(['config', '--unset', 'user.name']).status, 0);
  assert.equal(fx.git(['config', '--unset', 'user.email']).status, 0);
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_SYSTEM = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  let identity;
  try {
    identity = await fx.api('POST', `/api/sessions/${id}/git/commit`, { message: 'Needs identity' });
  } finally {
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    if (savedSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = savedSystem;
    if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem;
  }
  assert.equal(identity.status, 409);
  assert.equal(identity.value.error.code, 'desktop_git_identity_missing');
  assert.match(identity.value.error.message, /user\.name and user\.email/u);

  fx.service.projects.projects = fx.service.projects.projects.map((project) => (
    project.id === fx.project.id ? { ...project, trusted: false } : project
  ));
  await writeFile(join(fx.projectDir, 'untrusted.txt'), 'untrusted\n');
  const untrusted = await fx.api('POST', `/api/sessions/${id}/git/stage`, { paths: ['untrusted.txt'] });
  assert.equal(untrusted.status, 403);
  assert.equal(untrusted.value.error.code, 'desktop_workspace_untrusted');
  const chat = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const chatNonRepo = await fx.api('POST', `/api/sessions/${chat.value.session.id}/git/stage`, { paths: ['first.txt'] });
  assert.equal(chatNonRepo.status, 409);
  assert.equal(chatNonRepo.value.error.code, 'desktop_git_not_repository');
  const unknownSession = await fx.api('POST', '/api/sessions/ses_missing/git/stage', { paths: ['first.txt'] });
  assert.equal(unknownSession.status, 404);
  assert.equal(unknownSession.value.error.code, 'desktop_session_missing');
});

test('git write endpoints report non-repository workspaces clearly', async (t) => {
  const fx = await startGitFixture(t);
  const id = fx.session.id;
  const changes = await fx.api('GET', `/api/sessions/${id}/changes`);
  assert.equal(changes.value.repository, false);
  const stage = await fx.api('POST', `/api/sessions/${id}/git/stage`, { paths: ['README.md'] });
  assert.equal(stage.status, 409);
  assert.equal(stage.value.error.code, 'desktop_git_not_repository');
  const commit = await fx.api('POST', `/api/sessions/${id}/git/commit`, { message: 'No repo' });
  assert.equal(commit.status, 409);
  assert.equal(commit.value.error.code, 'desktop_git_not_repository');
});

test('Changes client actions map stage, unstage, commit, diff refresh, and errors', async () => {
  const calls = { post: [], get: [], toasts: [] };
  let renderCount = 0;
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
      get(path) {
        calls.get.push(path);
        const next = responses.get(path);
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve(next);
      },
    },
    renderRightPanel() {
      renderCount += 1;
    },
  };
  const actions = {
    toast(message, tone) {
      calls.toasts.push({ message, tone });
    },
  };
  installDiffActions(app, actions);
  installGitWriteActions(app, actions);
  Object.assign(state.right, {
    changes: null, diff: null, commitMessage: '', gitBusy: false, gitError: null,
  });
  state.selectedId = 'ses_git';
  state.newSession = null;
  const changesA = {
    repository: true, branch: 'main',
    files: [
      { path: 'a.txt', status: 'M', staged: false, unstaged: true, additions: 1, deletions: 0 },
      { path: 'b.txt', status: 'A', staged: true, unstaged: false, additions: 2, deletions: 0 },
      { path: 'c.txt', status: 'MM', staged: true, unstaged: true, additions: 3, deletions: 0 },
    ],
    recorded: [],
  };
  const changesB = {
    repository: true, branch: 'main',
    files: [
      { path: 'a.txt', status: 'M', staged: true, unstaged: false, additions: 1, deletions: 0 },
      { path: 'c.txt', status: 'M', staged: false, unstaged: true, additions: 1, deletions: 0 },
    ],
    recorded: [],
  };
  state.right.changes = changesA;
  state.right.diff = { path: 'a.txt', loading: false, diff: '+x', source: 'git' };
  responses.set('/api/sessions/ses_git/git/stage', { paths: ['a.txt', 'c.txt'], changes: changesB });
  responses.set('/api/sessions/ses_git/git/diff?path=a.txt', { repository: true, diff: '+a', untracked: false });
  const stagedAll = await actions.stageAll();
  assert.equal(stagedAll, true);
  assert.deepEqual(calls.post[0], {
    path: '/api/sessions/ses_git/git/stage', body: { paths: ['a.txt', 'c.txt'] },
  });
  assert.deepEqual(state.right.changes, changesB);
  assert.equal(state.right.diff.path, 'a.txt');
  assert.equal(state.right.gitBusy, false);
  assert.ok(renderCount >= 2);
  const changesC = { ...changesA };
  responses.set('/api/sessions/ses_git/git/unstage', { paths: ['a.txt'], changes: changesC });
  const unstagedAll = await actions.unstageAll();
  assert.equal(unstagedAll, true);
  assert.deepEqual(calls.post.at(-1).body, { paths: ['a.txt'] });
  calls.post.length = 0;
  state.right.commitMessage = '   ';
  assert.equal(await actions.commitChanges(), false);
  assert.equal(state.right.gitError, 'Enter a commit message before committing.');
  assert.equal(calls.post.length, 0);
  state.right.commitMessage = 'Ship slice';
  const clean = { repository: true, branch: 'main', files: [], recorded: [] };
  responses.set('/api/sessions/ses_git/git/commit', {
    commit: { hash: 'abcdef1234567890abcdef1234567890abcdef12', subject: 'Ship slice' }, changes: clean,
  });
  assert.equal(await actions.commitChanges(), true);
  assert.deepEqual(calls.post.at(-1), {
    path: '/api/sessions/ses_git/git/commit', body: { message: 'Ship slice' },
  });
  assert.equal(state.right.commitMessage, '');
  assert.equal(state.right.diff, null);
  assert.deepEqual(calls.toasts.at(-1), { message: 'Committed abcdef1.', tone: 'success' });
  const failure = Object.assign(new Error('Git author identity is not configured. Set user.name and user.email in Git.'), {
    code: 'desktop_git_identity_missing',
  });
  responses.set('/api/sessions/ses_git/git/stage', failure);
  assert.equal(await actions.stageFile('a.txt'), false);
  assert.equal(state.right.gitError, failure.message);
  assert.equal(state.right.gitBusy, false);
  assert.deepEqual(calls.toasts.at(-1), { message: failure.message, tone: 'error' });
  responses.set('/api/sessions/ses_git/changes', changesA);
  assert.equal(await (async () => {
    state.right.diff = { path: 'gone.txt', loading: false, diff: '', source: 'git' };
    await actions.refreshChanges();
    return state.right.diff;
  })(), null);
  const recordedChanges = {
    ...changesA,
    recorded: [{ path: 'notes.md', operations: ['fs_edit_text'] }],
  };
  responses.set('/api/sessions/ses_git/changes', recordedChanges);
  state.right.diff = { path: 'notes.md', loading: false, diff: '+note', source: 'recorded' };
  await actions.refreshChanges();
  assert.equal(state.right.diff.path, 'notes.md');
  assert.equal(state.right.diff.source, 'recorded');
  assert.equal(state.right.changesError, null);
  responses.set('/api/sessions/ses_git/changes', new Error('desktop_offline'));
  await actions.refreshChanges();
  assert.equal(state.right.changesLoading, false);
  assert.equal(state.right.changesError, 'desktop_offline');
  assert.deepEqual(state.right.changes, recordedChanges);
  assert.deepEqual(calls.toasts.at(-1), { message: 'desktop_offline', tone: 'error' });
  assert.equal(state.right.diff.path, 'notes.md');
  let refreshed = 0;
  app.actions = { ...actions, refreshChanges: () => {
    refreshed += 1;
  } };
  state.right.changes = changesA;
  state.right.tab = 'changes';
  routeEvent(app, 'workspace.changed', { sessionId: 'ses_git', resource: 'changes', action: 'stage' });
  assert.equal(refreshed, 1);
  routeEvent(app, 'workspace.changed', { sessionId: 'ses_other', resource: 'changes', action: 'stage' });
  assert.equal(refreshed, 1);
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
    }

    appendChild(child) {
      this.children.push(child);
      return child;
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

function renderChangesPanel(panelState) {
  const called = [];
  const actions = {
    refreshChanges() {
      called.push(['refreshChanges']);
    },
    openDiff(path) {
      called.push(['openDiff', path]);
    },
    openRecordedDiff(path) {
      called.push(['openRecordedDiff', path]);
    },
    closeDiff() {
      called.push(['closeDiff']);
    },
    stageFile(path) {
      called.push(['stageFile', path]);
    },
    unstageFile(path) {
      called.push(['unstageFile', path]);
    },
    stageAll() {
      called.push(['stageAll']);
    },
    unstageAll() {
      called.push(['unstageAll']);
    },
    commitChanges() {
      called.push(['commitChanges']);
    },
    setCommitMessage(value) {
      called.push(['setCommitMessage', value]);
    },
  };
  Object.assign(state.right, {
    diff: null, commitMessage: '', gitBusy: false, gitError: null,
    changesLoading: false, changesError: null,
  }, panelState);
  const root = renderChanges({ state, actions });
  return { root, called };
}

test('Changes panel renders stage, unstage, commit controls and git failure states', () => {
  const dom = createFakeDom();
  try {
    const files = [
      { path: 'a.txt', status: 'M', staged: false, unstaged: true, additions: 1, deletions: 0 },
      { path: 'b.txt', status: 'A', staged: true, unstaged: false, additions: 2, deletions: 0 },
    ];
    const { root, called } = renderChangesPanel({
      changes: { repository: true, branch: 'main', files, recorded: [] },
    });
    const text = textOf(root);
    assert.match(text, /1 staged · 1 unstaged/u);
    const stageButton = findAll(root, (node) => node.attributes['aria-label'] === 'Stage a.txt')[0];
    const unstageButton = findAll(root, (node) => node.attributes['aria-label'] === 'Unstage b.txt')[0];
    const commitButton = findAll(root, (node) => node.attributes['aria-label'] === 'Commit staged changes')[0];
    const input = findAll(root, (node) => node.attributes['aria-label'] === 'Commit message')[0];
    assert.ok(stageButton);
    assert.ok(unstageButton);
    assert.ok(commitButton);
    assert.ok(input);
    assert.notEqual(commitButton.disabled, true);
    stageButton.listeners.get('click')();
    unstageButton.listeners.get('click')();
    commitButton.listeners.get('click')();
    input.listeners.get('input')({ target: { value: 'Commit from panel' } });
    assert.deepEqual(called, [
      ['stageFile', 'a.txt'], ['unstageFile', 'b.txt'], ['commitChanges'], ['setCommitMessage', 'Commit from panel'],
    ]);
    const failed = renderChangesPanel({
      changes: { repository: true, branch: 'main', files, recorded: [] },
      gitBusy: false,
      gitError: 'Git author identity is not configured. Set user.name and user.email in Git.',
    });
    assert.match(textOf(failed.root), /Git author identity is not configured/u);
    const alert = findAll(failed.root, (node) => node.attributes.role === 'alert')[0];
    assert.equal(textOf(alert), 'Git author identity is not configured. Set user.name and user.email in Git.');
    const clean = renderChangesPanel({
      changes: { repository: true, branch: 'main', files: [], recorded: [] },
    });
    assert.match(textOf(clean.root), /Working tree is clean\./u);
    const cleanCommit = findAll(clean.root, (node) => node.attributes['aria-label'] === 'Commit staged changes')[0];
    assert.equal(cleanCommit.disabled, true);
    const busy = renderChangesPanel({
      changes: { repository: true, branch: 'main', files, recorded: [] },
      gitBusy: true,
    });
    assert.match(textOf(busy.root), /Updating Git…/u);
    const nonRepo = renderChangesPanel({
      changes: { repository: false, branch: null, files: [], recorded: [] },
    });
    assert.match(textOf(nonRepo.root), /Not a Git repository/u);
    assert.equal(findAll(nonRepo.root, (node) => node.attributes['aria-label'] === 'Commit staged changes').length, 0);
  } finally {
    dom.restore();
  }
});

test('Changes panel distinguishes git and recorded selection, errors, and retry states', () => {
  const dom = createFakeDom();
  try {
    const recorded = [{ path: 'a.txt', operations: ['fs_edit_text'] }];
    const gitActive = renderChangesPanel({
      changes: { repository: true, branch: 'main', files: [{ path: 'a.txt', status: 'M', staged: false, unstaged: true, additions: 1, deletions: 0 }], recorded },
      diff: { path: 'a.txt', loading: false, diff: '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new', source: 'git' },
    });
    const gitMain = findAll(gitActive.root, (node) => node.attributes['aria-label'] === 'Open diff for a.txt')[0];
    assert.equal(gitMain.attributes['aria-current'], 'true');
    let recordedRow = findAll(gitActive.root, (node) => node.attributes['aria-label'] === 'View NNA-recorded diff for a.txt')[0];
    assert.equal(recordedRow.attributes['aria-current'], undefined);
    assert.equal(recordedRow.className.includes('active'), false);
    const diffPre = findAll(gitActive.root, (node) => node.tagName === 'pre' && node.className === 'diff-pre')[0];
    assert.equal(diffPre.attributes.tabindex, '0');
    assert.equal(diffPre.attributes['aria-label'], 'Diff for a.txt');
    const addLine = findAll(gitActive.root, (node) => node.className?.includes('diff-line') && node.className.includes('add'))[0];
    assert.ok(addLine);

    const recordedActive = renderChangesPanel({
      changes: { repository: true, branch: 'main', files: [{ path: 'a.txt', status: 'M', staged: false, unstaged: true, additions: 1, deletions: 0 }], recorded },
      diff: { path: 'a.txt', loading: false, diff: '+new', source: 'recorded' },
    });
    const recordedMain = findAll(recordedActive.root, (node) => node.attributes['aria-label'] === 'Open diff for a.txt')[0];
    assert.equal(recordedMain.attributes['aria-current'], undefined);
    recordedRow = findAll(recordedActive.root, (node) => node.attributes['aria-label'] === 'View NNA-recorded diff for a.txt')[0];
    assert.equal(recordedRow.attributes['aria-current'], 'true');
    assert.match(textOf(recordedActive.root), /NNA recorded/u);

    const loading = renderChangesPanel({ changes: null, changesLoading: true });
    assert.match(textOf(loading.root), /Loading changes…/u);
    assert.equal(findAll(loading.root, (node) => node.attributes.role === 'status').length, 1);
    const failedLoad = renderChangesPanel({ changes: null, changesLoading: false, changesError: 'desktop_offline' });
    assert.match(textOf(failedLoad.root), /Changes unavailable: desktop_offline/u);
    const alert = findAll(failedLoad.root, (node) => node.attributes.role === 'alert')[0];
    assert.match(textOf(alert), /desktop_offline/u);
    const retryChanges = findAll(failedLoad.root, (node) => node.attributes['aria-label'] === 'Retry changes')[0];
    retryChanges.listeners.get('click')();
    assert.deepEqual(failedLoad.called, [['refreshChanges']]);

    const failedDiff = renderChangesPanel({
      changes: { repository: true, branch: 'main', files: [], recorded },
      diff: { path: 'a.txt', loading: false, diff: '', source: 'recorded', error: 'recorded read failed' },
    });
    assert.match(textOf(failedDiff.root), /recorded read failed/u);
    const retryDiff = findAll(failedDiff.root, (node) => node.attributes['aria-label'] === 'Retry diff')[0];
    retryDiff.listeners.get('click')();
    assert.deepEqual(failedDiff.called.at(-1), ['openRecordedDiff', 'a.txt']);
    const close = findAll(failedDiff.root, (node) => node.attributes['aria-label'] === 'Close diff')[0];
    close.listeners.get('click')();
    assert.deepEqual(failedDiff.called.at(-1), ['closeDiff']);

    const nonRepoRecorded = renderChangesPanel({
      changes: { repository: false, branch: null, files: [], recorded },
    });
    assert.match(textOf(nonRepoRecorded.root), /NNA-recorded changes · 1 file/u);
    const nonRepoEmpty = renderChangesPanel({
      changes: { repository: false, branch: null, files: [], recorded: [] },
    });
    assert.match(textOf(nonRepoEmpty.root), /No Git repository and no NNA-recorded file changes yet/u);
  } finally {
    dom.restore();
  }
});
