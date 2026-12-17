// SPDX-License-Identifier: Apache-2.0
import {
  THEME_TOKEN_MAP, parseThemeDocument, themeExportDocument, themeFileName, validateThemeDraft,
} from './themes.js';

function themeUi(state) {
  const settingsUi = state.settingsUi;
  settingsUi.themes ??= {
    editingId: null, form: null, error: null, confirmDeleteId: null, busy: false,
  };
  return settingsUi.themes;
}

function emptyThemeForm() {
  return { name: '', description: '', base: 'system', values: {} };
}

export function installThemeActions(app, actions) {
  installThemeLoadActions(app, actions);
  installThemeEditActions(app, actions);
  installThemeCatalogActions(app, actions);
}

function installThemeLoadActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async refreshThemes() {
      const result = await api.get('/api/themes');
      state.themes = result.themes ?? [];
      if (state.dialogs?.type === 'settings' && state.settingsUi.tab === 'appearance') {
        app.applyPreferences?.();
        app.renderDialogs();
      }
    },
    async selectBuiltInTheme(theme) {
      await actions.updatePreferences({ theme, customThemeId: null });
    },
    async selectCustomTheme(themeId) {
      const exists = (state.themes ?? []).some((theme) => theme.id === themeId);
      if (!exists) {
        actions.toast('Theme was not found.', 'error');
        return;
      }
      await actions.updatePreferences({ customThemeId: themeId });
    },
    openThemeEditor(themeId = null) {
      const ui = themeUi(state);
      const theme = themeId ? (state.themes ?? []).find((item) => item.id === themeId) : null;
      ui.editingId = theme?.id ?? null;
      ui.form = theme
        ? {
          name: theme.name,
          description: theme.description ?? '',
          base: theme.base ?? 'system',
          values: { ...(theme.values ?? {}) },
        }
        : emptyThemeForm();
      ui.error = null;
      ui.confirmDeleteId = null;
      ui.busy = false;
      app.renderDialogs();
      globalThis.requestAnimationFrame?.(() => {
        app.refs?.dialogRoot?.querySelector?.('[data-theme-field="name"]')?.focus();
      });
    },
    closeThemeEditor() {
      const ui = themeUi(state);
      ui.editingId = null;
      ui.form = null;
      ui.error = null;
      ui.busy = false;
      app.renderDialogs();
    },
    setThemeFormField(field, value) {
      const ui = themeUi(state);
      if (!ui.form || !['name', 'description', 'base'].includes(field)) return;
      ui.form[field] = value;
    },
    setThemeFormColor(token, value) {
      const ui = themeUi(state);
      if (!ui.form || !Object.hasOwn(THEME_TOKEN_MAP, token)) return;
      ui.form.values ??= {};
      ui.form.values[token] = value;
    },
  });
}

function installThemeEditActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async saveTheme() {
      const ui = themeUi(state);
      if (!ui.form || ui.busy) return;
      let body;
      try {
        body = validateThemeDraft(ui.form);
      } catch (error) {
        ui.error = error.message;
        app.renderDialogs();
        return;
      }
      ui.busy = true;
      ui.error = null;
      app.renderDialogs();
      try {
        const editing = ui.editingId;
        const result = editing
          ? await api.patch(`/api/themes/${encodeURIComponent(editing)}`, body)
          : await api.post('/api/themes', body);
        state.themes = result.themes ?? state.themes;
        ui.editingId = null;
        ui.form = null;
        ui.busy = false;
        app.applyPreferences?.();
        app.renderDialogs();
        actions.toast(editing ? 'Theme updated.' : 'Theme created.');
      } catch (error) {
        ui.busy = false;
        ui.error = error.message || error.code;
        app.renderDialogs();
      }
    },
  });
}

function installThemeCatalogActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    confirmDeleteTheme(themeId) {
      const ui = themeUi(state);
      ui.confirmDeleteId = themeId;
      app.renderDialogs();
    },
    cancelDeleteTheme() {
      const ui = themeUi(state);
      ui.confirmDeleteId = null;
      app.renderDialogs();
    },
    async deleteTheme(themeId) {
      const ui = themeUi(state);
      try {
        const result = await api.delete(`/api/themes/${encodeURIComponent(themeId)}`);
        state.themes = result.themes ?? (state.themes ?? []).filter((item) => item.id !== themeId);
        if (ui.editingId === themeId) {
          ui.editingId = null;
          ui.form = null;
          ui.error = null;
        }
        ui.confirmDeleteId = null;
        if (state.preferences.customThemeId === themeId) {
          state.preferences = { ...state.preferences, customThemeId: null };
        }
        app.applyPreferences?.();
        app.renderDialogs();
        actions.toast('Theme deleted.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    exportTheme(themeId) {
      const theme = (state.themes ?? []).find((item) => item.id === themeId);
      if (!theme) {
        actions.toast('Theme was not found.', 'error');
        return null;
      }
      const doc = themeExportDocument(theme);
      const text = `${JSON.stringify(doc, null, 2)}\n`;
      try {
        const blob = new Blob([text], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = documentCreateElement('a');
        link.href = url;
        link.download = themeFileName(theme);
        link.click();
        URL.revokeObjectURL?.(url);
      } catch {
        actions.toast('Theme export could not start a download.', 'error');
        return doc;
      }
      actions.toast('Theme exported.');
      return doc;
    },
    async importThemeText(text) {
      const ui = themeUi(state);
      let doc;
      try {
        doc = parseThemeDocument(text);
      } catch (error) {
        ui.error = error.message;
        app.renderDialogs();
        actions.toast(error.message, 'error');
        return null;
      }
      try {
        const result = await api.post('/api/themes/import', doc);
        state.themes = result.themes ?? state.themes;
        ui.error = null;
        ui.confirmDeleteId = null;
        app.renderDialogs();
        actions.toast('Theme imported.');
        return result.theme ?? null;
      } catch (error) {
        ui.error = error.message || error.code;
        app.renderDialogs();
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async importThemeFile(file) {
      if (!file || typeof file.text !== 'function') {
        actions.toast('Choose a theme JSON file to import.', 'error');
        return null;
      }
      const text = await file.text();
      return actions.importThemeText(text);
    },
  });
}

function documentCreateElement(tag) {
  return globalThis.document.createElement(tag);
}
