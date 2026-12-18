// SPDX-License-Identifier: Apache-2.0
import {
  emptyProviderForm, providerFormBody, providerFormFromProfile, validateProviderForm,
} from './provider-form.js';

function providerUi(state) {
  const ui = state.settingsUi ??= {};
  ui.models ??= {};
  ui.formFieldErrors ??= {};
  ui.formError ??= null;
  return ui;
}

function resetProviderForm(ui, form = emptyProviderForm()) {
  ui.form = form;
  ui.formError = null;
  ui.formFieldErrors = {};
}

function focusSettingsControl(app, key) {
  const selector = `[data-dialog-focus="${key}"]`;
  const root = app.refs?.dialogRoot ?? null;
  const target = root?.querySelector?.(selector)
    ?? globalThis.document?.querySelector?.(`.settings-dialog ${selector}`);
  target?.focus?.({ preventScroll: true });
}

export function installSettingsNavigationActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    openSettings(tab = 'providers') {
      const ui = providerUi(state);
      ui.tab = tab;
      ui.editing = null;
      resetProviderForm(ui, emptyProviderForm());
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
      const ui = providerUi(state);
      ui.editing = profile.providerId;
      ui.tab = 'providers';
      resetProviderForm(ui, providerFormFromProfile(profile));
      app.renderDialogs();
    },
    cancelEditProvider() {
      const ui = providerUi(state);
      ui.editing = null;
      resetProviderForm(ui, emptyProviderForm());
      app.renderDialogs();
    },
  });
}

export function installProviderActions(app, actions) {
  installProviderDiscoveryActions(app, actions);
  installProviderFormActions(app, actions);
}

function installProviderDiscoveryActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async discoverProvider(id) {
      const ui = providerUi(state);
      if (ui.models[id]?.loading === true) return;
      ui.models[id] = { loading: true };
      app.renderDialogs();
      try {
        const result = await api.post(`/api/providers/${encodeURIComponent(id)}/discover`);
        ui.models[id] = { loading: false, models: result.models ?? [] };
      } catch (error) {
        ui.models[id] = { loading: false, error: error.message || error.code };
      }
      app.renderDialogs();
    },
    async testProvider(id) {
      const ui = providerUi(state);
      if (ui.models[id]?.loading === true) return;
      const prior = ui.models[id] ?? {};
      ui.models[id] = { ...prior, loading: true, error: null };
      app.renderDialogs();
      try {
        const result = await api.post(`/api/providers/${encodeURIComponent(id)}/test`);
        ui.models[id] = { ...prior, loading: false, status: result.status, error: null };
        actions.toast(result.status === 'ready' ? 'Provider is ready.' : 'Provider model is unavailable.', result.status === 'ready' ? 'success' : 'warning');
      } catch (error) {
        ui.models[id] = { ...prior, loading: false, error: error.message || error.code };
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
  });
}

function installProviderFormActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    updateProviderFormField(field, value) {
      const ui = providerUi(state);
      ui.form ??= emptyProviderForm();
      ui.form[field] = String(value ?? '');
      if (ui.formFieldErrors) delete ui.formFieldErrors[field];
      ui.formError = null;
    },
    async submitProviderForm(editingId = null) {
      const ui = providerUi(state);
      if (ui.busy === true) return;
      const profile = editingId
        ? state.providers.profiles.map(providerFormFromProfile).find((item) => item.profileId === editingId)
        : null;
      ui.form ??= profile ? providerFormFromProfile(profile) : emptyProviderForm();
      const validation = validateProviderForm(ui.form, Boolean(editingId));
      ui.formFieldErrors = validation.fieldErrors;
      if (validation.message) {
        ui.formError = validation.message;
        app.renderDialogs();
        if (validation.firstField) focusSettingsControl(app, `provider-${validation.firstField}`);
        return;
      }
      ui.busy = true;
      ui.formError = null;
      app.renderDialogs();
      try {
        const body = providerFormBody(ui.form);
        if (editingId) {
          await api.patch(`/api/providers/${encodeURIComponent(editingId)}`, body);
        } else {
          body.profile_id = ui.form.profileId.trim();
          await api.post('/api/providers', body);
        }
        ui.editing = null;
        resetProviderForm(ui);
        await actions.refreshProviders();
        actions.toast(editingId ? 'Provider saved.' : 'Provider added.');
      } catch (error) {
        ui.formError = error.message || error.code;
      } finally {
        ui.busy = false;
        app.renderDialogs();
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
        const ui = providerUi(state);
        ui.editing = null;
        resetProviderForm(ui);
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
        const ui = providerUi(state);
        if (ui.editing === id) {
          ui.editing = null;
          resetProviderForm(ui, emptyProviderForm());
        }
        await actions.refreshProviders();
        app.renderDialogs();
        actions.toast('Provider removed.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}
