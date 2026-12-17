// SPDX-License-Identifier: Apache-2.0
import { normalizeProjectColor, normalizeProjectIcon } from './project-appearance.js';

export function installProjectAppearanceActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    openEditProjectDialog(projectId) {
      const project = state.projects.find((item) => item.id === projectId);
      if (!project) return;
      app.closeSessionMenu();
      state.dialogs = {
        type: 'editProject',
        projectId,
        name: project.name,
        icon: normalizeProjectIcon(project.icon),
        color: normalizeProjectColor(project.color),
      };
      app.renderDialogs();
    },
    async saveProjectDialog(name, icon, color) {
      const dialog = state.dialogs;
      if (!dialog || dialog.type !== 'editProject') return;
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) {
        actions.toast('Enter a project name.', 'error');
        return;
      }
      try {
        const result = await api.patch(`/api/projects/${encodeURIComponent(dialog.projectId)}`, {
          name: trimmed,
          icon: normalizeProjectIcon(icon),
          color: normalizeProjectColor(color),
        });
        state.projects = state.projects.map((project) => (
          project.id === result.project.id ? result.project : project
        ));
        state.dialogs = null;
        app.renderAll();
        actions.toast('Project updated.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}
