// SPDX-License-Identifier: Apache-2.0
import { findSession, upsertSession } from './state.js';
import { folderSubtreeIds } from './folders-model.js';
import { finishDialogBusy, startDialogBusy } from './dialog-behavior.js';

export function installFolderActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, folderDialogActions(app, actions, state, api));
  Object.assign(actions, folderPlacementActions(app, actions, state, api));
  Object.assign(actions, folderSessionActions(app, actions, state, api));
  Object.assign(actions, folderMutationActions(app, actions, state, api));
}

function folderSessionActions(app, actions, state, api) {
  return {
    async moveFolderToTop(folderId) {
      const folder = state.folders.find((item) => item.id === folderId);
      if (!folder) return;
      await actions.saveFolderParent(folderId, null);
    },
    async saveFolderParent(folderId, parentId) {
      try {
        const result = await api.post(`/api/folders/${encodeURIComponent(folderId)}/parent`, { parentId });
        state.folders = result.folders ?? state.folders;
        app.closeSessionMenu();
        app.renderAll();
        if (result.moved === false) {
          actions.toast('Folder is already there.');
        } else {
          actions.toast(parentId ? 'Folder moved.' : 'Folder moved to top level.');
        }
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
  };
}

function folderPlacementActions(app, actions, state, api) {
  return {
    async placeFolder(folderId, placement) {
      const folders = Array.isArray(state.folders) ? state.folders : [];
      if (!folders.some((folder) => folder.id === folderId)) return;
      if (!placement || placement.changed === false) return;
      try {
        const parentId = placement.parentId ?? null;
        const beforeId = placement.beforeId ?? null;
        const result = await api.post(`/api/folders/${encodeURIComponent(folderId)}/place`, { parentId, beforeId });
        state.folders = result.folders ?? state.folders;
        app.renderAll();
        if (result.moved === false) {
          actions.toast('Folder is already there.');
          return;
        }
        actions.toast('Folder moved.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  };
}

function folderDialogActions(app, actions, state) {
  return {
    openCreateFolderDialog(parentId = null, projectId = null) {
      app.closeSessionMenu();
      const parent = typeof parentId === 'string' && parentId ? parentId : null;
      const parentFolder = parent ? (state.folders ?? []).find((folder) => folder.id === parent) : null;
      const scope = parentFolder?.projectId ?? (typeof projectId === 'string' && projectId ? projectId : null);
      state.dialogs = { type: 'folder', mode: 'create', name: '', parentId: parent, projectId: scope };
      app.renderDialogs();
    },
    openRenameFolderDialog(folderId) {
      const folder = state.folders.find((item) => item.id === folderId);
      if (!folder) return;
      app.closeSessionMenu();
      state.dialogs = { type: 'folder', mode: 'rename', folderId, name: folder.name };
      app.renderDialogs();
    },
    openMoveFolderDialog(folderId) {
      const folder = state.folders.find((item) => item.id === folderId);
      if (!folder) return;
      app.closeSessionMenu();
      state.dialogs = {
        type: 'moveFolder', folderId, name: folder.name, parentId: folder.parentId ?? null,
      };
      app.renderDialogs();
    },
    openDeleteFolderDialog(folderId) {
      const folder = state.folders.find((item) => item.id === folderId);
      if (!folder) return;
      app.closeSessionMenu();
      const subtree = folderSubtreeIds(state.folders, folderId);
      const count = state.sessions.filter((session) => subtree.has(session.folderId)).length;
      state.dialogs = {
        type: 'deleteFolder', folderId, name: folder.name, count, childCount: subtree.size - 1,
      };
      app.renderDialogs();
    },
    async saveFolderDialog(name, parentId) {
      const dialog = state.dialogs;
      if (!dialog || dialog.type !== 'folder') return;
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) {
        actions.toast('Enter a folder name.', 'error');
        return;
      }
      try {
        let result;
        if (dialog.mode === 'rename') {
          result = await app.api.patch(`/api/folders/${encodeURIComponent(dialog.folderId)}`, { name: trimmed });
        } else {
          const parent = parentId === undefined ? dialog.parentId ?? null : parentId || null;
          const body = parent ? { name: trimmed, parentId: parent } : { name: trimmed };
          if (typeof dialog.projectId === 'string' && dialog.projectId) {
            body.projectId = dialog.projectId;
          }
          result = await app.api.post('/api/folders', body);
        }
        state.folders = result.folders ?? state.folders;
        state.dialogs = null;
        app.renderAll();
        actions.toast(dialog.mode === 'rename' ? 'Folder renamed.' : 'Folder created.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  };
}

function folderMutationActions(app, actions, state, api) {
  return {
    async saveMoveFolderDialog(parentId) {
      const dialog = state.dialogs;
      if (!dialog || dialog.type !== 'moveFolder') return;
      const parent = typeof parentId === 'string' && parentId ? parentId : null;
      try {
        const result = await api.post(`/api/folders/${encodeURIComponent(dialog.folderId)}/parent`, { parentId: parent });
        state.folders = result.folders ?? state.folders;
        state.dialogs = null;
        app.renderAll();
        if (result.moved === false) {
          actions.toast('Folder is already there.');
        } else {
          actions.toast(parent ? 'Folder moved.' : 'Folder moved to top level.');
        }
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async deleteFolder(folderId) {
      const dialog = state.dialogs?.type === 'deleteFolder' ? state.dialogs : null;
      if (!startDialogBusy(app, dialog)) return;
      try {
        const result = await api.delete(`/api/folders/${encodeURIComponent(folderId)}`);
        const removedIds = Array.isArray(result.removedIds) ? result.removedIds : [folderId];
        const cleared = new Set(removedIds);
        state.folders = result.folders ?? state.folders.filter((folder) => !cleared.has(folder.id));
        state.sessions = state.sessions.map((session) => (
          cleared.has(session.folderId) ? { ...session, folderId: null } : session
        ));
        if (state.selectedId) {
          const selected = findSession(state.selectedId);
          if (selected) upsertSession(selected);
        }
        state.dialogs = null;
        app.renderAll();
        actions.toast('Folder deleted. Sessions moved to their usual sections.');
      } catch (error) {
        finishDialogBusy(app, dialog);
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
  };
}
