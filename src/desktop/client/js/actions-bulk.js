// SPDX-License-Identifier: Apache-2.0
import { findSession, upsertSession, removeSession, reconcileSelectedSession, clearSessionComposerState } from './state.js';
import { visibleSidebarSessions } from './sidebar-model.js';
import { finishDialogBusy, startDialogBusy } from './dialog-behavior.js';

export const MAX_BULK_SESSION_SELECTION = 100;

export function installBulkSessionActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, bulkSelectionActions(app, actions, state));
  Object.assign(actions, bulkMutationActions(app, actions, state, api));
}

function selectionSet(state) {
  if (!(state.sidebar.selectedSessionIds instanceof Set)) {
    state.sidebar.selectedSessionIds = new Set();
  }
  return state.sidebar.selectedSessionIds;
}

function selectedIds(state) {
  return Array.from(selectionSet(state)).filter((id) => findSession(id) !== null);
}

function bulkSelectionActions(app, actions, state) {
  return {
    toggleSessionSelectionMode() {
      state.sidebar.selectionMode = state.sidebar.selectionMode !== true;
      if (!state.sidebar.selectionMode) {
        state.sidebar.selectedSessionIds = new Set();
      }
      app.closeSessionMenu();
      app.renderSidebar();
    },
    exitSessionSelectionMode() {
      state.sidebar.selectionMode = false;
      state.sidebar.selectedSessionIds = new Set();
      app.closeSessionMenu();
      app.renderSidebar();
    },
    toggleSessionSelected(sessionId) {
      if (!findSession(sessionId)) return;
      const selected = selectionSet(state);
      if (selected.has(sessionId)) {
        selected.delete(sessionId);
      } else if (selected.size >= MAX_BULK_SESSION_SELECTION) {
        actions.toast(`Select up to ${MAX_BULK_SESSION_SELECTION} sessions at once.`, 'warning');
        return;
      } else {
        selected.add(sessionId);
      }
      app.renderSidebar();
    },
    selectAllVisibleSessions() {
      const visible = visibleSidebarSessions(
        state.sessions, state.projects, state.folders, state.sidebar.searchQuery ?? '',
      );
      const capped = visible.slice(0, MAX_BULK_SESSION_SELECTION);
      state.sidebar.selectedSessionIds = new Set(capped.map((session) => session.id));
      app.renderSidebar();
      if (visible.length > capped.length) {
        actions.toast(`Selected the first ${MAX_BULK_SESSION_SELECTION} visible sessions.`, 'warning');
      }
    },
  };
}

function bulkMutationActions(app, actions, state, api) {
  return {
    async bulkSetFolder(folderId) {
      const target = typeof folderId === 'string' && folderId ? folderId : null;
      const folder = target ? state.folders.find((item) => item.id === target) : null;
      const outcome = await runBulkMutation(app, actions, state, api, 'folder', { folderId: target });
      if (!outcome) return;
      const { successes, failures } = applyBulkResults(app, outcome.results);
      app.closeSessionMenu();
      app.renderAll();
      if (successes.size > 0) {
        actions.toast(target ? `Moved ${successes.size} to ${folder?.name ?? 'folder'}.` : `Removed ${successes.size} from folder.`);
      }
      reportBulkFailures(actions, failures);
    },
    async bulkSetDone() {
      const outcome = await runBulkMutation(app, actions, state, api, 'done', {});
      if (!outcome) return;
      const { successes, failures } = applyBulkResults(app, outcome.results);
      pruneSelection(state, successes);
      app.renderAll();
      if (successes.size > 0) {
        actions.toast(`${successes.size} marked done.`);
        actions.scheduleOverviewRefresh?.();
      }
      reportBulkFailures(actions, failures);
    },
    async bulkArchive() {
      const outcome = await runBulkMutation(app, actions, state, api, 'archive', {});
      if (!outcome) return;
      const { successes, failures } = applyBulkResults(app, outcome.results);
      pruneSelection(state, successes);
      for (const id of successes) clearSessionComposerState(id);
      reconcileHiddenSelection(app);
      app.renderAll();
      if (successes.size > 0) {
        actions.toast(`${successes.size} archived.`);
        actions.scheduleOverviewRefresh?.();
      }
      reportBulkFailures(actions, failures);
    },
    openBulkDeleteDialog() {
      const ids = selectedIds(state);
      if (ids.length === 0) {
        actions.toast('Select sessions first.', 'warning');
        return;
      }
      state.dialogs = { type: 'bulkDeleteSessions', sessionIds: ids, count: ids.length };
      app.renderDialogs();
    },
    async bulkDelete() {
      const dialog = state.dialogs?.type === 'bulkDeleteSessions' ? state.dialogs : null;
      const dialogIds = Array.isArray(state.dialogs?.sessionIds)
        ? state.dialogs.sessionIds.filter((id) => findSession(id) !== null) : selectedIds(state);
      if (dialogIds.length === 0) return;
      if (!startDialogBusy(app, dialog)) return;
      const outcome = await runBulkMutation(app, actions, state, api, 'delete', {}, dialogIds);
      if (!outcome) {
        finishDialogBusy(app, dialog);
        return;
      }
      const { successes, failures } = applyBulkResults(app, outcome.results);
      pruneSelection(state, successes);
      reconcileHiddenSelection(app);
      await actions.refreshTrash().catch(() => undefined);
      state.dialogs = null;
      app.renderAll();
      if (successes.size > 0) {
        actions.toast(`${successes.size} deleted.`);
        actions.scheduleOverviewRefresh?.();
      }
      reportBulkFailures(actions, failures);
    },
  };
}

async function runBulkMutation(app, actions, state, api, action, extra, overrideIds = null) {
  const ids = overrideIds ?? selectedIds(state);
  if (ids.length === 0) {
    actions.toast('Select sessions first.', 'warning');
    return null;
  }
  try {
    const response = await api.post('/api/sessions/bulk', { action, sessionIds: ids, ...extra });
    return { results: Array.isArray(response.results) ? response.results : [] };
  } catch (error) {
    actions.toast(error.message || error.code, 'error');
    return null;
  }
}

function applyBulkResults(app, results) {
  const successes = new Set();
  const failures = [];
  for (const result of results) {
    if (!result || typeof result.sessionId !== 'string') continue;
    if (result.ok !== true) {
      failures.push(result);
      continue;
    }
    if (result.deleted === true) {
      removeSession(result.sessionId);
    } else if (result.session) {
      upsertSession(result.session);
    }
    successes.add(result.sessionId);
  }
  return { successes, failures };
}

function pruneSelection(state, ids) {
  const selected = selectionSet(state);
  for (const id of ids) selected.delete(id);
}

function reconcileHiddenSelection(app) {
  reconcileSelectedSession();
  app.renderLayout?.();
}

function reportBulkFailures(actions, failures) {
  if (failures.length === 0) return;
  const first = failures[0]?.error?.message || failures[0]?.error?.code || 'session action failed';
  actions.toast(`${failures.length} ${failures.length === 1 ? 'session' : 'sessions'} failed: ${first}`, 'error');
}
