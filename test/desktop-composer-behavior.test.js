// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  eventToChord, isComposingKeyEvent, matchGlobalShortcut, matchesSendShortcut, matchesShortcut,
} from '../src/desktop/client/js/shortcuts.js';
import { createComposerPicker } from '../src/desktop/client/js/composer-picker.js';
import { autoGrow, renderComposer } from '../src/desktop/client/js/composer.js';
import { renderNewSession } from '../src/desktop/client/js/new-session.js';
import { installConversationActions } from '../src/desktop/client/js/actions-session.js';
import { state } from '../src/desktop/client/js/state.js';

function keyEvent(key, { keyCode = 0, isComposing = false, ...rest } = {}) {
  return {
    key,
    keyCode,
    isComposing,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    repeat: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...rest,
  };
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

function hasClass(node, name) {
  return String(node.className ?? '').split(/\s+/u).includes(name);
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

    querySelector(selector) {
      return findOne(this, (node) => matchesSelector(node, selector));
    }
  }
  function matchesSelector(node, selector) {
    if (!node?.className) return false;
    if (selector.startsWith('.')) return hasClass(node, selector.slice(1));
    if (selector.startsWith('[') && selector.endsWith(']')) {
      return selector.slice(1, -1) in (node.attributes ?? {});
    }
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

test('IME keyCode 229 is treated as composition across shortcuts and picker navigation', () => {
  assert.equal(isComposingKeyEvent(keyEvent('Enter', { isComposing: true })), true);
  assert.equal(isComposingKeyEvent(keyEvent('Enter', { keyCode: 229 })), true);
  assert.equal(isComposingKeyEvent(keyEvent('Enter')), false);
  assert.equal(isComposingKeyEvent(null), false);
  assert.equal(matchesShortcut('send', keyEvent('Enter', { keyCode: 229 }), {}), false);
  assert.equal(matchesSendShortcut(keyEvent('Enter', { keyCode: 229 }), {}), false);
  assert.equal(matchesSendShortcut(keyEvent('Enter'), {}), true);
  assert.equal(matchesSendShortcut(keyEvent('Enter', { shiftKey: true }), {}), false);
  assert.equal(matchesSendShortcut(keyEvent('Enter', { altKey: true }), {}), false);
  assert.equal(matchesSendShortcut(keyEvent('Enter', { ctrlKey: true }), {}), true);
  assert.equal(matchesSendShortcut(keyEvent('Enter', { metaKey: true }), {}), true);
  assert.equal(matchesSendShortcut(keyEvent('Enter', { ctrlKey: true, shiftKey: true }), {}), false);
  assert.equal(eventToChord(keyEvent('Enter', { keyCode: 229 }), 'send'), null);
  assert.equal(matchGlobalShortcut(keyEvent('n', { keyCode: 229, ctrlKey: true }), {}), null);

  const dom = createFakeDom();
  try {
    const app = {
      state: {
        composer: { skills: [] },
        snippets: [{ id: 'snp_check', name: 'checklist', description: '', content: 'Check tests.' }],
      },
    };
    const menu = document.createElement('div');
    menu.dataset.open = 'false';
    const textarea = { value: 'Please #', focused: 0, focus() { this.focused += 1; } };
    const picker = createComposerPicker(app, menu, textarea, () => {});
    picker.update();
    assert.equal(picker.isOpen(), true);
    for (const key of ['Enter', 'Escape', 'ArrowDown', 'ArrowUp']) {
      const event = keyEvent(key, { keyCode: 229 });
      assert.equal(picker.keydown(event), false);
      assert.equal(event.defaultPrevented, false);
    }
    assert.equal(picker.isOpen(), true);
    const enter = keyEvent('Enter');
    assert.equal(picker.keydown(enter), true);
    assert.equal(textarea.value, 'Please #checklist ');
  } finally {
    dom.restore();
  }
});

test('composer textareas auto-grow with bounds and sync send state after picker insertion', () => {
  const area = { scrollHeight: 500, style: {} };
  autoGrow(area);
  assert.equal(area.style.height, '220px');
  autoGrow(area, 320);
  assert.equal(area.style.height, '320px');
  area.scrollHeight = 64;
  autoGrow(area);
  assert.equal(area.style.height, '64px');

  const dom = createFakeDom();
  const prior = {
    newSession: state.newSession, projects: state.projects, providers: state.providers,
    composer: state.composer, snippets: state.snippets, preferences: state.preferences,
  };
  try {
    state.projects = [];
    state.providers = { profiles: [], primary: { providerId: null, model: null }, providerless: true };
    state.preferences = { shortcuts: {} };
    state.snippets = [{ id: 'snp_check', name: 'checklist', description: '', content: 'Check tests.' }];
    state.composer = {
      drafts: new Map([['ses_draft', '']]), attachments: new Map([['ses_draft', []]]),
      modes: new Map(), failedAttachments: new Map(), references: new Map(),
      attachmentNotice: null, skills: [{ id: 'troubleshoot', description: 'Diagnose' }],
    };
    const draftSession = {
      id: 'ses_draft', title: 'New chat', role: 'session', destination: { kind: 'chats' },
      reviewPosture: 'auto-review', model: null,
    };
    state.newSession = { id: 'ses_draft', session: draftSession, goal: '', goalOpen: false, sending: false };
    const sends = [];
    const app = {
      state,
      actions: {
        sendNewSession: async () => sends.push('send'),
        setDraftRole() {}, setDraftDestination() {}, setDraftPosture() {}, setDraftModel() {},
        removeAttachment() {}, discardDraft() {}, uploadFiles() {}, openAddProjectDialog() {},
        openCreateWorktreeDialog() {},
      },
    };
    const root = document.createElement('div');
    renderNewSession(root, app);
    const textarea = findAll(root, (node) => hasClass(node, 'landing-input'))[0];
    const sendButton = findAll(root, (node) => hasClass(node, 'landing-send'))[0];
    assert.ok(textarea && sendButton);
    textarea.scrollHeight = 700;
    textarea.value = 'hello';
    textarea.listeners.get('input')({ target: textarea });
    assert.equal(state.composer.drafts.get('ses_draft'), 'hello');
    assert.equal(sendButton.disabled, false);
    assert.equal(textarea.style.height, '320px');
    textarea.scrollHeight = 200;
    textarea.value = '/tr';
    textarea.listeners.get('input')({ target: textarea });
    const enter = keyEvent('Enter');
    textarea.listeners.get('keydown')(enter);
    assert.equal(enter.defaultPrevented, true);
    assert.equal(textarea.value, '/troubleshoot ');
    assert.equal(state.composer.drafts.get('ses_draft'), '/troubleshoot ');
    assert.equal(sendButton.disabled, false);
    assert.equal(textarea.style.height, '200px');
    assert.equal(sends.length, 0);
    textarea.listeners.get('keydown')(keyEvent('Enter', { keyCode: 229 }));
    textarea.listeners.get('keydown')(keyEvent('Enter', { shiftKey: true }));
    textarea.listeners.get('compositionstart')({});
    const composingEnter = keyEvent('Enter');
    textarea.listeners.get('keydown')(composingEnter);
    assert.equal(sends.length, 0);
    assert.equal(composingEnter.defaultPrevented, false);
    textarea.listeners.get('compositionend')({});
    assert.equal(sends.length, 0);
    textarea.listeners.get('keydown')(keyEvent('Enter'));
    assert.equal(sends.length, 1);
  } finally {
    dom.restore();
    state.newSession = prior.newSession;
    state.projects = prior.projects;
    state.providers = prior.providers;
    state.composer = prior.composer;
    state.snippets = prior.snippets;
    state.preferences = prior.preferences;
  }
});

test('chat composer preserves draft, focus, and selection across rerenders and guards IME sends', async () => {
  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, sessionData: state.sessionData,
    composer: state.composer, snippets: state.snippets, preferences: state.preferences,
    providers: state.providers,
  };
  try {
    const session = { id: 'ses_chat', title: 'Chat', destination: { kind: 'chats' }, status: 'idle' };
    state.selectedId = 'ses_chat';
    state.sessions = [session];
    state.sessionData = new Map([['ses_chat', { session, status: 'idle', queue: [] }]]);
    state.preferences = { shortcuts: {} };
    state.providers = { profiles: [], primary: { providerId: null, model: null }, providerless: true };
    state.snippets = [{ id: 'snp_check', name: 'checklist', description: '', content: 'Check tests.' }];
    state.composer = {
      drafts: new Map([['ses_chat', '']]), attachments: new Map([['ses_chat', []]]),
      modes: new Map(), failedAttachments: new Map(), references: new Map(),
      attachmentNotice: null, skills: [],
    };
    const sent = [];
    const app = {
      state,
      actions: {
        sendPrompt: async (sessionId, content) => { sent.push([sessionId, content]); },
        preparePromptContent: async (_id, content) => content,
        toast() {},
      },
    };
    const root = document.createElement('div');
    renderComposer(root, app);
    let textarea = findAll(root, (node) => hasClass(node, 'composer-input'))[0];
    let sendButton = findAll(root, (node) => hasClass(node, 'send-button'))[0];
    assert.ok(textarea && sendButton);
    textarea.scrollHeight = 90;
    textarea.value = 'hello world';
    textarea.listeners.get('input')({ target: textarea });
    assert.equal(textarea.style.height, '90px');
    textarea.selectionStart = 2;
    textarea.selectionEnd = 5;
    textarea.selectionDirection = 'backward';
    textarea.scrollTop = 37;
    textarea.focus();
    renderComposer(root, app);
    textarea = findAll(root, (node) => hasClass(node, 'composer-input'))[0];
    assert.equal(textarea.value, 'hello world');
    assert.equal(textarea.focused, 1);
    assert.deepEqual(textarea.selection, [2, 5, 'backward']);
    assert.equal(textarea.scrollTop, 37);
    assert.equal(state.composer.drafts.get('ses_chat'), 'hello world');

    textarea.listeners.get('keydown')(keyEvent('Enter', { keyCode: 229 }));
    textarea.listeners.get('keydown')(keyEvent('Enter', { shiftKey: true }));
    await Promise.resolve();
    assert.equal(sent.length, 0);
    textarea.listeners.get('keydown')(keyEvent('Enter'));
    textarea.listeners.get('keydown')(keyEvent('Enter'));
    await Promise.resolve();
    assert.deepEqual(sent, [['ses_chat', 'hello world']]);

    state.composer.drafts.set('ses_chat', '');
    renderComposer(root, app);
    textarea = findAll(root, (node) => hasClass(node, 'composer-input'))[0];
    sendButton = findAll(root, (node) => hasClass(node, 'send-button'))[0];
    assert.equal(sendButton.disabled, true);
    textarea.scrollHeight = 130;
    textarea.value = '#ch';
    textarea.listeners.get('input')({ target: textarea });
    textarea.listeners.get('keydown')(keyEvent('Enter'));
    assert.equal(textarea.value, '#checklist ');
    assert.equal(state.composer.drafts.get('ses_chat'), '#checklist ');
    assert.equal(sendButton.disabled, false);
    assert.equal(textarea.style.height, '130px');
  } finally {
    dom.restore();
    state.selectedId = prior.selectedId;
    state.sessions = prior.sessions;
    state.sessionData = prior.sessionData;
    state.composer = prior.composer;
    state.snippets = prior.snippets;
    state.preferences = prior.preferences;
    state.providers = prior.providers;
  }
});

test('chat composer restores control focus, ignores composing Enter, and sends on Ctrl/Cmd+Enter', async () => {
  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, sessionData: state.sessionData,
    composer: state.composer, snippets: state.snippets, preferences: state.preferences,
    providers: state.providers,
  };
  try {
    const session = {
      id: 'ses_chat', title: 'Chat', destination: { kind: 'chats' }, status: 'idle',
      reviewPosture: 'auto-review', model: null,
    };
    state.selectedId = 'ses_chat';
    state.sessions = [session];
    state.sessionData = new Map([['ses_chat', { session, status: 'idle', queue: [] }]]);
    state.preferences = { shortcuts: {} };
    state.providers = { profiles: [], primary: { providerId: null, model: null }, providerless: true };
    state.snippets = [];
    state.composer = {
      drafts: new Map([['ses_chat', 'hello']]), attachments: new Map([['ses_chat', []]]),
      modes: new Map(), failedAttachments: new Map(), references: new Map(),
      attachmentNotice: null, skills: [],
    };
    const sent = [];
    const app = {
      state,
      actions: {
        sendPrompt: async (sessionId, content) => { sent.push([sessionId, content]); },
        preparePromptContent: async (_id, content) => content,
        setModel: async () => {},
        setPosture: async () => {},
        toast() {},
      },
    };
    const root = document.createElement('div');
    renderComposer(root, app);
    for (const [selector, key] of [
      ['.model-select', 'model'], ['.posture-select', 'posture'], ['.send-button', 'send'],
    ]) {
      const previous = findAll(root, (node) => hasClass(node, selector.slice(1)))[0];
      assert.ok(previous, `missing composer control ${key}`);
      previous.focus();
      renderComposer(root, app);
      const next = findAll(root, (node) => hasClass(node, selector.slice(1)))[0];
      assert.equal(document.activeElement, next, `focus lost on ${key} rerender`);
      assert.equal(next.focused, 1);
    }

    let textarea = findAll(root, (node) => hasClass(node, 'composer-input'))[0];
    textarea.focus();
    textarea.listeners.get('compositionstart')({});
    const composingEnter = keyEvent('Enter');
    textarea.listeners.get('keydown')(composingEnter);
    await Promise.resolve();
    assert.equal(sent.length, 0);
    assert.equal(composingEnter.defaultPrevented, false);
    textarea.listeners.get('compositionend')({});

    textarea.listeners.get('keydown')(keyEvent('Enter', { shiftKey: true }));
    textarea.listeners.get('keydown')(keyEvent('Enter', { altKey: true }));
    await Promise.resolve();
    assert.equal(sent.length, 0);
    const ctrlEnter = keyEvent('Enter', { ctrlKey: true });
    textarea.listeners.get('keydown')(ctrlEnter);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrlEnter.defaultPrevented, true);
    assert.deepEqual(sent, [['ses_chat', 'hello']]);

    renderComposer(root, app);
    textarea = findAll(root, (node) => hasClass(node, 'composer-input'))[0];
    assert.equal(document.activeElement, textarea);
    textarea.listeners.get('keydown')(keyEvent('Enter', { metaKey: true }));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sent.length, 2);
  } finally {
    dom.restore();
    state.selectedId = prior.selectedId;
    state.sessions = prior.sessions;
    state.sessionData = prior.sessionData;
    state.composer = prior.composer;
    state.snippets = prior.snippets;
    state.preferences = prior.preferences;
    state.providers = prior.providers;
  }
});

test('conversation send/steer failure paths re-render the composer and keep the draft', async () => {
  const prior = {
    sessionData: state.sessionData, drafts: state.composer.drafts, attachments: state.composer.attachments,
    references: state.composer.references, failedAttachments: state.composer.failedAttachments,
    skills: state.composer.skills, snippets: state.snippets,
  };
  const toasts = [];
  let rendered = 0;
  try {
    state.composer.drafts = new Map([['ses_chat', 'keep me']]);
    state.composer.attachments = new Map([['ses_chat', []]]);
    state.composer.references = new Map();
    state.composer.failedAttachments = new Map();
    state.composer.skills = null;
    state.snippets = [];
    const app = {
      state,
      actions: { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) },
      renderComposer() { rendered += 1; },
      renderWaitingDock() {},
      renderTranscript() {},
      renderTopbar() {},
      renderSidebar() {},
      api: {
        async post(path) {
          if (path.endsWith('/steer')) throw new Error('steer failed');
          return { accepted: false };
        },
      },
    };
    installConversationActions(app, app.actions);
    await app.actions.sendPrompt('ses_chat', 'keep me');
    assert.equal(state.composer.drafts.get('ses_chat'), 'keep me');
    assert.equal(rendered, 1);
    assert.equal(toasts.at(-1).message, 'Session is busy.');
    await app.actions.steer('ses_chat', 'keep me');
    assert.equal(state.composer.drafts.get('ses_chat'), 'keep me');
    assert.equal(rendered, 2);
    assert.equal(toasts.at(-1).message, 'steer failed');
  } finally {
    state.sessionData = prior.sessionData;
    state.composer.drafts = prior.drafts;
    state.composer.attachments = prior.attachments;
    state.composer.references = prior.references;
    state.composer.failedAttachments = prior.failedAttachments;
    state.composer.skills = prior.skills;
    state.snippets = prior.snippets;
  }
});
