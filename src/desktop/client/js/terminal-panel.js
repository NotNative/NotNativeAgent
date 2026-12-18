// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import { isComposingKeyEvent } from './shortcuts.js';

const BOTTOM_THRESHOLD_PX = 24;
const MAX_ERROR_TEXT = 300;
const MAX_SIGNAL_TEXT = 40;

export function terminalStatusLabel(terminal) {
  if (!terminal) return 'no terminal';
  if (terminal.status === 'exited') return `exit ${terminal.exitCode ?? '?'}`;
  if (terminal.status === 'stopped') return 'stopped';
  if (terminal.status === 'failed') return 'failed';
  if (terminal.status === 'running') return 'running';
  return terminal.status || 'idle';
}

export function terminalExitSummary(terminal) {
  if (!terminal || terminal.status === 'running') return null;
  if (terminal.status === 'failed') {
    const message = boundedErrorText(terminal.error?.message);
    const text = message ? `Terminal failed: ${message}` : 'Terminal failed to start.';
    return { tone: 'error', role: 'alert', text };
  }
  if (terminal.status === 'stopped') return { tone: 'neutral', role: 'status', text: 'Terminal stopped.' };
  if (terminal.status !== 'exited') return null;
  const code = Number.isInteger(terminal.exitCode) ? terminal.exitCode : null;
  const signal = terminal.exitSignal === null || terminal.exitSignal === undefined
    ? null : String(terminal.exitSignal).slice(0, MAX_SIGNAL_TEXT);
  if (code !== null && signal !== null) {
    return { tone: code === 0 ? 'success' : 'error', role: 'status', text: `Process exited with code ${code} and signal ${signal}.` };
  }
  if (code !== null) {
    return { tone: code === 0 ? 'success' : 'error', role: 'status', text: `Process exited with code ${code}.` };
  }
  if (signal !== null) return { tone: 'error', role: 'status', text: `Process exited with signal ${signal}.` };
  return { tone: 'neutral', role: 'status', text: 'Process exited.' };
}

export function renderTerminal(app) {
  const { state } = app;
  const terminals = state.right.terminals ?? [];
  const activeId = state.terminal.activeId;
  const active = terminals.find((item) => item.id === activeId);
  const output = h('pre', {
    class: 'terminal-output',
    dataset: { terminalFocus: 'output' },
    attrs: {
      tabindex: '0', role: 'log', 'aria-live': 'polite', 'aria-label': 'Terminal output',
    },
  });
  output.textContent = state.terminal.output || '';
  const input = terminalInput(app, active);
  const toolbar = renderTerminalToolbar(app, active);
  const tabs = renderTerminalTabs(app, terminals, activeId);
  const renameRow = active && state.terminal.renamingId === active.id ? renderTerminalRename(app, active) : null;
  const body = active
    ? h('div', { class: 'terminal-body' }, output, renderTerminalExitNote(active),
      h('div', { class: 'terminal-input-row' },
        active.status === 'running' ? h('span', { class: 'terminal-prompt' }, '›') : null, input))
    : h('div', { class: 'panel-empty' }, 'Start a shell console in this workspace. Multiple tabs, shell selection, and bounded output run through child_process in the session directory.');
  return h('div', { class: 'terminal-panel' }, toolbar, tabs, renameRow, body);
}

function renderTerminalExitNote(terminal) {
  const summary = terminalExitSummary(terminal);
  if (!summary) return null;
  const glyph = summary.tone === 'error' ? 'alert' : summary.tone === 'success' ? 'check' : 'terminal';
  return h('div', {
    class: `terminal-exit-note ${summary.tone}`,
    dataset: { terminalExitStatus: terminal.status },
    attrs: { role: summary.role },
  }, icon(glyph, 13), h('span', { class: 'terminal-exit-text' }, summary.text));
}

function terminalInput(app, active) {
  const running = active?.status === 'running';
  const placeholder = !active ? 'Start a terminal first' : running ? 'Type a command and press Enter…' : 'Terminal is not running';
  return h('input', {
    class: 'input terminal-input', type: 'text', placeholder,
    value: app.state.terminal.inputDraft ?? '',
    dataset: { terminalFocus: 'input' },
    disabled: !running, attrs: { 'aria-label': 'Terminal input' },
    on: {
      input: (event) => {
        app.state.terminal.inputDraft = typeof event.target.value === 'string' ? event.target.value : '';
      },
      keydown: (event) => {
        if (event.key !== 'Enter' || isComposingKeyEvent(event)) return;
        event.preventDefault();
        const line = event.target.value;
        void app.actions.terminalInput(line).then((sent) => {
          if (sent === false) return;
          event.target.value = '';
        });
      },
    },
  });
}

function renderTerminalToolbar(app, active) {
  const { state } = app;
  const available = (state.terminal.shells ?? []).filter((shell) => shell.id === 'auto' || shell.available === true);
  const shellSelect = h('select', {
    class: 'input terminal-shell-select',
    dataset: { terminalFocus: 'shell' },
    attrs: { 'aria-label': 'Terminal shell for new tabs' },
    on: { change: (event) => app.actions.setTerminalShell(event.target.value) },
  }, (available.length > 0 ? available : [{ id: 'auto', name: 'Auto' }]).map((shell) => h('option', {
    value: shell.id,
    selected: shell.id === state.terminal.shell ? true : null,
  }, shell.name || shell.id)));
  const actions = active ? [
    h('button', {
      class: 'button ghost small', type: 'button', title: 'Rename terminal tab',
      dataset: { terminalFocus: 'rename' },
      on: { click: () => app.actions.beginRenameTerminal(active.id) },
    }, 'Rename'),
    h('button', {
      class: 'button ghost small', type: 'button', title: 'Clear terminal output',
      dataset: { terminalFocus: 'clear' },
      on: { click: () => void app.actions.clearTerminal(active.id) },
    }, 'Clear'),
    h('button', {
      class: 'button ghost small', type: 'button', title: 'Copy terminal output',
      dataset: { terminalFocus: 'copy' },
      on: { click: () => void app.actions.copyTerminalOutput() },
    }, 'Copy'),
    h('button', {
      class: 'button ghost small', type: 'button', disabled: active.status !== 'running',
      title: 'Stop terminal process',
      dataset: { terminalFocus: 'stop' },
      on: { click: () => void app.actions.stopTerminal(active.id) },
    }, icon('stop', 12), 'Stop'),
    h('button', {
      class: 'button ghost small', type: 'button', title: 'Close terminal tab and stop its process',
      dataset: { terminalFocus: 'close' },
      on: { click: () => void app.actions.closeTerminal(active.id) },
    }, icon('x', 12), 'Close'),
  ] : [];
  return h('div', { class: 'terminal-toolbar' },
    h('div', { class: 'terminal-toolbar-row' },
      shellSelect,
      h('button', {
        class: 'button secondary small', type: 'button',
        dataset: { terminalFocus: 'new' },
        on: { click: () => void app.actions.createTerminal() },
      }, icon('plus', 13), 'New terminal'),
      h('span', { class: `badge subtle terminal-status terminal-status-${active?.status ?? 'none'}` },
        terminalStatusLabel(active))),
    actions.length > 0 ? h('div', { class: 'terminal-toolbar-actions' }, actions) : null);
}

function renderTerminalTabs(app, terminals, activeId) {
  if (terminals.length === 0) return null;
  return h('div', { class: 'terminal-list', attrs: { role: 'tablist', 'aria-label': 'Terminal tabs' } },
    terminals.map((terminal) => h('button', {
      class: `terminal-pill ${terminal.id === activeId ? 'active' : ''}`, type: 'button',
      dataset: { terminalFocus: `tab:${terminal.id}` },
      attrs: {
        role: 'tab',
        'aria-selected': terminal.id === activeId ? 'true' : 'false',
        title: `${terminal.title || 'Terminal'} · ${terminal.shell || 'auto'} · ${terminalStatusLabel(terminal)}`,
      },
      on: { click: () => void app.actions.selectTerminal(terminal.id) },
    }, h('span', { class: 'terminal-tab-title' }, terminal.title || 'Terminal'),
    h('span', { class: `terminal-tab-state ${terminal.status}` }, terminalStatusLabel(terminal)))));
}

function renderTerminalRename(app, active) {
  const input = h('input', {
    class: 'input terminal-rename-input', type: 'text', value: app.state.terminal.renameDraft ?? active.title ?? '',
    placeholder: 'Terminal title', dataset: { terminalFocus: 'rename-input' },
    attrs: { 'aria-label': 'Terminal title', maxlength: 80 },
    on: {
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.renameTerminal(active.id, event.target.value);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          app.actions.cancelRenameTerminal();
        }
      },
      input: (event) => app.actions.setTerminalRenameDraft(event.target.value),
    },
  });
  return h('div', { class: 'terminal-rename-row' },
    input,
    h('button', {
      class: 'button secondary small', type: 'button',
      dataset: { terminalFocus: 'rename-save' },
      on: { click: () => void app.actions.renameTerminal(active.id, input.value) },
    }, 'Save'),
    h('button', {
      class: 'button ghost small', type: 'button',
      dataset: { terminalFocus: 'rename-cancel' },
      on: { click: () => app.actions.cancelRenameTerminal() },
    }, 'Cancel'));
}

export function isTerminalAtBottom(element) {
  if (!element) return true;
  const scrollTop = Number.isFinite(element.scrollTop) ? element.scrollTop : 0;
  const scrollHeight = Number.isFinite(element.scrollHeight) ? element.scrollHeight : 0;
  const clientHeight = Number.isFinite(element.clientHeight) ? element.clientHeight : 0;
  return scrollHeight - (scrollTop + clientHeight) <= BOTTOM_THRESHOLD_PX;
}

export function captureTerminalPanelState(root) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const focusKey = typeof active?.dataset?.terminalFocus === 'string' ? active.dataset.terminalFocus : null;
  const output = findTerminalNode(root, isTerminalOutput);
  if (!output) return { focusKey, hasOutput: false, scrollTop: 0, following: true };
  const scrollTop = Number.isFinite(output.scrollTop) ? output.scrollTop : 0;
  return { focusKey, hasOutput: true, scrollTop, following: isTerminalAtBottom(output) };
}

export function restoreTerminalPanelState(root, state, captured) {
  const output = findTerminalNode(root, isTerminalOutput);
  const scrollRequested = state?.terminal?.scrollToBottom === true;
  if (output) {
    const follow = scrollRequested || !captured?.hasOutput || captured.following !== false;
    const bottom = Number.isFinite(output.scrollHeight) ? output.scrollHeight : 0;
    output.scrollTop = follow ? bottom : (captured.scrollTop ?? 0);
  }
  if (state?.terminal) state.terminal.scrollToBottom = false;
  if (typeof captured?.focusKey !== 'string' || captured.focusKey.length === 0) return;
  const target = focusTerminalNode(root, captured.focusKey);
  target?.focus?.();
}

function focusTerminalNode(root, focusKey) {
  const candidates = [focusKey, 'input', 'output'];
  for (const key of candidates) {
    const target = findTerminalNode(root, (node) => node?.dataset?.terminalFocus === key);
    if (target && target.disabled !== true && typeof target.focus === 'function') return target;
  }
  return null;
}

function findTerminalNode(root, predicate) {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (predicate(node)) return node;
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return null;
}

function isTerminalOutput(node) {
  const className = typeof node?.className === 'string' ? node.className : '';
  return className.split(/\s+/u).includes('terminal-output');
}

function boundedErrorText(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  return trimmed.length > MAX_ERROR_TEXT ? `${trimmed.slice(0, MAX_ERROR_TEXT)}…` : trimmed;
}
