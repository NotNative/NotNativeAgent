// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyProviderForm, providerFormBody, providerFormFromProfile, validateProviderForm,
} from '../src/desktop/client/js/provider-form.js';

import { renderProviders } from '../src/desktop/client/js/provider-settings.js';
import { renderSettingsDialog } from '../src/desktop/client/js/settings.js';
import {
  captureDialogFocus, restoreDialogFocus,
} from '../src/desktop/client/js/dialog-behavior.js';
import {
  installProviderActions, installSettingsNavigationActions,
} from '../src/desktop/client/js/actions-settings.js';
import { profileFields, state } from '../src/desktop/client/js/state.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeDom() {
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super();
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.disabled = false;
      this.selectionStart = null;
      this.selectionEnd = null;
      this.style = { setProperty() {} };
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    focus() {
      this.focused = true;
      if (globalThis.document) globalThis.document.activeElement = this;
    }

    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    element(tag = 'div') {
      return new FakeElement(tag);
    },
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function findOne(node, predicate) {
  return findAll(node, predicate)[0] ?? null;
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children?.length) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function providerProfile(overrides = {}) {
  return profileFields({
    profile_id: 'local', display_name: 'Local', endpoint: 'http://127.0.0.1:9/v1', model: 'model-a',
    credential_env: 'LOCAL_KEY', context_limit_bytes: 262144, output_limit_tokens: 4096,
    ...overrides,
  });
}

function settingsUi(overrides = {}) {
  return {
    tab: 'providers', form: null, formError: null, formFieldErrors: {}, models: {},
    message: null, busy: false, editing: null,
    snippets: { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false },
    themes: { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false },
    shortcuts: { recordingId: null, error: null, busy: false },
    ...overrides,
  };
}

test('provider form helpers build drafts, validate fields, and encode bounded bodies', () => {
  const profile = providerProfile();
  const draft = providerFormFromProfile(profile);
  assert.deepEqual(draft, {
    profileId: 'local', name: 'Local', endpoint: 'http://127.0.0.1:9/v1', model: 'model-a',
    credentialEnv: 'LOCAL_KEY', contextLimit: '262144', outputLimit: '4096',
  });
  const missing = validateProviderForm(emptyProviderForm(), false);
  assert.equal(missing.message, 'Profile ID is required. Endpoint is required. Model is required.');
  assert.equal(missing.firstField, 'profileId');
  assert.equal(Object.hasOwn(missing.fieldErrors, 'endpoint'), true);
  const invalid = validateProviderForm({
    ...emptyProviderForm(), profileId: 'bad id', endpoint: 'http://x', model: 'm',
    contextLimit: '0', outputLimit: 'abc',
  }, false);
  assert.match(invalid.fieldErrors.profileId, /letters, numbers, underscores, or hyphens/u);
  assert.equal(invalid.fieldErrors.contextLimit, 'Context limit bytes must be a positive whole number.');
  assert.equal(invalid.fieldErrors.outputLimit, 'Output limit tokens must be a positive whole number.');
  const editing = validateProviderForm({ ...emptyProviderForm(), profileId: '', endpoint: 'http://x', model: 'm' }, true);
  assert.equal(editing.message, null);
  const body = providerFormBody({
    profileId: ' local ', name: ' Local model ', endpoint: ' http://127.0.0.1:9/v1 ',
    model: ' model-b ', credentialEnv: ' KEY ', contextLimit: '262144', outputLimit: '',
  });
  assert.deepEqual(body, {
    display_name: 'Local model', endpoint: 'http://127.0.0.1:9/v1', model: 'model-b',
    credential_env: 'KEY', context_limit_bytes: 262144,
  });
  const minimal = providerFormBody(emptyProviderForm());
  assert.equal(minimal.display_name, undefined);
  assert.equal(minimal.credential_env, null);
  assert.equal(Object.hasOwn(minimal, 'context_limit_bytes'), false);
});

test('provider actions validate inline, keep drafts on failure, and prefill edit limits', async (t) => {
  const prior = { settingsUi: state.settingsUi, providers: state.providers };
  const profile = providerProfile();
  state.settingsUi = settingsUi();
  state.providers = { profiles: [profile], primary: { providerId: 'local', model: 'model-a' }, providerless: false };
  t.after(() => {
    state.settingsUi = prior.settingsUi;
    state.providers = prior.providers;
  });
  const calls = [];
  const responses = [];
  const api = {
    post(path, body) {
      calls.push(['post', path, body]);
      return responses.shift().promise;
    },
    patch(path, body) {
      calls.push(['patch', path, body]);
      return responses.shift().promise;
    },
    put(path, body) {
      calls.push(['put', path, body]);
      return responses.shift().promise;
    },
    delete(path) {
      calls.push(['delete', path]);
      return responses.shift().promise;
    },
  };
  const dialogs = [];
  const toasts = [];
  const focused = [];
  const app = {
    state, api, actions: {},
    refs: {
      dialogRoot: {
        querySelector(selector) {
          const match = /data-dialog-focus="([^"]+)"/u.exec(selector);
          if (!match) return null;
          return { focus: () => focused.push(match[1]) };
        },
      },
    },
    renderDialogs() {
      dialogs.push(state.settingsUi.tab);
    },
    applyPreferences() {},
    renderAll() {},
  };
  app.actions.toast = (message, tone) => toasts.push({ message, tone });
  app.actions.refreshProviders = async () => {};
  app.actions.refreshSnippets = async () => {};
  app.actions.refreshThemes = async () => {};
  installSettingsNavigationActions(app, app.actions);
  installProviderActions(app, app.actions);

  app.actions.openSettings('providers');
  await Promise.resolve();
  assert.equal(state.settingsUi.form.endpoint, '');
  app.actions.updateProviderFormField('profileId', 'new-local');
  app.actions.updateProviderFormField('endpoint', '');
  app.actions.updateProviderFormField('model', 'model-x');
  await app.actions.submitProviderForm(null);
  assert.equal(state.settingsUi.formError, 'Endpoint is required.');
  assert.equal(state.settingsUi.formFieldErrors.endpoint, 'Endpoint is required.');
  assert.equal(calls.length, 0);
  assert.equal(focused.at(-1), 'provider-endpoint');

  app.actions.updateProviderFormField('endpoint', ' http://127.0.0.1:10/v1 ');
  assert.equal(state.settingsUi.formError, null);
  assert.equal(Object.hasOwn(state.settingsUi.formFieldErrors, 'endpoint'), false);
  app.actions.updateProviderFormField('name', ' New Local ');
  app.actions.updateProviderFormField('credentialEnv', ' NEW_KEY ');
  app.actions.updateProviderFormField('contextLimit', '262144');
  app.actions.updateProviderFormField('outputLimit', '4096');
  const created = createDeferred();
  responses.push(created);
  const create = app.actions.submitProviderForm(null);
  assert.equal(state.settingsUi.busy, true);
  created.resolve({ profile: { profile_id: 'new-local' } });
  await create;
  assert.deepEqual(calls.at(-1), ['post', '/api/providers', {
    display_name: 'New Local', endpoint: 'http://127.0.0.1:10/v1', model: 'model-x',
    credential_env: 'NEW_KEY', context_limit_bytes: 262144, output_limit_tokens: 4096,
    profile_id: 'new-local',
  }]);
  assert.equal(state.settingsUi.busy, false);
  assert.equal(state.settingsUi.form.endpoint, '');
  assert.equal(toasts.at(-1).message, 'Provider added.');

  app.actions.updateProviderFormField('profileId', 'new-local');
  app.actions.updateProviderFormField('endpoint', 'http://127.0.0.1:10/v1');
  app.actions.updateProviderFormField('model', 'model-x');
  const failed = createDeferred();
  responses.push(failed);
  const failure = app.actions.submitProviderForm(null);
  failed.reject(Object.assign(new Error('provider new-local already exists'), { code: 'provider_duplicate' }));
  await failure;
  assert.equal(state.settingsUi.formError, 'provider new-local already exists');
  assert.equal(state.settingsUi.form.endpoint, 'http://127.0.0.1:10/v1');
  assert.equal(state.settingsUi.busy, false);

  app.actions.editProvider(profile);
  assert.equal(state.settingsUi.editing, 'local');
  assert.equal(state.settingsUi.form.contextLimit, '262144');
  assert.equal(state.settingsUi.form.outputLimit, '4096');
  app.actions.updateProviderFormField('model', 'model-b');
  const patched = createDeferred();
  responses.push(patched);
  const patch = app.actions.submitProviderForm('local');
  patched.resolve({ profile: { profile_id: 'local', model: 'model-b' } });
  await patch;
  assert.deepEqual(calls.at(-1), ['patch', '/api/providers/local', {
    display_name: 'Local', endpoint: 'http://127.0.0.1:9/v1', model: 'model-b',
    credential_env: 'LOCAL_KEY', context_limit_bytes: 262144, output_limit_tokens: 4096,
  }]);
  assert.equal(state.settingsUi.editing, null);
  assert.equal(state.settingsUi.form.model, '');
  assert.equal(toasts.at(-1).message, 'Provider saved.');

  app.actions.editProvider(profile);
  app.actions.cancelEditProvider();
  assert.equal(state.settingsUi.editing, null);
  assert.equal(state.settingsUi.form.profileId, '');

  const discoverResponse = createDeferred();
  responses.push(discoverResponse);
  const firstDiscover = app.actions.discoverProvider('local');
  assert.equal(state.settingsUi.models.local.loading, true);
  const secondDiscover = app.actions.discoverProvider('local');
  assert.equal(calls.filter((call) => call[1] === '/api/providers/local/discover').length, 1);
  discoverResponse.resolve({ models: ['model-a', 'model-b'] });
  await Promise.all([firstDiscover, secondDiscover]);
  assert.deepEqual(state.settingsUi.models.local, { loading: false, models: ['model-a', 'model-b'] });
  const discoverFailure = createDeferred();
  responses.push(discoverFailure);
  const failedDiscover = app.actions.discoverProvider('local');
  discoverFailure.reject(new Error('provider unreachable'));
  await failedDiscover;
  assert.deepEqual(state.settingsUi.models.local, { loading: false, error: 'provider unreachable' });

  state.settingsUi.models.local = { loading: false, error: 'stale error' };
  const tested = createDeferred();
  responses.push(tested);
  const test = app.actions.testProvider('local');
  tested.resolve({ status: 'ready' });
  await test;
  assert.equal(state.settingsUi.models.local.status, 'ready');
  assert.equal(state.settingsUi.models.local.error, null);
  assert.equal(state.settingsUi.models.local.loading, false);
  assert.equal(toasts.at(-1).message, 'Provider is ready.');

  app.actions.editProvider(profile);
  const removed = createDeferred();
  responses.push(removed);
  const remove = app.actions.deleteProvider('local');
  removed.resolve({ removed: 'local' });
  await remove;
  assert.equal(state.settingsUi.editing, null);
  assert.equal(state.settingsUi.form.profileId, '');
  assert.equal(toasts.at(-1).message, 'Provider removed.');
});

test('provider settings render drafts across rerenders, inline errors, and keyboard tabs', (t) => {
  const dom = createFakeDom();
  const prior = { settingsUi: state.settingsUi, providers: state.providers };
  state.settingsUi = settingsUi({ models: { local: { loading: false, models: ['model-a', 'model-b'] } } });
  state.providers = { profiles: [providerProfile({ profile_id: 'local', display_name: 'Local' })], primary: { providerId: 'local', model: 'model-a' }, providerless: false };
  t.after(() => {
    state.settingsUi = prior.settingsUi;
    state.providers = prior.providers;
    dom.restore();
  });
  const calls = [];
  const focused = [];
  const rerenders = [];
  const app = {
    state,
    actions: {
      updateProviderFormField(field, value) {
        state.settingsUi.form ??= emptyProviderForm();
        state.settingsUi.form[field] = value;
      },
      submitProviderForm(editingId) {
        calls.push(['submit', editingId]);
      },
      editProvider(profile) {
        calls.push(['edit', profile.providerId]);
      },
      discoverProvider(id) {
        calls.push(['discover', id]);
      },
      testProvider(id) {
        calls.push(['test', id]);
      },
      setPrimaryProvider(id, model) {
        calls.push(['primary', id, model]);
      },
      deleteProvider(id) {
        calls.push(['delete', id]);
      },
      cancelEditProvider() {
        calls.push(['cancel-edit']);
      },
      rerenderDialogs() {
        rerenders.push(state.settingsUi.tab);
      },
    },
    refs: {
      dialogRoot: {
        querySelector(selector) {
          const match = /data-dialog-focus="([^"]+)"/u.exec(selector);
          if (!match) return null;
          return { focus: () => focused.push(match[1]) };
        },
      },
    },
  };
  state.settingsUi.form = emptyProviderForm();
  let rendered = renderProviders(app);
  let endpoint = findOne(rendered, (node) => node.dataset?.settingsField === 'endpoint');
  assert.equal(endpoint.value, '');
  endpoint.listeners.get('input')({ target: { value: 'http://127.0.0.1:10/v1' } });
  rendered = renderProviders(app);
  endpoint = findOne(rendered, (node) => node.dataset?.settingsField === 'endpoint');
  assert.equal(endpoint.value, 'http://127.0.0.1:10/v1');
  assert.equal(endpoint.dataset.dialogFocus, 'provider-endpoint');

  const form = findOne(rendered, (node) => node.tagName === 'form');
  let prevented = false;
  form.listeners.get('submit')({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(calls.at(-1), ['submit', null]);

  state.settingsUi.editing = 'local';
  state.settingsUi.form = providerFormFromProfile(state.providers.profiles[0]);
  rendered = renderProviders(app);
  const modelInput = findOne(rendered, (node) => node.dataset?.settingsField === 'model');
  const discoveredChip = findOne(rendered, (node) => node.dataset?.dialogFocus === 'provider-discovered-model');
  discoveredChip.listeners.get('click')();
  assert.equal(state.settingsUi.form.model, 'model-a');
  assert.equal(modelInput.value, 'model-a');
  state.settingsUi.editing = null;
  state.settingsUi.form = emptyProviderForm();

  state.settingsUi.formFieldErrors = { endpoint: 'Endpoint is required.' };
  state.settingsUi.formError = 'Endpoint is required.';
  rendered = renderProviders(app);
  endpoint = findOne(rendered, (node) => node.dataset?.settingsField === 'endpoint');
  assert.equal(endpoint.attributes['aria-invalid'], 'true');
  assert.equal(endpoint.attributes['aria-describedby'], 'provider-endpoint-error');
  assert.match(textOf(rendered), /Endpoint is required\./u);
  assert.ok(findOne(rendered, (node) => node.attributes?.role === 'alert'));

  const dialog = renderSettingsDialog(app, { type: 'settings', tab: 'providers' });
  assert.equal(dialog.attributes.tabindex, '-1');
  const tabs = findAll(dialog, (node) => node.attributes?.role === 'tab');
  assert.equal(tabs.length, 7);
  assert.equal(tabs[0].attributes['aria-selected'], 'true');
  assert.equal(tabs[0].attributes.tabindex, '0');
  assert.equal(tabs[1].attributes['aria-selected'], 'false');
  assert.equal(tabs[1].attributes.tabindex, '-1');
  assert.equal(tabs[0].attributes.id, 'settings-tab-providers');
  assert.equal(tabs[0].attributes['aria-controls'], 'settings-panel-providers');
  const panel = findOne(dialog, (node) => node.attributes?.role === 'tabpanel');
  assert.equal(panel.attributes['aria-labelledby'], 'settings-tab-providers');
  assert.equal(panel.attributes.id, 'settings-panel-providers');
  let tabPrevented = false;
  tabs[0].listeners.get('keydown')({
    key: 'ArrowDown', preventDefault() { tabPrevented = true; },
  });
  assert.equal(tabPrevented, true);
  assert.equal(state.settingsUi.tab, 'snippets');
  assert.equal(rerenders.at(-1), 'snippets');
  assert.equal(focused.at(-1), 'tab-snippets');
  state.settingsUi.tab = 'providers';
  tabs[0].listeners.get('keydown')({ key: 'End', preventDefault() {} });
  assert.equal(state.settingsUi.tab, 'status');
  assert.equal(focused.at(-1), 'tab-status');
  state.settingsUi.tab = 'providers';
  tabs[0].listeners.get('keydown')({ key: 'ArrowUp', preventDefault() {} });
  assert.equal(state.settingsUi.tab, 'status');
  assert.equal(focused.at(-1), 'tab-status');
  state.settingsUi.tab = 'providers';
  tabs[0].listeners.get('keydown')({ key: 'Home', preventDefault() {} });
  assert.equal(state.settingsUi.tab, 'providers');
  assert.equal(focused.at(-1), 'tab-providers');
});

test('dialog focus helpers preserve the active settings control and selection', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const input = dom.element('input');
  input.dataset.dialogFocus = 'provider-endpoint';
  input.selectionStart = 4;
  input.selectionEnd = 9;
  globalThis.document.activeElement = input;
  const captured = captureDialogFocus();
  assert.deepEqual(captured, { key: 'provider-endpoint', selectionStart: 4, selectionEnd: 9 });
  globalThis.document.activeElement = dom.element('div');
  assert.equal(captureDialogFocus(), null);
  const target = dom.element('input');
  target.dataset.dialogFocus = 'provider-endpoint';
  const root = {
    querySelector(selector) {
      return selector.includes('provider-endpoint') ? target : null;
    },
  };
  assert.equal(restoreDialogFocus(root, captured), true);
  assert.equal(target.focused, true);
  assert.equal(target.selectionStart, 4);
  assert.equal(target.selectionEnd, 9);
  target.disabled = true;
  assert.equal(restoreDialogFocus(root, { ...captured, key: 'provider-endpoint' }), false);
  assert.equal(restoreDialogFocus(root, null), false);
});
