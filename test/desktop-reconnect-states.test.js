// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { connectEventStream, resyncWorkspace, routeEvent } from '../src/desktop/client/js/events.js';
import { installBootActions } from '../src/desktop/client/js/actions-core.js';
import { installViewActions } from '../src/desktop/client/js/actions-session.js';
import { renderTranscript } from '../src/desktop/client/js/transcript.js';
import { renderContext } from '../src/desktop/client/js/views.js';
import { renderTrajectoryView } from '../src/desktop/client/js/trajectory.js';
import {
  newSessionData, reconcileSelectedSession, state,
} from '../src/desktop/client/js/state.js';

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
      this.innerHTML = '';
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
      this.children = this.children.filter((item) => item !== child);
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
    element(tag = 'div') {
      return new FakeElement(tag);
    },
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function textOf(node) {
  if (!node) return '';
  if (node.children?.length) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function buttonByText(root, text) {
  return findAll(root, (node) => node.tagName === 'button' && textOf(node).includes(text))[0] ?? null;
}

function session(id, extra = {}) {
  return {
    id, title: `Session ${id}`, destination: { kind: 'chats' }, status: 'idle',
    waiting: [], model: { providerId: 'p', model: 'm' }, archivedAt: null, ...extra,
  };
}

function createAppStub(overrides = {}) {
  const calls = [];
  const app = {
    state,
    calls,
    renderAll() {
      calls.push('renderAll');
    },
    renderSidebar() {
      calls.push('renderSidebar');
    },
    renderTopbar() {
      calls.push('renderTopbar');
    },
    renderCenterView() {
      calls.push('renderCenterView');
    },
    renderDialogs() {
      calls.push('renderDialogs');
    },
    applyPreferences() {
      calls.push('applyPreferences');
    },
    actions: {
      refreshTrash: async () => undefined,
      scheduleOverviewRefresh() {
        calls.push('overviewRefresh');
      },
    },
    ...overrides,
  };
  return app;
}

test('deleted and archived sessions clear stale active selection and drafts', (t) => {
  const previous = {
    selectedId: state.selectedId,
    newSession: state.newSession,
    sessions: state.sessions,
    sessionData: state.sessionData,
    contextPopoverOpen: state.contextPopoverOpen,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.newSession = previous.newSession;
    state.sessions = previous.sessions;
    state.sessionData = previous.sessionData;
    state.contextPopoverOpen = previous.contextPopoverOpen;
  });

  const app = createAppStub();
  state.sessions = [session('ses_a'), session('ses_b')];
  state.sessionData = new Map([['ses_a', newSessionData(state.sessions[0])]]);
  state.selectedId = 'ses_a';
  state.newSession = null;
  state.contextPopoverOpen = true;
  routeEvent(app, 'session.deleted', { sessionId: 'ses_a' });
  assert.equal(state.selectedId, null);
  assert.equal(state.sessionData.has('ses_a'), false);
  assert.equal(state.contextPopoverOpen, false);
  assert.equal(app.calls.includes('renderAll'), true);

  app.calls.length = 0;
  state.sessions = [session('ses_a'), session('ses_b')];
  state.sessionData = new Map([['ses_a', newSessionData(state.sessions[0])]]);
  state.selectedId = 'ses_a';
  state.newSession = null;
  routeEvent(app, 'session.deleted', { sessionId: 'ses_b' });
  assert.equal(state.selectedId, 'ses_a');
  assert.equal(app.calls.includes('renderAll'), false);
  assert.equal(app.calls.includes('renderSidebar'), true);

  app.calls.length = 0;
  state.sessions = [session('ses_draft')];
  state.sessionData = new Map([['ses_draft', newSessionData(state.sessions[0])]]);
  state.selectedId = 'ses_draft';
  state.newSession = { id: 'ses_draft', session: state.sessions[0] };
  routeEvent(app, 'session.deleted', { sessionId: 'ses_draft' });
  assert.equal(state.newSession, null);
  assert.equal(state.selectedId, null);
  assert.equal(app.calls.includes('renderAll'), true);

  app.calls.length = 0;
  state.sessions = [session('ses_a'), session('ses_b')];
  state.sessionData = new Map([['ses_a', newSessionData(state.sessions[0])]]);
  state.selectedId = 'ses_a';
  state.newSession = null;
  state.contextPopoverOpen = true;
  routeEvent(app, 'session.updated', {
    sessionId: 'ses_a',
    session: session('ses_a', { archivedAt: 1234 }),
  });
  assert.equal(state.selectedId, null);
  assert.equal(state.contextPopoverOpen, false);
  assert.equal(app.calls.includes('renderAll'), true);

  app.calls.length = 0;
  state.sessions = [session('ses_a'), session('ses_b')];
  state.selectedId = 'ses_a';
  state.newSession = null;
  routeEvent(app, 'session.updated', {
    sessionId: 'ses_b',
    session: session('ses_b', { archivedAt: 1234 }),
  });
  assert.equal(state.selectedId, 'ses_a');
  assert.equal(app.calls.includes('renderAll'), false);

  state.sessions = [session('ses_gone', { archivedAt: 55 })];
  state.selectedId = 'ses_gone';
  assert.equal(reconcileSelectedSession(), true);
  assert.equal(state.selectedId, null);
  assert.equal(reconcileSelectedSession(), false);
});

test('refreshSessions clears a selected session removed while disconnected', async (t) => {
  const previous = {
    selectedId: state.selectedId,
    newSession: state.newSession,
    sessions: state.sessions,
    sessionData: state.sessionData,
    contextPopoverOpen: state.contextPopoverOpen,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.newSession = previous.newSession;
    state.sessions = previous.sessions;
    state.sessionData = previous.sessionData;
    state.contextPopoverOpen = previous.contextPopoverOpen;
  });
  state.sessions = [session('ses_gone')];
  state.sessionData = new Map([['ses_gone', newSessionData(state.sessions[0])]]);
  state.selectedId = 'ses_gone';
  state.newSession = null;
  const app = createAppStub({
    api: { get: async () => ({ sessions: [] }) },
  });
  installBootActions(app, app.actions);
  await app.actions.refreshSessions();
  assert.equal(state.selectedId, null);
  assert.equal(state.sessionData.has('ses_gone'), false);
  assert.equal(app.calls.includes('renderAll'), true);
});

test('reconnect and resync refresh metadata, reload the selection, and clear archived sessions', async (t) => {
  const previous = {
    selectedId: state.selectedId,
    newSession: state.newSession,
    sessions: state.sessions,
    sessionData: state.sessionData,
    contextPopoverOpen: state.contextPopoverOpen,
    connection: state.connection,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.newSession = previous.newSession;
    state.sessions = previous.sessions;
    state.sessionData = previous.sessionData;
    state.contextPopoverOpen = previous.contextPopoverOpen;
    state.connection = previous.connection;
  });
  state.sessions = [session('ses_live')];
  state.sessionData = new Map([['ses_live', newSessionData(state.sessions[0])]]);
  state.selectedId = 'ses_live';
  state.newSession = null;
  const calls = [];
  const app = createAppStub();
  app.actions = {
    ...app.actions,
    async refreshSessions() {
      calls.push('sessions');
    },
    async refreshProjects() {
      calls.push('projects');
    },
    async refreshFolders() {
      calls.push('folders');
    },
    async refreshProviders() {
      calls.push('providers');
    },
    async refreshSnippets() {
      calls.push('snippets');
    },
    async refreshThemes() {
      calls.push('themes');
    },
    async refreshPreferences() {
      calls.push('preferences');
    },
    async refreshTrash() {
      calls.push('trash');
    },
    async loadSession(sessionId, options) {
      calls.push(`load:${sessionId}:${options?.silent === true ? 'silent' : 'loud'}`);
    },
  };
  let source = null;
  const factory = () => {
    source = {
      listeners: new Map(),
      addEventListener(type, handler) {
        this.listeners.set(type, handler);
      },
    };
    return source;
  };
  state.connection = 'reconnecting';
  connectEventStream(app, factory);
  source.onopen();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state.connection, 'connected');
  assert.deepEqual(calls.slice(0, 8), [
    'sessions', 'projects', 'folders', 'providers', 'snippets', 'themes', 'preferences', 'trash',
  ]);
  assert.equal(calls.at(-1), 'load:ses_live:silent');
  assert.equal(state.selectedId, 'ses_live');
  assert.equal(app.calls.includes('renderAll'), true);
  assert.equal(app.calls.includes('renderCenterView'), false);

  calls.length = 0;
  state.connection = 'connecting';
  source.onopen();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, []);
  assert.equal(state.connection, 'connected');

  app.calls.length = 0;
  state.selectedId = 'ses_live';
  state.sessions = [session('ses_live', { archivedAt: 99 })];
  const resync = await resyncWorkspace(app, { reloadTranscript: false });
  assert.equal(resync.ok, true);
  assert.equal(state.selectedId, null);
  assert.equal(app.calls.includes('renderAll'), true);
});

test('resync tolerates partial refresh failures and keeps the valid selection', async (t) => {
  const previous = {
    selectedId: state.selectedId,
    newSession: state.newSession,
    sessions: state.sessions,
    sessionData: state.sessionData,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.newSession = previous.newSession;
    state.sessions = previous.sessions;
    state.sessionData = previous.sessionData;
  });
  state.sessions = [session('ses_live')];
  state.sessionData = new Map([['ses_live', newSessionData(state.sessions[0])]]);
  state.selectedId = 'ses_live';
  state.newSession = null;
  const app = createAppStub();
  app.actions = {
    ...app.actions,
    async refreshSessions() {},
    async refreshSnippets() {
      throw new Error('snippets unavailable');
    },
    async loadSession() {},
  };
  const result = await resyncWorkspace(app);
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(state.selectedId, 'ses_live');
  assert.equal(app.calls.includes('renderAll'), true);
});

test('transcript, context, and trajectory load errors offer working retries', async (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const previous = {
    selectedId: state.selectedId,
    view: state.view,
    sessionData: state.sessionData,
    contextPopoverOpen: state.contextPopoverOpen,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.view = previous.view;
    state.sessionData = previous.sessionData;
    state.contextPopoverOpen = previous.contextPopoverOpen;
  });
  state.selectedId = 'ses_err';
  state.sessionData = new Map();
  state.contextPopoverOpen = false;

  const calls = [];
  const app = {
    state,
    actions: {
      loadSession(sessionId) {
        calls.push(`session:${sessionId}`);
      },
      loadContext(force) {
        calls.push(`context:${force}`);
      },
      loadTrajectory(force) {
        calls.push(`trajectory:${force}`);
      },
    },
  };

  const transcriptData = newSessionData(session('ses_err'));
  transcriptData.error = 'Messages unavailable.';
  state.sessionData.set('ses_err', transcriptData);
  const transcriptRoot = dom.element('div');
  renderTranscript(transcriptRoot, app);
  assert.match(textOf(transcriptRoot), /Messages unavailable\./u);
  assert.equal(findAll(transcriptRoot, (node) => node.attributes?.role === 'alert').length, 1);
  buttonByText(transcriptRoot, 'Retry').click();
  assert.deepEqual(calls, ['session:ses_err']);

  const contextData = newSessionData(session('ses_err'));
  contextData.error = 'Context unavailable.';
  state.sessionData.set('ses_err', contextData);
  const contextRoot = dom.element('div');
  renderContext(contextRoot, app);
  assert.match(textOf(contextRoot), /Context unavailable\./u);
  assert.doesNotMatch(textOf(contextRoot), /Loading context/u);
  buttonByText(contextRoot, 'Retry').click();
  assert.equal(calls.at(-1), 'context:true');

  const trajectoryData = newSessionData(session('ses_err'));
  trajectoryData.trajectoryError = 'Trajectory unavailable.';
  state.sessionData.set('ses_err', trajectoryData);
  const trajectoryRoot = dom.element('div');
  renderTrajectoryView(trajectoryRoot, app);
  assert.match(textOf(trajectoryRoot), /Trajectory unavailable\./u);
  buttonByText(trajectoryRoot, 'Retry').click();
  assert.equal(calls.at(-1), 'trajectory:true');
});

test('context retry clears the error, shows loading, and recovers or reports failure', async (t) => {
  const previous = {
    selectedId: state.selectedId,
    newSession: state.newSession,
    view: state.view,
    sessionData: state.sessionData,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.newSession = previous.newSession;
    state.view = previous.view;
    state.sessionData = previous.sessionData;
  });
  state.selectedId = 'ses_ctx';
  state.newSession = null;
  state.view = 'context';
  state.sessionData = new Map();
  const data = newSessionData(session('ses_ctx'));
  state.sessionData.set('ses_ctx', data);
  const renders = [];
  const toasts = [];
  let reply = Promise.reject(Object.assign(new Error('Context load failed.'), { code: 'desktop_context_failed' }));
  const app = {
    state,
    api: { get: () => reply },
    actions: {
      toast(message, tone) {
        toasts.push({ message, tone });
      },
    },
    renderCenterView() {
      renders.push(data.error);
    },
    renderWorkPanel() {},
    renderTopbar() {},
    renderPopover() {},
  };
  installViewActions(app, app.actions);
  await app.actions.loadContext(true);
  assert.equal(data.error, 'Context load failed.');
  assert.equal(renders.at(-1), 'Context load failed.');
  assert.deepEqual(toasts.at(-1), { message: 'Context load failed.', tone: 'error' });

  reply = Promise.resolve({ pins: [], work: { tasks: [] } });
  const retry = app.actions.loadContext(true);
  assert.equal(data.error, null);
  assert.equal(renders.at(-1), null);
  await retry;
  assert.equal(data.contextLoaded, true);
  assert.deepEqual(data.context.pins, []);
});
