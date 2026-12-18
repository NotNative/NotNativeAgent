// SPDX-License-Identifier: Apache-2.0
import { newSessionData, ensureSessionData, findSession, upsertSession, removeSession, selectSessionState, persistView, resetFilePanelState, saveRightState, reconcileSelectedSession, clearSessionComposerState } from './state.js';
import { attachmentDescriptors, attachmentDisplay, pathFromArgs } from './action-helpers.js';
import { finishDialogBusy, startDialogBusy } from './dialog-behavior.js';

export function installSessionNavigationActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async selectSession(sessionId, options = {}) {
      if (!findSession(sessionId) && !options.silentMark) await actions.refreshSessions();
      if (!findSession(sessionId)) return;
      if (state.newSession && state.newSession.id !== sessionId) state.newSession = null;
      if (state.newSession && state.newSession.id === sessionId) {
        persistView('chat');
      } else {
        selectSessionState(sessionId);
      }
      state.sidebar.mobileOpen = false;
      state.right.files = null;
      resetFilePanelState(state.right, { bumpRequests: true });
      resetChangesPanelState(state.right);
      state.right.searchResults = null;
      state.right.terminals = null;
      state.right.projectActions = null;
      state.right.projectActionForm = null;
      state.right.projectActionLogs = null;
      state.right.projectActionError = null;
      state.right.browser = {
        sessionId: null, url: '', draft: '', error: null, loading: false, reloadToken: 0,
      };
      if (typeof actions.loadBrowserSession === 'function') {
        actions.loadBrowserSession(sessionId, { render: false });
      }
      state.terminal.activeId = null;
      state.terminal.output = '';
      state.terminal.inputDraft = '';
      state.terminal.scrollToBottom = false;
      state.terminal.lastSequence = 0;
      state.terminal.renamingId = null;
      state.terminal.renameDraft = '';
      if (options.silentMark !== true) {
        try {
          const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/active`);
          upsertSession(result.session);
        } catch {
          // Why: opening a chat still works if the activity stamp write fails; the transcript load reports real errors.
        }
        await actions.markSessionRead(sessionId);
      }
      void actions.reportPresence();
      const data = ensureSessionData(sessionId);
      data.scrollToBottom = true;
      await Promise.all([actions.loadSession(sessionId), actions.loadSkills(sessionId)]);
      if (state.selectedId !== sessionId && state.newSession?.id !== sessionId) return;
      app.renderAll();
      if (state.right.open) await actions.loadRightTab();
    },
    loadSession(sessionId, options = {}) {
      return loadSessionAction(app, actions, sessionId, options);
    },
    scheduleSessionReload(sessionId) {
      if (state.selectedId !== sessionId) return;
      const refreshTimers = app.actionTimers ?? (app.actionTimers = new Map());
      const prior = refreshTimers.get(sessionId);
      if (prior) clearTimeout(prior);
      const timer = setTimeout(() => {
        refreshTimers.delete(sessionId);
        void actions.loadSession(sessionId, { silent: true });
      }, 90);
      refreshTimers.set(sessionId, timer);
    },
  });
}

async function loadSessionAction(app, actions, sessionId, options = {}) {
  const { state, api } = app;
  const data = ensureSessionData(sessionId);
  if (data.loading) {
    data.reloadRequested = true;
    return;
  }
  data.loading = true;
  data.reloadRequested = false;
  data.error = null;
  if (!options.silent) app.renderTranscript();
  try {
    const result = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/messages`);
    const turns = result.turns ?? [];
    const session = upsertSession(result.session) ?? result.session;
    const pendingOptimistic = data.optimisticPrompt && !transcriptAdvanced(data.optimisticPrompt, turns)
      ? data.optimisticPrompt : null;
    data.turns = turns;
    data.outcome = result.outcome ?? null;
    data.waiting = result.waiting ?? [];
    data.queue = result.queue?.items ?? [];
    data.session = session;
    data.status = pendingOptimistic ? 'running' : (session?.status ?? data.status);
    data.loaded = true;
    data.live = null;
    data.optimisticPrompt = pendingOptimistic;
    data.steeringEcho = [];
    void actions.loadContext(true, true);
    if (state.selectedId === sessionId && !state.newSession && (state.view === 'context' || state.contextPopoverOpen)) {
      void actions.loadContextSources(Boolean(data.sourcesLoaded), true);
    }
  } catch (error) {
    data.error = error.message || error.code;
  } finally {
    data.loading = false;
    if (state.selectedId === sessionId) {
      app.renderAll();
    }
    if (data.reloadRequested) {
      data.reloadRequested = false;
      void actions.loadSession(sessionId, { silent: true });
    }
  }
}

function transcriptAdvanced(optimistic, turns) {
  const baselineTurns = Number.isSafeInteger(optimistic?.baselineTurns) ? optimistic.baselineTurns : 0;
  const baselineTurnId = typeof optimistic?.baselineTurnId === 'string' ? optimistic.baselineTurnId : null;
  const lastTurnId = turns.at(-1)?.id ?? null;
  return turns.length > baselineTurns || lastTurnId !== baselineTurnId;
}

function resetChangesPanelState(right) {
  right.changes = null;
  right.changesLoading = false;
  right.changesError = null;
  right.changesRequestId = (right.changesRequestId ?? 0) + 1;
  right.diff = null;
  right.turnReview = null;
  right.sourceControl = null;
  right.sourceControlLoading = false;
  right.sourceControlError = null;
}

export function installConversationActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async sendPrompt(sessionId, content) {
      const data = ensureSessionData(sessionId);
      const attachments = attachmentDescriptors(state, sessionId);
      try {
        const response = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/prompt`, { content, attachments });
        if (response.accepted === false) {
          actions.toast(response.duplicate ? 'That prompt was already accepted.' : 'Session is busy.', 'warning');
          app.renderComposer();
          return;
        }
        state.composer.drafts.set(sessionId, '');
        state.composer.attachments.set(sessionId, []);
        clearComposerLists(state, sessionId);
        data.optimisticPrompt = {
          content, attachments: attachmentDisplay(state, sessionId, attachments),
          baselineTurns: data.turns?.length ?? 0,
          baselineTurnId: data.turns?.at(-1)?.id ?? null,
        };
        data.live = null;
        data.steeringEcho = [];
        data.status = 'running';
        data.scrollToBottom = true;
        state.composer.drafts.delete(sessionId);
        app.renderWaitingDock();
        app.renderComposer();
        app.renderTranscript();
        app.renderTopbar();
        app.renderSidebar();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        app.renderComposer();
      }
    },
    async steer(sessionId, content) {
      try {
        await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/steer`, { content });
        state.composer.drafts.delete(sessionId);
        clearComposerLists(state, sessionId);
        const data = ensureSessionData(sessionId);
        data.steeringEcho.push({ content });
        app.renderComposer();
        app.renderTranscript();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        app.renderComposer();
      }
    },
    async queuePrompt(sessionId, content) {
      try {
        const attachments = attachmentDescriptors(state, sessionId);
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/queue`, { content, attachments });
        state.composer.drafts.delete(sessionId);
        state.composer.attachments.set(sessionId, []);
        clearComposerLists(state, sessionId);
        const data = ensureSessionData(sessionId);
        data.queue = result.queue?.items ?? data.queue;
        app.renderWaitingDock();
        app.renderComposer();
        actions.toast('Follow-up queued.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        app.renderComposer();
      }
    },
    async removeQueued(sessionId, itemId) {
      try {
        const result = await api.delete(`/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`);
        const data = ensureSessionData(sessionId);
        data.queue = result.queue?.items ?? [];
        app.renderComposer();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async clearQueued(sessionId) {
      try {
        const result = await api.delete(`/api/sessions/${encodeURIComponent(sessionId)}/queue`);
        const data = ensureSessionData(sessionId);
        data.queue = result.queue?.items ?? [];
        app.renderComposer();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async interrupt(sessionId) {
      try {
        await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}

function renderContextSourceViews(app, sessionId) {
  if (app.state.selectedId !== sessionId || app.state.newSession) return;
  if (app.state.view === 'context') app.renderCenterView();
  if (app.state.contextPopoverOpen) app.renderPopover();
}

function clearComposerLists(state, sessionId) {
  if (state.composer.references instanceof Map) state.composer.references.set(sessionId, []);
  if (state.composer.failedAttachments instanceof Map) state.composer.failedAttachments.set(sessionId, []);
}

export function installSessionConfigActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async setModel(sessionId, model) {
      try {
        const result = await api.put(`/api/sessions/${encodeURIComponent(sessionId)}/model`, { model });
        upsertSession(result.session);
        app.renderAll();
        actions.toast('Model selection saved.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async setPosture(sessionId, posture) {
      try {
        const result = await api.put(`/api/sessions/${encodeURIComponent(sessionId)}/posture`, { posture });
        upsertSession(result.session);
        app.renderAll();
        actions.toast(`Review posture: ${posture}.`);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async setDone(sessionId, done) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/${done ? 'done' : 'reopen'}`);
        upsertSession(result.session);
        app.renderAll();
        actions.scheduleOverviewRefresh?.();
        actions.toast(done ? 'Marked done.' : 'Marked not done.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async trackSession(sessionId) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/track`);
        upsertSession(result.session);
        app.renderAll();
        actions.scheduleOverviewRefresh?.();
        actions.toast('Tracking in Active.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async setPinned(sessionId, pinned) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/${pinned ? 'pin' : 'unpin'}`);
        upsertSession(result.session);
        app.closeSessionMenu();
        app.renderAll();
        actions.toast(pinned ? 'Session pinned.' : 'Session unpinned.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async archiveSession(sessionId) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, { archived: true });
        upsertSession(result.session);
        clearSessionComposerState(sessionId);
        reconcileSelectedSession();
        if (state.sidebar.selectedSessionIds instanceof Set) state.sidebar.selectedSessionIds.delete(sessionId);
        app.closeSessionMenu();
        app.renderAll();
        actions.scheduleOverviewRefresh?.();
        actions.toast('Session archived.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async unarchive(sessionId) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/unarchive`);
        upsertSession(result.session);
        app.renderAll();
        actions.scheduleOverviewRefresh?.();
        actions.toast('Session restored from archive.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async restoreTrash(sessionId) {
      try {
        const result = await api.post(`/api/trash/${encodeURIComponent(sessionId)}/restore`);
        upsertSession(result.session);
        await actions.refreshTrash().catch(() => undefined);
        app.renderAll();
        actions.scheduleOverviewRefresh?.();
        actions.toast('Session restored from Recently deleted.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}

export function installSessionRoleActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async setRole(sessionId, role) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/role`, { role });
        upsertSession(result.session);
        app.closeSessionMenu();
        app.renderAll();
        actions.toast(role === 'lead' ? 'Session is now a lead.' : 'Session role is now session.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}

export function installSessionLifecycleActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    openDeleteDialog(sessionId) {
      const session = findSession(sessionId);
      if (!session) return;
      app.closeSessionMenu();
      state.dialogs = { type: 'deleteSession', sessionId, title: session.title };
      app.renderDialogs();
    },
    async deleteSession(sessionId) {
      const dialog = state.dialogs?.type === 'deleteSession' ? state.dialogs : null;
      if (!startDialogBusy(app, dialog)) return;
      try {
        await api.delete(`/api/sessions/${encodeURIComponent(sessionId)}`);
        removeSession(sessionId);
        state.dialogs = null;
        state.newSession = state.newSession?.id === sessionId ? null : state.newSession;
        await actions.refreshTrash().catch(() => undefined);
        app.renderAll();
        actions.scheduleOverviewRefresh?.();
        actions.toast('Session moved to Recently deleted.');
      } catch (error) {
        finishDialogBusy(app, dialog);
        actions.toast(error.message || error.code, 'error');
      }
    },
    async compactSession(sessionId) {
      try {
        app.closeSessionMenu();
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/compact`);
        actions.toast(compactResultMessage(result));
        if (state.selectedId === sessionId) await actions.loadSession(sessionId);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async forkSession(sessionId) {
      try {
        app.closeSessionMenu();
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {});
        upsertSession(result.session);
        actions.scheduleOverviewRefresh?.();
        actions.toast('Forked into a new session.');
        await actions.selectSession(result.session.id);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async revertSession(sessionId) {
      try {
        app.closeSessionMenu();
        await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/revert`, {});
        actions.toast('Last turn reverted.');
        if (state.selectedId === sessionId) await actions.loadSession(sessionId);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async unrevertSession(sessionId) {
      try {
        app.closeSessionMenu();
        await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/unrevert`);
        actions.toast('Reverted turn restored.');
        if (state.selectedId === sessionId) await actions.loadSession(sessionId);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    openRenameDialog(sessionId) {
      const session = findSession(sessionId);
      if (!session) return;
      app.closeSessionMenu();
      state.dialogs = { type: 'rename', sessionId, title: session.title };
      app.renderDialogs();
    },
    renameSession(sessionId, title) {
      return renameSessionAction(app, actions, sessionId, title);
    },
  });
}

async function renameSessionAction(app, actions, sessionId, title) {
  const { state, api } = app;
  const text = typeof title === 'string' ? title.trim() : '';
  if (!text) {
    actions.toast('Title cannot be empty.', 'error');
    return;
  }
  if (text.length > 200) {
    actions.toast('Session title must be 200 characters or fewer.', 'error');
    return;
  }
  const dialog = state.dialogs?.type === 'rename' ? state.dialogs : null;
  if (!startDialogBusy(app, dialog)) return;
  try {
    const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/rename`, { title: text });
    upsertSession(result.session);
    if (dialog) state.dialogs = null;
    app.renderAll();
    actions.scheduleOverviewRefresh?.();
  } catch (error) {
    finishDialogBusy(app, dialog);
    actions.toast(error.message || error.code, 'error');
  }
}

function compactResultMessage(result) {
  const omitted = Number.isSafeInteger(result?.omitted) ? result.omitted : null;
  const retained = Number.isSafeInteger(result?.retained) ? result.retained : null;
  if (omitted === null || retained === null) return 'Conversation compacted.';
  const reduced = Number.isSafeInteger(result?.reduced) ? result.reduced : 0;
  if (omitted === 0 && reduced === 0) {
    return `Conversation compacted. Retained ${retained} settled ${retained === 1 ? 'record' : 'records'}.`;
  }
  let message = `Conversation compacted. Omitted ${omitted} settled ${omitted === 1 ? 'record' : 'records'} and retained ${retained}.`;
  if (reduced > 0) {
    message += ` Reduced ${reduced} retained ${reduced === 1 ? 'payload' : 'payloads'}.`;
  }
  return message;
}

function waitingBusyState(state) {
  if (!state.waitingDock) {
    state.waitingDock = { selectedId: null, busyId: null, busyAction: null };
  }
  return state.waitingDock;
}

function beginWaitingBusy(state, waitingId, action) {
  const dock = waitingBusyState(state);
  dock.busyId = waitingId;
  dock.busyAction = action;
}

function endWaitingBusy(state, waitingId) {
  const dock = state.waitingDock;
  if (!dock || dock.busyId !== waitingId) return;
  dock.busyId = null;
  dock.busyAction = null;
}

export function installWaitingActions(app, actions) {
  const { state, api } = app;
  async function submitWaiting(waitingId, action, path, body) {
    const sessionId = state.selectedId;
    if (!sessionId || waitingBusyState(state).busyId === waitingId) return;
    beginWaitingBusy(state, waitingId, action);
    app.renderWaitingDock?.();
    try {
      await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/waiting/${encodeURIComponent(waitingId)}/${path}`, body);
    } catch (error) {
      actions.toast(error.message || error.code, 'error');
    } finally {
      endWaitingBusy(state, waitingId);
      app.renderWaitingDock?.();
    }
  }
  Object.assign(actions, {
    decidePermission(waitingId, choice, toolRequestId) {
      return submitWaiting(waitingId, 'decision', 'decision', { choice, tool_request_id: toolRequestId });
    },
    answerQuestion(waitingId, answers) {
      return submitWaiting(waitingId, 'question', 'question', { answers });
    },
    declineQuestion(waitingId) {
      return submitWaiting(waitingId, 'decline', 'decline', { reason: 'dismissed' });
    },
  });
}

export function installTranscriptActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    toggleTurnKey(key) {
      if (state.expandedTurns.has(key)) state.expandedTurns.delete(key);
      else state.expandedTurns.add(key);
      app.renderTranscript();
    },
    toggleGroup(key, currentlyOpen) {
      if (currentlyOpen) {
        state.openGroups.delete(key);
        state.collapsedGroups.add(key);
      } else {
        state.collapsedGroups.delete(key);
        state.openGroups.add(key);
      }
      app.renderTranscript();
    },
    toggleCall(key, call, sessionId) {
      if (state.expandedCalls.has(key)) state.expandedCalls.delete(key);
      else {
        state.expandedCalls.add(key);
        const path = call.changedFiles?.[0]?.path || pathFromArgs(call.arguments);
        if (path && sessionId && ['fs_edit_text', 'fs_edit_lines', 'fs_write_text', 'fs_delete_file'].includes(call.tool)) {
          void actions.loadDiff(sessionId, path, `${sessionId}:${path}`);
        }
      }
      app.renderTranscript();
    },
    async loadDiff(sessionId, path, cacheKey) {
      state.diffCache.set(cacheKey, { loading: true, diff: '', source: null });
      try {
        const git = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/git/diff?path=${encodeURIComponent(path)}`);
        if (git.repository && git.diff) {
          state.diffCache.set(cacheKey, { loading: false, diff: git.diff, source: 'git' });
        } else {
          const recorded = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/recorded/diff?path=${encodeURIComponent(path)}`);
          state.diffCache.set(cacheKey, { loading: false, diff: recorded.diff || git.diff || '', source: recorded.diff ? 'recorded' : 'git' });
        }
      } catch (error) {
        state.diffCache.set(cacheKey, { loading: false, diff: '', source: null, error: error.message || error.code });
      }
      if (state.selectedId === sessionId) app.renderTranscript();
    },
    openChanges(path) {
      state.right.turnReview = null;
      if (typeof actions.toggleRightPanel === 'function') {
        actions.toggleRightPanel(true, { tab: 'changes', load: false });
      } else {
        state.right.open = true;
        state.right.tab = 'changes';
        saveRightState();
        app.renderLayout();
      }
      void actions.refreshChanges().then(() => {
        if (path) void actions.openDiff(path);
      });
    },
  });
}

export function installViewActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    setView(view) {
      persistView(view);
      app.renderTopbar();
      app.renderCenterView();
      const data = state.selectedId ? state.sessionData.get(state.selectedId) : null;
      if (!data) return;
      if (view === 'trajectory' && !data.trajectoryLoaded) void actions.loadTrajectory();
      if (view === 'context' && !data.contextLoaded) void actions.loadContext();
      if (view === 'context') void actions.loadContextSources(Boolean(data.sourcesLoaded));
    },
    async loadContext(force = false, silent = false) {
      const sessionId = state.selectedId;
      if (!sessionId) return;
      const data = ensureSessionData(sessionId);
      if (data.contextLoaded && !force) return;
      data.error = null;
      if (!silent && state.selectedId === sessionId && !state.newSession && state.view === 'context') {
        app.renderCenterView();
      }
      try {
        const context = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/context`);
        data.context = context;
        data.contextLoaded = true;
        data.error = null;
        if (context && Object.hasOwn(context, 'work')) data.work = context.work;
        if (state.selectedId === sessionId && !state.newSession) {
          if (state.view === 'context') {
            if (!silent) app.renderCenterView();
          } else if (state.view === 'chat') {
            app.renderWorkPanel?.();
          }
        }
        app.renderTopbar();
        if (state.contextPopoverOpen) app.renderPopover();
      } catch (error) {
        data.context = null;
        data.error = error.message || error.code;
        if (!silent) actions.toast(data.error, 'error');
        if (state.selectedId === sessionId && !state.newSession) {
          if (state.view === 'context' && !silent) app.renderCenterView();
          if (state.contextPopoverOpen) app.renderPopover();
        }
      }
    },
    async loadContextSources(force = false, silent = false) {
      const sessionId = state.selectedId;
      if (!sessionId) return;
      const data = ensureSessionData(sessionId);
      if ((data.sourcesLoaded && !force) || data.sourcesLoading) return;
      data.sourcesLoading = true;
      data.sourcesError = null;
      renderContextSourceViews(app, sessionId);
      try {
        const sources = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/context-sources`);
        if (state.sessionData.get(sessionId) !== data) return;
        data.sources = sources;
        data.sourcesLoaded = true;
        data.sourcesError = null;
      } catch (error) {
        if (state.sessionData.get(sessionId) !== data) return;
        data.sourcesError = error.message || error.code;
        if (!silent) actions.toast(data.sourcesError, 'error');
      } finally {
        data.sourcesLoading = false;
        renderContextSourceViews(app, sessionId);
      }
    },
  });
}
