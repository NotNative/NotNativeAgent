// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import { profileFields } from './state.js';
import { emptyProviderForm, providerFormFromProfile } from './provider-form.js';

export function renderProviders(app) {
  const { state } = app;
  const profiles = state.providers.profiles.map(profileFields);
  const models = state.settingsUi.models ?? {};
  const nodes = [];
  if (state.providers.providerless || profiles.length === 0) {
    nodes.push(h('div', { class: 'callout warning' },
      icon('alert', 15), h('div', null, h('strong', null, 'No provider configured yet'),
        h('p', null, 'Add a local or hosted OpenAI-compatible provider to start conversations. You can test the connection before the first chat.'))));
  }
  nodes.push(h('div', { class: 'provider-list' }, profiles.map((profile) => renderProviderCard(app, profile, models[profile.providerId]))));
  nodes.push(renderProviderForm(app, profiles));
  return h('div', { class: 'settings-section' },
    h('div', { class: 'settings-section-head' }, h('h3', null, 'Provider profiles'), h('p', null, 'Each profile is one endpoint and model. The primary route is the default for new sessions.')),
    nodes);
}

function renderProviderCard(app, profile, discovery) {
  const id = profile.providerId;
  const state = app.state;
  const active = state.providers.primary.providerId === id && state.providers.primary.model === profile.model;
  const loading = discovery?.loading === true;
  return h('div', { class: `provider-card ${active ? 'active' : ''}` },
    h('div', { class: 'provider-card-head' },
      h('div', null, h('strong', null, profile.name), h('span', { class: 'provider-model' }, profile.model)),
      active ? h('span', { class: 'badge success' }, icon('check', 12), 'Primary') : null),
    h('div', { class: 'provider-meta' },
      h('span', null, profile.endpoint),
      h('span', null, profile.credentialEnv ? `credential env: ${profile.credentialEnv}` : 'no credential reference')),
    h('div', { class: 'provider-actions' },
      !active ? h('button', {
        class: 'button secondary small', type: 'button',
        dataset: { dialogFocus: `provider-card-${id}-primary` },
        on: { click: () => {
          void app.actions.setPrimaryProvider(id, profile.model);
        } },
      }, 'Set primary') : null,
      h('button', {
        class: 'button ghost small', type: 'button',
        dataset: { dialogFocus: `provider-card-${id}-discover` },
        attrs: { 'aria-busy': loading ? 'true' : null },
        on: { click: () => {
          void app.actions.discoverProvider(id);
        } },
      }, 'Discover models'),
      h('button', {
        class: 'button ghost small', type: 'button',
        dataset: { dialogFocus: `provider-card-${id}-test` },
        attrs: { 'aria-busy': loading ? 'true' : null },
        on: { click: () => {
          void app.actions.testProvider(id);
        } },
      }, 'Test'),
      h('button', {
        class: 'button ghost small', type: 'button',
        dataset: { dialogFocus: `provider-card-${id}-edit` },
        on: { click: () => {
          app.actions.editProvider(profile);
        } },
      }, 'Edit'),
      h('button', {
        class: 'button ghost small danger-text', type: 'button',
        dataset: { dialogFocus: `provider-card-${id}-remove` },
        on: { click: () => {
          void app.actions.deleteProvider(id);
        } },
      }, 'Remove')),
    discovery ? h('div', { class: 'discovery-result', attrs: { role: 'status', live: 'polite' } },
      discovery.loading ? h('span', { class: 'muted' }, 'Contacting provider…')
        : discovery.error ? h('span', { class: 'error-text' }, discovery.error)
          : h('div', null, h('span', { class: 'muted small' }, discovery.status ? `Status: ${discovery.status}` : 'Available models'),
            h('div', { class: 'model-chips' }, (discovery.models ?? []).map((model) => h('span', { class: 'badge subtle' }, model))))) : null);
}

function providerFieldError(errors, field) {
  if (!errors[field]) return null;
  return h('span', {
    class: 'field-error', attrs: { id: `provider-${field}-error` },
  }, errors[field]);
}

function providerInput(app, form, errors, config) {
  const error = errors[config.field] ? true : null;
  return h('input', {
    class: 'input', type: config.type ?? 'text', min: config.min, maxlength: config.maxlength,
    placeholder: config.placeholder, value: form[config.field] ?? '', disabled: config.disabled === true,
    dataset: { dialogFocus: `provider-${config.field}`, settingsField: config.field },
    attrs: {
      'aria-label': config.label, 'aria-invalid': error ? 'true' : null,
      'aria-describedby': error ? `provider-${config.field}-error` : null,
    },
    on: { input: (event) => app.actions.updateProviderFormField(config.field, event.target.value) },
  });
}

function renderProviderForm(app, profiles) {
  const ui = app.state.settingsUi;
  const editing = ui.editing ?? null;
  const profile = editing ? profiles.find((item) => item.providerId === editing) : null;
  ui.form ??= profile ? providerFormFromProfile(profile) : emptyProviderForm();
  const form = ui.form;
  const errors = ui.formFieldErrors ?? {};
  const busy = ui.busy === true;
  const editId = profile?.providerId ?? null;
  const discovery = editId ? ui.models?.[editId] : null;
  const idInput = providerInput(app, form, errors, {
    field: 'profileId', label: 'Profile ID', placeholder: 'local-llm', maxlength: '64', disabled: Boolean(profile),
  });
  const nameInput = providerInput(app, form, errors, {
    field: 'name', label: 'Display name', placeholder: 'Local model', maxlength: '4096',
  });
  const endpointInput = providerInput(app, form, errors, {
    field: 'endpoint', label: 'Endpoint', placeholder: 'http://127.0.0.1:11434/v1', maxlength: '4096',
  });
  const modelInput = providerInput(app, form, errors, {
    field: 'model', label: 'Model', placeholder: 'model-name', maxlength: '4096',
  });
  const credentialInput = providerInput(app, form, errors, {
    field: 'credentialEnv', label: 'Credential environment variable',
    placeholder: 'PROVIDER_API_KEY (environment variable name)', maxlength: '4096',
  });
  const contextInput = providerInput(app, form, errors, {
    field: 'contextLimit', label: 'Context limit bytes', type: 'number', min: 1, placeholder: 'Optional bytes',
  });
  const outputInput = providerInput(app, form, errors, {
    field: 'outputLimit', label: 'Output limit tokens', type: 'number', min: 1, placeholder: 'Optional tokens',
  });
  const fields = [
    ['Profile ID', idInput, 'profileId', false],
    ['Display name', nameInput, 'name', false],
    ['Endpoint', endpointInput, 'endpoint', true],
    ['Model', modelInput, 'model', false],
    ['Credential env var', credentialInput, 'credentialEnv', false],
    ['Context limit bytes', contextInput, 'contextLimit', false],
    ['Output limit tokens', outputInput, 'outputLimit', false],
  ];
  const submit = (event) => {
    event.preventDefault();
    void app.actions.submitProviderForm(editId);
  };
  return h('form', {
    class: 'provider-form', attrs: { novalidate: 'novalidate' },
    on: { submit },
  },
  h('div', { class: 'settings-section-head' }, h('h3', null, profile ? `Edit ${profile.name}` : 'Add provider'),
    profile ? h('button', {
      class: 'link-button', type: 'button', disabled: busy,
      dataset: { dialogFocus: 'provider-cancel-edit' },
      on: { click: () => app.actions.cancelEditProvider() },
    }, 'Cancel edit') : null),
  h('div', { class: 'form-grid' }, fields.map(([label, input, field, spanTwo]) => h('label', {
    class: `field ${spanTwo ? 'span-2' : ''}`.trim(),
  }, h('span', { class: 'field-label' }, label), input, providerFieldError(errors, field)))),
  discovery?.models?.length > 0 ? h('div', { class: 'form-models' },
    h('span', { class: 'muted small' }, 'Discovered models — click to use:'),
    h('div', { class: 'model-chips' }, discovery.models.slice(0, 32).map((model) => h('button', {
      class: 'badge subtle clickable', type: 'button',
      dataset: { dialogFocus: 'provider-discovered-model' },
      on: { click: () => {
        app.actions.updateProviderFormField('model', model);
        modelInput.value = model;
      } },
    }, model)))) : null,
  ui.formError ? h('div', { class: 'callout warning provider-form-error', attrs: { role: 'alert' } },
    icon('alert', 15), h('div', null, ui.formError)) : null,
  h('div', { class: 'form-actions' },
    h('button', {
      class: 'button primary', type: 'submit', disabled: busy,
      dataset: { dialogFocus: 'provider-submit' },
    }, busy ? 'Saving…' : profile ? 'Save provider' : 'Add provider')));
}
