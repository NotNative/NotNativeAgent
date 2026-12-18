// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderDialogs } from '../src/desktop/client/js/dialogs.js';
import { initialDialogFocusTarget } from '../src/desktop/client/js/dialog-behavior.js';
import { installBulkSessionActions } from '../src/desktop/client/js/actions-bulk.js';
import {
  installSessionConfigActions, installSessionLifecycleActions,
} from '../src/desktop/client/js/actions-session.js';
import { state } from '../src/desktop/client/js/state.js';

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function matchesSelector(node, selector) {
  for (const group of String(selector).split(',').map((item) => item.trim())) {
    if (matchesGroup(node, group)) return true;
  }
  return false;
}

function matchesGroup(node, group) {
  const parts = group.split(/\s+/u).filter(Boolean);
  if (parts.length === 0 || !matchesSimple(node, parts.at(-1))) return false;
  let ancestor = node.parentNode;
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    while (ancestor && !matchesSimple(ancestor, parts[index])) ancestor = ancestor.parentNode;
    if (!ancestor) return false;
    ancestor = ancestor.parentNode;
  }
  return true;
}

function matchesSimple(node, part) {
  if (!node?.tagName) return false;
  if (part.startsWith('[') && part.endsWith(']')) {
    const inner = part.slice(1, -1);
    const [name, raw] = inner.split('=');
    if (raw === undefined) return node.getAttribute(name) !== null;
    return node.getAttribute(name) === raw.replace(/^"|"$/gu, '');
  }
  const classes = part.split('.').filter(Boolean);
  const tag = part.startsWith('.') ? null : classes.shift();
  if (tag && node.tagName !== tag) return false;
  const names = String(node.className).split(/\s+/u);
  return classes.every((name) => names.includes(name));
}

function createFakeDom() {
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
      this.parentNode = null;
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
      this.tabIndex = 0;
      this.isConnected = true;
      this.parentNode = null;
      this.style = { setProperty() {} };
      this.classList = {
        add: () => {},
        remove: () => {},
        toggle: () => false,
        contains: () => false,
      };
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    }

    contains(node) {
      let cursor = node;
      while (cursor) {
        if (cursor === this) return true;
        cursor = cursor.parentNode ?? null;
      }
      return false;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    focus() {
      if (this.disabled === true) return;
      if (globalThis.document) globalThis.document.activeElement = this;
    }

    querySelectorAll(selector) {
      const matches = [];
      const visit = (node) => {
        for (const child of node.children ?? []) {
          if (child.tagName && matchesSelector(child, selector)) matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  const previousWindow = globalThis.window;
  globalThis.Node = FakeNode;
  globalThis.window = { localStorage: { getItem: () => null, setItem: () => {} } };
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
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    },
  };
}

function session(id, extra = {}) {
  return {
    id,
    title: id,
    destination: { kind: 'chats' },
    workState: 'open',
    status: 'idle',
    archivedAt: null,
    pinnedAt: null,
    folderId: null,
    lastActivityAt: 100,
    updatedAt: 100,
    ...extra,
  };
}

test('dialog initial focus recognizes real uppercase field tag names', () => {
  const input = {
    tagName: 'INPUT', disabled: false, tabIndex: 0,
    getAttribute: () => null, focus() {},
  };
  const cancel = {
    tagName: 'BUTTON', disabled: false, tabIndex: 0,
    getAttribute: () => null, focus() {},
  };
  const overlay = {
    querySelectorAll() {
      return [cancel, input];
    },
    querySelector() {
      return cancel;
    },
  };
  assert.equal(initialDialogFocusTarget(overlay, { type: 'rename' }), input);
});

test('rename dialog bounds title length, keeps the draft, and guards duplicate submits', async (t) => {
  const dom = createFakeDom();
  const prior = {
    dialogs: state.dialogs, sessions: state.sessions, selectedId: state.selectedId,
    newSession: state.newSession, sessionData: state.sessionData,
  };
  try {
    const root = document.createElement('div');
    const toasts = [];
    let posts = 0;
    let rejectNext = true;
    let resolvePost = null;
    let rejectPost = null;
    const target = session('ses_rename', { title: 'Old title' });
    state.sessions = [target];
    state.selectedId = null;
    state.newSession = null;
    state.sessionData = new Map();
    state.dialogs = { type: 'rename', sessionId: target.id, title: 'Old title' };
    let renders = 0;
    const app = {
      state,
      api: {
        post(path, body) {
          assert.equal(path, '/api/sessions/ses_rename/rename');
          posts += 1;
          return new Promise((resolve, reject) => {
            resolvePost = () => resolve({ session: { ...target, title: body.title } });
            rejectPost = reject;
            if (!rejectNext) resolvePost();
          });
        },
      },
      actions: null,
      renderDialogs() {
        renders += 1;
        renderDialogs(root, app);
      },
      renderAll() {
        renders += 1;
        renderDialogs(root, app);
      },
    };
    const actions = {
      toast(message, tone = 'neutral') {
        toasts.push({ message, tone });
      },
      scheduleOverviewRefresh() {},
    };
    app.actions = actions;
    installSessionLifecycleActions(app, actions);
    renderDialogs(root, app);
    let input = findAll(root, (node) => node.tagName === 'input')[0];
    assert.equal(input.attributes.maxlength, '200');
    assert.equal(input.disabled, false);
    input.listeners.get('input')({ target: { value: 'New title' } });
    assert.equal(state.dialogs.title, 'New title');

    const pending = actions.renameSession(target.id, 'New title');
    assert.equal(posts, 1);
    assert.equal(state.dialogs.busy, true);
    renderDialogs(root, app);
    input = findAll(root, (node) => node.tagName === 'input')[0];
    assert.equal(input.disabled, true);
    assert.equal(input.value, 'New title');
    const buttons = findAll(root, (node) => node.tagName === 'button');
    assert.equal(buttons.every((node) => node.disabled === true), true);
    await actions.renameSession(target.id, 'New title');
    assert.equal(posts, 1);
    rejectNext = false;
    rejectPost(new Error('rename failed'));
    await pending;

    state.dialogs.busy = false;
    renderDialogs(root, app);
    assert.equal(state.dialogs.title, 'New title');
    assert.deepEqual(toasts.at(-1), { message: 'rename failed', tone: 'error' });
    assert.ok(renders >= 2);

    state.dialogs = { type: 'rename', sessionId: target.id, title: 'New title' };
    renderDialogs(root, app);
    await actions.renameSession(target.id, 'New title');
    assert.equal(posts, 2);
    assert.equal(state.dialogs, null);
    assert.equal(state.sessions[0].title, 'New title');

    await actions.renameSession(target.id, '   ');
    assert.deepEqual(toasts.at(-1), { message: 'Title cannot be empty.', tone: 'error' });
    await actions.renameSession(target.id, 'x'.repeat(201));
    assert.deepEqual(toasts.at(-1), { message: 'Session title must be 200 characters or fewer.', tone: 'error' });
    assert.equal(posts, 2);
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});

test('archive hides the selected session consistently and preserves unrelated drafts', async () => {
  const prior = {
    sessions: state.sessions, selectedId: state.selectedId, newSession: state.newSession,
    contextPopoverOpen: state.contextPopoverOpen, sidebar: state.sidebar, sessionData: state.sessionData,
    composer: state.composer,
  };
  const composerKeys = ['drafts', 'attachments', 'modes', 'failedAttachments', 'references'];
  const composerEntry = (id) => {
    if (id === 'attachments') return [{ uploadId: 'up_1' }];
    if (id === 'failedAttachments') return [{ name: 'a.txt' }];
    if (id === 'references') return [{ path: 'a.txt' }];
    return 'queued draft';
  };
  try {
    const toasts = [];
    let overviewRefreshes = 0;
    let renders = 0;
    const first = session('ses_first');
    const second = session('ses_second');
    state.sessions = [first, second];
    state.sessionData = new Map();
    state.composer = {
      drafts: new Map([[first.id, composerEntry('drafts')], [second.id, composerEntry('drafts')], ['ses_draft', composerEntry('drafts')]]),
      attachments: new Map([[first.id, composerEntry('attachments')], [second.id, composerEntry('attachments')], ['ses_draft', composerEntry('attachments')]]),
      modes: new Map([[first.id, 'queue'], [second.id, 'queue'], ['ses_draft', 'queue']]),
      failedAttachments: new Map([[first.id, composerEntry('failedAttachments')], [second.id, composerEntry('failedAttachments')], ['ses_draft', composerEntry('failedAttachments')]]),
      references: new Map([[first.id, composerEntry('references')], [second.id, composerEntry('references')], ['ses_draft', composerEntry('references')]]),
    };
    state.selectedId = first.id;
    state.newSession = null;
    state.contextPopoverOpen = true;
    state.sidebar = {
      ...state.sidebar, selectedSessionIds: new Set([first.id, second.id]), selectionMode: true,
    };
    const app = {
      state,
      api: {
        async post(path) {
          if (path.includes('/ses_first/archive')) {
            return { session: { ...first, archivedAt: 1234 } };
          }
          if (path.includes('/ses_second/archive')) {
            return { session: { ...second, archivedAt: 2345 } };
          }
          return {};
        },
      },
      closeSessionMenu() {},
      renderAll() {
        renders += 1;
      },
    };
    const actions = {
      toast(message, tone = 'neutral') {
        toasts.push({ message, tone });
      },
      scheduleOverviewRefresh() {
        overviewRefreshes += 1;
      },
    };
    installSessionConfigActions(app, actions);
    await actions.archiveSession(first.id);
    assert.equal(state.sessions.find((item) => item.id === first.id).archivedAt, 1234);
    assert.equal(state.selectedId, null);
    assert.equal(state.contextPopoverOpen, false);
    assert.equal(state.newSession, null);
    assert.equal(state.sidebar.selectedSessionIds.has(first.id), false);
    assert.deepEqual(toasts.at(-1), { message: 'Session archived.', tone: 'neutral' });
    assert.equal(overviewRefreshes, 1);
    assert.ok(renders >= 1);
    for (const key of composerKeys) assert.equal(state.composer[key].has(first.id), false, key);
    for (const key of composerKeys) assert.equal(state.composer[key].has('ses_draft'), true, key);

    state.sessions = [...state.sessions, session('ses_draft', { draft: true })];
    state.selectedId = 'ses_draft';
    state.newSession = { id: 'ses_draft', session: session('ses_draft') };
    state.contextPopoverOpen = true;
    state.sidebar.selectedSessionIds = new Set([second.id]);
    await actions.archiveSession(second.id);
    assert.equal(state.selectedId, 'ses_draft');
    assert.equal(state.newSession.id, 'ses_draft');
    assert.equal(state.contextPopoverOpen, true);
    assert.equal(state.sidebar.selectedSessionIds.size, 0);
    for (const key of composerKeys) assert.equal(state.composer[key].has(second.id), false, key);
    for (const key of composerKeys) assert.equal(state.composer[key].has('ses_draft'), true, key);
  } finally {
    Object.assign(state, prior);
  }
});

test('delete and trash restore finish even when the trash refresh fails', async () => {
  const prior = {
    dialogs: state.dialogs, sessions: state.sessions, selectedId: state.selectedId,
    newSession: state.newSession, contextPopoverOpen: state.contextPopoverOpen,
    sidebar: state.sidebar, sessionData: state.sessionData, composer: state.composer,
  };
  try {
    let deleteCalls = 0;
    let trashRefreshes = 0;
    let renders = 0;
    const toasts = [];
    const target = session('ses_delete');
    state.sessions = [target];
    state.sessionData = new Map([[target.id, { turns: [] }]]);
    state.selectedId = target.id;
    state.newSession = null;
    state.contextPopoverOpen = true;
    state.sidebar = { ...state.sidebar, selectedSessionIds: new Set([target.id]) };
    state.composer = {
      drafts: new Map([[target.id, 'draft text']]),
      attachments: new Map([[target.id, [{ uploadId: 'up_1' }]]]),
      modes: new Map([[target.id, 'queue']]),
      failedAttachments: new Map([[target.id, [{ name: 'a.txt' }]]]),
      references: new Map([[target.id, [{ path: 'a.txt' }]]]),
    };
    state.dialogs = { type: 'deleteSession', sessionId: target.id, title: target.title };
    const app = {
      state,
      api: {
        async delete(path) {
          assert.equal(path, '/api/sessions/ses_delete');
          deleteCalls += 1;
          return { trashed: true };
        },
        async post(path) {
          assert.equal(path, '/api/trash/ses_delete/restore');
          return { session: target };
        },
      },
      closeSessionMenu() {},
      renderAll() {
        renders += 1;
      },
    };
    const actions = {
      toast(message, tone = 'neutral') {
        toasts.push({ message, tone });
      },
      async refreshTrash() {
        trashRefreshes += 1;
        throw new Error('trash unavailable');
      },
      scheduleOverviewRefresh() {},
    };
    installSessionConfigActions(app, actions);
    installSessionLifecycleActions(app, actions);
    await actions.deleteSession(target.id);
    assert.equal(deleteCalls, 1);
    assert.equal(trashRefreshes, 1);
    assert.equal(state.dialogs, null);
    assert.equal(state.sessions.length, 0);
    assert.equal(state.selectedId, null);
    assert.equal(state.contextPopoverOpen, false);
    assert.equal(state.sidebar.selectedSessionIds.size, 0);
    assert.equal(state.composer.drafts.has(target.id), false);
    assert.equal(state.composer.attachments.has(target.id), false);
    assert.equal(state.composer.modes.has(target.id), false);
    assert.equal(state.composer.failedAttachments.has(target.id), false);
    assert.equal(state.composer.references.has(target.id), false);
    assert.ok(renders >= 1);
    assert.deepEqual(toasts.at(-1), { message: 'Session moved to Recently deleted.', tone: 'neutral' });

    await actions.restoreTrash(target.id);
    assert.equal(trashRefreshes, 2);
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0].id, target.id);
    assert.deepEqual(toasts.at(-1), { message: 'Session restored from Recently deleted.', tone: 'neutral' });
    assert.ok(renders >= 2);
  } finally {
    Object.assign(state, prior);
  }
});

test('compact reports omitted, retained, and reduced counts and falls back safely', async () => {
  const prior = { selectedId: state.selectedId, sessionData: state.sessionData, newSession: state.newSession };
  try {
    const toasts = [];
    let nextResult = { omitted: 3, retained: 5, reduced: 2 };
    let nextError = null;
    const app = {
      state,
      api: {
        async post(path) {
          if (nextError) throw nextError;
          assert.equal(path, '/api/sessions/ses_compact/compact');
          return nextResult;
        },
      },
      closeSessionMenu() {},
    };
    const actions = {
      toast(message, tone = 'neutral') {
        toasts.push({ message, tone });
      },
    };
    state.selectedId = null;
    state.newSession = null;
    installSessionLifecycleActions(app, actions);
    await actions.compactSession('ses_compact');
    assert.deepEqual(toasts.at(-1), {
      message: 'Conversation compacted. Omitted 3 settled records and retained 5. Reduced 2 retained payloads.',
      tone: 'neutral',
    });
    nextResult = { omitted: 0, retained: 2, reduced: 0 };
    await actions.compactSession('ses_compact');
    assert.equal(toasts.at(-1).message, 'Conversation compacted. Retained 2 settled records.');
    nextResult = { omitted: 1, retained: 1, reduced: 1 };
    await actions.compactSession('ses_compact');
    assert.equal(
      toasts.at(-1).message,
      'Conversation compacted. Omitted 1 settled record and retained 1. Reduced 1 retained payload.',
    );
    nextResult = {};
    await actions.compactSession('ses_compact');
    assert.equal(toasts.at(-1).message, 'Conversation compacted.');
    nextError = new Error('compaction_busy');
    await actions.compactSession('ses_compact');
    assert.deepEqual(toasts.at(-1), { message: 'compaction_busy', tone: 'error' });
  } finally {
    Object.assign(state, prior);
  }
});

test('bulk archive clears hidden selection state while keeping a separate draft', async () => {
  const prior = {
    sessions: state.sessions, selectedId: state.selectedId, newSession: state.newSession,
    contextPopoverOpen: state.contextPopoverOpen, sidebar: state.sidebar, sessionData: state.sessionData,
    composer: state.composer,
  };
  const composerKeys = ['drafts', 'attachments', 'modes', 'failedAttachments', 'references'];
  try {
    const toasts = [];
    let layoutRenders = 0;
    const first = session('ses_bulk_one');
    const second = session('ses_bulk_two');
    const draft = session('ses_draft', { draft: true });
    state.sessions = [first, second, draft];
    state.sessionData = new Map();
    state.composer = {
      drafts: new Map([[first.id, 'first draft'], [second.id, 'second draft'], [draft.id, 'draft text']]),
      attachments: new Map([[first.id, [{ uploadId: 'up_1' }]], [second.id, [{ uploadId: 'up_2' }]], [draft.id, [{ uploadId: 'up_3' }]]]),
      modes: new Map([[first.id, 'queue'], [second.id, 'queue'], [draft.id, 'queue']]),
      failedAttachments: new Map([[first.id, [{ name: 'a.txt' }]], [second.id, [{ name: 'b.txt' }]], [draft.id, [{ name: 'c.txt' }]]]),
      references: new Map([[first.id, [{ path: 'a.txt' }]], [second.id, [{ path: 'b.txt' }]], [draft.id, [{ path: 'c.txt' }]]]),
    };
    state.selectedId = first.id;
    state.newSession = null;
    state.contextPopoverOpen = true;
    state.sidebar = {
      ...state.sidebar, selectedSessionIds: new Set([first.id]), selectionMode: true,
    };
    const app = {
      state,
      api: {
        async post(path, body) {
          assert.equal(path, '/api/sessions/bulk');
          if (body.action === 'archive') {
            return {
              action: 'archive',
              results: body.sessionIds.map((sessionId) => ({
                sessionId, ok: true, session: { ...first, id: sessionId, archivedAt: 999 },
              })),
            };
          }
          return { action: body.action, results: [] };
        },
      },
      closeSessionMenu() {},
      renderSidebar() {},
      renderLayout() {
        layoutRenders += 1;
      },
      renderAll() {},
    };
    const actions = {
      toast(message, tone = 'neutral') {
        toasts.push({ message, tone });
      },
      scheduleOverviewRefresh() {},
    };
    installBulkSessionActions(app, actions);
    await actions.bulkArchive();
    assert.equal(state.selectedId, null);
    assert.equal(state.contextPopoverOpen, false);
    assert.equal(state.newSession, null);
    assert.equal(state.sidebar.selectedSessionIds.size, 0);
    assert.equal(toasts.at(-1).message, '1 archived.');
    assert.ok(layoutRenders >= 1);
    for (const key of composerKeys) assert.equal(state.composer[key].has(first.id), false, key);
    for (const key of composerKeys) assert.equal(state.composer[key].has(draft.id), true, key);
    for (const key of composerKeys) assert.equal(state.composer[key].has(second.id), true, key);

    state.sessions = [first, second, draft];
    state.selectedId = draft.id;
    state.newSession = { id: draft.id, session: draft };
    state.contextPopoverOpen = true;
    state.sidebar.selectedSessionIds = new Set([second.id]);
    await actions.bulkArchive();
    assert.equal(state.selectedId, draft.id);
    assert.equal(state.newSession.id, draft.id);
    assert.equal(state.contextPopoverOpen, true);
    for (const key of composerKeys) assert.equal(state.composer[key].has(second.id), false, key);
    for (const key of composerKeys) assert.equal(state.composer[key].has(draft.id), true, key);
  } finally {
    Object.assign(state, prior);
  }
});
