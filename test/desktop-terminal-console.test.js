// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DesktopTerminalManager } from '../src/desktop/service/terminal-manager.js';
import { installTerminalActions } from '../src/desktop/client/js/actions-terminals.js';
import {
  captureTerminalPanelState, isTerminalAtBottom, renderTerminal, restoreTerminalPanelState,
  terminalExitSummary,
} from '../src/desktop/client/js/terminal-panel.js';
import { state } from '../src/desktop/client/js/state.js';
import { renderRightPanel } from '../src/desktop/client/js/panels.js';

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = { destroyed: false, writes: [], write(data) { child.stdin.writes.push(data); } };
  child.killed = 0;
  child.kill = () => { child.killed += 1; };
  return child;
}

function captureBus() {
  const events = [];
  return {
    events,
    publish(type, payload) {
      events.push({ type, payload });
    },
  };
}

function testShellCatalog() {
  return [
    { id: 'auto', name: 'Auto', executable: '/bin/bash', available: true },
    { id: 'bash', name: 'Bash', executable: '/bin/bash', available: true },
  ];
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
      this.placeholder = '';
      this.disabled = false;
      this.innerHTML = '';
      this.style = { setProperty() {} };
      this.focused = 0;
      this.selected = 0;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    get firstChild() {
      return this.children[0] ?? null;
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

    select() {
      this.selected += 1;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  let query = () => null;
  globalThis.document = {
    activeElement: null,
    querySelector: (selector) => query(selector),
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    setQuery(handler) {
      query = handler;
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
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children && node.children.length > 0) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function panelActions(overrides = {}) {
  return {
    setTerminalShell() {},
    createTerminal() {},
    beginRenameTerminal() {},
    clearTerminal() {},
    copyTerminalOutput() {},
    stopTerminal() {},
    closeTerminal() {},
    selectTerminal() {},
    renameTerminal() {},
    cancelRenameTerminal() {},
    setTerminalRenameDraft() {},
    terminalInput() { return Promise.resolve(true); },
    ...overrides,
  };
}

function renderPanel(overrides = {}) {
  state.right.terminals = overrides.terminals ?? [
    { id: 'terminal_1', title: 'Build', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 2 },
  ];
  state.terminal.activeId = overrides.activeId ?? 'terminal_1';
  state.terminal.output = overrides.output ?? 'ready\n';
  state.terminal.inputDraft = overrides.inputDraft ?? '';
  state.terminal.shells = testShellCatalog();
  state.terminal.shell = 'bash';
  state.terminal.renamingId = overrides.renamingId ?? null;
  state.terminal.renameDraft = 'Build';
  return renderTerminal({ state, actions: panelActions(overrides.actions) });
}

test('terminal manager records bounded spawn errors and exit signals in descriptors', () => {
  const bus = captureBus();
  const children = [];
  const manager = new DesktopTerminalManager({
    eventBus: bus,
    spawnProcess: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
    platform: 'linux',
    env: { PATH: '', SHELL: '/bin/bash' },
    detectShells: testShellCatalog,
  });
  const failed = manager.create('ses_fail', '/workspace', { shell: 'bash' });
  const longMessage = `spawn exploded ${'x'.repeat(700)}`;
  children[0].emit('error', Object.assign(new Error(longMessage), { code: 'ENOENT' }));
  const failedDescriptor = manager.transcript('ses_fail', failed.id);
  assert.equal(failedDescriptor.status, 'failed');
  assert.equal(failedDescriptor.exitSignal, null);
  assert.equal(failedDescriptor.error.code, 'ENOENT');
  assert.ok(failedDescriptor.error.message.length <= 500);
  const exitEvent = bus.events.find((event) => event.type === 'terminal.exit' && event.payload.terminalId === failed.id);
  assert.equal(exitEvent.payload.status, 'failed');
  assert.equal(exitEvent.payload.error.code, 'ENOENT');
  assert.ok(exitEvent.payload.error.message.length <= 500);

  const signalled = manager.create('ses_signal', '/workspace', { shell: 'bash' });
  children[1].emit('close', null, 'SIGTERM');
  const signalledDescriptor = manager.transcript('ses_signal', signalled.id);
  assert.equal(signalledDescriptor.status, 'exited');
  assert.equal(signalledDescriptor.exitCode, null);
  assert.equal(signalledDescriptor.exitSignal, 'SIGTERM');
  assert.equal(signalledDescriptor.error, null);
  const signalEvent = bus.events.find((event) => event.type === 'terminal.exit' && event.payload.terminalId === signalled.id);
  assert.equal(signalEvent.payload.signal, 'SIGTERM');
});

test('terminal panel presents exit and error notes, prompt layout, and IME-safe input', async (t) => {
  const dom = createFakeDom();
  const priorTerminal = { ...state.terminal };
  const priorRight = { ...state.right };
  try {
    const calls = [];
    let panel = renderPanel({
      inputDraft: 'echo hi',
      actions: {
        terminalInput(line) {
          calls.push(line);
          return Promise.resolve(true);
        },
      },
    });
    const output = findAll(panel, (node) => node.className === 'terminal-output')[0];
    assert.equal(output.attributes.tabindex, '0');
    assert.equal(output.attributes.role, 'log');
    assert.equal(output.attributes['aria-label'], 'Terminal output');
    assert.equal(findAll(panel, (node) => node.className === 'terminal-prompt').length, 1);
    assert.equal(findAll(panel, (node) => String(node.className).includes('terminal-exit-note')).length, 0);
    const input = findAll(panel, (node) => node.dataset?.terminalFocus === 'input')[0];
    assert.equal(input.value, 'echo hi');
    input.listeners.get('input')({ target: { value: 'echo bye' } });
    assert.equal(state.terminal.inputDraft, 'echo bye');
    const composing = { key: 'Enter', isComposing: true, target: input, preventDefault() {} };
    input.listeners.get('keydown')(composing);
    assert.deepEqual(calls, []);
    const enter = { key: 'Enter', target: input, preventDefault() {} };
    input.listeners.get('keydown')(enter);
    await Promise.resolve();
    assert.deepEqual(calls, ['echo hi']);
    assert.equal(input.value, '');

    panel = renderPanel({
      terminals: [{
        id: 'terminal_1', title: 'Build', shell: 'bash', status: 'exited', exitCode: 0, cols: 80, rows: 24, sequence: 4,
      }],
    });
    assert.equal(findAll(panel, (node) => node.className === 'terminal-prompt').length, 0);
    let note = findAll(panel, (node) => String(node.className).includes('terminal-exit-note'))[0];
    assert.equal(note.attributes.role, 'status');
    assert.match(note.className, /success/u);
    assert.match(textOf(note), /Process exited with code 0\./u);
    let disabledInput = findAll(panel, (node) => node.dataset?.terminalFocus === 'input')[0];
    assert.equal(disabledInput.disabled, true);
    assert.equal(disabledInput.placeholder, 'Terminal is not running');

    panel = renderPanel({
      terminals: [{
        id: 'terminal_1', title: 'Build', shell: 'bash', status: 'exited', exitCode: 7, cols: 80, rows: 24, sequence: 4,
      }],
    });
    note = findAll(panel, (node) => String(node.className).includes('terminal-exit-note'))[0];
    assert.match(note.className, /error/u);
    assert.match(textOf(note), /Process exited with code 7\./u);

    panel = renderPanel({
      terminals: [{
        id: 'terminal_1', title: 'Build', shell: 'bash', status: 'failed', exitCode: null,
        exitSignal: null, error: { code: 'ENOENT', message: 'shell binary missing' }, cols: 80, rows: 24, sequence: 4,
      }],
    });
    note = findAll(panel, (node) => String(node.className).includes('terminal-exit-note'))[0];
    assert.equal(note.attributes.role, 'alert');
    assert.match(textOf(note), /Terminal failed: shell binary missing/u);

    panel = renderPanel({
      terminals: [{
        id: 'terminal_1', title: 'Build', shell: 'bash', status: 'stopped', exitCode: null, cols: 80, rows: 24, sequence: 4,
      }],
    });
    note = findAll(panel, (node) => String(node.className).includes('terminal-exit-note'))[0];
    assert.match(textOf(note), /Terminal stopped\./u);
    assert.equal(terminalExitSummary({ status: 'exited', exitCode: null, exitSignal: 'SIGTERM' }).text, 'Process exited with signal SIGTERM.');
    assert.equal(terminalExitSummary({ status: 'running' }), null);
  } finally {
    dom.restore();
    Object.assign(state.terminal, priorTerminal);
    Object.assign(state.right, priorRight);
  }
});

test('terminal actions keep follow-bottom scrolling, input drafts, focus, and send failure state', async (t) => {
  const dom = createFakeDom();
  const priorTerminal = { ...state.terminal };
  const priorRight = { ...state.right };
  const priorSelected = state.selectedId;
  try {
    state.selectedId = 'ses_console';
    state.right.tab = 'terminal';
    state.right.terminals = [
      { id: 'terminal_1', title: 'Build', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 2 },
    ];
    Object.assign(state.terminal, {
      activeId: 'terminal_1', output: 'line\n', inputDraft: 'typed', scrollToBottom: false,
      shells: testShellCatalog(), shellsLoaded: true, shell: 'bash', lastSequence: 2, renamingId: null, renameDraft: '',
    });
    const output = {
      textContent: '', scrollTop: 100, scrollHeight: 1000, clientHeight: 200,
    };
    const input = { focused: 0, disabled: false, focus() { this.focused += 1; } };
    dom.setQuery((selector) => {
      if (selector === '.terminal-output') return output;
      if (selector === '[data-terminal-focus="input"]') return input;
      return null;
    });
    const calls = [];
    const toasts = [];
    const api = {
      async get(path) {
        calls.push({ method: 'GET', path });
        return {
          terminal: {
            id: 'terminal_1', title: 'Build', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 4, buffer: 'restored\n',
          },
        };
      },
      async post(path, body) {
        calls.push({ method: 'POST', path, body });
        if (path.endsWith('/input') && body?.data === 'fail\n') throw new Error('Terminal is not running.');
        return { accepted: true };
      },
      async delete() {
        return { closed: true };
      },
    };
    const app = { state, api, renderRightPanel() {} };
    const actions = { toast(message, tone) { toasts.push({ message, tone }); } };
    installTerminalActions(app, actions);

    actions.appendTerminalOutput({ sessionId: 'ses_console', terminalId: 'terminal_1', data: 'more\n', sequence: 3 });
    assert.equal(output.textContent, 'line\nmore\n');
    assert.equal(output.scrollTop, 100);
    output.scrollTop = 800;
    actions.appendTerminalOutput({ sessionId: 'ses_console', terminalId: 'terminal_1', data: 'tail\n', sequence: 4 });
    assert.equal(output.scrollTop, 1000);
    actions.appendTerminalOutput({ sessionId: 'ses_console', terminalId: 'terminal_1', data: 'dup\n', sequence: 4 });
    assert.equal(output.textContent, 'line\nmore\ntail\n');
    assert.equal(isTerminalAtBottom({ scrollTop: 776, scrollHeight: 1000, clientHeight: 200 }), true);
    assert.equal(isTerminalAtBottom({ scrollTop: 700, scrollHeight: 1000, clientHeight: 200 }), false);

    state.terminal.inputDraft = 'echo ok';
    assert.equal(await actions.terminalInput('echo ok'), true);
    assert.equal(state.terminal.inputDraft, '');
    assert.equal(calls.at(-1).body.data, 'echo ok\n');
    assert.equal(await actions.terminalInput(''), true);
    const callCount = calls.length;
    assert.equal(await actions.terminalInput(''), true);
    assert.equal(calls.length, callCount);
    state.terminal.inputDraft = 'fail';
    assert.equal(await actions.terminalInput('fail'), false);
    assert.equal(state.terminal.inputDraft, 'fail');
    assert.equal(toasts.at(-1).tone, 'error');

    await actions.selectTerminal('terminal_1');
    assert.equal(state.terminal.output, 'restored\n');
    assert.equal(state.terminal.inputDraft, '');
    assert.equal(input.focused, 1);
    assert.equal(actions.focusTerminalInput(), true);

    state.terminal.inputDraft = 'keep me';
    await actions.clearTerminal('terminal_1');
    assert.equal(state.terminal.inputDraft, 'keep me');
  } finally {
    dom.restore();
    Object.assign(state.terminal, priorTerminal);
    Object.assign(state.right, priorRight);
    state.selectedId = priorSelected;
  }
});

test('terminal right-panel re-render keeps scrolled-up output and focused input', (t) => {
  const dom = createFakeDom();
  const priorTerminal = { ...state.terminal };
  const priorRight = { ...state.right };
  const priorSelected = state.selectedId;
  try {
    state.selectedId = 'ses_render';
    state.newSession = null;
    state.right.tab = 'terminal';
    state.right.terminals = [
      { id: 'terminal_1', title: 'Build', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 2 },
    ];
    Object.assign(state.terminal, {
      activeId: 'terminal_1', output: 'old lines\n', inputDraft: 'echo next', scrollToBottom: false,
      shells: testShellCatalog(), shellsLoaded: true, shell: 'bash', lastSequence: 2, renamingId: null, renameDraft: '',
    });
    const root = document.createElement('div');
    const app = { state, actions: panelActions() };
    renderRightPanel(root, app);
    const firstOutput = findAll(root, (node) => node.className === 'terminal-output')[0];
    const firstInput = findAll(root, (node) => node.dataset?.terminalFocus === 'input')[0];
    firstOutput.scrollTop = 120;
    firstOutput.scrollHeight = 1000;
    firstOutput.clientHeight = 200;
    firstInput.focus();
    document.activeElement = firstInput;
    renderRightPanel(root, app);
    const nextOutput = findAll(root, (node) => node.className === 'terminal-output')[0];
    const nextInput = findAll(root, (node) => node.dataset?.terminalFocus === 'input')[0];
    assert.notEqual(nextOutput, firstOutput);
    assert.equal(nextOutput.scrollTop, 120);
    assert.equal(nextInput.value, 'echo next');
    assert.equal(nextInput.focused, 1);
  } finally {
    dom.restore();
    Object.assign(state.terminal, priorTerminal);
    Object.assign(state.right, priorRight);
    state.selectedId = priorSelected;
  }
});

test('terminal panel state restores scroll position, follow-bottom, and focus fallback', (t) => {
  const dom = createFakeDom();
  const priorTerminal = { ...state.terminal };
  try {
    const makeTree = ({ focusDisabled = false, includeRename = false } = {}) => {
      const root = document.createElement('div');
      const output = document.createElement('pre');
      output.className = 'terminal-output';
      output.dataset.terminalFocus = 'output';
      output.scrollTop = 0;
      output.scrollHeight = 1200;
      output.clientHeight = 200;
      output.focused = 0;
      output.focus = () => { output.focused += 1; };
      const input = document.createElement('input');
      input.dataset.terminalFocus = 'input';
      input.disabled = focusDisabled;
      input.focused = 0;
      input.focus = () => { input.focused += 1; };
      root.appendChild(output);
      root.appendChild(input);
      if (includeRename) {
        const rename = document.createElement('input');
        rename.dataset.terminalFocus = 'rename-input';
        rename.focused = 0;
        rename.focus = () => { rename.focused += 1; };
        root.appendChild(rename);
      }
      return { root, output, input };
    };

    const previous = makeTree({ includeRename: true });
    previous.output.scrollTop = 120;
    previous.output.scrollHeight = 1000;
    previous.input.focused = 0;
    document.activeElement = previous.root.children[2];
    const captured = captureTerminalPanelState(previous.root);
    assert.equal(captured.focusKey, 'rename-input');
    assert.equal(captured.hasOutput, true);
    assert.equal(captured.scrollTop, 120);
    assert.equal(captured.following, false);

    const next = makeTree();
    state.terminal.scrollToBottom = false;
    restoreTerminalPanelState(next.root, state, captured);
    assert.equal(next.output.scrollTop, 120);
    assert.equal(next.input.focused, 1);

    const bottomNext = makeTree();
    state.terminal.scrollToBottom = true;
    restoreTerminalPanelState(bottomNext.root, state, captured);
    assert.equal(bottomNext.output.scrollTop, 1200);
    assert.equal(state.terminal.scrollToBottom, false);

    previous.output.scrollTop = 800;
    const following = captureTerminalPanelState(previous.root);
    assert.equal(following.following, true);
    const followNext = makeTree();
    state.terminal.scrollToBottom = false;
    restoreTerminalPanelState(followNext.root, state, following);
    assert.equal(followNext.output.scrollTop, 1200);

    document.activeElement = previous.root.children[2];
    const stoppedNext = makeTree({ focusDisabled: true });
    state.terminal.scrollToBottom = false;
    restoreTerminalPanelState(stoppedNext.root, state, captured);
    assert.equal(stoppedNext.input.focused, 0);
    assert.equal(stoppedNext.output.focused, 1);
  } finally {
    dom.restore();
    Object.assign(state.terminal, priorTerminal);
  }
});
