// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import {
  interpretGhResult, sanitizeRemoteUrl, summarizePullChecks,
} from '../src/desktop/service/source-control-status.js';
import { installDiffActions, installPanelActions } from '../src/desktop/client/js/actions-workspace.js';
import { renderChanges } from '../src/desktop/client/js/panels.js';
import { changeRequestMessage, syncStateText } from '../src/desktop/client/js/source-control.js';
import { state } from '../src/desktop/client/js/state.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function startSourceControlFixture(t, options = {}) {
  const root = await createScratch('nna-desktop-source-control-');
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
  const git = (args, cwd = projectDir) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { root, paths, projectDir, service, base, api, project: project.value.project, session: session.value.session, git };
}

function initRepo(fx, cwd = fx.projectDir) {
  assert.equal(fx.git(['init', '-q'], cwd).status, 0);
  assert.equal(fx.git(['config', 'user.email', 'desktop@example.test'], cwd).status, 0);
  assert.equal(fx.git(['config', 'user.name', 'Desktop Test'], cwd).status, 0);
}

function commitFile(fx, cwd, name, content, message) {
  writeFileSync(join(cwd, name), content);
  assert.equal(fx.git(['add', name], cwd).status, 0);
  assert.equal(fx.git(['commit', '-qm', message], cwd).status, 0);
}

test('source control URL, checks, and gh interpretation helpers stay bounded', () => {
  assert.equal(sanitizeRemoteUrl('https://user:secret@github.com/owner/repo.git?token=1#frag'), 'https://github.com/owner/repo.git');
  assert.equal(sanitizeRemoteUrl('ssh://git@example.test:2222/owner/repo.git'), 'ssh://example.test:2222/owner/repo.git');
  assert.equal(sanitizeRemoteUrl('git@github.com:owner/repo.git'), 'github.com:owner/repo.git');
  assert.equal(sanitizeRemoteUrl('git@github.com:owner/repo.git?token=secret#x'), 'github.com:owner/repo.git');
  assert.equal(sanitizeRemoteUrl('C:\\local\\repo'), 'C:\\local\\repo');
  const rollup = Array.from({ length: 150 }, (_, index) => (
    index === 0 ? { conclusion: 'FAILURE' } : { conclusion: 'SUCCESS' }
  ));
  assert.deepEqual(summarizePullChecks(rollup), {
    total: 100, passing: 99, failing: 1, pending: 0, truncated: true,
  });
  assert.deepEqual(summarizePullChecks([{ state: 'PENDING' }, { conclusion: 'NEUTRAL' }, { state: 'ERROR' }]), {
    total: 3, passing: 1, failing: 1, pending: 1, truncated: false,
  });
  assert.equal(interpretGhResult({ code: 127, stdout: '', stderr: '' }).reason, 'gh_missing');
  assert.equal(interpretGhResult({ code: 124, stdout: '', stderr: '' }).reason, 'timeout');
  assert.equal(interpretGhResult({ code: 1, stdout: '', stderr: 'no pull requests found for branch' }).status, 'empty');
  assert.equal(interpretGhResult({ code: 1, stdout: '', stderr: 'run: gh auth login' }).status, 'disconnected');
  assert.equal(interpretGhResult({ code: 0, stdout: 'not-json', stderr: '' }).reason, 'malformed');
  assert.equal(interpretGhResult({ code: 0, stdout: '{"number":0}', stderr: '' }).reason, 'malformed');
});

test('source control endpoint reports sync states, sanitized remotes, and GitHub pull request status', async (t) => {
  const ghCalls = [];
  let ghResult = {
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      number: 42,
      title: `Add parity slice ${'x'.repeat(300)}`,
      url: 'https://user:secret@github.com/owner/repo/pull/42?token=secret#frag',
      state: 'OPEN',
      isDraft: false,
      reviewDecision: 'APPROVED',
      headRefName: 'feature/source-control',
      baseRefName: 'main',
      updatedAt: '2026-12-17T12:00:00Z',
      statusCheckRollup: [
        { conclusion: 'SUCCESS' },
        { conclusion: 'SUCCESS' },
        { conclusion: 'FAILURE' },
        { status: 'IN_PROGRESS' },
      ],
    }),
  };
  const ghRunner = async (request) => {
    ghCalls.push(request);
    return ghResult;
  };
  const fx = await startSourceControlFixture(t, { sourceControlGhRunner: ghRunner, sourceControlGhTimeoutMs: 15_000 });
  const id = fx.session.id;
  const unauthenticated = await fetch(`${fx.base}/api/sessions/${id}/source-control`);
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await fx.api('POST', `/api/sessions/${id}/source-control`, {});
  assert.equal(wrongMethod.status, 405);
  const unknown = await fx.api('GET', '/api/sessions/ses_missing/source-control');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.value.error.code, 'desktop_session_missing');
  const nonRepo = await fx.api('GET', `/api/sessions/${id}/source-control`);
  assert.equal(nonRepo.status, 200);
  assert.equal(nonRepo.value.repository, false);
  assert.equal(nonRepo.value.changeRequest, null);
  assert.equal(ghCalls.length, 0);

  initRepo(fx);
  await writeFile(join(fx.projectDir, 'README.md'), '# Base\n');
  assert.equal(fx.git(['add', '.']).status, 0);
  assert.equal(fx.git(['commit', '-qm', 'initial']).status, 0);
  const branch = fx.git(['symbolic-ref', '--short', 'HEAD']).stdout.trim();
  const origin = join(fx.root, 'origin.git');
  await mkdir(origin, { recursive: true });
  assert.equal(fx.git(['init', '--bare', '-q'], origin).status, 0);
  assert.equal(fx.git(['remote', 'add', 'origin', origin]).status, 0);
  assert.equal(fx.git(['push', '-q', '-u', 'origin', branch]).status, 0);
  const localOnly = await fx.api('GET', `/api/sessions/${id}/source-control`);
  assert.equal(localOnly.value.repository, true);
  assert.equal(localOnly.value.branch, branch);
  assert.equal(localOnly.value.upstream.state, 'in_sync');
  assert.equal(localOnly.value.upstream.ahead, 0);
  assert.equal(localOnly.value.upstream.behind, 0);
  assert.equal(localOnly.value.remotes[0].provider, null);
  assert.equal(localOnly.value.changeRequest, null);
  assert.equal(ghCalls.length, 0);

  assert.equal(fx.git(['remote', 'set-url', 'origin', 'https://user:secret@github.com/owner/repo.git']).status, 0);
  const synced = await fx.api('GET', `/api/sessions/${id}/source-control`);
  assert.equal(synced.status, 200);
  assert.equal(synced.value.remotes[0].url, 'https://github.com/owner/repo.git');
  assert.equal(synced.value.remotes[0].host, 'github.com');
  assert.equal(synced.value.remotes[0].provider, 'github');
  assert.equal(synced.value.upstream.remote, 'origin');
  assert.equal(synced.value.upstream.state, 'in_sync');
  assert.equal(synced.value.changeRequest.status, 'ok');
  const pull = synced.value.changeRequest.pull;
  assert.equal(pull.number, 42);
  assert.equal(pull.title.length, 200);
  assert.match(pull.title, /…$/u);
  assert.equal(pull.url, 'https://github.com/owner/repo/pull/42');
  assert.equal(pull.state, 'open');
  assert.equal(pull.draft, false);
  assert.equal(pull.reviewDecision, 'approved');
  assert.deepEqual(pull.checks, { total: 4, passing: 2, failing: 1, pending: 1, truncated: false });
  assert.equal(pull.headBranch, 'feature/source-control');
  assert.equal(pull.baseBranch, 'main');
  assert.equal(JSON.stringify(synced.value).includes('secret'), false);
  assert.equal(ghCalls.length, 1);
  assert.equal(ghCalls[0].command, 'gh');
  assert.equal(ghCalls[0].cwd, fx.projectDir);
  assert.equal(ghCalls[0].timeoutMs, 15_000);
  assert.deepEqual([...ghCalls[0].args].slice(0, 3), ['pr', 'view', '--json']);

  commitFile(fx, fx.projectDir, 'ahead.txt', 'ahead\n', 'local ahead');
  const ahead = await fx.api('GET', `/api/sessions/${id}/source-control`);
  assert.equal(ahead.value.upstream.state, 'ahead');
  assert.equal(ahead.value.upstream.ahead, 1);
  assert.equal(ahead.value.upstream.behind, 0);
  assert.equal(fx.git(['reset', '--hard', `origin/${branch}`]).status, 0);
  assert.equal(fx.git(['remote', 'set-url', 'origin', origin]).status, 0);
  const clone = join(fx.root, 'clone');
  assert.equal(fx.git(['clone', '-q', origin, clone]).status, 0);
  assert.equal(fx.git(['config', 'user.email', 'desktop@example.test'], clone).status, 0);
  assert.equal(fx.git(['config', 'user.name', 'Desktop Test'], clone).status, 0);
  commitFile(fx, clone, 'remote.txt', 'remote\n', 'remote commit');
  assert.equal(fx.git(['push', '-q', 'origin', branch], clone).status, 0);
  assert.equal(fx.git(['fetch', '-q', 'origin']).status, 0);
  assert.equal(fx.git(['remote', 'set-url', 'origin', 'https://user:secret@github.com/owner/repo.git']).status, 0);
  const behind = await fx.api('GET', `/api/sessions/${id}/source-control`);
  assert.equal(behind.value.upstream.state, 'behind');
  assert.equal(behind.value.upstream.ahead, 0);
  assert.equal(behind.value.upstream.behind, 1);
  commitFile(fx, fx.projectDir, 'diverge.txt', 'diverge\n', 'local diverge');
  const diverged = await fx.api('GET', `/api/sessions/${id}/source-control`);
  assert.equal(diverged.value.upstream.state, 'diverged');
  assert.equal(diverged.value.upstream.ahead, 1);
  assert.equal(diverged.value.upstream.behind, 1);

  assert.equal(fx.git(['checkout', '-q', '--detach', 'HEAD']).status, 0);
  const detached = await fx.api('GET', `/api/sessions/${id}/source-control`);
  assert.equal(detached.value.detached, true);
  assert.equal(detached.value.branch, null);
  assert.equal(detached.value.upstream, null);
  assert.equal(detached.value.changeRequest.status, 'empty');
  assert.equal(detached.value.changeRequest.reason, 'no_branch');

  const unbornDir = join(fx.root, 'unborn');
  await mkdir(unbornDir, { recursive: true });
  initRepo(fx, unbornDir);
  const unbornProject = await fx.api('POST', '/api/projects', { directory: unbornDir, name: 'Unborn' });
  const unbornSession = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: unbornProject.value.project.id },
  });
  const unborn = await fx.api('GET', `/api/sessions/${unbornSession.value.session.id}/source-control`);
  assert.equal(unborn.value.unborn, true);
  assert.equal(unborn.value.upstream, null);
  assert.equal(unborn.value.changeRequest, null);
});

test('source control endpoint degrades gracefully when gh is unavailable or reports no pull request', async (t) => {
  let nextResult = { code: 0, stdout: '', stderr: '' };
  let calls = 0;
  const ghRunner = async () => {
    calls += 1;
    if (nextResult instanceof Error) throw nextResult;
    return nextResult;
  };
  const fx = await startSourceControlFixture(t, { sourceControlGhRunner: ghRunner });
  initRepo(fx);
  await writeFile(join(fx.projectDir, 'README.md'), '# Base\n');
  assert.equal(fx.git(['add', '.']).status, 0);
  assert.equal(fx.git(['commit', '-qm', 'initial']).status, 0);
  const branch = fx.git(['symbolic-ref', '--short', 'HEAD']).stdout.trim();
  assert.equal(fx.git(['remote', 'add', 'origin', 'git@github.com:owner/repo.git']).status, 0);
  const id = fx.session.id;
  const cases = [
    [{ code: 127, stdout: '', stderr: 'gh_unavailable' }, 'unavailable', 'gh_missing'],
    [{ code: 124, stdout: '', stderr: 'gh_timeout' }, 'unavailable', 'timeout'],
    [{ code: 1, stdout: '', stderr: 'no pull requests found for branch' }, 'empty', null],
    [{ code: 1, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login' }, 'disconnected', 'not_authenticated'],
    [{ code: 1, stdout: '', stderr: 'HTTP 500 Internal Server Error' }, 'unavailable', 'failed'],
    [{ code: 0, stdout: 'not-json', stderr: '' }, 'unavailable', 'malformed'],
    [{ code: 0, stdout: '{"number":7,"title":"No URL","url":"javascript:alert(1)","state":"WEIRD"}', stderr: '' }, 'ok', null],
    [new Error('runner exploded'), 'unavailable', 'failed'],
  ];
  for (const [result, status, reason] of cases) {
    nextResult = result;
    const response = await fx.api('GET', `/api/sessions/${id}/source-control`);
    assert.equal(response.status, 200);
    assert.equal(response.value.changeRequest.provider, 'github');
    assert.equal(response.value.changeRequest.status, status);
    assert.equal(response.value.changeRequest.reason, reason);
    if (status === 'ok') {
      assert.equal(response.value.changeRequest.pull.number, 7);
      assert.equal(response.value.changeRequest.pull.url, null);
      assert.equal(response.value.changeRequest.pull.state, 'unknown');
      assert.equal(response.value.changeRequest.pull.checks.total, 0);
    } else {
      assert.equal(response.value.changeRequest.pull, null);
    }
  }
  assert.equal(calls, cases.length);
  assert.equal(branch.length > 0, true);
});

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

test('source control client action loads status, guards stale responses, and connects to Changes tab', async () => {
  const calls = { get: [] };
  let renderCount = 0;
  let next = { repository: true, branch: 'main', changeRequest: null };
  let deferred = null;
  const app = {
    state,
    api: {
      get(path) {
        calls.get.push(path);
        if (deferred) return deferred.promise;
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve(next);
      },
    },
    renderRightPanel() {
      renderCount += 1;
    },
  };
  const actions = { toast() {} };
  installDiffActions(app, actions);
  installPanelActions(app, actions);
  Object.assign(state.right, {
    tab: 'changes', changes: null, sourceControl: null, sourceControlLoading: false, sourceControlError: null,
  });
  state.selectedId = 'ses_sc';
  state.newSession = null;
  const tabCalls = [];
  const originalRefresh = actions.refreshChanges;
  const originalLoad = actions.loadSourceControlStatus;
  actions.refreshChanges = async () => {
    tabCalls.push('changes');
    state.right.changes = { repository: true, branch: 'main', files: [], recorded: [] };
  };
  actions.loadSourceControlStatus = async () => {
    tabCalls.push('source-control');
    state.right.sourceControl = next;
  };
  await actions.loadRightTab();
  assert.deepEqual(tabCalls, ['changes', 'source-control']);
  actions.refreshChanges = originalRefresh;
  actions.loadSourceControlStatus = originalLoad;

  await actions.loadSourceControlStatus();
  assert.deepEqual(calls.get, ['/api/sessions/ses_sc/source-control']);
  assert.equal(state.right.sourceControl, next);
  assert.equal(state.right.sourceControlLoading, false);
  assert.equal(state.right.sourceControlError, null);
  assert.ok(renderCount >= 2);

  next = new Error('Source control status failed.');
  await actions.loadSourceControlStatus();
  assert.equal(state.right.sourceControlError, 'Source control status failed.');
  assert.equal(state.right.sourceControlLoading, false);

  let resolveDeferred;
  deferred = { promise: new Promise((resolve) => { resolveDeferred = resolve; }) };
  state.right.sourceControl = null;
  const pending = actions.loadSourceControlStatus();
  state.selectedId = 'ses_other';
  resolveDeferred({ repository: false, changeRequest: null });
  await pending;
  assert.equal(state.right.sourceControl, null);
  assert.equal(state.right.sourceControlLoading, true);
  deferred = null;
});

function renderChangesPanel(sourceControl, extra = {}) {
  const called = [];
  const actions = {
    refreshChanges() {},
    loadSourceControlStatus() {
      called.push(['loadSourceControlStatus']);
    },
    openDiff() {},
    openRecordedDiff() {},
    stageFile() {},
    unstageFile() {},
    stageAll() {},
    unstageAll() {},
    commitChanges() {},
    setCommitMessage() {},
  };
  Object.assign(state.right, {
    changes: { repository: true, branch: 'main', files: [], recorded: [] },
    diff: null, commitMessage: '', gitBusy: false, gitError: null,
    changesLoading: false, changesError: null, turnReview: null,
    sourceControl, sourceControlLoading: false, sourceControlError: null,
  }, extra);
  const root = renderChanges({ state, actions });
  return { root, called };
}

test('Changes panel renders source control sync, pull request, empty, unavailable, and error states', () => {
  const dom = createFakeDom();
  try {
    const loading = renderChangesPanel(null, { sourceControlLoading: true });
    assert.match(textOf(loading.root), /Loading source control…/u);
    const nonRepo = renderChangesPanel({
      repository: false, unavailableReason: null, branch: null, detached: false, unborn: false,
      upstream: null, remotes: [], remotesTruncated: false, changeRequest: null,
    }, { changes: { repository: false, files: [], recorded: [] } });
    assert.match(textOf(nonRepo.root), /Not a Git repository — branch sync is unavailable\./u);
    const noProvider = renderChangesPanel({
      repository: true, unavailableReason: null, branch: 'main', detached: false, unborn: false,
      upstream: { remote: 'origin', branch: 'main', ahead: 0, behind: 0, state: 'in_sync' },
      remotes: [{ name: 'origin', url: 'https://example.test/o/r.git', host: 'example.test', provider: null }],
      remotesTruncated: false, changeRequest: null,
    });
    const noProviderText = textOf(noProvider.root);
    assert.match(noProviderText, /Branch main/u);
    assert.match(noProviderText, /in sync · ↑0 ↓0/u);
    assert.match(noProviderText, /No GitHub remote is configured/u);
    const pullStatus = {
      repository: true, unavailableReason: null, branch: 'feature/sc', detached: false, unborn: false,
      upstream: { remote: 'origin', branch: 'feature/sc', ahead: 2, behind: 1, state: 'diverged' },
      remotes: [
        { name: 'origin', url: 'https://github.com/o/r.git', host: 'github.com', provider: 'github' },
        { name: 'a', url: '', host: 'a.test', provider: null },
        { name: 'b', url: '', host: 'b.test', provider: null },
        { name: 'c', url: '', host: 'c.test', provider: null },
      ],
      remotesTruncated: true,
      changeRequest: {
        provider: 'github', status: 'ok', reason: null,
        pull: {
          number: 42, title: 'Add parity slice', url: 'https://github.com/o/r/pull/42',
          state: 'open', draft: false, reviewDecision: 'approved',
          headBranch: 'feature/sc', baseBranch: 'main', updatedAt: null,
          checks: { total: 4, passing: 2, failing: 1, pending: 1, truncated: false },
        },
      },
    };
    const withPull = renderChangesPanel(pullStatus);
    const pullText = textOf(withPull.root);
    assert.match(pullText, /diverged · ↑2 ↓1/u);
    assert.match(pullText, /\+1 more/u);
    assert.match(pullText, /bounded/u);
    assert.match(pullText, /#42 Add parity slice/u);
    assert.match(pullText, /Checks · 2\/4 passing · 1 failing · 1 pending/u);
    assert.match(pullText, /feature\/sc → main/u);
    assert.match(pullText, /approved/u);
    const link = findAll(withPull.root, (node) => node.tagName === 'a' && node.className === 'source-control-pull-title')[0];
    assert.equal(link.attributes.href, 'https://github.com/o/r/pull/42');
    assert.equal(link.attributes.target, '_blank');
    assert.equal(link.attributes.rel, 'noopener noreferrer');
    const refresh = findAll(withPull.root, (node) => node.attributes['aria-label'] === 'Refresh source control status')[0];
    refresh.listeners.get('click')();
    assert.deepEqual(withPull.called, [['loadSourceControlStatus']]);
    const disconnected = renderChangesPanel({
      ...pullStatus,
      changeRequest: { provider: 'github', status: 'disconnected', reason: 'not_authenticated', pull: null },
    });
    assert.match(textOf(disconnected.root), /gh auth login/u);
    const unavailable = renderChangesPanel({
      ...pullStatus,
      changeRequest: { provider: 'github', status: 'unavailable', reason: 'gh_missing', pull: null },
    });
    assert.match(textOf(unavailable.root), /GitHub CLI \(gh\) was not found on PATH\./u);
    const gitMissing = renderChangesPanel({
      repository: false, unavailableReason: 'git_missing', changeRequest: null,
    }, { changes: { repository: false, files: [], recorded: [] } });
    assert.match(textOf(gitMissing.root), /Git is not available on this machine\./u);
    const errored = renderChangesPanel(null, { sourceControlError: 'desktop_offline' });
    assert.match(textOf(errored.root), /desktop_offline/u);
    const retry = findAll(errored.root, (node) => node.attributes['aria-label'] === 'Retry source control status')[0];
    retry.listeners.get('click')();
    assert.deepEqual(errored.called, [['loadSourceControlStatus']]);
    assert.equal(syncStateText(null), null);
    assert.equal(changeRequestMessage(null), 'No GitHub remote is configured, so no linked pull request is checked.');
  } finally {
    dom.restore();
  }
});
