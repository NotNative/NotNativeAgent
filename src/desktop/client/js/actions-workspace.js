// SPDX-License-Identifier: Apache-2.0
import { saveRightState } from './state.js';

export function installPanelActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    toggleRightPanel(open, options = {}) {
      const next = open === undefined ? !state.right.open : open;
      const changed = state.right.open !== next;
      state.right.open = next;
      saveRightState();
      app.renderLayout();
      app.renderTopbar?.();
      if (state.right.open) void actions.loadRightTab();
      else if (options.restoreFocus === true) app.refs.panelToggleButton?.focus?.();
      if (changed && state.contextPopoverOpen) app.renderPopover?.();
    },
    async selectRightTab(tab) {
      state.right.tab = tab;
      saveRightState();
      app.renderRightPanel();
      await actions.loadRightTab();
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
  const { state, api } = app;
  Object.assign(actions, {
    async browseFiles(path) {
      if (!state.selectedId) return;
      try {
        const result = await api.get(`/api/sessions/${encodeURIComponent(state.selectedId)}/files?path=${encodeURIComponent(path)}`);
        state.right.files = result;
        state.right.openFile = null;
        state.right.searchResults = null;
        state.right.fileError = null;
        app.renderRightPanel();
      } catch (error) {
        state.right.fileError = error.message || error.code;
        app.renderRightPanel();
      }
    },
    async refreshFiles() {
      if (state.right.openFile) await actions.openFile(state.right.openFile.path);
      else await actions.browseFiles(state.right.files?.path ?? '');
    },
    async openFile(path) {
      if (!state.selectedId) return;
      try {
        const file = await api.get(`/api/sessions/${encodeURIComponent(state.selectedId)}/file?path=${encodeURIComponent(path)}`);
        state.right.openFile = file;
        state.right.editContent = file.content ?? '';
        state.right.editDirty = false;
        state.right.searchResults = null;
        state.right.fileError = null;
        app.renderRightPanel();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    closeFile() {
      state.right.openFile = null;
      state.right.editDirty = false;
      app.renderRightPanel();
    },
    async saveFile(path, content) {
      if (!state.selectedId) return;
      try {
        await api.put(`/api/sessions/${encodeURIComponent(state.selectedId)}/file`, { path, content });
        state.right.editContent = content;
        state.right.editDirty = false;
        await actions.openFile(path);
        actions.toast('File saved.');
        if (state.right.tab === 'changes') await actions.refreshChanges();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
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
    async searchFiles(query) {
      if (!state.selectedId) return;
      if (!query.trim()) {
        state.right.searchResults = null;
        app.renderRightPanel();
        return;
      }
      state.right.searchResults = { loading: true, query: query.trim() };
      app.renderRightPanel();
      try {
        const result = await api.get(`/api/sessions/${encodeURIComponent(state.selectedId)}/files?search=${encodeURIComponent(query.trim())}`);
        state.right.searchResults = result;
        app.renderRightPanel();
      } catch (error) {
        state.right.searchResults = { query: query.trim(), results: [], error: error.message || error.code };
        app.renderRightPanel();
      }
    },
  });
}

export function installDiffActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async refreshChanges() {
      if (!state.selectedId) return;
      try {
        const result = await api.get(gitSessionPath(state.selectedId, '/changes'));
        state.right.changes = result;
        state.right.gitError = null;
        if (state.right.diff && !(result.files ?? []).some((file) => file.path === state.right.diff.path)) {
          state.right.diff = null;
        }
        app.renderRightPanel();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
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
        state.right.diff = { path, loading: false, diff: '', error: error.message || error.code };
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
  const diffPath = state.right.diff?.path ?? null;
  if (diffPath) {
    const stillChanged = (changes?.files ?? []).some((file) => file.path === diffPath);
    if (stillChanged && state.right.turnReview && typeof actions.reloadTurnReviewDiff === 'function') {
      await actions.reloadTurnReviewDiff();
    } else if (stillChanged) {
      await actions.openDiff(diffPath);
    } else {
      state.right.diff = null;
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
