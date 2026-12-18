// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderNewSession } from '../src/desktop/client/js/new-session.js';
import { installNewSessionActions } from '../src/desktop/client/js/actions-core.js';
import { initialDialogFocusTarget } from '../src/desktop/client/js/dialog-behavior.js';
import { state } from '../src/desktop/client/js/state.js';

function hasClass(node, name) {
  return String(node?.className ?? '').split(/\s+/u).includes(name);
}

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function findByFocusKey(root, key) {
  return findAll(root, (node) => node.dataset?.landingFocus === key)[0] ?? null;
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
      this.innerHTML = '';
      this.value = '';
      this.disabled = false;
      this.focused = 0;
      this.selection = null;
      this.style = {
        setProperty(name, value) {
          this[name] = value;
        },
      };
      this.classList = {
        add: (name) => {
          if (!hasClass(this, name)) this.className = `${this.className} ${name}`.trim();
        },
        remove: (name) => {
          this.className = this.className.split(/\s+/u).filter((item) => item && item !== name).join(' ');
        },
        contains: (name) => hasClass(this, name),
      };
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

    focus() {
      this.focused += 1;
      globalThis.document.activeElement = this;
    }

    setSelectionRange(start, end, direction = 'none') {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
      this.selection = [start, end, direction];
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

function draftFixture(overrides = {}) {
  const session = {
    id: 'ses_draft', title: 'New chat', role: 'session',
    destination: { kind: 'chats' }, reviewPosture: 'auto-review', model: null,
    ...(overrides.session ?? {}),
  };
  delete overrides.session;
  return {
    id: 'ses_draft', session, goal: '', goalOpen: false,
    sending: false, updating: false, discarding: false, focusPrompt: false,
    ...overrides,
  };
}

function appFixture(actions = {}) {
  return {
    state,
    actions: {
      sendNewSession: async () => {},
      setDraftRole() {}, setDraftDestination() {}, setDraftPosture() {}, setDraftModel() {},
      removeAttachment() {}, discardDraft() {}, uploadFiles() {}, openAddProjectDialog() {},
      openCreateWorktreeDialog() {}, ...actions,
    },
    renderAll() {},
  };
}

function patchState(overrides) {
  const prior = {};
  for (const key of Object.keys(overrides)) prior[key] = state[key];
  Object.assign(state, overrides);
  return () => {
    for (const key of Object.keys(overrides)) state[key] = prior[key];
  };
}

function composerState(draftValue = '') {
  return {
    drafts: new Map([['ses_draft', draftValue]]),
    attachments: new Map([['ses_draft', []]]),
    modes: new Map(),
    failedAttachments: new Map(),
    references: new Map(),
    attachmentNotice: null,
    skills: [],
  };
}

test('landing focuses the prompt on open and preserves control focus and selection across renders', () => {
  const dom = createFakeDom();
  const restore = patchState({
    projects: [{ id: 'prj_one', name: 'One' }],
    providers: { profiles: [], primary: { providerId: null, model: null }, providerless: true },
    preferences: { shortcuts: {} },
    snippets: [],
    composer: composerState('Hello'),
    newSession: draftFixture({ focusPrompt: true, goalOpen: true, goal: 'Ship it' }),
  });
  try {
    const root = dom.element();
    root.className = 'landing-root hidden';
    renderNewSession(root, appFixture());
    assert.equal(state.newSession.focusPrompt, true, 'hidden landing must not consume initial focus');
    root.className = 'landing-root';
    renderNewSession(root, appFixture());
    let textarea = findByFocusKey(root, 'input');
    assert.equal(document.activeElement, textarea);
    assert.equal(textarea.focused, 1);
    assert.equal(state.newSession.focusPrompt, false);
    textarea.selectionStart = 1;
    textarea.selectionEnd = 4;
    textarea.selectionDirection = 'backward';
    textarea.scrollTop = 42;
    renderNewSession(root, appFixture());
    textarea = findByFocusKey(root, 'input');
    assert.equal(document.activeElement, textarea);
    assert.deepEqual(textarea.selection, [1, 4, 'backward']);
    assert.equal(textarea.scrollTop, 42);

    for (const key of ['destination', 'model', 'posture', 'role', 'goal', 'discard', 'attach', 'goal-toggle', 'send']) {
      const current = findByFocusKey(root, key);
      assert.ok(current, `missing landing control ${key}`);
      current.focus();
      renderNewSession(root, appFixture());
      assert.equal(document.activeElement, findByFocusKey(root, key), `focus lost on ${key} rerender`);
    }
  } finally {
    restore();
    dom.restore();
  }
});

test('goal toggle collapses a typed goal, keeps it for send, and restores it on reopen', () => {
  const dom = createFakeDom();
  const calls = [];
  const restore = patchState({
    projects: [],
    providers: { profiles: [], primary: { providerId: null, model: null }, providerless: true },
    preferences: { shortcuts: {} },
    snippets: [],
    composer: composerState(''),
    newSession: draftFixture({ goalOpen: true, goal: '' }),
  });
  try {
    const root = dom.element();
    renderNewSession(root, appFixture({ requestDiscardDraft: () => calls.push('discard') }));
    let goal = findByFocusKey(root, 'goal');
    assert.ok(goal);
    goal.value = 'Ship the release';
    goal.listeners.get('input')({ target: goal });
    assert.equal(state.newSession.goal, 'Ship the release');

    let toggle = findByFocusKey(root, 'goal-toggle');
    toggle.focus();
    toggle.listeners.get('click')();
    assert.equal(state.newSession.goalOpen, false);
    assert.equal(findByFocusKey(root, 'goal'), null);
    toggle = findByFocusKey(root, 'goal-toggle');
    assert.equal(toggle.attributes['aria-expanded'], 'false');
    assert.equal(toggle.attributes.title, 'Edit durable goal');
    assert.equal(state.newSession.goal, 'Ship the release');
    assert.equal(document.activeElement, toggle);

    toggle.focus();
    toggle.listeners.get('click')();
    goal = findByFocusKey(root, 'goal');
    assert.ok(goal);
    assert.equal(state.newSession.goalOpen, true);
    assert.equal(goal.value, 'Ship the release');
    assert.equal(findByFocusKey(root, 'goal-toggle').attributes.title, 'Hide durable goal');

    findByFocusKey(root, 'discard').listeners.get('click')();
    assert.deepEqual(calls, ['discard']);
  } finally {
    restore();
    dom.restore();
  }
});

test('landing disables send and controls during draft work and bounds goal input', () => {
  const dom = createFakeDom();
  const restore = patchState({
    projects: [],
    providers: { profiles: [], primary: { providerId: null, model: null }, providerless: true },
    preferences: { shortcuts: {} },
    snippets: [],
    composer: composerState(''),
    newSession: draftFixture({
      goalOpen: true, session: {
        id: 'ses_draft', title: 'New chat', role: 'session',
        destination: { kind: 'project', projectId: 'prj_wt' }, reviewPosture: 'auto-review', model: null,
        worktree: { path: 'C:/wt', branch: 'nna/ses_draft' },
      },
    }),
  });
  try {
    const root = dom.element();
    renderNewSession(root, appFixture());
    const send = findByFocusKey(root, 'send');
    assert.equal(send.disabled, true);
    assert.equal(findByFocusKey(root, 'destination').disabled, true);
    const goal = findByFocusKey(root, 'goal');
    assert.equal(goal.attributes.maxlength, '2048');
    const textarea = findByFocusKey(root, 'input');
    textarea.value = 'Start here';
    textarea.listeners.get('input')({ target: textarea });
    assert.equal(send.disabled, false);

    state.newSession.sending = true;
    renderNewSession(root, appFixture());
    for (const key of ['send', 'discard', 'attach', 'goal-toggle', 'model', 'posture', 'role', 'goal']) {
      assert.equal(findByFocusKey(root, key).disabled, true, `${key} stays enabled while sending`);
    }
    assert.equal(findByFocusKey(root, 'input').disabled, true);
    assert.equal(findByFocusKey(root, 'destination').disabled, true);

    state.newSession.sending = false;
    state.newSession.updating = true;
    renderNewSession(root, appFixture());
    assert.equal(findByFocusKey(root, 'model').disabled, true);
    assert.equal(findByFocusKey(root, 'posture').disabled, true);
    assert.equal(findByFocusKey(root, 'input').disabled, false);
  } finally {
    restore();
    dom.restore();
  }
});

test('draft updates guard concurrent changes and re-render server state on failure', async () => {
  const calls = { patch: [], put: [], post: [], toasts: [], renders: 0 };
  let resolvePatch;
  let failNext = false;
  const restore = patchState({
    projects: [],
    providers: { profiles: [], primary: { providerId: null, model: null }, providerless: true },
    preferences: { shortcuts: {} },
    snippets: [],
    composer: composerState(''),
    newSession: draftFixture(),
  });
  try {
    const draftSession = state.newSession.session;
    const app = {
      state,
      api: {
        patch(path, body) {
          calls.patch.push({ path, body });
          if (failNext) return Promise.reject(new Error('project missing'));
          return new Promise((resolve) => {
            resolvePatch = () => resolve({ session: { ...draftSession, destination: body.destination, directory: '/tmp/one' } });
          });
        },
        async put(path, body) {
          calls.put.push({ path, body });
          return { session: { ...draftSession, reviewPosture: body.posture } };
        },
        async post(path, body) {
          calls.post.push({ path, body });
          return { session: { ...draftSession, role: body.role } };
        },
      },
      actions: { toast: (message, tone) => calls.toasts.push({ message, tone }) },
      renderAll() {
        calls.renders += 1;
      },
    };
    const actions = {
      refreshTrash: async () => {},
      toast: (message, tone) => calls.toasts.push({ message, tone }),
    };
    installNewSessionActions(app, actions);

    const first = actions.setDraftDestination('prj_one');
    assert.equal(state.newSession.updating, true);
    assert.deepEqual(calls.patch[0], { path: '/api/sessions/ses_draft', body: { destination: { kind: 'project', projectId: 'prj_one' } } });
    await actions.setDraftModel({ providerId: 'p', model: 'm' });
    assert.equal(calls.put.length, 0);
    resolvePatch();
    await first;
    assert.equal(state.newSession.updating, false);
    assert.deepEqual(state.newSession.session.destination, { kind: 'project', projectId: 'prj_one' });
    assert.ok(calls.renders >= 2);

    await actions.setDraftPosture('prompt');
    assert.deepEqual(calls.put.at(-1), { path: '/api/sessions/ses_draft/posture', body: { posture: 'prompt' } });
    assert.equal(state.newSession.session.reviewPosture, 'prompt');
    await actions.setDraftRole('lead');
    assert.deepEqual(calls.post.at(-1), { path: '/api/sessions/ses_draft/role', body: { role: 'lead' } });
    assert.equal(state.newSession.session.role, 'lead');

    const before = state.newSession.session;
    const rendersBefore = calls.renders;
    failNext = true;
    await actions.patchDraft({ destination: { kind: 'chats' } });
    assert.equal(state.newSession.updating, false);
    assert.equal(state.newSession.session, before);
    assert.equal(calls.toasts.at(-1).message, 'project missing');
    assert.equal(calls.toasts.at(-1).tone, 'error');
    assert.ok(calls.renders > rendersBefore, 'failed draft update must re-render server state');
  } finally {
    restore();
  }
});

test('discard draft confirms non-empty drafts, focuses Cancel, and recovers from confirm failure', async () => {
  const calls = { deletes: [], toasts: [], renders: 0, dialogs: 0, trash: 0 };
  let rejectDelete = false;
  let autoResolve = false;
  let resolveDelete;
  const restore = patchState({
    projects: [],
    providers: { profiles: [], primary: { providerId: null, model: null }, providerless: true },
    preferences: { shortcuts: {} },
    snippets: [],
    selectedId: 'ses_draft',
    sessions: [{ id: 'ses_draft', title: 'New chat', draft: true, destination: { kind: 'chats' } }],
    composer: composerState('Draft text'),
    newSession: draftFixture(),
  });
  try {
    const app = {
      state,
      api: {
        delete(path) {
          calls.deletes.push(path);
          if (rejectDelete) return Promise.reject(new Error('delete failed'));
          if (autoResolve) return Promise.resolve({});
          return new Promise((resolve) => {
            resolveDelete = () => resolve({});
          });
        },
      },
      actions: { toast: (message, tone) => calls.toasts.push({ message, tone }) },
      renderAll() {
        calls.renders += 1;
      },
      renderDialogs() {
        calls.dialogs += 1;
      },
    };
    const actions = {
      refreshTrash: async () => {
        calls.trash += 1;
      },
      toast: (message, tone) => calls.toasts.push({ message, tone }),
    };
    installNewSessionActions(app, actions);

    const cancel = {};
    const confirm = {};
    const overlay = {
      querySelector: (selector) => (selector === '.dialog-footer .button.ghost' ? cancel : confirm),
    };
    assert.equal(initialDialogFocusTarget(overlay, { type: 'discardDraft' }), cancel);

    actions.requestDiscardDraft();
    assert.deepEqual(state.dialogs, { type: 'discardDraft', draftId: 'ses_draft', busy: false });
    assert.equal(calls.dialogs, 1);
    assert.equal(calls.deletes.length, 0);

    const pending = actions.confirmDiscardDraft();
    assert.equal(state.dialogs.busy, true);
    await actions.confirmDiscardDraft();
    assert.equal(calls.deletes.length, 1);
    resolveDelete();
    await pending;
    assert.equal(state.newSession, null);
    assert.equal(state.dialogs, null);
    assert.equal(calls.trash, 1);
    assert.deepEqual(calls.deletes, ['/api/sessions/ses_draft']);

    state.sessions = [{ id: 'ses_draft', title: 'New chat', draft: true, destination: { kind: 'chats' } }];
    state.newSession = draftFixture();
    state.composer = composerState('Keep me');
    rejectDelete = true;
    actions.requestDiscardDraft();
    assert.equal(state.dialogs.type, 'discardDraft');
    await actions.confirmDiscardDraft();
    assert.equal(state.newSession.id, 'ses_draft');
    assert.equal(state.dialogs.type, 'discardDraft');
    assert.equal(state.dialogs.busy, false);
    assert.equal(calls.toasts.at(-1).message, 'delete failed');
    assert.equal(calls.toasts.at(-1).tone, 'error');

    state.sessions = [{ id: 'ses_draft', title: 'New chat', draft: true, destination: { kind: 'chats' } }];
    state.newSession = draftFixture();
    state.composer = composerState('');
    state.dialogs = null;
    rejectDelete = false;
    autoResolve = true;
    await actions.requestDiscardDraft();
    assert.equal(state.dialogs, null);
    assert.equal(state.newSession, null);
    assert.equal(calls.deletes.length, 3);
  } finally {
    restore();
  }
});

test('discard draft guards duplicate requests, clears draft composer state, and recovers on failure', async () => {
  const calls = { deletes: [], toasts: [], renders: 0, trash: 0 };
  let resolveDelete;
  let rejectDelete = false;
  const restore = patchState({
    projects: [],
    providers: { profiles: [], primary: { providerId: null, model: null }, providerless: true },
    preferences: { shortcuts: {} },
    snippets: [],
    selectedId: 'ses_draft',
    sessions: [{ id: 'ses_draft', title: 'New chat', draft: true, destination: { kind: 'chats' } }],
    composer: composerState('Draft text'),
    newSession: draftFixture(),
  });
  try {
    state.composer.attachments.set('ses_draft', [{ upload_id: 'upl_1', filename: 'a.txt' }]);
    state.composer.references.set('ses_draft', [{ path: 'src/a.js' }]);
    state.composer.failedAttachments.set('ses_draft', [{ id: 'fail_1' }]);
    const app = {
      state,
      api: {
        delete(path) {
          calls.deletes.push(path);
          if (rejectDelete) return Promise.reject(new Error('delete failed'));
          return new Promise((resolve) => {
            resolveDelete = () => resolve({});
          });
        },
      },
      actions: { toast: (message, tone) => calls.toasts.push({ message, tone }) },
      renderAll() {
        calls.renders += 1;
      },
    };
    const actions = {
      refreshTrash: async () => {
        calls.trash += 1;
      },
      toast: (message, tone) => calls.toasts.push({ message, tone }),
    };
    installNewSessionActions(app, actions);

    state.newSession.sending = true;
    await actions.discardDraft();
    assert.equal(calls.deletes.length, 0);
    state.newSession.sending = false;

    const pending = actions.discardDraft();
    assert.equal(state.newSession.discarding, true);
    await actions.discardDraft();
    assert.equal(calls.deletes.length, 1);
    resolveDelete();
    await pending;
    assert.equal(state.newSession, null);
    assert.equal(state.sessions.some((item) => item.id === 'ses_draft'), false);
    assert.equal(state.selectedId, null);
    assert.equal(state.composer.drafts.has('ses_draft'), false);
    assert.equal(state.composer.attachments.has('ses_draft'), false);
    assert.equal(state.composer.references.has('ses_draft'), false);
    assert.equal(state.composer.failedAttachments.has('ses_draft'), false);
    assert.equal(calls.trash, 1);
    assert.deepEqual(calls.deletes, ['/api/sessions/ses_draft']);

    state.sessions = [{ id: 'ses_draft', title: 'New chat', draft: true, destination: { kind: 'chats' } }];
    state.newSession = draftFixture();
    state.composer = composerState('Keep me');
    rejectDelete = true;
    await actions.discardDraft();
    assert.equal(state.newSession.discarding, false);
    assert.equal(state.newSession.id, 'ses_draft');
    assert.equal(state.composer.drafts.get('ses_draft'), 'Keep me');
    assert.equal(calls.toasts.at(-1).message, 'delete failed');
    assert.equal(calls.toasts.at(-1).tone, 'error');
  } finally {
    restore();
  }
});
