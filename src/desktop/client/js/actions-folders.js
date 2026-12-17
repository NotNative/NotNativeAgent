// SPDX-License-Identifier: Apache-2.0
import { findSession, upsertSession } from './state.js';

export function installFolderActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    openCreateFolderDialog() {
      app.closeSessionMenu();
      state.dialogs = { type: 'folder', mode: 'create', name: '' };
      app.renderDialogs();
    },
    openRenameFolderDialog(folderId) {
      const folder = state.folders.find((item) => item.id === folderId);
      if (!folder) return;
      app.closeSessionMenu();
      state.dialogs = { type: 'folder', mode: 'rename', folderId, name: folder.name };
      app.renderDialogs();
    },
    openDeleteFolderDialog(folderId) {
      const folder = state.folders.find((item) => item.id === folderId);
      if (!folder) return;
      app.closeSessionMenu();
      const count = state.sessions.filter((session) => session.folderId === folderId).length;
      state.dialogs = { type: 'deleteFolder', folderId, name: folder.name, count };
      app.renderDialogs();
    },
    async saveFolderDialog(name) {
      const dialog = state.dialogs;
      if (!dialog || dialog.type !== 'folder') return;
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) {
        actions.toast('Enter a folder name.', 'error');
        return;
      }
      try {
        const result = dialog.mode === 'rename'
          ? await api.patch(`/api/folders/${encodeURIComponent(dialog.folderId)}`, { name: trimmed })
          : await api.post('/api/folders', { name: trimmed });
        state.folders = result.folders ?? state.folders;
        state.dialogs = null;
        app.renderAll();
        actions.toast(dialog.mode === 'rename' ? 'Folder renamed.' : 'Folder created.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async deleteFolder(folderId) {
      try {
        const result = await api.delete(`/api/folders/${encodeURIComponent(folderId)}`);
        state.folders = result.folders ?? state.folders.filter((folder) => folder.id !== folderId);
        state.sessions = state.sessions.map((session) => (
          session.folderId === folderId ? { ...session, folderId: null } : session
        ));
        if (state.selectedId) {
          const selected = findSession(state.selectedId);
          if (selected) upsertSession(selected);
        }
        state.dialogs = null;
        app.renderAll();
        actions.toast('Folder deleted. Sessions moved to their usual sections.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async moveFolder(folderId, direction) {
      const folders = Array.isArray(state.folders) ? state.folders : [];
      if (!folders.some((folder) => folder.id === folderId)) return;
      try {
        const result = await api.post(`/api/folders/${encodeURIComponent(folderId)}/move`, { direction });
        state.folders = result.folders ?? state.folders;
        app.closeSessionMenu();
        app.renderAll();
        if (result.moved === false) {
          actions.toast(direction === 'up' ? 'Folder is already first.' : 'Folder is already last.');
          return;
        }
        actions.toast(direction === 'up' ? 'Folder moved up.' : 'Folder moved down.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async setSessionFolder(sessionId, folderId) {
      if (!findSession(sessionId)) return;
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/folder`, { folderId });
        upsertSession(result.session);
        app.closeSessionMenu();
        app.renderAll();
        const folder = state.folders.find((item) => item.id === folderId);
        actions.toast(folderId ? `Moved to ${folder?.name ?? 'folder'}.` : 'Removed from folder.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}
