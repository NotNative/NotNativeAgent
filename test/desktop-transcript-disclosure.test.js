// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkItems, summarizeCalls, toolCallKey } from '../src/desktop/client/js/transcript-groups.js';
import { renderTranscript } from '../src/desktop/client/js/transcript.js';
import { routeEvent } from '../src/desktop/client/js/events.js';
import { newSessionData, state } from '../src/desktop/client/js/state.js';

function createFakeDom(t) {
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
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
      this.value = '';
      this.disabled = false;
      this.style = { setProperty() {} };
      this.parent = null;
      this.classList = { add: (name) => this.addClass(name), remove: (name) => this.removeClass(name) };
    }

    addClass(name) {
      const names = new Set(this.className.split(/\s+/u).filter(Boolean));
      names.add(name);
      this.className = [...names].join(' ');
    }

    removeClass(name) {
      this.className = this.className.split(/\s+/u).filter((item) => item && item !== name).join(' ');
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      child.parent = this;
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parent = null;
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    focus() {
      if (globalThis.document) globalThis.document.activeElement = this;
    }

    contains(node) {
      for (let current = node; current; current = current.parent) {
        if (current === this) return true;
      }
      return false;
    }

    querySelector(selector) {
      return findOne(this, (node) => matchesSelector(node, selector));
    }

    querySelectorAll(selector) {
      const found = [];
      for (const child of this.children ?? []) collectMatches(child, selector, found);
      return found;
    }
  }
  function matchesSelector(node, selector) {
    if (!node) return false;
    if (selector.startsWith('.')) return String(node.className ?? '').split(/\s+/u).includes(selector.slice(1));
    if (selector === '[data-transcript-focus]') return typeof node.dataset?.transcriptFocus === 'string';
    return node.tagName === selector;
  }
  function findOne(root, predicate) {
    for (const child of root.children ?? []) {
      if (predicate(child)) return child;
      const nested = findOne(child, predicate);
      if (nested) return nested;
    }
    return null;
  }
  function collectMatches(node, selector, found) {
    if (!node) return;
    if (matchesSelector(node, selector)) found.push(node);
    for (const child of node.children ?? []) collectMatches(child, selector, found);
  }
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
    querySelector: () => null,
  };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousNode === undefined) delete globalThis.Node;
    else globalThis.Node = previousNode;
  });
  return { createElement: (tag) => new FakeElement(tag) };
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function byClass(root, name) {
  return findAll(root, (node) => String(node.className).split(/\s+/u).includes(name));
}

function toolCall(id, tool, extra = {}) {
  return {
    id, requestId: id, tool, phase: extra.phase,
    arguments: { path: 'src/app.js', content: 'a\nb\n' },
    status: 'succeeded', changedFiles: [{ path: 'src/app.js', additions: 2, deletions: 1, operations: [tool] }],
    result: null, ...extra,
  };
}

test('work items keep one row per call identity and stable group keys', () => {
  assert.equal(toolCallKey({ providerCallId: 'prov', requestId: 'req' }), 'req');
  assert.equal(toolCallKey({ toolRequestId: 'treq', providerCallId: 'prov' }), 'treq');
  assert.equal(toolCallKey({ providerCallId: 'prov', id: 'raw' }), 'prov');
  assert.equal(toolCallKey(null), '');
  const read = toolCall('req_read', 'fs_read', { phase: 'explore', changedFiles: [] });
  const edit = toolCall('req_edit', 'fs_edit_text');
  const items = buildWorkItems([
    { type: 'tool', call: read },
    { type: 'tool', call: { ...read, status: 'succeeded' } },
    { type: 'tool', call: edit },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].key, 'group_req_read');
  assert.deepEqual(items[0].items.map((call) => call.id), ['req_read', 'req_edit']);
  assert.equal(summarizeCalls(items[0].items), 'Changed 1 file +2 −1 · explored');
});

test('expanded turn keeps a worked-fold collapse toggle and deep tool details', (t) => {
  const dom = createFakeDom(t);
  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, sessionData: state.sessionData,
    expandedTurns: state.expandedTurns, openGroups: state.openGroups,
    collapsedGroups: state.collapsedGroups, expandedCalls: state.expandedCalls, view: state.view,
  };
  try {
    const keys = [];
    const run = toolCall('req_run', 'shell_run', {
      phase: 'run', arguments: { command: 'npm test' }, changedFiles: [],
    });
    const session = { id: 'ses_fold', title: 'Fold', status: 'idle' };
    const data = newSessionData(session);
    Object.assign(data, {
      loaded: true, status: 'idle', live: null, optimisticPrompt: null, steeringEcho: [],
      context: { pins: [] },
      turns: [{
        id: 'turn_1', index: 0, state: 'closed', outcome: null, changedFiles: [],
        prompt: { content: 'Run the tests', attachments: [], itemIndex: 0 },
        blocks: [{ type: 'tool', call: run }],
        finalAnswer: { content: 'Done', itemIndex: 2 },
      }],
    });
    state.selectedId = 'ses_fold';
    state.newSession = null;
    state.sessionData = new Map([['ses_fold', data]]);
    state.expandedTurns = new Set();
    state.openGroups = new Set();
    state.collapsedGroups = new Set();
    state.expandedCalls = new Set();
    state.view = 'chat';
    const app = {
      state,
      actions: {
        toggleTurnKey(key) { keys.push(key); },
        toggleGroup() {}, toggleCall() {}, loadDiff() {},
      },
    };
    const container = dom.createElement('div');
    renderTranscript(container, app);
    let fold = byClass(container, 'turn-fold')[0];
    assert.ok(fold);
    assert.equal(fold.attributes['aria-expanded'], 'false');
    assert.match(textOf(fold), /Worked · ran a command/u);
    assert.equal(fold.attributes.title, 'Worked · ran a command');
    assert.equal(byClass(container, 'working-card').length, 0);
    fold.listeners.get('click')();
    assert.deepEqual(keys, ['turn:turn_1']);

    state.expandedTurns.add('turn:turn_1');
    state.openGroups.add('turn:turn_1:group_req_run');
    state.expandedCalls.add('turn:turn_1:req_run');
    renderTranscript(container, app);
    fold = byClass(container, 'turn-fold')[0];
    assert.equal(fold.attributes['aria-expanded'], 'true');
    assert.equal(byClass(container, 'working-card').length, 1);
    assert.equal(byClass(container, 'group-head')[0].attributes['aria-expanded'], 'true');
    assert.equal(byClass(container, 'expanded').length, 1);
    assert.match(textOf(container), /Arguments/u);
    fold.listeners.get('click')();
    assert.deepEqual(keys, ['turn:turn_1', 'turn:turn_1']);
  } finally {
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.sessionData = prior.sessionData;
    state.expandedTurns = prior.expandedTurns;
    state.openGroups = prior.openGroups;
    state.collapsedGroups = prior.collapsedGroups;
    state.expandedCalls = prior.expandedCalls;
    state.view = prior.view;
  }
});

test('live tool updates are deduplicated and expansion keys survive settlement', (t) => {
  const dom = createFakeDom(t);
  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, sessionData: state.sessionData,
    expandedTurns: state.expandedTurns, openGroups: state.openGroups,
    collapsedGroups: state.collapsedGroups, expandedCalls: state.expandedCalls, view: state.view,
  };
  try {
    const session = { id: 'ses_live', title: 'Live', status: 'running' };
    const data = newSessionData(session);
    Object.assign(data, {
      loaded: true, status: 'running', optimisticPrompt: { content: 'Run checks', attachments: [] },
      turns: [], live: null, steeringEcho: [], context: { pins: [] },
    });
    state.selectedId = 'ses_live';
    state.newSession = null;
    state.sessionData = new Map([['ses_live', data]]);
    state.expandedTurns = new Set();
    state.openGroups = new Set();
    state.collapsedGroups = new Set();
    state.expandedCalls = new Set();
    state.view = 'chat';
    const app = {
      state,
      actions: {
        toggleTurnKey() {}, toggleGroup() {}, toggleCall() {}, loadDiff() {},
      },
      scheduleTranscriptRender() {},
    };
    routeEvent(app, 'engine.output', {
      sessionId: 'ses_live',
      output: {
        type: 'tool_status', turn_id: 'turn_live', tool_request_id: 'req_1', provider_call_id: 'prov_1',
        tool: 'shell_run', status: 'review_pending', arguments: { command: 'npm test' },
      },
    });
    routeEvent(app, 'engine.output', {
      sessionId: 'ses_live',
      output: {
        type: 'tool_status', turn_id: 'turn_live', tool_request_id: 'req_1', provider_call_id: 'prov_1',
        tool: 'shell_run', status: 'succeeded', display_content: 'ok', elapsed_ms: 12,
      },
    });
    routeEvent(app, 'engine.output', {
      sessionId: 'ses_live',
      output: { type: 'tool_status', turn_id: 'turn_live', tool: 'fs_read', status: 'requested', arguments: { path: 'a.txt' } },
    });
    routeEvent(app, 'engine.output', {
      sessionId: 'ses_live',
      output: { type: 'tool_status', turn_id: 'turn_live', tool: 'fs_read', status: 'succeeded', arguments: { path: 'a.txt' } },
    });
    assert.equal(data.live.blocks.length, 2);
    assert.equal(data.live.blocks[0].call.id, 'req_1');
    assert.equal(data.live.blocks[0].call.status, 'succeeded');
    state.openGroups.add('turn:turn_live:group_req_1');
    state.expandedCalls.add('turn:turn_live:req_1');
    const container = dom.createElement('div');
    renderTranscript(container, app);
    assert.equal(byClass(container, 'tool-row').length, 2);
    assert.equal(byClass(container, 'expanded').length, 1);
    assert.match(textOf(container), /Result/u);
    assert.match(textOf(container), /ok/u);

    data.live = null;
    data.optimisticPrompt = null;
    data.status = 'idle';
    data.turns = [{
      id: 'turn_live', index: 0, state: 'closed', outcome: null, changedFiles: [],
      prompt: { content: 'Run checks', attachments: [], itemIndex: 0 },
      blocks: [
        {
          type: 'tool',
          call: toolCall('req_1', 'shell_run', {
            phase: 'run', arguments: { command: 'npm test' },
            changedFiles: [], result: { content: 'ok', elapsedMs: 12 },
          }),
        },
        {
          type: 'tool',
          call: toolCall('req_2', 'fs_read', {
            phase: 'explore', arguments: { path: 'a.txt' }, changedFiles: [], result: { content: 'file' },
          }),
        },
      ],
      finalAnswer: null,
    }];
    renderTranscript(container, app);
    assert.equal(byClass(container, 'tool-row').length, 2);
    assert.equal(byClass(container, 'expanded').length, 1);
    assert.match(textOf(container), /Arguments/u);
    assert.match(textOf(container), /ok/u);
  } finally {
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.sessionData = prior.sessionData;
    state.expandedTurns = prior.expandedTurns;
    state.openGroups = prior.openGroups;
    state.collapsedGroups = prior.collapsedGroups;
    state.expandedCalls = prior.expandedCalls;
    state.view = prior.view;
  }
});

test('transcript expansion re-renders keep keyboard focus on the toggled control', (t) => {
  const dom = createFakeDom(t);
  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, sessionData: state.sessionData,
    expandedTurns: state.expandedTurns, openGroups: state.openGroups,
    collapsedGroups: state.collapsedGroups, expandedCalls: state.expandedCalls,
    expandedDiffs: state.expandedDiffs, diffCache: state.diffCache, view: state.view,
  };
  try {
    const edit = toolCall('req_edit', 'fs_edit_text', { phase: 'edit' });
    const session = { id: 'ses_focus', title: 'Focus', status: 'idle' };
    const data = newSessionData(session);
    Object.assign(data, {
      loaded: true, status: 'idle', live: null, optimisticPrompt: null, steeringEcho: [],
      context: { pins: [] },
      turns: [{
        id: 'turn_focus', index: 0, state: 'closed', outcome: null, changedFiles: [],
        prompt: { content: 'Edit the file', attachments: [], itemIndex: 0 },
        blocks: [{ type: 'tool', call: edit }],
        finalAnswer: { content: 'Done', itemIndex: 2 },
      }],
    });
    state.selectedId = 'ses_focus';
    state.newSession = null;
    state.sessionData = new Map([['ses_focus', data]]);
    state.expandedTurns = new Set();
    state.openGroups = new Set();
    state.collapsedGroups = new Set();
    state.expandedCalls = new Set();
    state.expandedDiffs = new Set();
    state.diffCache = new Map();
    state.view = 'chat';
    const app = {
      state,
      actions: {
        toggleTurnKey(key) {
          if (state.expandedTurns.has(key)) state.expandedTurns.delete(key);
          else state.expandedTurns.add(key);
          renderTranscript(container, app);
        },
        toggleGroup(key, open) {
          if (open) {
            state.openGroups.delete(key);
            state.collapsedGroups.add(key);
          } else {
            state.collapsedGroups.delete(key);
            state.openGroups.add(key);
          }
          renderTranscript(container, app);
        },
        toggleCall(key) {
          if (state.expandedCalls.has(key)) state.expandedCalls.delete(key);
          else state.expandedCalls.add(key);
          renderTranscript(container, app);
        },
        loadDiff() {},
      },
    };
    const container = dom.createElement('div');
    renderTranscript(container, app);
    let fold = byClass(container, 'turn-fold')[0];
    fold.focus();
    fold.listeners.get('click')();
    fold = byClass(container, 'turn-fold')[0];
    assert.equal(fold.attributes['aria-expanded'], 'true');
    assert.equal(document.activeElement, fold);
    assert.equal(fold.dataset.transcriptFocus, 'fold:turn:turn_focus');

    let groupHead = byClass(container, 'group-head')[0];
    groupHead.focus();
    groupHead.listeners.get('click')();
    groupHead = byClass(container, 'group-head')[0];
    assert.equal(groupHead.attributes['aria-expanded'], 'false');
    assert.equal(document.activeElement, groupHead);
    groupHead.listeners.get('click')();
    groupHead = byClass(container, 'group-head')[0];
    assert.equal(groupHead.attributes['aria-expanded'], 'true');
    assert.equal(document.activeElement, groupHead);

    let toolRow = byClass(container, 'tool-row')[0];
    toolRow.focus();
    toolRow.listeners.get('click')();
    toolRow = byClass(container, 'tool-row')[0];
    assert.equal(toolRow.attributes['aria-expanded'], 'true');
    assert.equal(document.activeElement, toolRow);
    assert.equal(toolRow.dataset.transcriptFocus, 'tool:turn:turn_focus:req_edit');
  } finally {
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.sessionData = prior.sessionData;
    state.expandedTurns = prior.expandedTurns;
    state.openGroups = prior.openGroups;
    state.collapsedGroups = prior.collapsedGroups;
    state.expandedCalls = prior.expandedCalls;
    state.expandedDiffs = prior.expandedDiffs;
    state.diffCache = prior.diffCache;
    state.view = prior.view;
  }
});

test('render full diff moves keyboard focus from the removed control to the diff', (t) => {
  const dom = createFakeDom(t);
  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, sessionData: state.sessionData,
    expandedTurns: state.expandedTurns, openGroups: state.openGroups,
    collapsedGroups: state.collapsedGroups, expandedCalls: state.expandedCalls,
    expandedDiffs: state.expandedDiffs, diffCache: state.diffCache, view: state.view,
  };
  try {
    const edit = toolCall('req_edit', 'fs_edit_text', { phase: 'edit' });
    const session = { id: 'ses_diff', title: 'Diff', status: 'idle' };
    const data = newSessionData(session);
    Object.assign(data, {
      loaded: true, status: 'idle', live: null, optimisticPrompt: null, steeringEcho: [],
      context: { pins: [] },
      turns: [{
        id: 'turn_diff', index: 0, state: 'closed', outcome: null, changedFiles: [],
        prompt: { content: 'Edit the file', attachments: [], itemIndex: 0 },
        blocks: [{ type: 'tool', call: edit }],
        finalAnswer: { content: 'Done', itemIndex: 2 },
      }],
    });
    state.selectedId = 'ses_diff';
    state.newSession = null;
    state.sessionData = new Map([['ses_diff', data]]);
    state.expandedTurns = new Set(['turn:turn_diff']);
    state.openGroups = new Set(['turn:turn_diff:group_req_edit']);
    state.collapsedGroups = new Set();
    state.expandedCalls = new Set(['turn:turn_diff:req_edit']);
    state.expandedDiffs = new Set();
    state.diffCache = new Map([['ses_diff:src/app.js', {
      loading: false, source: 'git',
      diff: Array.from({ length: 805 }, (_, index) => `+line ${index}`).join('\n'),
    }]]);
    state.view = 'chat';
    const app = {
      state,
      actions: { toggleTurnKey() {}, toggleGroup() {}, toggleCall() {}, loadDiff() {} },
    };
    const container = dom.createElement('div');
    app.renderTranscript = () => renderTranscript(container, app);
    renderTranscript(container, app);
    let expand = byClass(container, 'diff-render-all')[0];
    assert.ok(expand);
    assert.equal(expand.dataset.transcriptFocus, 'diff:inline:ses_diff:src/app.js');
    expand.focus();
    expand.listeners.get('click')();
    assert.equal(byClass(container, 'diff-render-all').length, 0);
    const pre = byClass(container, 'diff-pre')[0];
    assert.ok(pre);
    assert.equal(document.activeElement, pre);
    assert.equal(pre.dataset.transcriptFocus, 'diff:inline:ses_diff:src/app.js');
    assert.equal(pre.attributes.tabindex, '0');
  } finally {
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.sessionData = prior.sessionData;
    state.expandedTurns = prior.expandedTurns;
    state.openGroups = prior.openGroups;
    state.collapsedGroups = prior.collapsedGroups;
    state.expandedCalls = prior.expandedCalls;
    state.expandedDiffs = prior.expandedDiffs;
    state.diffCache = prior.diffCache;
    state.view = prior.view;
  }
});
