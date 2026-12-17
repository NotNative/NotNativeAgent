// SPDX-License-Identifier: Apache-2.0

export function installSettingsNavigationActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    openSettings(tab = 'providers') {
      state.settingsUi.tab = tab;
      state.settingsUi.editing = null;
      state.dialogs = { type: 'settings', tab };
      app.renderDialogs();
      void Promise.all([actions.refreshProviders(), actions.refreshSnippets(), actions.refreshThemes()])
        .then(() => app.renderDialogs())
        .catch((error) => actions.toast(error.message || error.code, 'error'));
    },
    async updatePreferences(changes) {
      try {
        const result = await api.patch('/api/preferences', changes);
        state.preferences = result.preferences;
        app.applyPreferences();
        app.renderAll();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async cycleTheme() {
      const order = ['system', 'light', 'dark'];
      const next = order[(order.indexOf(state.preferences.theme) + 1) % order.length];
      await actions.updatePreferences({ theme: next, customThemeId: null });
      actions.toast(`Theme: ${next}.`);
    },
    editProvider(profile) {
      state.settingsUi.editing = profile.providerId;
      state.settingsUi.tab = 'providers';
      app.renderDialogs();
    },
    cancelEditProvider() {
      state.settingsUi.editing = null;
      app.renderDialogs();
    },
  });
}

export function installProviderActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async discoverProvider(id) {
      state.settingsUi.models[id] = { loading: true };
      app.renderDialogs();
      try {
        const result = await api.post(`/api/providers/${encodeURIComponent(id)}/discover`);
        state.settingsUi.models[id] = { models: result.models ?? [] };
      } catch (error) {
        state.settingsUi.models[id] = { error: error.message || error.code };
      }
      app.renderDialogs();
    },
    async testProvider(id) {
      const prior = state.settingsUi.models[id] ?? {};
      state.settingsUi.models[id] = { ...prior, loading: true };
      app.renderDialogs();
      try {
        const result = await api.post(`/api/providers/${encodeURIComponent(id)}/test`);
        state.settingsUi.models[id] = { ...prior, status: result.status };
        actions.toast(result.status === 'ready' ? 'Provider is ready.' : 'Provider model is unavailable.', result.status === 'ready' ? 'success' : 'warning');
      } catch (error) {
        state.settingsUi.models[id] = { ...prior, error: error.message || error.code };
        actions.toast(error.message || error.code, 'error');
      }
      app.renderDialogs();
    },
    async setPrimaryProvider(providerId, model) {
      try {
        await api.put('/api/providers/primary', { providerId, model });
        await actions.refreshProviders();
        app.renderDialogs();
        actions.toast('Primary route updated.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async saveProvider(body, editingId) {
      if (!body.endpoint || !body.model) {
        actions.toast('Endpoint and model are required.', 'error');
        return;
      }
      try {
        if (editingId) await api.patch(`/api/providers/${encodeURIComponent(editingId)}`, body);
        else await api.post('/api/providers', body);
        state.settingsUi.editing = null;
        await actions.refreshProviders();
        app.renderDialogs();
        actions.toast(editingId ? 'Provider saved.' : 'Provider added.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async deleteProvider(id) {
      try {
        await api.delete(`/api/providers/${encodeURIComponent(id)}`);
        if (state.settingsUi.editing === id) state.settingsUi.editing = null;
        await actions.refreshProviders();
        app.renderDialogs();
        actions.toast('Provider removed.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}
