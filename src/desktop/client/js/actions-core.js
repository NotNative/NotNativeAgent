// SPDX-License-Identifier: Apache-2.0
import {
  newSessionData, findSession, upsertSession, removeSession, selectSessionState, persistView,
  reconcileSelectedSession, saveRightState,
} from './state.js';
import { saveArchiveExpanded, saveCollapsedProjects, saveCollapsedSections } from './sidebar-collapse.js';
import { attachmentDescriptors, attachmentDisplay } from './action-helpers.js';
import { expandSnippets } from './snippets.js';
import { createToastController } from './toast-behavior.js';
import { isPanelOverlayViewport } from './header-controls.js';
import { focusSidebarDrawer, isSidebarDrawerViewport } from './responsive-layout.js';

export function installBootActions(app, actions) {
  const { state, api } = app;
  const toastController = createToastController({
    state,
    onChange: () => app.renderToasts?.(),
  });
  app.toastController = toastController;
  Object.assign(actions, {
    toast(message, tone = 'neutral') {
      return toastController.push(message, tone);
    },
    dismissToast(id) {
      return toastController.dismiss(id);
    },
    pauseToast(id) {
      toastController.pause(id);
    },
    resumeToast(id) {
      toastController.resume(id);
    },
    dismissAttachmentNotice() {
      state.composer.attachmentNotice = null;
      app.renderWaitingDock();
    },
    async loadInitial() {
      const [info, prefs, projects, sessions, folders, snippets, themes, providers, settings, trash] = await Promise.all([
        api.get('/api/info'), api.get('/api/preferences'), api.get('/api/projects'), api.get('/api/sessions'),
        api.get('/api/folders'), api.get('/api/snippets'), api.get('/api/themes'), api.get('/api/providers'),
        api.get('/api/settings'), api.get('/api/trash'),
      ]);
      state.info = info;
      state.preferences = prefs.preferences;
      state.projects = projects.projects;
      state.folders = folders.folders ?? [];
      state.snippets = snippets.snippets ?? [];
      state.themes = themes.themes ?? [];
      state.sessions = sessions.sessions;
      state.providers = providers;
      state.configSettings = settings.settings;
      state.trash = trash.trash;
      app.applyPreferences();
      if (state.selectedId && !findSession(state.selectedId)) {
        selectSessionState(null);
      }
      app.renderAll();
      if (state.selectedId) await actions.selectSession(state.selectedId, { silentMark: true });
    },
    async refreshSessions() {
      const result = await api.get('/api/sessions');
      state.sessions = result.sessions;
      if (reconcileSelectedSession()) app.renderAll();
      else app.renderSidebar();
      return result;
    },
    async refreshProjects() {
      const result = await api.get('/api/projects');
      state.projects = result.projects;
      app.renderSidebar();
      return result;
    },
    async refreshPreferences() {
      const result = await api.get('/api/preferences');
      state.preferences = result.preferences;
      app.applyPreferences?.();
      return result;
    },
    async refreshFolders() {
      const result = await api.get('/api/folders');
      state.folders = result.folders ?? [];
      app.renderSidebar();
    },
    async refreshTrash() {
      const result = await api.get('/api/trash');
      state.trash = result.trash;
    },
    async refreshProviders() {
      const [providers, settings] = await Promise.all([api.get('/api/providers'), api.get('/api/settings')]);
      state.providers = providers;
      state.configSettings = settings.settings;
      app.renderSidebar();
      app.renderTopbar();
    },
  });
}

function clearDraftComposerState(state, draftId) {
  state.composer.drafts.delete(draftId);
  state.composer.attachments.delete(draftId);
  if (state.composer.references instanceof Map) state.composer.references.delete(draftId);
  if (state.composer.failedAttachments instanceof Map) state.composer.failedAttachments.delete(draftId);
}

function draftUpdateBlocked(draft) {
  return draft.updating === true || draft.sending === true || draft.discarding === true;
}

function draftHasDiscardableContent(state, draft) {
  if ((state.composer.drafts.get(draft.id) ?? '').trim()) return true;
  if ((state.composer.attachments.get(draft.id)?.length ?? 0) > 0) return true;
  if ((state.composer.references?.get?.(draft.id)?.length ?? 0) > 0) return true;
  if ((state.composer.failedAttachments?.get?.(draft.id)?.length ?? 0) > 0) return true;
  return (draft.goal ?? '').trim().length > 0;
}

export function installNewSessionActions(app, actions) {
  const { state, api } = app;
  async function applyDraftUpdate(draft, request) {
    if (!draft || draftUpdateBlocked(draft)) return false;
    draft.updating = true;
    app.renderAll();
    try {
      const result = await request();
      upsertSession(result.session);
      draft.session = result.session;
      return true;
    } catch (error) {
      actions.toast(error.message || error.code, 'error');
      return false;
    } finally {
      draft.updating = false;
      app.renderAll();
    }
  }
  Object.assign(actions, {
    async openNewSession(target) {
      try {
        state.dialogs = null;
        const current = findSession(state.selectedId);
        let destination = { kind: 'chats' };
        if (target === 'chats') destination = { kind: 'chats' };
        else if (target && typeof target === 'object' && target.kind) destination = target;
        else if (typeof target === 'string' && target) destination = { kind: 'project', projectId: target };
        else if (current?.destination?.kind === 'project') destination = current.destination;
        const result = await api.post('/api/sessions', { destination });
        const activated = await api.post(`/api/sessions/${encodeURIComponent(result.session.id)}/active`);
        const session = activated.session ?? result.session;
        upsertSession(session);
        selectSessionState(session.id);
        state.newSession = {
          id: session.id, session, goal: '', goalOpen: false,
          sending: false, updating: false, discarding: false, focusPrompt: true,
        };
        state.sidebar.mobileOpen = false;
        state.composer.attachments.set(session.id, []);
        state.composer.drafts.set(session.id, '');
        if (state.composer.references instanceof Map) state.composer.references.set(session.id, []);
        if (state.composer.failedAttachments instanceof Map) state.composer.failedAttachments.set(session.id, []);
        await actions.loadSkills(session.id);
        app.renderAll();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async setDraftDestination(value) {
      const draft = state.newSession;
      if (!draft) return;
      const destination = value ? { kind: 'project', projectId: value } : { kind: 'chats' };
      await actions.patchDraft({ destination });
    },
    async setDraftModel(model) {
      const draft = state.newSession;
      if (!draft) return;
      await applyDraftUpdate(draft, () => api.put(`/api/sessions/${encodeURIComponent(draft.id)}/model`, { model }));
    },
    async setDraftPosture(posture) {
      const draft = state.newSession;
      if (!draft) return;
      await applyDraftUpdate(draft, () => api.put(`/api/sessions/${encodeURIComponent(draft.id)}/posture`, { posture }));
    },
    async setDraftRole(role) {
      const draft = state.newSession;
      if (!draft) return;
      await applyDraftUpdate(draft, () => api.post(`/api/sessions/${encodeURIComponent(draft.id)}/role`, { role }));
    },
    async patchDraft(changes) {
      const draft = state.newSession;
      if (!draft) return;
      await applyDraftUpdate(draft, () => api.patch(`/api/sessions/${encodeURIComponent(draft.id)}`, changes));
    },
  });
  installDraftDiscardActions(app, actions);
}

export function installDraftDiscardActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    requestDiscardDraft() {
      const draft = state.newSession;
      if (!draft || draft.discarding === true || draft.sending === true || draft.updating === true) return undefined;
      if (!draftHasDiscardableContent(state, draft)) return actions.discardDraft();
      state.dialogs = { type: 'discardDraft', draftId: draft.id, busy: false };
      app.renderDialogs();
      return undefined;
    },
    async confirmDiscardDraft() {
      const dialog = state.dialogs?.type === 'discardDraft' ? state.dialogs : null;
      if (!dialog || dialog.busy === true) return;
      dialog.busy = true;
      app.renderDialogs();
      const discarded = await actions.discardDraft();
      if (discarded === true) {
        if (state.dialogs === dialog) state.dialogs = null;
      } else if (state.dialogs === dialog) {
        dialog.busy = false;
      }
      app.renderAll();
    },
    async discardDraft() {
      const draft = state.newSession;
      if (!draft || draft.discarding === true || draft.sending === true || draft.updating === true) return false;
      draft.discarding = true;
      app.renderAll();
      try {
        await api.delete(`/api/sessions/${encodeURIComponent(draft.id)}`);
        removeSession(draft.id);
        clearDraftComposerState(state, draft.id);
        state.newSession = null;
        selectSessionState(null);
        await actions.refreshTrash();
        app.renderAll();
        return true;
      } catch (error) {
        draft.discarding = false;
        actions.toast(error.message || error.code, 'error');
        app.renderAll();
        return false;
      }
    },
  });
}

export function installNewSessionSendAction(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async sendNewSession() {
      const draft = state.newSession;
      if (!draft || draft.sending) return;
      const content = expandSnippets((state.composer.drafts.get(draft.id) ?? '').trim(), state.snippets);
      if (!content) {
        actions.toast('Write a prompt before sending.', 'error');
        return;
      }
      draft.sending = true;
      app.renderCenterView();
      try {
        const resolved = typeof actions.preparePromptContent === 'function'
          ? await actions.preparePromptContent(draft.id, content)
          : content;
        if (draft.goal?.trim()) {
          await api.put(`/api/sessions/${encodeURIComponent(draft.id)}/work/goal`, { objective: draft.goal.trim() });
        }
        await api.post(`/api/sessions/${encodeURIComponent(draft.id)}/prompt`, {
          content: resolved,
          attachments: attachmentDescriptors(state, draft.id),
        });
        const session = draft.session ?? findSession(draft.id);
        const data = newSessionData(session);
        data.loaded = true;
        data.status = 'running';
        data.optimisticPrompt = {
          content: resolved, attachments: attachmentDisplay(state, draft.id),
          baselineTurns: 0, baselineTurnId: null,
        };
        state.sessionData.set(draft.id, data);
        state.composer.drafts.delete(draft.id);
        state.composer.attachments.delete(draft.id);
        if (state.composer.references instanceof Map) state.composer.references.delete(draft.id);
        if (state.composer.failedAttachments instanceof Map) state.composer.failedAttachments.delete(draft.id);
        state.newSession = null;
        selectSessionState(draft.id);
        persistView('chat');
        app.renderAll();
      } catch (error) {
        draft.sending = false;
        actions.toast(error.message || error.code, 'error');
        app.renderAll();
      }
    },
  });
}

export function installProjectDialogActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    openAddProjectDialog() {
      state.sidebar.mobileOpen = false;
      state.dialogs = { type: 'addProject' };
      app.renderDialogs();
    },
    async addProject(directory, name) {
      if (!directory) {
        actions.toast('Enter a project folder path.', 'error');
        return;
      }
      try {
        const result = await api.post('/api/projects', { directory, name: name || undefined });
        if (!state.projects.some((item) => item.id === result.project.id)) state.projects.push(result.project);
        state.dialogs = null;
        app.renderAll();
        actions.toast(`Trusted project ${result.project.name}.`);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async removeProject(projectId) {
      try {
        await api.delete(`/api/projects/${encodeURIComponent(projectId)}`);
        state.projects = state.projects.filter((item) => item.id !== projectId);
        app.renderAll();
        actions.toast('Project removed. Its folder was not changed.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    toggleProjectCollapsed(projectId) {
      const set = state.sidebar.collapsedProjects;
      if (set.has(projectId)) set.delete(projectId);
      else set.add(projectId);
      saveCollapsedProjects(set);
      app.renderSidebar();
    },
    toggleArchiveSection() {
      state.sidebar.showArchive = !state.sidebar.showArchive;
      saveArchiveExpanded(state.sidebar.showArchive);
      app.renderSidebar();
    },
  });
}

export function installActionUtilities(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    rerenderDialogs() {
      app.renderDialogs();
    },
    closeDialog() {
      if (state.dialogs?.locked || state.dialogs?.busy === true) return;
      if (state.dialogs?.type === 'settings' && state.settingsUi?.shortcuts) {
        state.settingsUi.shortcuts.recordingId = null;
      }
      state.dialogs = null;
      app.renderDialogs();
    },
    toggleSidebar(open, options = {}) {
      const width = typeof window !== 'undefined' ? window.innerWidth : undefined;
      const drawer = isSidebarDrawerViewport(width);
      const next = open === undefined ? !state.sidebar.mobileOpen : open === true;
      const wasOpen = state.sidebar.mobileOpen === true;
      state.sidebar.mobileOpen = next;
      if (drawer && next && state.right.open && isPanelOverlayViewport(width)) {
        state.right.open = false;
        saveRightState();
        app.renderTopbar?.();
        if (state.contextPopoverOpen) app.renderPopover?.();
      }
      app.renderLayout();
      if (drawer && next && !wasOpen) focusSidebarDrawer(app.refs?.sidebar);
      if (drawer && !next && wasOpen && options.restoreFocus === true) app.refs?.topbarMenuButton?.focus?.();
    },
    toggleSection(key) {
      const collapsed = state.sidebar.collapsedSections;
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      saveCollapsedSections(collapsed);
      app.renderSidebar();
    },
    openSessionMenu(sessionId, anchor, options) {
      app.openSessionMenu(sessionId, anchor, options);
    },
    closeSessionMenu() {
      app.closeSessionMenu();
    },
    closeContextPopover(options) {
      app.closeContextPopover(options);
    },
  });
}
