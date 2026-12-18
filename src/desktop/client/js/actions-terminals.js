// SPDX-License-Identifier: Apache-2.0
import {
  readTerminalActive, saveTerminalActive, saveTerminalShell,
} from './state.js';
import { isTerminalAtBottom } from './terminal-panel.js';

const MAX_TERMINAL_OUTPUT = 200_000;

export function installTerminalActions(app, actions) {
  installTerminalQueries(app, actions);
  installTerminalTabs(app, actions);
  installTerminalMetadata(app, actions);
  installTerminalOutput(app, actions);
}

function installTerminalQueries(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async loadTerminals() {
      if (!state.selectedId) return;
      if (!state.terminal.shellsLoaded) await actions.loadTerminalShells();
      try {
        const result = await api.get(terminalSessionPath(state, ''));
        state.right.terminals = result.terminals ?? [];
        const savedId = readTerminalActive(state.selectedId);
        const candidate = state.right.terminals.find((item) => item.id === savedId)
          ?? state.right.terminals.find((item) => item.id === state.terminal.activeId)
          ?? state.right.terminals[0] ?? null;
        if (candidate) {
          await actions.selectTerminal(candidate.id);
        } else {
          state.terminal.activeId = null;
          state.terminal.output = '';
          state.terminal.inputDraft = '';
          state.terminal.scrollToBottom = false;
          state.terminal.lastSequence = 0;
          app.renderRightPanel();
        }
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async loadTerminalShells() {
      if (!state.selectedId) return [];
      try {
        const result = await api.get(terminalSessionPath(state, '/shells'));
        state.terminal.shells = result.shells ?? [];
        state.terminal.shellsLoaded = true;
        const ids = new Set(state.terminal.shells.map((shell) => shell.id));
        if (state.terminal.shell !== 'auto' && !ids.has(state.terminal.shell)) {
          state.terminal.shell = 'auto';
          saveTerminalShell('auto');
        }
        if (state.right.tab === 'terminal') app.renderRightPanel();
        return state.terminal.shells;
      } catch (error) {
        state.terminal.shells = [];
        state.terminal.shellsLoaded = true;
        actions.toast(error.message || error.code, 'error');
        return [];
      }
    },
    setTerminalShell(shellId) {
      state.terminal.shell = typeof shellId === 'string' && shellId ? shellId : 'auto';
      saveTerminalShell(state.terminal.shell);
      if (state.right.tab === 'terminal') app.renderRightPanel();
    },
    focusTerminalInput() {
      return focusTerminalControl('input');
    },
  });
}

function installTerminalTabs(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async createTerminal(shellPreference) {
      if (!state.selectedId) return null;
      const shell = shellPreference ?? state.terminal.shell ?? 'auto';
      try {
        const result = await api.post(terminalSessionPath(state, ''), { shell });
        if (!result.terminal) return null;
        upsertTerminalItem(state, result.terminal);
        state.terminal.activeId = result.terminal.id;
        state.terminal.output = '';
        state.terminal.inputDraft = '';
        state.terminal.scrollToBottom = true;
        state.terminal.lastSequence = result.terminal.sequence ?? 0;
        state.terminal.renamingId = null;
        state.terminal.renameDraft = '';
        saveTerminalActive(state.selectedId, result.terminal.id);
        app.renderRightPanel();
        focusTerminalControl('input');
        return result.terminal;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async selectTerminal(terminalId, options = {}) {
      if (!state.selectedId) return;
      state.terminal.activeId = terminalId;
      state.terminal.inputDraft = '';
      state.terminal.scrollToBottom = true;
      state.terminal.renamingId = null;
      state.terminal.renameDraft = '';
      saveTerminalActive(state.selectedId, terminalId);
      try {
        const result = await api.get(terminalSessionPath(state, `/${encodeURIComponent(terminalId)}`));
        state.terminal.output = result.terminal?.buffer ?? '';
        state.terminal.lastSequence = result.terminal?.sequence ?? 0;
        upsertTerminalItem(state, stripTerminalBuffer(result.terminal));
      } catch {
        state.terminal.output = '';
        state.terminal.lastSequence = 0;
      }
      app.renderRightPanel();
      if (options.focus !== false) focusTerminalControl('input');
    },
    async stopTerminal(terminalId = state.terminal.activeId) {
      if (!state.selectedId || !terminalId) return;
      try {
        const result = await api.post(terminalSessionPath(state, `/${encodeURIComponent(terminalId)}/stop`), {});
        if (result.terminal) upsertTerminalItem(state, result.terminal);
        app.renderRightPanel();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}

function installTerminalCloseAction(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async closeTerminal(terminalId = state.terminal.activeId) {
      if (!state.selectedId || !terminalId) return false;
      const prior = state.right.terminals ?? [];
      const index = prior.findIndex((item) => item.id === terminalId);
      try {
        await api.delete(terminalSessionPath(state, `/${encodeURIComponent(terminalId)}`));
        const remaining = prior.filter((item) => item.id !== terminalId);
        state.right.terminals = remaining;
        if (state.terminal.activeId !== terminalId) {
          app.renderRightPanel();
          return true;
        }
        const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null;
        if (next) {
          await actions.selectTerminal(next.id);
        } else {
          state.terminal.activeId = null;
          state.terminal.output = '';
          state.terminal.inputDraft = '';
          state.terminal.scrollToBottom = false;
          state.terminal.lastSequence = 0;
          saveTerminalActive(state.selectedId, '');
          app.renderRightPanel();
        }
        return true;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return false;
      }
    },
  });
}

function installTerminalMetadata(app, actions) {
  installTerminalCloseAction(app, actions);
  const { state, api } = app;
  Object.assign(actions, {
    async clearTerminal(terminalId = state.terminal.activeId) {
      if (!state.selectedId || !terminalId) return false;
      try {
        const result = await api.post(terminalSessionPath(state, `/${encodeURIComponent(terminalId)}/clear`), {});
        if (result.terminal) {
          upsertTerminalItem(state, stripTerminalBuffer(result.terminal));
          if (terminalId === state.terminal.activeId) {
            state.terminal.output = '';
            state.terminal.lastSequence = result.terminal.sequence ?? state.terminal.lastSequence;
          }
        }
        app.renderRightPanel();
        return true;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return false;
      }
    },
    beginRenameTerminal(terminalId = state.terminal.activeId) {
      const terminal = (state.right.terminals ?? []).find((item) => item.id === terminalId);
      if (!terminal) return;
      state.terminal.renamingId = terminal.id;
      state.terminal.renameDraft = terminal.title ?? '';
      app.renderRightPanel();
      focusTerminalControl('rename-input', { select: true });
    },
    setTerminalRenameDraft(value) {
      state.terminal.renameDraft = typeof value === 'string' ? value : '';
    },
    cancelRenameTerminal() {
      state.terminal.renamingId = null;
      state.terminal.renameDraft = '';
      app.renderRightPanel();
    },
    async renameTerminal(terminalId, title) {
      if (!state.selectedId || !terminalId) return null;
      try {
        const result = await api.post(terminalSessionPath(state, `/${encodeURIComponent(terminalId)}/rename`), { title });
        if (result.terminal) upsertTerminalItem(state, result.terminal);
        state.terminal.renamingId = null;
        state.terminal.renameDraft = '';
        app.renderRightPanel();
        return result.terminal ?? null;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
  });
}

function installTerminalResizeAndCopy(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async resizeTerminal(cols, rows, terminalId = state.terminal.activeId) {
      if (!state.selectedId || !terminalId) return null;
      try {
        const result = await api.post(terminalSessionPath(state, `/${encodeURIComponent(terminalId)}/resize`), { cols, rows });
        if (result.terminal) upsertTerminalItem(state, result.terminal);
        if (state.right.tab === 'terminal') app.renderRightPanel();
        return result.terminal ?? null;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async copyTerminalOutput() {
      const text = state.terminal.output || '';
      if (!text) {
        actions.toast('Terminal output is empty.', 'warning');
        return false;
      }
      try {
        const copied = await writeClipboard(text);
        if (!copied) throw new Error('Clipboard is not available.');
        actions.toast('Copied terminal output.', 'success');
        return true;
      } catch (error) {
        actions.toast(error?.message || error?.code || 'Could not copy terminal output.', 'error');
        return false;
      }
    },
  });
}

function installTerminalOutput(app, actions) {
  installTerminalResizeAndCopy(app, actions);
  const { state, api } = app;
  Object.assign(actions, {
    async terminalInput(line) {
      if (!state.selectedId || !state.terminal.activeId) return false;
      if (typeof line !== 'string') return false;
      if (line.length === 0) return true;
      try {
        await api.post(terminalSessionPath(state, `/${encodeURIComponent(state.terminal.activeId)}/input`), {
          data: `${line}\n`,
        });
        state.terminal.inputDraft = '';
        return true;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return false;
      }
    },
    appendTerminalOutput(event) {
      if (event.sessionId !== state.selectedId || event.terminalId !== state.terminal.activeId) return;
      if (Number.isFinite(event.sequence)) {
        if (event.sequence <= state.terminal.lastSequence) return;
        state.terminal.lastSequence = event.sequence;
      }
      const data = typeof event.data === 'string' ? event.data : '';
      const output = typeof document !== 'undefined' ? document.querySelector?.('.terminal-output') ?? null : null;
      const follow = state.terminal.scrollToBottom === true || !output || isTerminalAtBottom(output);
      const previousTop = Number.isFinite(output?.scrollTop) ? output.scrollTop : 0;
      state.terminal.output = `${state.terminal.output}${data}`.slice(-MAX_TERMINAL_OUTPUT);
      if (!output) return;
      output.textContent = state.terminal.output;
      const bottom = Number.isFinite(output.scrollHeight) ? output.scrollHeight : 0;
      output.scrollTop = follow ? bottom : previousTop;
    },
  });
}

function terminalSessionPath(state, suffix) {
  return `/api/sessions/${encodeURIComponent(state.selectedId)}/terminals${suffix}`;
}

function stripTerminalBuffer(terminal) {
  if (!terminal) return null;
  const { buffer, ...descriptor } = terminal;
  return descriptor;
}

function upsertTerminalItem(state, terminal) {
  const descriptor = stripTerminalBuffer(terminal);
  if (!descriptor) return;
  const list = state.right.terminals ?? [];
  const index = list.findIndex((item) => item.id === descriptor.id);
  state.right.terminals = index >= 0
    ? list.map((item, position) => (position === index ? { ...item, ...descriptor } : item))
    : [...list, descriptor];
}

function focusTerminalControl(key, options = {}) {
  if (typeof document === 'undefined') return false;
  const selector = `[data-terminal-focus="${key}"]`;
  const target = document.querySelector?.(selector) ?? null;
  if (!target || target.disabled === true) return false;
  target.focus?.();
  if (options.select === true) target.select?.();
  return true;
}

async function writeClipboard(text) {
  if (globalThis.navigator?.clipboard?.writeText) {
    await globalThis.navigator.clipboard.writeText(text);
    return true;
  }
  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'readonly');
    document.body?.appendChild(area);
    area.select?.();
    const copied = document.execCommand('copy');
    area.remove?.();
    return copied === true;
  }
  return false;
}
