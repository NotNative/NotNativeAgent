// SPDX-License-Identifier: Apache-2.0
import { resetFilePanelState, saveRightState } from './state.js';
import { isPanelOverlayViewport, isRightPanelTab } from './header-controls.js';

export function installPanelActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    toggleRightPanel(open, options = {}) {
      const next = open === undefined ? !state.right.open : open;
      const changed = state.right.open !== next;
      const width = typeof window !== 'undefined' ? window.innerWidth : undefined;
      const overlay = isPanelOverlayViewport(width);
      if (next && overlay && state.sidebar.mobileOpen) state.sidebar.mobileOpen = false;
      if (next && isRightPanelTab(options.tab)) state.right.tab = options.tab;
      state.right.open = next;
      saveRightState();
      if (next && options.render !== false) app.renderRightPanel?.();
      app.renderLayout();
      app.renderTopbar?.();
      if (next && overlay) {
        const panel = app.refs?.rightPanel;
        const target = panel?.querySelector?.('.panel-tab.active') ?? panel?.querySelector?.('.panel-close');
        target?.focus?.({ preventScroll: true });
      }
      if (state.right.open) {
        if (options.load !== false) void actions.loadRightTab();
      } else if (options.restoreFocus === true) app.refs.panelToggleButton?.focus?.();
      if (changed && state.contextPopoverOpen) app.renderPopover?.();
    },
    async selectRightTab(tab) {
      state.right.tab = tab;
      saveRightState();
      app.renderRightPanel();
      await actions.loadRightTab();
      if (state.right.tab === 'terminal') actions.focusTerminalInput?.();
    },
    async loadRightTab() {
      if (!state.selectedId || state.newSession) return;
      if (state.right.tab === 'files' && !state.right.files) await actions.browseFiles('');
      else if (state.right.tab === 'changes') {
        if (!state.right.changes) await actions.refreshChanges();
        if (!state.right.sourceControl && !state.right.sourceControlLoading) await actions.loadSourceControlStatus();
      }
      else if (state.right.tab === 'actions') {
        await actions.loadProjectActions();
        if (!state.right.devServers) await actions.loadDevServers();
      }
      else if (state.right.tab === 'terminal' && !state.right.terminals) await actions.loadTerminals();
      else if (state.right.tab === 'browser' && typeof actions.loadBrowserSession === 'function') {
        actions.loadBrowserSession(state.selectedId);
      }
    },
  });
}

export function installFileActions(app, actions) {
  installFileBrowseActions(app, actions);
  installFileEditorActions(app, actions);
}

function installFileBrowseActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async browseFiles(path) {
      if (!state.selectedId) return;
      if (hasUnsavedFile(state)) return requestFileDiscard(app, { kind: 'browse', path });
      const sessionId = state.selectedId;
      const requestId = nextFileRequest(state);
      try {
        const result = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/files?path=${encodeURIComponent(path)}`);
        if (!isCurrentFileRequest(state, sessionId, requestId)) return;
        resetFilePanelState(state.right);
        state.right.files = result;
        state.right.searchResults = null;
        app.renderRightPanel();
      } catch (error) {
        if (!isCurrentFileRequest(state, sessionId, requestId)) return;
        resetFilePanelState(state.right);
        state.right.fileError = error.message || error.code;
        app.renderRightPanel();
      }
    },
    async refreshFiles() {
      if (state.right.openFile) {
        if (state.right.editDirty && !state.right.fileSaving) {
          actions.toast?.('Unsaved changes kept. Save before refreshing.', 'info');
          return;
        }
        await actions.openFile(state.right.openFile.path);
        return;
      }
      await actions.browseFiles(state.right.files?.path ?? '');
    },
    async openFile(path) {
      if (!state.selectedId) return;
      if (hasUnsavedFile(state)) return requestFileDiscard(app, { kind: 'open', path });
      const sessionId = state.selectedId;
      const requestId = nextFileRequest(state);
      try {
        const file = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`);
        if (!isCurrentFileRequest(state, sessionId, requestId)) return;
        resetFilePanelState(state.right);
        state.right.openFile = file;
        state.right.editContent = file.content ?? '';
        state.right.searchResults = null;
        app.renderRightPanel();
      } catch (error) {
        if (!isCurrentFileRequest(state, sessionId, requestId)) return;
        resetFilePanelState(state.right);
        state.right.searchResults = null;
        state.right.fileError = error.message || error.code;
        actions.toast(error.message || error.code, 'error');
        app.renderRightPanel();
      }
    },
    closeFile() {
      if (hasUnsavedFile(state)) return requestFileDiscard(app, { kind: 'close' });
      resetFilePanelState(state.right, { bumpRequests: true });
      app.renderRightPanel();
    },
    async openSearchResult(result) {
      if (!result || typeof result.path !== 'string') return;
      if (result.kind === 'content' || result.type !== 'dir') {
        await actions.openFile(result.path);
        return;
      }
      await actions.browseFiles(result.path);
    },
    async searchFiles(query) {
      if (!state.selectedId) return;
      const sessionId = state.selectedId;
      const requestId = (state.right.fileSearchRequestId ?? 0) + 1;
      state.right.fileSearchRequestId = requestId;
      if (!query.trim()) {
        state.right.searchResults = null;
        app.renderRightPanel();
        return;
      }
      state.right.searchResults = { loading: true, query: query.trim() };
      app.renderRightPanel();
      try {
        const result = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/files?search=${encodeURIComponent(query.trim())}`);
        if (state.selectedId !== sessionId || state.right.fileSearchRequestId !== requestId) return;
        state.right.searchResults = result;
        app.renderRightPanel();
      } catch (error) {
        if (state.selectedId !== sessionId || state.right.fileSearchRequestId !== requestId) return;
        state.right.searchResults = { query: query.trim(), results: [], error: error.message || error.code };
        app.renderRightPanel();
      }
    },
  });
}

function installFileEditorActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async saveFile(path, content) {
      if (!state.selectedId || state.right.fileSaving) return false;
      const sessionId = state.selectedId;
      state.right.fileSaving = true;
      state.right.fileSaveError = null;
      state.right.fileSaved = false;
      app.renderRightPanel();
      try {
        const result = await api.put(`/api/sessions/${encodeURIComponent(sessionId)}/file`, { path, content });
        if (state.selectedId !== sessionId || state.right.openFile?.path !== path) return false;
        state.right.fileSaving = false;
        state.right.fileSaveError = null;
        state.right.fileSaved = true;
        state.right.editContent = content;
        state.right.editDirty = false;
        state.right.openFile = {
          ...state.right.openFile,
          content,
          size: result?.size ?? state.right.openFile.size,
        };
        app.renderRightPanel();
        if (state.right.tab === 'changes') await actions.refreshChanges();
        return true;
      } catch (error) {
        if (state.selectedId !== sessionId || state.right.openFile?.path !== path) return false;
        state.right.fileSaving = false;
        state.right.fileSaveError = error.message || error.code;
        state.right.fileSaved = false;
        app.renderRightPanel();
        actions.toast(error.message || error.code, 'error');
        return false;
      }
    },
    confirmFileDiscard() {
      const dialog = fileDiscardDialog(state);
      if (!dialog || dialog.busy === true) return undefined;
      const next = dialog.next ?? { kind: 'close' };
      state.dialogs = null;
      resetFilePanelState(state.right, { bumpRequests: true });
      app.renderDialogs();
      return runFileNavigation(app, actions, next);
    },
    async saveAndContinueFile() {
      const dialog = fileDiscardDialog(state);
      const file = state.right.openFile;
      if (!dialog || dialog.busy === true || !file || dialog.path !== file.path) return;
      dialog.busy = true;
      app.renderDialogs();
      const content = state.right.editContent ?? file.content ?? '';
      const saved = await actions.saveFile(file.path, content);
      if (state.dialogs !== dialog) return;
      dialog.busy = false;
      if (saved === true) {
        state.dialogs = null;
        app.renderDialogs();
        await runFileNavigation(app, actions, dialog.next ?? { kind: 'close' });
        return;
      }
      app.renderDialogs();
    },
    promptNewFile() {
      state.dialogs = { type: 'newFile', directory: state.right.files?.path ?? '' };
      app.renderDialogs();
    },
    async createNewFile(name) {
      if (!state.selectedId || !name) return;
      const directory = state.dialogs?.directory ?? '';
      const path = directory ? `${directory}/${name}` : name;
      try {
        await api.put(`/api/sessions/${encodeURIComponent(state.selectedId)}/file`, { path, content: '' });
        state.dialogs = null;
        app.renderDialogs();
        await actions.openFile(path);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}

function nextFileRequest(state) {
  const requestId = (state.right.fileRequestId ?? 0) + 1;
  state.right.fileRequestId = requestId;
  return requestId;
}

function isCurrentFileRequest(state, sessionId, requestId) {
  return state.selectedId === sessionId && state.right.fileRequestId === requestId;
}

function hasUnsavedFile(state) {
  return Boolean(state.right.openFile) && state.right.editDirty === true && state.right.fileSaving !== true;
}

function fileDiscardDialog(state) {
  return state.dialogs?.type === 'fileDiscard' ? state.dialogs : null;
}

function requestFileDiscard(app, next) {
  if (!app.state.right.openFile) return undefined;
  app.state.dialogs = {
    type: 'fileDiscard',
    path: app.state.right.openFile.path,
    next,
    busy: false,
  };
  app.renderDialogs();
  return undefined;
}

function runFileNavigation(app, actions, next) {
  if (next?.kind === 'open' && typeof next.path === 'string') return actions.openFile(next.path);
  if (next?.kind === 'browse' && typeof next.path === 'string') return actions.browseFiles(next.path);
  resetFilePanelState(app.state.right, { bumpRequests: true });
  app.renderRightPanel();
  return undefined;
}

export function installDiffActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async refreshChanges() {
      if (!state.selectedId) return;
      const sessionId = state.selectedId;
      const requestId = (state.right.changesRequestId ?? 0) + 1;
      state.right.changesRequestId = requestId;
      state.right.changesLoading = true;
      state.right.changesError = null;
      app.renderRightPanel();
      try {
        const result = await api.get(gitSessionPath(sessionId, '/changes'));
        if (state.selectedId !== sessionId || state.right.changesRequestId !== requestId) return;
        state.right.changes = result;
        state.right.changesLoading = false;
        state.right.changesError = null;
        state.right.gitError = null;
        if (state.right.diff && !changesContainDiff(result, state.right.diff)) {
          state.right.diff = null;
        }
        app.renderRightPanel();
      } catch (error) {
        if (state.selectedId !== sessionId || state.right.changesRequestId !== requestId) return;
        const message = error?.message || error?.code || 'Changes request failed.';
        state.right.changesLoading = false;
        state.right.changesError = message;
        actions.toast(message, 'error');
        app.renderRightPanel();
      }
    },
    async loadSourceControlStatus() {
      if (!state.selectedId) return;
      const sessionId = state.selectedId;
      state.right.sourceControlLoading = true;
      state.right.sourceControlError = null;
      app.renderRightPanel();
      try {
        const result = await api.get(gitSessionPath(sessionId, '/source-control'));
        if (state.selectedId !== sessionId) return;
        state.right.sourceControl = result;
      } catch (error) {
        if (state.selectedId !== sessionId) return;
        state.right.sourceControlError = error?.message || error?.code || 'Source control status failed.';
      } finally {
        if (state.selectedId === sessionId) {
          state.right.sourceControlLoading = false;
          app.renderRightPanel();
        }
      }
    },
    async openDiff(path) {
      if (!state.selectedId) return;
      state.right.turnReview = null;
      state.right.diff = { path, loading: true, diff: '', source: 'git' };
      app.renderRightPanel();
      try {
        const result = await api.get(gitSessionPath(state.selectedId, `/git/diff?path=${encodeURIComponent(path)}`));
        if (result.repository && (result.diff || result.untracked)) {
          state.right.diff = { path, loading: false, diff: result.diff, source: 'git', untracked: result.untracked === true };
        } else {
          const recorded = await api.get(gitSessionPath(state.selectedId, `/recorded/diff?path=${encodeURIComponent(path)}`));
          state.right.diff = { path, loading: false, diff: recorded.diff ?? '', source: 'recorded' };
        }
      } catch (error) {
        state.right.diff = { path, loading: false, diff: '', error: error.message || error.code };
      }
      app.renderRightPanel();
    },
    closeDiff() {
      state.right.diff = null;
      state.right.turnReview = null;
      app.renderRightPanel();
    },
    async openRecordedDiff(path) {
      if (!state.selectedId) return;
      state.right.turnReview = null;
      state.right.diff = { path, loading: true, diff: '', source: 'recorded' };
      app.renderRightPanel();
      try {
        const recorded = await api.get(gitSessionPath(state.selectedId, `/recorded/diff?path=${encodeURIComponent(path)}`));
        state.right.diff = { path, loading: false, diff: recorded.diff ?? '', source: 'recorded' };
      } catch (error) {
        state.right.diff = { path, loading: false, diff: '', source: 'recorded', error: error.message || error.code };
      }
      app.renderRightPanel();
    },
  });
}

export function installGitWriteActions(app, actions) {
  const { state } = app;
  Object.assign(actions, {
    async stagePaths(paths) {
      if (!Array.isArray(paths) || paths.length === 0) return false;
      return runGitMutation(app, actions, '/git/stage', { paths }, null);
    },
    async unstagePaths(paths) {
      if (!Array.isArray(paths) || paths.length === 0) return false;
      return runGitMutation(app, actions, '/git/unstage', { paths }, null);
    },
    async stageFile(path) {
      return actions.stagePaths([path]);
    },
    async unstageFile(path) {
      return actions.unstagePaths([path]);
    },
    async stageAll() {
      const files = state.right.changes?.files ?? [];
      const paths = files.filter((file) => file.unstaged).map((file) => file.path);
      if (paths.length === 0) return false;
      return actions.stagePaths(paths);
    },
    async unstageAll() {
      const files = state.right.changes?.files ?? [];
      const paths = files.filter((file) => file.staged).map((file) => file.path);
      if (paths.length === 0) return false;
      return actions.unstagePaths(paths);
    },
    async commitChanges(message = state.right.commitMessage) {
      if (!state.selectedId || state.right.gitBusy) return false;
      const text = typeof message === 'string' ? message : '';
      if (!text.trim()) {
        state.right.gitError = 'Enter a commit message before committing.';
        app.renderRightPanel();
        return false;
      }
      return runGitMutation(app, actions, '/git/commit', { message: text }, (result) => {
        state.right.commitMessage = '';
        const hash = result.commit?.hash ?? '';
        actions.toast(hash ? `Committed ${hash.slice(0, 7)}.` : 'Changes committed.', 'success');
      });
    },
    setCommitMessage(value) {
      state.right.commitMessage = typeof value === 'string' ? value : '';
    },
  });
}

function gitSessionPath(sessionId, suffix) {
  return `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`;
}

function changesContainDiff(changes, diff) {
  if (!diff?.path) return false;
  const list = diff.source === 'recorded' ? (changes?.recorded ?? []) : (changes?.files ?? []);
  return list.some((file) => file.path === diff.path);
}

function failGit(app, actions, error) {
  const { state } = app;
  const message = error?.message || error?.code || 'Git request failed.';
  state.right.gitBusy = false;
  state.right.gitError = message;
  actions.toast(message, 'error');
  app.renderRightPanel();
  return false;
}

async function syncGitChanges(app, actions, changes) {
  const { state } = app;
  state.right.changes = changes;
  state.right.changesError = null;
  const diff = state.right.diff;
  if (diff?.path) {
    if (state.right.turnReview && typeof actions.reloadTurnReviewDiff === 'function') {
      await actions.reloadTurnReviewDiff();
    } else if (!changesContainDiff(changes, diff)) {
      state.right.diff = null;
    } else if (diff.source === 'recorded' && typeof actions.openRecordedDiff === 'function') {
      await actions.openRecordedDiff(diff.path);
    } else {
      await actions.openDiff(diff.path);
    }
  }
  app.renderRightPanel();
}

async function runGitMutation(app, actions, suffix, body, onSuccess) {
  const { state, api } = app;
  if (!state.selectedId || state.right.gitBusy) return false;
  state.right.gitBusy = true;
  state.right.gitError = null;
  app.renderRightPanel();
  try {
    const result = await api.post(gitSessionPath(state.selectedId, suffix), body);
    state.right.gitBusy = false;
    if (onSuccess) onSuccess(result);
    await syncGitChanges(app, actions, result.changes);
    return true;
  } catch (error) {
    return failGit(app, actions, error);
  }
}
