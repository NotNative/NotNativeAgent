// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { installWorkActions, applyWorkSnapshot, taskUpdateDetail } from '../src/desktop/client/js/actions-work.js';
import {
  renderWorkPanel, workGoalStatusLabel, workGoalTone, workSummaryText, workTaskCounts,
  workTaskStatusLabel, workTaskTone,
} from '../src/desktop/client/js/work-panel.js';
import { state } from '../src/desktop/client/js/state.js';
import { routeEvent } from '../src/desktop/client/js/events.js';
import { TypedSessionEngine, isOperatorUserMessage } from './typed-provider-fixture.js';

const GOAL = {
  id: 'goal_panel', objective: 'Ship the live work panel', status: 'active',
  evidence: null, blockedReason: null, evidenceRef: null,
};

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

function workProvider() {
  return () => ({
    async *stream(request) {
      const lastUserIndex = request.messages.findLastIndex(isOperatorUserMessage);
      const hasTool = request.messages.slice(lastUserIndex + 1).some((message) => message.role === 'tool');
      if (!hasTool) {
        const args = {
          objective: 'Model ships the work panel',
          tasks: [{ title: 'Wire live events' }, { title: 'Verify panel updates' }],
        };
        yield {
          type: 'tool_fragment',
          fragments: [{ index: 0, id: 'call_work_plan', function: { name: 'work_plan', arguments: JSON.stringify(args) } }],
        };
        yield { type: 'terminal', finishReason: 'tool_calls' };
        return;
      }
      yield { type: 'text', text: 'Work plan updated.' };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t, prefix = 'nna-desktop-work-panel-') {
  const root = await createScratch(prefix);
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

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition was not met before timeout');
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

function findOne(node, predicate) {
  return findAll(node, predicate)[0] ?? null;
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
      this.focused = 0;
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

    focus() {
      this.focused += 1;
    }

    querySelector(selector) {
      const match = /^\[data-work-focus="([^"]+)"\]$/u.exec(selector);
      if (!match) return null;
      return findOne(this, (node) => node.dataset?.workFocus === match[1]);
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

test('work panel helpers summarize progress, labels, and tones', () => {
  assert.deepEqual(workTaskCounts({ tasks: [
    { id: 'T1', status: 'completed' },
    { id: 'T2', status: 'in_progress' },
    { id: 'T3', status: 'blocked' },
    { id: 'T4', status: 'pending' },
  ] }), { total: 4, done: 1, pending: 1, inProgress: 1, blocked: 1 });
  assert.equal(workSummaryText(null), 'No goal or tasks yet');
  assert.equal(workSummaryText({ tasks: [{ id: 'T1', status: 'pending' }] }), 'No goal set · 0/1 tasks done');
  assert.equal(workSummaryText({
    goal: GOAL,
    tasks: [{ id: 'T1', status: 'in_progress' }],
  }), 'Ship the live work panel · T1 in progress');
  assert.equal(workSummaryText({ goal: GOAL, tasks: [] }), 'Ship the live work panel');
  assert.equal(workTaskStatusLabel('in_progress'), 'In progress');
  assert.equal(workTaskStatusLabel('unknown'), 'Pending');
  assert.equal(workGoalStatusLabel('blocked'), 'Blocked');
  assert.equal(workGoalTone('completed'), 'success');
  assert.equal(workGoalTone('blocked'), 'warning');
  assert.equal(workGoalTone('active'), 'info');
  assert.equal(workTaskTone('completed'), 'success');
  assert.equal(workTaskTone('blocked'), 'warning');
  assert.equal(workTaskTone('in_progress'), 'info');
  assert.equal(workTaskTone('pending'), 'subtle');
});

test('work endpoints enforce auth and bounds, persist, and publish work.changed events', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const created = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const sessionId = created.value.session.id;
  const unauthenticated = await fetch(`${first.base}/api/sessions/${sessionId}/work`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await first.api('DELETE', `/api/sessions/${sessionId}/work/goal`)).status, 200);
  assert.equal((await first.api('GET', '/api/sessions/ses_missing/work')).status, 404);
  const setGoal = await first.api('PUT', `/api/sessions/${sessionId}/work/goal`, { objective: '  Ship the work panel  ' });
  assert.equal(setGoal.status, 200);
  assert.equal(setGoal.value.work.goal.objective, 'Ship the work panel');
  const goalEvent = first.service.eventBus.events.findLast((event) => event.type === 'work.changed');
  assert.equal(goalEvent.sessionId, sessionId);
  assert.equal(goalEvent.action, 'goal_set');
  assert.equal(goalEvent.work.goal.objective, 'Ship the work panel');
  const added = await first.api('POST', `/api/sessions/${sessionId}/work/tasks`, { title: 'Wire the panel' });
  assert.equal(added.status, 201);
  const taskId = added.value.work.tasks[0].id;
  const addedEvent = first.service.eventBus.events.findLast((event) => event.type === 'work.changed');
  assert.equal(addedEvent.action, 'task_added');
  assert.equal(addedEvent.work.tasks[0].id, taskId);
  const missingDetail = await first.api('PATCH', `/api/sessions/${sessionId}/work/tasks/${taskId}`, { status: 'completed' });
  assert.equal(missingDetail.status, 400);
  assert.equal(missingDetail.value.error.code, 'work_text_invalid');
  const tooLongGoal = await first.api('PUT', `/api/sessions/${sessionId}/work/goal`, { objective: 'x'.repeat(2049) });
  assert.equal(tooLongGoal.status, 400);
  assert.equal(tooLongGoal.value.error.code, 'work_text_invalid');
  const secondTask = await first.api('POST', `/api/sessions/${sessionId}/work/tasks`, { title: 'Block on review' });
  const secondId = secondTask.value.work.tasks[1].id;
  const completed = await first.api('PATCH', `/api/sessions/${sessionId}/work/tasks/${taskId}`, {
    status: 'completed', detail: 'Panel wired.',
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.value.work.tasks[0].status, 'completed');
  const blocked = await first.api('PATCH', `/api/sessions/${sessionId}/work/tasks/${secondId}`, {
    status: 'blocked', detail: 'Waiting for assets.',
  });
  assert.equal(blocked.status, 200);
  const blockedEvent = first.service.eventBus.events.findLast((event) => event.type === 'work.changed');
  assert.equal(blockedEvent.action, 'task_blocked');
  const goalBlocked = await first.api('POST', `/api/sessions/${sessionId}/work/goal/block`, { reason: 'Assets missing.' });
  assert.equal(goalBlocked.status, 200);
  assert.equal(goalBlocked.value.work.goal.status, 'blocked');
  await first.api('DELETE', `/api/sessions/${sessionId}/work/goal`);
  const cleared = await first.api('GET', `/api/sessions/${sessionId}/work`);
  assert.equal(cleared.value.work.goal, null);
  assert.deepEqual(cleared.value.work.tasks, []);
  await first.service.close();

  const modelFx = await connect(t, paths, workProvider());
  const modelSession = await modelFx.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const modelId = modelSession.value.session.id;
  const prompted = await modelFx.api('POST', `/api/sessions/${modelId}/prompt`, { content: 'Plan the panel work.' });
  assert.equal(prompted.status, 202);
  const modelEvent = await waitFor(() => modelFx.service.eventBus.events.find((event) => (
    event.type === 'work.changed' && event.sessionId === modelId && event.action === 'plan_replaced'
  )));
  assert.equal(modelEvent.work.goal.objective, 'Model ships the work panel');
  assert.deepEqual(modelEvent.work.tasks.map((task) => task.title), ['Wire live events', 'Verify panel updates']);
  await waitFor(async () => {
    const messages = await modelFx.api('GET', `/api/sessions/${modelId}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns.length === 1 ? messages.value : null;
  });
  await modelFx.service.close();
  const restarted = await connect(t, paths);
  const persisted = await restarted.api('GET', `/api/sessions/${modelId}/work`);
  assert.equal(persisted.status, 200);
  assert.equal(persisted.value.work.goal.objective, 'Model ships the work panel');
  assert.deepEqual(persisted.value.work.tasks.map((task) => task.status), ['pending', 'pending']);
});

test('work actions map to endpoints, default task detail, update state, and report failures', async () => {
  const prior = {
    sessions: state.sessions, selectedId: state.selectedId, view: state.view,
    sessionData: state.sessionData, contextPopoverOpen: state.contextPopoverOpen,
    newSession: state.newSession, workPanel: state.workPanel,
  };
  const calls = [];
  const toasts = [];
  let workRendered = 0;
  let contextRendered = 0;
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const session = { id: 'ses_work', title: 'Work', destination: { kind: 'chats' }, workState: 'open' };
  const data = { session, status: 'idle', work: null, context: { work: null, pins: [] } };
  state.sessions = [session];
  state.selectedId = 'ses_work';
  state.view = 'chat';
  state.newSession = null;
  state.contextPopoverOpen = false;
  state.workPanel = { collapsed: new Set(), editingGoal: new Set(), focusSelector: null };
  state.sessionData = new Map([['ses_work', data]]);
  const app = {
    state,
    api: {
      async put(path, body) {
        calls.push(['put', path, body]);
        if (body.objective === 'fail') throw new Error('goal write failed');
        return { work: { goal: body.objective ? { ...GOAL, objective: body.objective } : null, tasks: [] } };
      },
      async post(path, body) {
        calls.push(['post', path, body]);
        if (body.reason === 'fail') throw new Error('goal action failed');
        if (path.endsWith('/work/tasks')) {
          return { work: { goal: GOAL, tasks: [{ id: 'T1', title: body.title, status: 'pending', evidence: null }] } };
        }
        return { work: { goal: { ...GOAL, status: 'completed' }, tasks: [] } };
      },
      async patch(path, body) {
        calls.push(['patch', path, body]);
        if (body.status === 'blocked' && body.detail === 'bad') throw new Error('task write failed');
        return { work: { goal: GOAL, tasks: [{ id: 'T1', title: 'Wire', status: body.status, evidence: body.detail ?? null }] } };
      },
      async delete(path) {
        calls.push(['delete', path]);
        return { work: { goal: null, tasks: [] } };
      },
    },
    actions,
    renderWorkPanel: () => { workRendered += 1; },
    renderCenterView: () => { contextRendered += 1; },
    renderTopbar: () => {},
    renderPopover: () => {},
  };
  assert.equal(taskUpdateDetail('completed'), 'Completed from the desktop work panel.');
  assert.equal(taskUpdateDetail('blocked', '  Waiting  '), 'Waiting');
  assert.equal(taskUpdateDetail('in_progress'), null);
  installWorkActions(app, actions);
  try {
    const goalWork = await actions.setGoal('ses_work', '  Ship it  ');
    assert.equal(goalWork.goal.objective, 'Ship it');
    assert.deepEqual(calls.at(-1), ['put', '/api/sessions/ses_work/work/goal', { objective: 'Ship it' }]);
    assert.equal(data.work.goal.objective, 'Ship it');
    assert.equal(data.context.work.goal.objective, 'Ship it');
    assert.equal(workRendered, 1);
    assert.deepEqual(toasts.at(-1), { message: 'Goal saved.', tone: 'neutral' });
    assert.equal(await actions.setGoal('ses_work', 'fail'), null);
    assert.deepEqual(toasts.at(-1), { message: 'goal write failed', tone: 'error' });
    assert.equal(await actions.addTask('ses_work', '   '), null);
    const taskWork = await actions.addTask('ses_work', '  Wire panel  ');
    assert.deepEqual(calls.at(-1), ['post', '/api/sessions/ses_work/work/tasks', { title: 'Wire panel' }]);
    assert.equal(taskWork.tasks[0].status, 'pending');
    const completed = await actions.setTaskStatus('ses_work', 'T1', 'completed');
    assert.deepEqual(calls.at(-1), ['patch', '/api/sessions/ses_work/work/tasks/T1', {
      status: 'completed', detail: 'Completed from the desktop work panel.',
    }]);
    assert.equal(completed.tasks[0].evidence, 'Completed from the desktop work panel.');
    await actions.setTaskStatus('ses_work', 'T1', 'in_progress');
    assert.deepEqual(calls.at(-1), ['patch', '/api/sessions/ses_work/work/tasks/T1', { status: 'in_progress' }]);
    await actions.setTaskStatus('ses_work', 'T1', 'blocked', '  bad  ');
    assert.deepEqual(toasts.at(-1), { message: 'task write failed', tone: 'error' });
    const goalAction = await actions.goalAction('ses_work', 'complete', { evidence: 'Done.' });
    assert.equal(goalAction.goal.status, 'completed');
    await actions.goalAction('ses_work', 'block', { reason: 'fail' });
    assert.deepEqual(toasts.at(-1), { message: 'goal action failed', tone: 'error' });
    const cleared = await actions.clearWork('ses_work');
    assert.equal(cleared.goal, null);
    assert.deepEqual(calls.at(-1), ['delete', '/api/sessions/ses_work/work']);
    assert.deepEqual(toasts.at(-1), { message: 'Work cleared.', tone: 'neutral' });
    await actions.setGoal('ses_work', null);
    assert.deepEqual(calls.at(-1), ['put', '/api/sessions/ses_work/work/goal', { objective: null }]);
    assert.deepEqual(toasts.at(-1), { message: 'Goal cleared.', tone: 'neutral' });
    state.view = 'context';
    applyWorkSnapshot(app, 'ses_work', { goal: null, tasks: [] });
    assert.equal(contextRendered, 1);
    state.sessionData.set('ses_other', { work: null });
    applyWorkSnapshot(app, 'ses_other', { goal: GOAL, tasks: [] });
    assert.equal(state.sessionData.get('ses_other').work.goal.objective, 'Ship the live work panel');
  } finally {
    state.sessions = prior.sessions;
    state.selectedId = prior.selectedId;
    state.view = prior.view;
    state.sessionData = prior.sessionData;
    state.contextPopoverOpen = prior.contextPopoverOpen;
    state.newSession = prior.newSession;
    state.workPanel = prior.workPanel;
  }
});

test('work.changed events update selected chat and context work projections live', () => {
  const prior = {
    selectedId: state.selectedId, view: state.view, newSession: state.newSession,
    sessionData: state.sessionData, contextPopoverOpen: state.contextPopoverOpen,
  };
  let workRendered = 0;
  let centerRendered = 0;
  const app = {
    state,
    renderWorkPanel: () => { workRendered += 1; },
    renderCenterView: () => { centerRendered += 1; },
    renderTopbar: () => {},
    renderPopover: () => {},
  };
  state.selectedId = 'ses_live';
  state.view = 'chat';
  state.newSession = null;
  state.contextPopoverOpen = false;
  state.sessionData = new Map([['ses_live', { session: { id: 'ses_live' }, work: null, context: null }]]);
  try {
    routeEvent(app, 'work.changed', { sessionId: 'ses_live', work: { goal: GOAL, tasks: [] } });
    assert.equal(state.sessionData.get('ses_live').work.goal.objective, 'Ship the live work panel');
    assert.equal(workRendered, 1);
    const contextData = { session: { id: 'ses_ctx' }, work: null, context: { work: null, pins: [] } };
    state.selectedId = 'ses_ctx';
    state.view = 'context';
    state.sessionData.set('ses_ctx', contextData);
    routeEvent(app, 'work.changed', { sessionId: 'ses_ctx', work: { goal: null, tasks: [{ id: 'T1', status: 'pending' }] } });
    assert.equal(contextData.work.tasks[0].id, 'T1');
    assert.equal(contextData.context.work.tasks[0].id, 'T1');
    assert.equal(centerRendered, 1);
    routeEvent(app, 'work.changed', { sessionId: 'ses_other', work: { goal: null, tasks: [] } });
    assert.deepEqual(state.sessionData.get('ses_other').work.tasks, []);
  } finally {
    state.selectedId = prior.selectedId;
    state.view = prior.view;
    state.newSession = prior.newSession;
    state.sessionData = prior.sessionData;
    state.contextPopoverOpen = prior.contextPopoverOpen;
  }
});

test('chat work panel renders empty and populated states with editable goal and task controls', async () => {
  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, newSession: state.newSession,
    sessionData: state.sessionData, workPanel: state.workPanel,
  };
  const calls = [];
  state.selectedId = 'ses_panel';
  state.newSession = null;
  state.workPanel = { collapsed: new Set(), editingGoal: new Set(), focusSelector: null };
  const data = { session: { id: 'ses_panel' }, status: 'idle', work: null, context: null };
  state.sessionData = new Map([['ses_panel', data]]);
  const container = document.createElement('div');
  let renderCount = 0;
  const app = {
    state,
    actions: {
      toast: () => {},
      async setGoal(sessionId, objective) {
        calls.push(['setGoal', sessionId, objective]);
        return { goal: { ...GOAL, objective }, tasks: [] };
      },
      async addTask(sessionId, title) {
        calls.push(['addTask', sessionId, title]);
        return { goal: GOAL, tasks: [{ id: 'T3', title, status: 'pending' }] };
      },
      setTaskStatus(sessionId, taskId, status) {
        calls.push(['setTaskStatus', sessionId, taskId, status]);
        return Promise.resolve({});
      },
      goalAction(sessionId, action, body) {
        calls.push(['goalAction', sessionId, action, body]);
        return Promise.resolve({});
      },
      clearWork(sessionId) {
        calls.push(['clearWork', sessionId]);
        return Promise.resolve({});
      },
    },
  };
  app.renderWorkPanel = () => {
    renderCount += 1;
    renderWorkPanel(container, app);
  };
  try {
    app.renderWorkPanel();
    let text = textOf(container);
    assert.match(text, /No goal or tasks yet/u);
    assert.match(text, /No goal or tasks yet\. Set a goal or add a task/u);
    assert.match(text, /No goal is set for this session\./u);
    assert.match(text, /No tasks yet\./u);
    const toggle = findOne(container, (node) => node.className.includes('work-panel-toggle'));
    assert.equal(toggle.attributes['aria-expanded'], 'true');
    toggle.listeners.get('click')();
    assert.equal(state.workPanel.collapsed.has('ses_panel'), true);
    assert.equal(findOne(container, (node) => node.className.includes('work-panel-toggle')).attributes['aria-expanded'], 'false');
    assert.equal(findOne(container, (node) => node.className.includes('work-panel-body')), null);
    findOne(container, (node) => node.className.includes('work-panel-toggle')).listeners.get('click')();
    assert.equal(state.workPanel.collapsed.has('ses_panel'), false);
    const goalInput = findOne(container, (node) => node.attributes['aria-label'] === 'Goal objective');
    goalInput.value = '  Ship the live panel  ';
    const enter = { key: 'Enter', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    goalInput.listeners.get('keydown')(enter);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.at(-1), ['setGoal', 'ses_panel', 'Ship the live panel']);

    data.work = {
      goal: { ...GOAL, evidence: 'Draft ready.' },
      tasks: [
        { id: 'T1', title: 'Wire events', status: 'in_progress', evidence: null, blockedReason: null },
        { id: 'T2', title: 'Verify UI', status: 'completed', evidence: 'Checked in Chromium.', blockedReason: null },
      ],
    };
    app.renderWorkPanel();
    text = textOf(container);
    assert.match(text, /Ship the live work panel/u);
    assert.match(text, /Wire events/u);
    assert.match(text, /Verify UI/u);
    assert.match(text, /1\/2 done/u);
    assert.match(text, /Evidence: Draft ready\./u);
    assert.match(text, /Checked in Chromium\./u);
    const taskSelect = findOne(container, (node) => node.attributes['data-work-task'] === 'T1');
    assert.equal(taskSelect.value, 'in_progress');
    taskSelect.listeners.get('change')({ target: { value: 'completed' } });
    assert.deepEqual(calls.at(-1), ['setTaskStatus', 'ses_panel', 'T1', 'completed']);
    const completeButton = findOne(container, (node) => node.attributes['data-work-action'] === 'complete-goal');
    completeButton.listeners.get('click')();
    assert.equal(calls.at(-1)[1], 'ses_panel');
    assert.equal(calls.at(-1)[2], 'complete');
    assert.match(calls.at(-1)[3].evidence, /desktop work panel/u);
    findOne(container, (node) => node.attributes['data-work-action'] === 'clear-work').listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['clearWork', 'ses_panel']);

    const taskInput = findOne(container, (node) => node.attributes['aria-label'] === 'New task title');
    taskInput.value = 'Polish panel';
    taskInput.listeners.get('keydown')({ key: 'Enter', preventDefault() {} });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.at(-1), ['addTask', 'ses_panel', 'Polish panel']);

    findOne(container, (node) => node.attributes['data-work-action'] === 'edit-goal').listeners.get('click')();
    assert.equal(state.workPanel.editingGoal.has('ses_panel'), true);
    const editInput = findOne(container, (node) => node.attributes['aria-label'] === 'Goal objective');
    assert.equal(editInput.value, 'Ship the live work panel');
    assert.ok(editInput.focused > 0);
    editInput.value = 'Ship panel v2';
    editInput.listeners.get('keydown')({ key: 'Escape', preventDefault() {} });
    assert.equal(state.workPanel.editingGoal.has('ses_panel'), false);
    findOne(container, (node) => node.attributes['data-work-action'] === 'edit-goal').listeners.get('click')();
    const saveInput = findOne(container, (node) => node.attributes['aria-label'] === 'Goal objective');
    saveInput.value = '  Ship panel v2  ';
    saveInput.listeners.get('keydown')({ key: 'Enter', preventDefault() {} });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.at(-1), ['setGoal', 'ses_panel', 'Ship panel v2']);
    assert.equal(state.workPanel.editingGoal.has('ses_panel'), false);

    data.work = {
      goal: null,
      tasks: [{ id: 'T1', title: 'No goal task', status: 'pending', evidence: null, blockedReason: null }],
    };
    app.renderWorkPanel();
    text = textOf(container);
    assert.match(text, /No goal set · 0\/1 tasks done/u);
    assert.match(text, /No goal is set for this session\./u);
    assert.ok(findOne(container, (node) => node.attributes['data-work-action'] === 'clear-work'));
    assert.ok(renderCount > 0);
  } finally {
    dom.restore();
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.sessionData = prior.sessionData;
    state.workPanel = prior.workPanel;
  }
});
