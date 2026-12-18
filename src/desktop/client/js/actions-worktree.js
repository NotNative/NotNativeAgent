// SPDX-License-Identifier: Apache-2.0
import { findSession, resetFilePanelState, upsertSession } from './state.js';
import { finishDialogBusy, startDialogBusy } from './dialog-behavior.js';

export function installWorktreeActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    openCreateWorktreeDialog(sessionId) {
      const session = findSession(sessionId);
      if (!session) return;
      app.closeSessionMenu();
      state.dialogs = { type: 'createWorktree', sessionId, title: session.title };
      app.renderDialogs();
    },
    openRemoveWorktreeDialog(sessionId) {
      const session = findSession(sessionId);
      if (!session?.worktree) return;
      app.closeSessionMenu();
      state.dialogs = {
        type: 'removeWorktree', sessionId, title: session.title, worktree: session.worktree,
        force: false, deleteBranch: false,
      };
      app.renderDialogs();
    },
    async createSessionWorktree(sessionId, branch) {
      const text = typeof branch === 'string' ? branch.trim() : '';
      try {
        const body = text ? { branch: text } : {};
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/worktree`, body);
        upsertSession(result.session);
        if (state.newSession?.id === sessionId) state.newSession.session = result.session;
        state.dialogs = null;
        clearWorkspaceCaches(state, sessionId);
        app.renderAll();
        if (state.selectedId === sessionId && !state.newSession && state.right.open) {
          await actions.loadRightTab();
        }
        actions.toast(`Worktree ready on ${result.session.worktree?.branch ?? 'new branch'}.`, 'success');
        return result.session;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        app.renderDialogs();
        return null;
      }
    },
    async removeSessionWorktree(sessionId, options = {}) {
      const dialog = state.dialogs?.type === 'removeWorktree' && state.dialogs.sessionId === sessionId
        ? state.dialogs : null;
      if (!startDialogBusy(app, dialog)) return null;
      try {
        const result = await api.delete(`/api/sessions/${encodeURIComponent(sessionId)}/worktree`, {
          force: options.force === true,
          deleteBranch: options.deleteBranch === true,
        });
        upsertSession(result.session);
        if (state.newSession?.id === sessionId) state.newSession.session = result.session;
        state.dialogs = null;
        clearWorkspaceCaches(state, sessionId);
        app.renderAll();
        if (state.selectedId === sessionId && !state.newSession && state.right.open) {
          await actions.loadRightTab();
        }
        const branchNote = result.removal?.branchDeleted
          ? ` Branch ${result.removal.branch} deleted.`
          : '';
        actions.toast(`Worktree removed.${branchNote}`, 'success');
        return result;
      } catch (error) {
        finishDialogBusy(app, dialog);
        actions.toast(error.message || error.code, 'error');
        if (!dialog) app.renderDialogs();
        return null;
      }
    },
  });
}

function clearWorkspaceCaches(state, sessionId) {
  if (state.selectedId !== sessionId) return;
  state.right.files = null;
  resetFilePanelState(state.right, { bumpRequests: true });
  state.right.changes = null;
  state.right.changesLoading = false;
  state.right.changesError = null;
  state.right.changesRequestId = (state.right.changesRequestId ?? 0) + 1;
  state.right.diff = null;
  state.right.sourceControl = null;
  state.right.sourceControlLoading = false;
  state.right.sourceControlError = null;
  state.right.searchResults = null;
  state.right.terminals = null;
  state.terminal.activeId = null;
  state.terminal.output = '';
  state.terminal.inputDraft = '';
  state.terminal.scrollToBottom = false;
  state.terminal.lastSequence = 0;
  state.terminal.renamingId = null;
  state.terminal.renameDraft = '';
}
