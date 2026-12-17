// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { installMessageActions } from '../src/desktop/client/js/actions-messages.js';
import {
  copyTextToClipboard, editDraftText, focusComposerInput, handleTranscriptClick, isSessionBusy,
  messageBoundaryId, messagePreview,
} from '../src/desktop/client/js/message-actions.js';
import { renderMarkdown } from '../src/desktop/client/js/markdown.js';
import { renderTranscript } from '../src/desktop/client/js/transcript.js';
import { renderDialogs } from '../src/desktop/client/js/dialogs.js';
import { state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t) {
  const root = await createScratch('nna-desktop-message-actions-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'durable', workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  return { root, projectDir, paths };
}

async function connect(t, paths) {
  const service = await startDesktopService({ paths, port: 0, providerFactory: replyProvider(), engineClass: TypedSessionEngine });
  t.after(() => service.close().catch(() => undefined));
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: service.auth.launchToken }),
  });
  assert.equal(exchanged.status, 200);
  const auth = await exchanged.json();
  const headers = {
    authorization: `Bearer ${auth.credential}`, 'content-type': 'application/json',
    'x-nna-csrf': auth.csrfToken, origin: base,
  };
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: response.status, value: await response.json().catch(() => null) };
  };
  return { service, base, headers, api };
}

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met before timeout');
}

async function sendAndWait(api, sessionId, content) {
  const prompt = await api('POST', `/api/sessions/${sessionId}/prompt`, { content });
  assert.equal(prompt.status, 202);
  return waitFor(async () => {
    const messages = await api('GET', `/api/sessions/${sessionId}/messages`);
    const last = messages.value.turns.at(-1);
    if (messages.value.session.status === 'idle' && last?.finalAnswer?.content === 'Fixture reply.') return messages.value;
    return null;
  });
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
      this.checked = false;
      this.title = '';
      this.type = '';
      this.parent = null;
      this.style = { setProperty() {} };
      this.classList = {
        add: (name) => {
          const names = new Set(this.className.split(/\s+/u).filter(Boolean));
          names.add(name);
          this.className = [...names].join(' ');
        },
        remove: (name) => {
          const names = this.className.split(/\s+/u).filter((item) => item && item !== name);
          this.className = names.join(' ');
        },
        contains: (name) => this.className.split(/\s+/u).includes(name),
      };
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
      this.focused = (this.focused ?? 0) + 1;
    }

    querySelector(selector) {
      for (const part of String(selector).split(',').map((item) => item.trim())) {
        const found = findOne(this, (node) => matchesSelector(node, part));
        if (found) return found;
      }
      return null;
    }
  }
  function matchesSelector(node, selector) {
    if (!node?.className) return false;
    if (selector.startsWith('.')) {
      return node.className.split(/\s+/u).includes(selector.slice(1));
    }
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const inner = selector.slice(1, -1);
      const [name, rawValue] = inner.split('=');
      if (rawValue === undefined) return name in (node.attributes ?? {});
      return node.attributes?.[name] === rawValue.replace(/^"|"$/gu, '');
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

function stubClipboard(t, impl) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: impl } },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete globalThis.navigator;
  });
}

test('message boundaries, previews, busy checks, and clipboard copy enforce bounds', async (t) => {
  assert.equal(messageBoundaryId('ses_1', 3), 'ses_1:message:3');
  assert.equal(messageBoundaryId('ses_1', 0), 'ses_1:message:0');
  assert.equal(messageBoundaryId('', 0), null);
  assert.equal(messageBoundaryId('ses_1', -1), null);
  assert.equal(messageBoundaryId('ses_1', 1.5), null);
  assert.equal(messageBoundaryId('x'.repeat(201), 0), null);
  assert.equal(isSessionBusy({ status: 'running' }), true);
  assert.equal(isSessionBusy({ status: 'waiting' }), true);
  assert.equal(isSessionBusy({ status: 'idle' }), false);
  assert.equal(isSessionBusy(null, { status: 'running' }), true);
  assert.equal(editDraftText('hello'), 'hello');
  assert.equal(editDraftText(null), '');
  const data = {
    turns: [
      { prompt: { itemIndex: 1, content: 'First question' }, blocks: [], finalAnswer: { itemIndex: 3, content: 'Answer' } },
      { prompt: { itemIndex: 5, content: 'x'.repeat(300) }, blocks: [] },
    ],
  };
  assert.equal(messagePreview(data, 1), 'First question');
  assert.equal(messagePreview(data, 3), 'Answer');
  assert.match(messagePreview(data, 5), /^x+…$/u);
  assert.equal(messagePreview(data, 5).length, 180);
  assert.equal(messagePreview(data, 9), '');
  assert.equal(messagePreview(null, 1), '');
  let wrote = '';
  stubClipboard(t, async (value) => { wrote = value; });
  assert.equal(await copyTextToClipboard('copy me'), true);
  assert.equal(wrote, 'copy me');
  assert.equal(await copyTextToClipboard(''), false);
  const target = { value: '', selection: null, focused: false };
  const input = {
    value: 'Edit me', focused: 0, setSelectionRange(start, end) { target.selection = [start, end]; },
    focus() { target.focused = true; },
  };
  assert.equal(focusComposerInput({ querySelector: (selector) => (selector === '.composer-input' ? input : null) }), true);
  assert.equal(target.focused, true);
  assert.deepEqual(target.selection, [7, 7]);
  assert.equal(focusComposerInput(null), false);
});

test('markdown code blocks include copy controls and transcript clicks copy code with reset', async () => {
  const html = renderMarkdown('Use:\n```js\nconst value = "<x>";\n```');
  assert.match(html, /md-code-head/u);
  assert.match(html, /class="md-code-copy"/u);
  assert.match(html, /aria-label="Copy code"/u);
  assert.match(html, /<span class="md-code-lang">js<\/span>/u);
  assert.match(html, /&lt;x&gt;/u);
  let copiedSource = '';
  let timer = null;
  const button = {
    className: 'md-code-copy', textContent: 'Copy', attributes: { 'aria-label': 'Copy code' },
    classList: {
      add(name) { this.added = name; }, remove(name) { this.removed = name; },
    },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
  const block = { querySelector: (selector) => (selector === 'code' ? { textContent: 'const x = 1;' } : null) };
  button.closest = (selector) => {
    if (selector === '.md-code-block') return block;
    if (selector === '.md-code-copy') return button;
    return null;
  };
  const event = { target: { closest: (selector) => (selector === '.md-code-copy' ? button : null) } };
  const copied = await handleTranscriptClick(event, {
    copy: async (source) => { copiedSource = source; return true; },
    schedule: (callback) => { timer = callback; return 1; },
  });
  assert.equal(copied, true);
  assert.equal(copiedSource, 'const x = 1;');
  assert.equal(button.textContent, 'Copied');
  assert.equal(button.attributes['aria-label'], 'Code copied');
  assert.equal(button.classList.added, 'copied');
  timer();
  assert.equal(button.textContent, 'Copy');
  assert.equal(button.attributes['aria-label'], 'Copy code');
  assert.equal(button.classList.removed, 'copied');
  assert.equal(await handleTranscriptClick({ target: { closest: () => null } }), false);
  assert.equal(await handleTranscriptClick(event, { copy: async () => false }), false);
  const emptyButton = {
    ...button,
    closest: (selector) => {
      if (selector === '.md-code-block') return { querySelector: () => ({ textContent: '' }) };
      if (selector === '.md-code-copy') return emptyButton;
      return null;
    },
  };
  assert.equal(await handleTranscriptClick({ target: { closest: (selector) => (selector === '.md-code-copy' ? emptyButton : null) } }), false);
});

test('message actions map to fork/revert endpoints, edit drafts, and report busy/error paths', async (t) => {
  const dom = createFakeDom();
  const prior = {
    sessions: state.sessions, selectedId: state.selectedId, sessionData: state.sessionData,
    dialogs: state.dialogs, drafts: state.composer.drafts, refs: state.refs,
  };
  const calls = [];
  const toasts = [];
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const session = { id: 'ses_msg', title: 'Messages', destination: { kind: 'chats' }, status: 'idle' };
  const data = {
    session, status: 'idle', context: { pins: [] }, turns: [],
  };
  state.sessions = [session];
  state.selectedId = 'ses_msg';
  state.sessionData = new Map([['ses_msg', data]]);
  state.dialogs = null;
  state.composer.drafts = new Map();
  let composerRendered = 0;
  let dialogsRendered = 0;
  let allRendered = 0;
  let selectedChild = null;
  let loadedSession = null;
  const composerInput = { value: '', focused: 0, selection: null, focus() { this.focused += 1; }, setSelectionRange(a, b) { this.selection = [a, b]; } };
  const app = {
    state,
    refs: { composerRoot: { querySelector: (selector) => (selector === '.composer-input' ? composerInput : null) } },
    api: {
      async post(path, body) {
        calls.push(['post', path, body]);
        if (body.messageID === 'bad') throw new Error('fork boundary failed');
        if (path.endsWith('/fork')) return { session: { id: 'ses_child', title: 'Messages (fork)', status: 'idle' } };
        return { reverted_turn_ids: ['turn_2'], boundary_message_id: body.messageID };
      },
    },
    renderComposer() { composerRendered += 1; composerInput.value = state.composer.drafts.get('ses_msg') ?? ''; },
    renderDialogs() { dialogsRendered += 1; },
    renderAll() { allRendered += 1; },
  };
  actions.selectSession = async (sessionId) => { selectedChild = sessionId; };
  actions.loadSession = async (sessionId) => { loadedSession = sessionId; };
  let wrote = '';
  stubClipboard(t, async (value) => { wrote = value; });
  installMessageActions(app, actions);
  try {
    assert.equal(await actions.copyMessage('Hello copy'), true);
    assert.equal(wrote, 'Hello copy');
    assert.deepEqual(toasts.at(-1), { message: 'Copied to clipboard.', tone: 'success' });
    assert.equal(await actions.copyMessage(''), false);
    assert.deepEqual(toasts.at(-1), { message: 'Nothing to copy.', tone: 'warning' });

    assert.equal(actions.editMessage('ses_msg', '  Edited prompt  '), true);
    assert.equal(state.composer.drafts.get('ses_msg'), '  Edited prompt  ');
    assert.equal(composerRendered, 1);
    assert.equal(composerInput.focused, 1);
    assert.deepEqual(composerInput.selection, [17, 17]);
    assert.equal(actions.editMessage('ses_msg', '   '), false);
    assert.deepEqual(toasts.at(-1), { message: 'This message is empty.', tone: 'warning' });

    data.status = 'running';
    assert.equal(await actions.forkFromMessage('ses_msg', 1), null);
    assert.deepEqual(toasts.at(-1), { message: 'Wait for the running turn before forking.', tone: 'warning' });
    assert.equal(actions.revertFromMessage('ses_msg', 1), false);
    assert.deepEqual(toasts.at(-1), { message: 'Wait for the running turn before reverting.', tone: 'warning' });
    assert.equal(calls.length, 0);

    data.status = 'idle';
    const forked = await actions.forkFromMessage('ses_msg', 4);
    assert.equal(forked.id, 'ses_child');
    assert.deepEqual(calls.at(-1), ['post', '/api/sessions/ses_msg/fork', { messageID: 'ses_msg:message:4' }]);
    assert.equal(selectedChild, 'ses_child');
    assert.equal(state.sessions.some((item) => item.id === 'ses_child'), true);
    assert.deepEqual(toasts.at(-1), { message: 'Forked into a new session.', tone: 'neutral' });
    assert.equal(await actions.forkFromMessage('ses_msg', -1), null);
    assert.deepEqual(toasts.at(-1), { message: 'This message has no fork boundary.', tone: 'error' });

    assert.equal(actions.revertFromMessage('ses_msg', 2), true);
    assert.deepEqual(state.dialogs, {
      type: 'revertMessage', sessionId: 'ses_msg', itemIndex: 2, boundaryId: 'ses_msg:message:2',
    });
    assert.equal(dialogsRendered, 1);
    const reverted = await actions.confirmRevertFromMessage('ses_msg', 2);
    assert.deepEqual(reverted.reverted_turn_ids, ['turn_2']);
    assert.deepEqual(calls.at(-1), ['post', '/api/sessions/ses_msg/revert', { messageID: 'ses_msg:message:2' }]);
    assert.equal(state.dialogs, null);
    assert.equal(loadedSession, 'ses_msg');
    assert.ok(allRendered >= 1);
    assert.deepEqual(toasts.at(-1), { message: 'Reverted to this message.', tone: 'neutral' });

    app.api.post = async (path, body) => {
      calls.push(['post', path, body]);
      if (body.messageID === 'bad' || path.endsWith('/revert')) throw new Error('boundary failed');
      return { session: { id: 'ses_child' } };
    };
    state.dialogs = { type: 'revertMessage', sessionId: 'ses_msg', itemIndex: 2, boundaryId: 'ses_msg:message:2' };
    assert.equal(await actions.confirmRevertFromMessage('ses_msg', 2), null);
    assert.deepEqual(toasts.at(-1), { message: 'boundary failed', tone: 'error' });
    assert.ok(state.dialogs);
    assert.equal(await actions.confirmRevertFromMessage('ses_msg', -1), null);
    assert.deepEqual(toasts.at(-1), { message: 'This message has no revert boundary.', tone: 'error' });
    assert.equal(await actions.forkFromMessage('ses_msg', -1), null);
  } finally {
    dom.restore();
    state.sessions = prior.sessions;
    state.selectedId = prior.selectedId;
    state.sessionData = prior.sessionData;
    state.dialogs = prior.dialogs;
    state.composer.drafts = prior.drafts;
    state.refs = prior.refs;
  }
});

test('transcript message action buttons respect busy state and render revert confirmation', async () => {
  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, sessionData: state.sessionData,
    dialogs: state.dialogs, expandedTurns: state.expandedTurns, openGroups: state.openGroups,
    collapsedGroups: state.collapsedGroups, expandedCalls: state.expandedCalls, view: state.view,
  };
  const calls = [];
  const session = { id: 'ses_msg', title: 'Transcript', status: 'idle' };
  const data = {
    session, status: 'idle', loaded: true, loading: false, live: null, optimisticPrompt: null,
    steeringEcho: [], context: { pins: [] },
    turns: [{
      id: 'turn_1', index: 0, state: 'closed', outcome: null, changedFiles: [],
      prompt: { content: 'Hello there', attachments: [], itemIndex: 1 },
      blocks: [],
      finalAnswer: { content: 'Answer below\n```js\nconst x = 1;\n```', itemIndex: 3 },
    }],
  };
  state.selectedId = 'ses_msg';
  state.newSession = null;
  state.sessionData = new Map([['ses_msg', data]]);
  state.dialogs = null;
  state.expandedTurns = new Set();
  state.openGroups = new Set();
  state.collapsedGroups = new Set();
  state.expandedCalls = new Set();
  state.view = 'chat';
  const actions = {
    toast() {},
    copyMessage(content) { calls.push(['copy', content]); },
    editMessage(sessionId, content) { calls.push(['edit', sessionId, content]); },
    forkFromMessage(sessionId, itemIndex) { calls.push(['fork', sessionId, itemIndex]); },
    revertFromMessage(sessionId, itemIndex) { calls.push(['revert', sessionId, itemIndex]); },
    closeDialog() { calls.push(['closeDialog']); },
    confirmRevertFromMessage(sessionId, itemIndex) { calls.push(['confirmRevert', sessionId, itemIndex]); },
  };
  const app = { state, actions };
  const container = document.createElement('div');
  try {
    renderTranscript(container, app);
    const userActions = findAll(container, (node) => node.dataset?.messageAction === 'copy')[0].parent;
    const userButtons = findAll(userActions, (node) => Boolean(node.dataset?.messageAction));
    assert.deepEqual(userButtons.map((node) => node.dataset.messageAction), ['copy', 'edit', 'fork', 'revert']);
    assert.equal(userButtons.every((node) => node.attributes['aria-label']), true);
    assert.equal(userButtons.every((node) => node.disabled === false), true);
    userButtons[0].listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['copy', 'Hello there']);
    userButtons[1].listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['edit', 'ses_msg', 'Hello there']);
    userButtons[2].listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['fork', 'ses_msg', 1]);
    userButtons[3].listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['revert', 'ses_msg', 1]);
    const assistantActions = findAll(container, (node) => node.dataset?.messageAction === 'copy')[1].parent;
    const assistantButtons = findAll(assistantActions, (node) => Boolean(node.dataset?.messageAction));
    assert.deepEqual(assistantButtons.map((node) => node.dataset.messageAction), ['copy', 'fork', 'revert']);
    assert.equal(findAll(container, (node) => String(node.className).includes('message-pin')).length, 2);
    assert.equal(findAll(container, (node) => node.innerHTML.includes('md-code-copy')).length, 1);

    data.status = 'running';
    session.status = 'running';
    renderTranscript(container, app);
    const busyCopy = findAll(container, (node) => node.dataset?.messageAction === 'copy')[0];
    const busyFork = findAll(container, (node) => node.dataset?.messageAction === 'fork')[0];
    const busyRevert = findAll(container, (node) => node.dataset?.messageAction === 'revert')[0];
    assert.equal(busyFork.disabled, true);
    assert.equal(busyFork.attributes['aria-disabled'], 'true');
    assert.equal(busyRevert.disabled, true);
    assert.equal(busyCopy.disabled, false);
    busyCopy.listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['copy', 'Hello there']);

    state.dialogs = { type: 'revertMessage', sessionId: 'ses_msg', itemIndex: 1, boundaryId: 'ses_msg:message:1' };
    const dialogRoot = document.createElement('div');
    renderDialogs(dialogRoot, app);
    const text = textOf(dialogRoot);
    assert.match(text, /Revert to this message\?/u);
    assert.match(text, /Hello there/u);
    const confirm = findAll(dialogRoot, (node) => node.tagName === 'button' && textOf(node).includes('Revert to here'))[0];
    assert.ok(confirm);
    confirm.listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['confirmRevert', 'ses_msg', 1]);
    const cancel = findAll(dialogRoot, (node) => node.tagName === 'button' && textOf(node) === 'Cancel')[0];
    cancel.listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['closeDialog']);
  } finally {
    dom.restore();
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.sessionData = prior.sessionData;
    state.dialogs = prior.dialogs;
    state.expandedTurns = prior.expandedTurns;
    state.openGroups = prior.openGroups;
    state.collapsedGroups = prior.collapsedGroups;
    state.expandedCalls = prior.expandedCalls;
    state.view = prior.view;
  }
});

test('explicit message boundaries fork and revert at the chosen turn', async (t) => {
  const { paths } = await createPaths(t);
  const { api } = await connect(t, paths);
  const created = await api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Message boundaries' });
  const sessionId = created.value.session.id;
  const first = await sendAndWait(api, sessionId, 'First turn');
  const firstUserIndex = first.transcript.findIndex((item) => item.type === 'message' && item.role === 'user' && item.content === 'First turn');
  assert.ok(firstUserIndex >= 0);
  await sendAndWait(api, sessionId, 'Second turn');
  const boundary = `${sessionId}:message:${firstUserIndex}`;
  const forked = await api('POST', `/api/sessions/${sessionId}/fork`, { messageID: boundary });
  assert.equal(forked.status, 201);
  const childMessages = await api('GET', `/api/sessions/${forked.value.session.id}/messages`);
  assert.equal(childMessages.value.turns.length, 1);
  assert.equal(childMessages.value.turns[0].prompt.content, 'First turn');
  const invalidFork = await api('POST', `/api/sessions/${sessionId}/fork`, { messageID: `${sessionId}:message:999` });
  assert.notEqual(invalidFork.status, 201);
  const reverted = await api('POST', `/api/sessions/${sessionId}/revert`, { messageID: boundary });
  assert.equal(reverted.status, 200);
  assert.ok(reverted.value.reverted_turn_ids.length >= 1);
  const afterRevert = await api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(afterRevert.value.turns.length, 0);
  const restored = await api('POST', `/api/sessions/${sessionId}/unrevert`);
  assert.equal(restored.status, 200);
  const afterRestore = await api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(afterRestore.value.turns.length, 2);
});
