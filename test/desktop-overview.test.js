// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import {
  OVERVIEW_RECENT_LIMIT,
  buildDesktopOverview,
  recentOverviewSessions,
  summarizeOverviewProviders,
  summarizeOverviewSessions,
  summarizeOverviewUsage,
} from '../src/desktop/service/overview.js';
import {
  overviewProviderHealth, recentSessionStatus, renderOverview,
} from '../src/desktop/client/js/overview.js';
import { installOverviewActions, isOverviewVisible } from '../src/desktop/client/js/actions-overview.js';
import { paletteCommands } from '../src/desktop/client/js/actions-palette.js';
import { state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function replyProvider(usage = null) {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      if (usage) yield { type: 'usage', usage };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t) {
  const root = await createScratch('nna-desktop-overview-');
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

async function connect(t, paths, usage = null) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory: replyProvider(usage), engineClass: TypedSessionEngine,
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
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met before timeout');
}

function findAll(node, predicate, result = []) {
  if (predicate(node)) result.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, result);
  return result;
}

function textOf(node) {
  if (!node) return '';
  if (node.textContent && !node.children?.length) return node.textContent;
  const childText = (node.children ?? []).map((child) => textOf(child)).join('');
  return `${node.textContent ?? ''}${childText}`;
}

function buttonByText(root, text) {
  return findAll(root, (node) => node.tagName === 'button' && textOf(node).includes(text))[0] ?? null;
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
      this.style = { setProperty() {} };
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    click() {
      const handler = this.listeners.get('click');
      if (handler) handler({ target: this, currentTarget: this });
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

test('overview summaries are bounded and derive review, attention, and provider facts without secrets', async () => {
  const sessions = [
    { id: 's1', title: 'Running', destination: { kind: 'chats' }, status: 'running', waiting: [], reviewPosture: 'prompt' },
    {
      id: 's2', title: 'Waiting', destination: { kind: 'chats' }, status: 'waiting',
      waiting: [{ kind: 'permission' }, { kind: 'question' }, { kind: 'permission' }],
      reviewPosture: 'unattended', unread: true, attention: { kind: 'waiting', at: 5 },
    },
    { id: 's3', title: 'Archived', destination: { kind: 'chats' }, archivedAt: 20, draft: true, reviewPosture: 'bogus' },
  ];
  const summary = summarizeOverviewSessions(sessions);
  assert.equal(summary.total, 3);
  assert.equal(summary.archived, 1);
  assert.equal(summary.drafts, 1);
  assert.equal(summary.running, 1);
  assert.equal(summary.waiting, 1);
  assert.equal(summary.idle, 1);
  assert.equal(summary.waitingOnOperator, 1);
  assert.equal(summary.permissionWaiting, 2);
  assert.equal(summary.questionWaiting, 1);
  assert.equal(summary.unread, 1);
  assert.equal(summary.attentionWaiting, 1);
  assert.deepEqual(summary.reviewPostures, { prompt: 1, 'auto-review': 1, unattended: 1 });

  const many = Array.from({ length: 2_000 }, (_, index) => ({
    id: `ses_${String(index).padStart(4, '0')}`,
    title: `Session ${index}`,
    destination: { kind: 'chats' },
    status: 'idle',
    lastActivityAt: index,
    worktree: index === 1_999 ? { branch: 'feature/overview', path: '/secret/path' } : null,
  }));
  many.push({ id: 'ses_archived', title: 'Archived', destination: { kind: 'chats' }, archivedAt: 99, lastActivityAt: 9_999 });
  const recent = recentOverviewSessions(many);
  assert.equal(recent.length, OVERVIEW_RECENT_LIMIT);
  assert.equal(recent[0].id, 'ses_1999');
  assert.equal(recent.some((session) => session.id === 'ses_archived'), false);
  assert.deepEqual(recent[0].worktree, { branch: 'feature/overview' });

  const providerService = {
    async list() {
      return {
        providerless: false,
        primary: { providerId: 'fixture', model: 'fixture-model' },
        profiles: [{
          providerId: 'fixture', displayName: 'Fixture', model: 'fixture-model', active: true,
          endpoint: 'http://127.0.0.1:9/v1', credential_env: 'TOP_SECRET_ENV',
          credential: { source: 'secret', secret_id: 'secret-123' },
        }],
      };
    },
  };
  const providers = await summarizeOverviewProviders(providerService);
  assert.equal(providers.available, true);
  assert.equal(providers.status, 'ready');
  assert.deepEqual(providers.profiles, [{ providerId: 'fixture', name: 'Fixture', model: 'fixture-model', active: true }]);
  assert.equal(JSON.stringify(providers).includes('TOP_SECRET_ENV'), false);
  assert.equal(JSON.stringify(providers).includes('secret-123'), false);

  const setup = await summarizeOverviewProviders({ async list() { return { providerless: true, profiles: [], primary: {} }; } });
  assert.equal(setup.status, 'needs_setup');
  assert.equal(setup.primary, null);
  const unavailable = await summarizeOverviewProviders({
    async list() {
      throw Object.assign(new Error('x'.repeat(400)), { code: 'provider_configuration_invalid' });
    },
  });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.error.code, 'provider_configuration_invalid');
  assert.ok(unavailable.error.message.length <= 240);
  const emptyUsage = await summarizeOverviewUsage([], undefined);
  assert.equal(emptyUsage.available, false);
  assert.equal(emptyUsage.totalTokens, 0);
});

test('overview endpoint enforces auth, summarizes indexes, records bounded usage, and survives restart', async (t) => {
  const { paths, projectDir } = await createPaths(t);
  const fx = await connect(t, paths, { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
  const unauthenticated = await fetch(`${fx.base}/api/overview`);
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await fx.api('POST', '/api/overview', {});
  assert.equal(wrongMethod.status, 405);

  const empty = await fx.api('GET', '/api/overview');
  assert.equal(empty.status, 200);
  assert.equal(empty.value.sessions.total, 0);
  assert.deepEqual(empty.value.recent, []);
  assert.equal(empty.value.providers.available, true);
  assert.equal(empty.value.providers.status, 'ready');
  assert.equal(empty.value.usage.available, false);
  assert.equal(empty.value.projects.total, 0);
  assert.equal(empty.value.scheduled.total, 0);
  assert.equal(typeof empty.value.generatedAt, 'number');

  const project = await fx.api('POST', '/api/projects', { directory: projectDir, name: 'Overview Lab' });
  assert.equal(project.status, 201);
  const chat = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Overview Chat' });
  const archived = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id }, title: 'Archived Chat',
  });
  assert.equal(chat.status, 201);
  assert.equal(archived.status, 201);
  await fx.api('POST', `/api/sessions/${archived.value.session.id}/archive`, { archived: true });
  const prompt = await fx.api('POST', `/api/sessions/${chat.value.session.id}/prompt`, { content: 'Record usage' });
  assert.equal(prompt.status, 202);
  await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${chat.value.session.id}/messages`);
    return messages.value?.session?.status === 'idle' && messages.value?.turns?.at(-1)?.outcome?.outcome === 'completed';
  });

  const overview = await fx.api('GET', '/api/overview');
  assert.equal(overview.status, 200);
  assert.equal(overview.value.sessions.total, 2);
  assert.equal(overview.value.sessions.archived, 1);
  assert.equal(overview.value.projects.total, 1);
  assert.equal(overview.value.projects.trusted, 1);
  assert.deepEqual(overview.value.recent.map((session) => session.id), [chat.value.session.id]);
  assert.equal(overview.value.recent[0].title, 'Overview Chat');
  assert.equal(overview.value.usage.available, true);
  assert.equal(overview.value.usage.sessionsWithUsage, 1);
  assert.equal(overview.value.usage.promptTokens, 100);
  assert.equal(overview.value.usage.completionTokens, 20);
  assert.equal(overview.value.usage.totalTokens, 120);
  assert.equal(overview.value.providers.profileCount, 1);
  assert.deepEqual(overview.value.providers.profiles, [
    { providerId: 'fixture', name: 'fixture', model: 'fixture-model', active: true },
  ]);
  assert.equal(JSON.stringify(overview.value).includes('127.0.0.1:9'), false);

  await fx.service.close();
  const replacement = await connect(t, paths);
  const persisted = await replacement.api('GET', '/api/overview');
  assert.equal(persisted.status, 200);
  assert.equal(persisted.value.sessions.total, 2);
  assert.equal(persisted.value.usage.totalTokens, 120);
});

test('overview tolerates unavailable provider configuration and reports an error state', async () => {
  const overview = await buildDesktopOverview({
    host: { list: () => [] },
    projects: { list: () => [] },
    providers: {
      async list() {
        throw Object.assign(new Error('manifest is unreadable'), { code: 'provider_configuration_invalid' });
      },
    },
    scheduledTasks: { list: () => [] },
    paths: {},
  });
  assert.equal(overview.providers.available, false);
  assert.equal(overview.providers.status, 'unavailable');
  assert.equal(overview.providers.error.code, 'provider_configuration_invalid');
  assert.equal(overview.providers.error.message, 'manifest is unreadable');
  assert.equal(overview.recent.length, 0);
  assert.equal(overview.usage.available, false);
});

test('overview client helpers and renderer cover loading, error, empty, populated, and action paths', async () => {
  const dom = createFakeDom();
  try {
    const ready = overviewProviderHealth({
      providers: { available: true, status: 'ready', primary: { providerId: 'fixture', model: 'model-a' }, profileCount: 1 },
    }, 'connected');
    assert.equal(ready.service.label, 'Connected');
    assert.equal(ready.provider.label, 'Ready');
    assert.equal(ready.provider.tone, 'success');
    assert.match(ready.provider.detail, /fixture \/ model-a/u);
    const setup = overviewProviderHealth({ providers: { available: true, status: 'needs_setup', providerless: true, profileCount: 0 } }, 'reconnecting');
    assert.equal(setup.service.label, 'Reconnecting');
    assert.equal(setup.provider.label, 'Needs setup');
    const unavailable = overviewProviderHealth({ providers: { available: false, error: { message: 'broken manifest' } } }, 'connecting');
    assert.equal(unavailable.provider.label, 'Unavailable');
    assert.equal(unavailable.provider.detail, 'broken manifest');
    assert.equal(recentSessionStatus({ status: 'running' }).label, 'Running');
    assert.equal(recentSessionStatus({ status: 'waiting' }).label, 'Waiting on you');
    assert.equal(recentSessionStatus({ attentionKind: 'error' }).label, 'Needs attention');
    assert.equal(recentSessionStatus({ draft: true }).label, 'Draft');
    assert.equal(recentSessionStatus({ unread: true, attentionKind: 'ready' }).label, 'Unread');
    assert.equal(recentSessionStatus({}).label, 'Idle');

    const calls = [];
    const app = {
      state: {
        connection: 'connected',
        selectedId: null,
        newSession: null,
        overview: { data: null, loaded: false, loading: false, error: null, sequence: 0 },
      },
      actions: {
        loadOverview(force) { calls.push(['loadOverview', force]); return Promise.resolve(); },
        openNewSession(target) { calls.push(['openNewSession', target]); },
        openAddProjectDialog() { calls.push(['openAddProjectDialog']); },
        openScheduledTasks() { calls.push(['openScheduledTasks']); },
        openSettings(tab) { calls.push(['openSettings', tab]); },
        selectSession(sessionId) { calls.push(['selectSession', sessionId]); return Promise.resolve(); },
      },
    };
    const container = document.createElement('div');
    renderOverview(container, app);
    assert.match(textOf(container), /Loading workspace overview/u);

    app.state.overview.error = 'service unreachable';
    renderOverview(container, app);
    assert.match(textOf(container), /Overview is unavailable/u);
    assert.match(textOf(container), /service unreachable/u);
    buttonByText(container, 'Retry').click();
    assert.deepEqual(calls.at(-1), ['loadOverview', true]);

    app.state.overview.error = null;
    app.state.overview.data = {
      generatedAt: 100,
      sessions: {
        total: 4, archived: 1, drafts: 2, running: 1, waiting: 1, idle: 2, waitingOnOperator: 2,
        permissionWaiting: 1, questionWaiting: 1, unread: 3,
        reviewPostures: { prompt: 1, 'auto-review': 2, unattended: 1 },
      },
      recent: [{
        id: 'ses_recent', title: 'Recent overview chat', destination: { kind: 'chats' }, status: 'waiting',
        waitingCount: 1, unread: true, attentionKind: 'waiting', workState: 'open', draft: false,
        reviewPosture: 'auto-review', worktree: null, lastActivityAt: Date.now() - 5_000,
      }],
      projects: { total: 2, trusted: 2 },
      providers: {
        available: true, status: 'ready', providerless: false, primary: { providerId: 'fixture', model: 'model-a' },
        profileCount: 1, profiles: [{ providerId: 'fixture', name: 'Fixture', model: 'model-a', active: true }],
        profilesTruncated: false, error: null,
      },
      usage: {
        available: true, scannedSessions: 3, sessionsWithUsage: 2, promptTokens: 1_500,
        completionTokens: 20, totalTokens: 1_520, estimatedTokens: 0, truncated: true,
      },
      scheduled: { total: 2, enabled: 1, paused: 1, errors: 0 },
    };
    renderOverview(container, app);
    const populated = textOf(container);
    assert.match(populated, /Workspace overview/u);
    assert.match(populated, /Quick actions/u);
    assert.match(populated, /Recent overview chat/u);
    assert.match(populated, /Waiting on you/u);
    assert.match(populated, /Fixture/u);
    assert.match(populated, /1\.5k/u);
    assert.match(populated, /Review posture · Auto-review/u);
    assert.match(populated, /1 enabled · 2 total/u);
    buttonByText(container, 'New session').click();
    assert.deepEqual(calls.at(-1), ['openNewSession', null]);
    buttonByText(container, 'Configure providers').click();
    assert.deepEqual(calls.at(-1), ['openSettings', 'providers']);
    buttonByText(container, 'Recent overview chat').click();
    assert.deepEqual(calls.at(-1), ['selectSession', 'ses_recent']);
    app.state.overview.error = 'refresh failed';
    renderOverview(container, app);
    assert.match(textOf(container), /Refresh failed\./u);
    assert.match(textOf(container), /Recent overview chat/u);

    app.state.overview.data = { ...app.state.overview.data, recent: [] };
    app.state.overview.error = null;
    renderOverview(container, app);
    assert.match(textOf(container), /No recent sessions yet/u);
  } finally {
    dom.restore();
  }
});

test('overview actions guard concurrent loads and palette exposes the overview command', async () => {
  const prior = {
    selectedId: state.selectedId,
    newSession: state.newSession,
    overview: state.overview,
    dialogs: state.dialogs,
    sidebar: state.sidebar,
  };
  const calls = [];
  let response = { sessions: { total: 1 } };
  let shouldFail = false;
  const app = {
    state,
    api: {
      async get(path) {
        calls.push(['get', path]);
        if (shouldFail) throw Object.assign(new Error('overview failed'), { code: 'desktop_request_failed' });
        return response;
      },
    },
    closeContextPopover() {},
    closeSessionMenu() {},
    renderAll() { calls.push(['renderAll']); },
    renderCenterView() { calls.push(['renderCenterView']); },
    actions: {},
    overviewTimer: null,
  };
  installOverviewActions(app, app.actions);
  try {
    state.selectedId = 'ses_old';
    state.newSession = { id: 'ses_new' };
    state.overview = { data: null, loaded: false, loading: false, error: null, sequence: 0 };
    state.dialogs = { type: 'settings' };
    state.sidebar = { ...state.sidebar, mobileOpen: true };
    await app.actions.openOverview();
    assert.equal(state.selectedId, null);
    assert.equal(state.newSession, null);
    assert.equal(state.dialogs, null);
    assert.equal(state.sidebar.mobileOpen, false);
    assert.equal(state.overview.loaded, true);
    assert.deepEqual(state.overview.data, response);
    const getCount = calls.filter((call) => call[0] === 'get').length;
    await app.actions.loadOverview();
    assert.equal(calls.filter((call) => call[0] === 'get').length, getCount);

    response = { sessions: { total: 2 } };
    await app.actions.loadOverview(true);
    assert.deepEqual(state.overview.data, response);

    shouldFail = true;
    await app.actions.loadOverview(true);
    assert.equal(state.overview.error, 'overview failed');
    assert.deepEqual(state.overview.data, response);

    shouldFail = false;
    response = { sessions: { total: 3 } };
    let resolveFirst;
    let resolveSecond;
    let request = 0;
    app.api.get = () => {
      request += 1;
      return new Promise((resolve) => {
        if (request === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    };
    const first = app.actions.loadOverview(true);
    const second = app.actions.loadOverview(true);
    resolveFirst({ sessions: { total: 99 } });
    await first;
    resolveSecond({ sessions: { total: 3 } });
    await second;
    assert.deepEqual(state.overview.data, { sessions: { total: 3 } });

    assert.equal(isOverviewVisible(state), true);
    state.selectedId = 'ses_other';
    assert.equal(isOverviewVisible(state), false);
    const commands = paletteCommands(app);
    assert.ok(commands.some((command) => command.id === 'open-overview' && command.label === 'Open overview'));
  } finally {
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.overview = prior.overview;
    state.dialogs = prior.dialogs;
    state.sidebar = prior.sidebar;
  }
});
