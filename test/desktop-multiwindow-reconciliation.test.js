// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { newSessionData, state, upsertSession } from '../src/desktop/client/js/state.js';
import { installSessionNavigationActions } from '../src/desktop/client/js/actions-session.js';
import { installAttachmentActions } from '../src/desktop/client/js/actions-attachments.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function session(id, extra = {}) {
  return {
    id, title: `Session ${id}`, destination: { kind: 'chats' }, status: 'idle',
    waiting: [], model: { providerId: 'p', model: 'm' }, archivedAt: null,
    updatedAt: 100, ...extra,
  };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

function restoreState(previous) {
  for (const key of Object.keys(previous)) state[key] = previous[key];
}

test('stale session snapshots keep newer metadata while refreshing live fields', (t) => {
  const previous = {
    sessions: state.sessions, sessionData: state.sessionData, newSession: state.newSession,
  };
  t.after(() => restoreState(previous));
  const existing = session('ses_a', {
    title: 'Renamed elsewhere', pinnedAt: 77, folderId: 'fld_1', updatedAt: 300,
    status: 'running', waiting: [{ id: 'wait_1' }],
  });
  state.sessions = [existing];
  const data = newSessionData(existing);
  data.status = 'running';
  state.sessionData = new Map([['ses_a', data]]);
  state.newSession = { id: 'ses_a', session: existing };

  const stale = session('ses_a', {
    title: 'Old title', pinnedAt: null, folderId: null, updatedAt: 100, status: 'idle', waiting: [],
  });
  const merged = upsertSession(stale);
  assert.equal(merged.title, 'Renamed elsewhere');
  assert.equal(merged.pinnedAt, 77);
  assert.equal(merged.folderId, 'fld_1');
  assert.equal(merged.updatedAt, 300);
  assert.equal(merged.status, 'idle');
  assert.deepEqual(merged.waiting, []);
  assert.equal(state.sessions[0], merged);
  assert.equal(data.session, merged);
  assert.equal(data.status, 'idle');
  assert.deepEqual(data.waiting, []);
  assert.equal(state.newSession.session, merged);

  const fresh = session('ses_a', {
    title: 'Renamed again', pinnedAt: null, folderId: null, updatedAt: 400, status: 'idle', waiting: [],
  });
  const replaced = upsertSession(fresh);
  assert.equal(replaced.title, 'Renamed again');
  assert.equal(replaced.pinnedAt, null);
  assert.equal(replaced.updatedAt, 400);
  assert.equal(state.sessions[0], replaced);
});

test('transcript load keeps an optimistic prompt until turns advance and runs queued reloads', async (t) => {
  const previous = {
    selectedId: state.selectedId, sessions: state.sessions, sessionData: state.sessionData,
    newSession: state.newSession, view: state.view, contextPopoverOpen: state.contextPopoverOpen,
  };
  t.after(() => restoreState(previous));
  const firstTurn = { id: 'turn_1' };
  const secondTurn = { id: 'turn_2' };
  const current = session('ses_live', { title: 'Fresh title', pinnedAt: 12, updatedAt: 300 });
  state.selectedId = 'ses_live';
  state.newSession = null;
  state.view = 'chat';
  state.contextPopoverOpen = false;
  state.sessions = [current];
  const data = newSessionData(current);
  Object.assign(data, { loaded: true, turns: [firstTurn], status: 'idle' });
  state.sessionData = new Map([['ses_live', data]]);
  const requests = [];
  const calls = { renderAll: 0, loadContext: 0 };
  const app = {
    state,
    api: {
      get() {
        const request = deferred();
        requests.push(request);
        return request.promise;
      },
    },
    renderTranscript() {},
    renderAll() {
      calls.renderAll += 1;
    },
    actions: {
      async loadContext() {
        calls.loadContext += 1;
      },
    },
  };
  installSessionNavigationActions(app, app.actions);
  const first = app.actions.loadSession('ses_live', { silent: true });
  assert.equal(requests.length, 1);
  await app.actions.loadSession('ses_live', { silent: true });
  assert.equal(data.reloadRequested, true);
  data.optimisticPrompt = {
    content: 'hello', attachments: [], baselineTurns: 1, baselineTurnId: 'turn_1',
  };
  data.status = 'running';
  requests[0].resolve({
    turns: [firstTurn],
    session: session('ses_live', { title: 'Stale title', pinnedAt: null, updatedAt: 100, status: 'idle' }),
    waiting: [], queue: { items: [] },
  });
  await first;
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(data.optimisticPrompt?.content, 'hello');
  assert.equal(data.status, 'running');
  assert.equal(data.turns.length, 1);
  assert.equal(data.session.title, 'Fresh title');
  assert.equal(data.session.pinnedAt, 12);
  assert.equal(state.sessions[0].title, 'Fresh title');

  requests[1].resolve({
    turns: [firstTurn, secondTurn],
    session: session('ses_live', { title: 'Fresh title', pinnedAt: 12, updatedAt: 400, status: 'idle' }),
    waiting: [], queue: { items: [] },
  });
  await flush();
  await flush();
  assert.equal(data.loading, false);
  assert.equal(data.reloadRequested, false);
  assert.equal(data.optimisticPrompt, null);
  assert.equal(data.status, 'idle');
  assert.equal(data.turns.length, 2);
  assert.equal(calls.loadContext, 2);
  assert.ok(calls.renderAll >= 2);
});

test('a superseded session selection does not re-render or reload the newer selection', async (t) => {
  const previous = {
    selectedId: state.selectedId, sessions: state.sessions, sessionData: state.sessionData,
    newSession: state.newSession, right: state.right,
  };
  t.after(() => restoreState(previous));
  state.selectedId = null;
  state.newSession = null;
  state.sessions = [session('ses_a'), session('ses_b')];
  state.sessionData = new Map();
  state.right = { ...state.right, open: true };
  const loads = new Map();
  const skills = new Map();
  const calls = { renders: 0, rightLoads: 0 };
  const app = {
    state,
    api: {},
    actions: {},
    renderAll() {
      calls.renders += 1;
    },
  };
  installSessionNavigationActions(app, app.actions);
  Object.assign(app.actions, {
    async loadSession(sessionId) {
      const request = deferred();
      loads.set(sessionId, request);
      return request.promise;
    },
    async loadSkills(sessionId) {
      const request = deferred();
      skills.set(sessionId, request);
      return request.promise;
    },
    async loadRightTab() {
      calls.rightLoads += 1;
    },
    async markSessionRead() {},
    async reportPresence() {},
  });
  const first = app.actions.selectSession('ses_a', { silentMark: true });
  const second = app.actions.selectSession('ses_b', { silentMark: true });
  assert.equal(state.selectedId, 'ses_b');
  loads.get('ses_b').resolve();
  skills.get('ses_b').resolve();
  await second;
  assert.equal(calls.renders, 1);
  assert.equal(calls.rightLoads, 1);
  loads.get('ses_a').resolve();
  skills.get('ses_a').resolve();
  await first;
  assert.equal(state.selectedId, 'ses_b');
  assert.equal(calls.renders, 1);
  assert.equal(calls.rightLoads, 1);
});

test('late skill responses from another session are ignored', async (t) => {
  const previous = {
    selectedId: state.selectedId, newSession: state.newSession, composer: state.composer,
  };
  t.after(() => restoreState(previous));
  state.selectedId = 'ses_a';
  state.newSession = null;
  state.composer = { skills: [], skillsLoadedFor: null };
  const requests = [];
  const app = {
    state,
    api: {
      get() {
        const request = deferred();
        requests.push(request);
        return request.promise;
      },
    },
    actions: {},
  };
  installAttachmentActions(app, app.actions);
  const pending = app.actions.loadSkills('ses_a');
  state.selectedId = 'ses_b';
  requests[0].resolve({ skills: [{ id: 'from_a' }] });
  await pending;
  assert.deepEqual(state.composer.skills, []);
  assert.equal(state.composer.skillsLoadedFor, null);

  const current = app.actions.loadSkills('ses_b');
  requests[1].resolve({ skills: [{ id: 'from_b' }] });
  await current;
  assert.deepEqual(state.composer.skills, [{ id: 'from_b' }]);
  assert.equal(state.composer.skillsLoadedFor, 'ses_b');

  const failing = app.actions.loadSkills('ses_a');
  state.selectedId = 'ses_c';
  requests[2].reject(new Error('skills unavailable'));
  await failing;
  assert.deepEqual(state.composer.skills, [{ id: 'from_b' }]);
  assert.equal(state.composer.skillsLoadedFor, 'ses_b');
});
