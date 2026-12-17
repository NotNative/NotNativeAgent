// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { TuiProjection } from '../src/experience/projection.js';
import { webSearchOverlay } from '../src/tui/websearch-overlay.js';
import {
  beginWebSearchManagementSelection, handleWebSearchSetupAction,
} from '../src/tui/websearch-setup.js';

function fixture(options = {}) {
  const projection = new TuiProjection();
  projection.addSession('main', 'Main', {}, 'primary');
  let config = { enabled: options.enabled ?? false, version: 2,
    profiles: options.profiles ?? [],
    removed_defaults: options.removedDefaults ?? ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'] };
  const upsertProvider = (provider, extra = {}) => {
    const profile = { id: `default-${provider}`, display_name: provider, provider,
      endpoint: 'https://api.tavily.com/search', managed: false, ...extra };
    config = { ...config, profiles: [...config.profiles.filter((item) => item.provider !== provider), profile] };
    return profile;
  };
  return {
    projection,
    listSecrets: async () => [],
    webSearchStatus: async () => ({ config, test: null }),
    configureWebSearch: async (endpoint) => {
      if (endpoint.includes('invalid')) throw new Error('SearXNG validation request failed.');
      config = { ...config, enabled: true, profiles: [
        { id: 'primary', display_name: 'Primary SearXNG', provider: 'searxng', endpoint, managed: false },
      ] };
      return { config, test: { ok: true, results: 1 } };
    },
    addWebSearchProfile: async (displayName, endpoint, options = {}) => {
      if (options.provider && options.provider !== 'searxng') {
        const profile = upsertProvider(options.provider, { id: options.provider, display_name: displayName,
          ...(options.key ? { key: options.key } : {}) });
        config = { ...config, enabled: true };
        return { config, test: { ok: true, results: 1, profile_id: profile.id } };
      }
      const profile = { id: 'backup', display_name: displayName, provider: 'searxng', endpoint, managed: false };
      config = { ...config, enabled: true, profiles: [...config.profiles, profile] };
      return { config, test: { ok: true, results: 1, profile_id: profile.id } };
    },
    bindWebSearchProviderKey: async (provider, credential) => {
      const profile = upsertProvider(provider, { ...(credential ? { key: credential } : {}) });
      delete profile.default;
      return { config, test: { ok: true, results: 1, profile_id: profile.id } };
    },
    setPrimaryWebSearchProfile: async (profileId) => {
      const index = config.profiles.findIndex((item) => item.id === profileId);
      if (index > 0) {
        const selected = config.profiles[index];
        config = { ...config, profiles: [selected, ...config.profiles.filter((item) => item.id !== profileId)] };
      }
      return { config, test: null };
    },
    setWebSearchProviderState: async (profileId, disabled) => {
      const profile = config.profiles.find((item) => item.id === profileId);
      const { disabled: _dropped, ...rest } = profile;
      const updated = disabled === true ? { ...profile, disabled: true } : rest;
      config = { ...config, profiles: config.profiles.map((item) => item.id === profileId ? updated : item) };
      return { config, test: disabled === true ? null : { ok: true, results: 1, profile_id: profileId } };
    },
    enableWebSearch: async () => {
      config = { ...config, enabled: true };
      return { config, test: null, enabled: true };
    },
    setEnabled: (value) => { config = { ...config, enabled: value }; },
    deleteWebSearchProfile: async (profileId) => {
      config = { ...config, profiles: config.profiles.filter((item) => item.id !== profileId) };
      config.enabled = config.profiles.length > 0;
      return { config, test: null, removed_profile_id: profileId };
    },
  };
}

test('/websearch configure opens a guided endpoint form and retains failed input', async () => {
  const workspace = fixture();
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  const configure = workspace.projection.overlay.items.find((item) => item.id === 'action:configure');
  assert.equal(await beginWebSearchManagementSelection(configure, workspace, workspace.projection.overlay), true);
  assert.equal(workspace.projection.overlay.kind, 'websearch-form');
  assert.match(workspace.projection.overlay.lines.join('\n'), /Enter a base URL[^]*bounded JSON search[^]*Example: http:\/\/192\.168\.1\.50:8080/u);

  workspace.projection.overlay.editor.set('https://invalid.example');
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-form');
  assert.equal(workspace.projection.overlay.editor.text, 'https://invalid.example');
  assert.match(workspace.projection.overlay.lines.join('\n'), /Cannot continue · SearXNG validation request failed/u);
  assert.equal((await workspace.webSearchStatus(false)).config.enabled, false);
});

test('/websearch configure shows validation progress and returns to the menu on success', async () => {
  const workspace = fixture();
  let completeValidation;
  workspace.configureWebSearch = (endpoint) => new Promise((resolve) => {
    completeValidation = () => resolve({
      config: { enabled: true, version: 2, profiles: [
        { id: 'primary', display_name: 'Primary SearXNG', provider: 'searxng', endpoint, managed: false },
      ] },
      test: { ok: true, results: 1 },
    });
    workspace.webSearchStatus = async () => ({
      config: { enabled: true, version: 2, profiles: [
        { id: 'primary', display_name: 'Primary SearXNG', provider: 'searxng', endpoint, managed: false },
      ] }, test: null,
    });
  });
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'action:configure'), workspace,
    workspace.projection.overlay);
  workspace.projection.overlay.editor.set('https://search.example.test');
  const pending = handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-progress');
  assert.match(workspace.projection.overlay.lines.join('\n'), /Connecting to https:\/\/search\.example\.test[^]*unchanged unless validation succeeds/u);
  completeValidation();
  await pending;
  assert.equal(workspace.projection.overlay.kind, 'websearch');
  assert.match(workspace.projection.overlay.lines.join('\n'), /Primary SearXNG validated and saved at https:\/\/search\.example\.test/u);
});

test('/websearch adds a named fallback through a two-step validated form', async () => {
  const workspace = fixture();
  await workspace.configureWebSearch('https://primary.example');
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  const add = workspace.projection.overlay.items.find((item) => item.id === 'action:add');
  await beginWebSearchManagementSelection(add, workspace, workspace.projection.overlay);
  assert.match(workspace.projection.overlay.lines[0], /Step 1 of 2 · Profile name/u);
  workspace.projection.overlay.editor.set('Community backup');
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.match(workspace.projection.overlay.lines[0], /Step 2 of 2 · SearXNG endpoint URL/u);
  workspace.projection.overlay.editor.set('https://public.example');
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch');
  assert.match(workspace.projection.overlay.lines.join('\n'), /Fallback 1 Community backup · https:\/\/public\.example/u);
});

test('/websearch disables a provider from its sub-menu and re-enables it after a probe', async () => {
  const workspace = fixture();
  await workspace.configureWebSearch('https://primary.example');
  await workspace.addWebSearchProfile('Tavily backup', undefined, { provider: 'tavily' });
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'provider:tavily'), workspace,
    workspace.projection.overlay);
  assert.deepEqual(workspace.projection.overlay.items.map((item) => item.id),
    ['test:tavily', 'key:tavily', 'promote:tavily', 'disable-provider:tavily']);
  // Disabling parks the provider: it stays configured but out of the chain.
  workspace.projection.moveOverlaySelection(3);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-provider-menu');
  assert.deepEqual(workspace.projection.overlay.items.map((item) => item.id),
    ['test:tavily', 'key:tavily', 'enable-provider:tavily']);
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  assert.equal(workspace.projection.overlay.items.find((item) => item.id === 'provider:tavily').detail, 'disabled');
  // Enabling proves the provider answers before it rejoins the chain.
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'provider:tavily'), workspace,
    workspace.projection.overlay);
  workspace.projection.moveOverlaySelection(2); // enable provider
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.deepEqual((await workspace.webSearchStatus(false)).config.profiles.find((item) => item.id === 'tavily').disabled, undefined);
});

test('/websearch validates and promotes a provider from its sub-menu', async () => {
  const workspace = fixture();
  await workspace.configureWebSearch('https://primary.example');
  await workspace.addWebSearchProfile('Tavily backup', undefined, { provider: 'tavily' });
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'provider:tavily'), workspace,
    workspace.projection.overlay);
  assert.equal(workspace.projection.overlay.kind, 'websearch-provider-menu');
  assert.deepEqual(workspace.projection.overlay.items.map((item) => item.id),
    ['test:tavily', 'key:tavily', 'promote:tavily', 'disable-provider:tavily']);
  // Validate is the first sub-menu action and reports back on the sub-menu itself.
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-provider-menu');
  workspace.projection.moveOverlaySelection(2); // make primary
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-provider-menu');
  // The primary no longer offers Make primary.
  assert.deepEqual(workspace.projection.overlay.items.map((item) => item.id),
    ['test:tavily', 'key:tavily', 'disable-provider:tavily']);
});

test('/websearch restores an online provider keyless from its sub-menu', async () => {
  const workspace = fixture({ removedDefaults: ['exa', 'firecrawl', 'parallel', 'tinyfish'] });
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  // A provider that was never explicitly removed still lists in the roster.
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'provider:tavily'), workspace,
    workspace.projection.overlay);
  assert.equal(workspace.projection.overlay.kind, 'websearch-provider-menu');
  const restore = workspace.projection.overlay.items.find((item) => item.id === 'restore-hosted:tavily');
  assert.match(restore.label, /Restore keyless/u);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch');
  assert.match(workspace.projection.overlay.lines.join('\n'), /Tavily validated and restored to the chain \(keyless\)/u);
  const saved = (await workspace.webSearchStatus(false)).config.profiles.at(-1);
  assert.equal(saved.provider, 'tavily');
  assert.equal(saved.key, undefined);
});

test('/websearch enables the disabled chain in one action', async () => {
  const workspace = fixture({ profiles: [
    { id: 'backup', display_name: 'Backup', provider: 'searxng', endpoint: 'https://backup.example', managed: false },
  ] });
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  const enable = workspace.projection.overlay.items.find((item) => item.id === 'action:enable');
  assert.match(enable.label, /Enable WebSearch/u);
  await beginWebSearchManagementSelection(enable, workspace, workspace.projection.overlay);
  assert.equal(workspace.projection.overlay.kind, 'websearch');
  assert.match(workspace.projection.overlay.lines.join('\n'), /Status\s+Enabled[^]*WebSearch enabled/u);
  assert.equal((await workspace.webSearchStatus(false)).config.enabled, true);
});

test('/websearch adds a key to a standing default through the Online providers section', async () => {
  const workspace = fixture();
  const created = [];
  workspace.createSecret = async (input) => {
    created.push(input);
    return { id: 'sec_new1', fields: ['api_key'] };
  };
  workspace.bindWebSearchProviderKey = async (provider, credential) => {
    workspace.projection.savedBinding = { provider, credential };
    return { config: { enabled: true, version: 2, profiles: [
      { id: 'default-exa', display_name: 'Exa', provider: 'exa', endpoint: 'https://mcp.exa.ai/mcp', managed: false, key: credential },
    ] }, test: { ok: true, results: 1, profile_id: 'default-exa' } };
  };
  const config = { enabled: true, version: 2, profiles: [
    { id: 'default-exa', display_name: 'Exa', provider: 'exa', endpoint: 'https://mcp.exa.ai/mcp', managed: false, default: true },
  ], removed_defaults: ['firecrawl', 'parallel', 'tavily', 'tinyfish'] };
  workspace.webSearchStatus = async () => ({ config, test: null });
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'provider:default-exa'), workspace,
    workspace.projection.overlay);
  assert.equal(workspace.projection.overlay.kind, 'websearch-provider-menu');
  workspace.projection.moveOverlaySelection(1); // Add API key
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-key-select');
  assert.deepEqual(workspace.projection.overlay.items.map((item) => item.id),
    ['keyless', 'new', 'saved', 'environment']);
  workspace.projection.moveOverlaySelection(1); // new key
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-form');
  assert.match(workspace.projection.overlay.title, /Authenticate Exa search provider/u);
  assert.match(workspace.projection.overlay.lines[0], /Step 1 of 1/u);
  assert.match(workspace.projection.overlay.lines.join('\n'), /Paste the key[^]*Secret vault/u);
  workspace.projection.overlay.editor.set('sk-live-secret');
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.deepEqual(workspace.projection.savedBinding,
    { provider: 'exa', credential: { source: 'secret', secretId: 'sec_new1', field: 'api_key' } });
  assert.deepEqual(created, [{ label: 'Exa-WebSearch', kind: 'api_key', fields: { api_key: 'sk-live-secret' } }]);
});

test('/websearch binds an existing vault secret or an environment variable to a standing default', async () => {
  const workspace = fixture();
  const bindings = [];
  let config = { enabled: true, version: 2, profiles: [
    { id: 'default-exa', display_name: 'Exa', provider: 'exa', endpoint: 'https://mcp.exa.ai/mcp', managed: false, default: true },
  ], removed_defaults: ['firecrawl', 'parallel', 'tavily', 'tinyfish'] };
  workspace.bindWebSearchProviderKey = async (provider, credential) => {
    bindings.push({ provider, credential });
    // The stub writes the binding back, so the next menu read sees the keyed profile.
    const { key: _dropped, ...withoutKey } = config.profiles[0];
    config = { ...config, profiles: [credential ? { ...withoutKey, key: credential } : withoutKey] };
    return { config, test: { ok: true, results: 1, profile_id: 'default-exa' } };
  };
  workspace.listSecrets = async () => [
    { id: 'sec_a', label: 'Lab key', kind: 'api_key', fields: ['api_key'], enabled: true },
    { id: 'sec_b', label: 'Multi', kind: 'username_password', fields: ['username', 'password'], enabled: true },
    { id: 'sec_c', label: 'Disabled', kind: 'api_key', fields: ['api_key'], enabled: false },
  ];
  workspace.webSearchStatus = async () => ({ config, test: null });
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'provider:default-exa'), workspace,
    workspace.projection.overlay);
  workspace.projection.moveOverlaySelection(1); // Add API key
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  workspace.projection.moveOverlaySelection(2); // saved secret
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-secret-select');
  // Only enabled single-value secrets are offered.
  assert.deepEqual(workspace.projection.overlay.items.map((item) => item.label), ['Lab key']);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  // A saved secret binds straight from its menu — no typed step is needed.
  assert.deepEqual(bindings.at(-1),
    { provider: 'exa', credential: { source: 'secret', secretId: 'sec_a', field: 'api_key' } });

  // The environment path keeps the key outside NNA.
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'provider:default-exa'), workspace,
    workspace.projection.overlay);
  workspace.projection.moveOverlaySelection(1); // Add API key
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  workspace.projection.moveOverlaySelection(3); // environment
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  workspace.projection.overlay.editor.set('EXA_API_KEY');
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.deepEqual(bindings.at(-1),
    { provider: 'exa', credential: { source: 'environment', name: 'EXA_API_KEY' } });

  // Clearing the key returns the profile to keyless after a live probe.
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'provider:default-exa'), workspace,
    workspace.projection.overlay);
  workspace.projection.moveOverlaySelection(1); // Change API key
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace); // clear the key
  assert.deepEqual(bindings.at(-1), { provider: 'exa', credential: undefined });
});
