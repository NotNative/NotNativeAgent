// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { TuiProjection } from '../src/experience/projection.js';
import { webSearchOverlay } from '../src/tui/websearch-overlay.js';
import {
  beginWebSearchManagementSelection, handleWebSearchSetupAction,
} from '../src/tui/websearch-setup.js';

function fixture() {
  const projection = new TuiProjection();
  projection.addSession('main', 'Main', {}, 'primary');
  let config = { enabled: false, version: 2, profiles: [] };
  return {
    projection,
    webSearchStatus: async () => ({ config, test: null }),
    configureWebSearch: async (endpoint) => {
      if (endpoint.includes('invalid')) throw new Error('SearXNG validation request failed.');
      config = { enabled: true, version: 2, profiles: [
        { id: 'primary', display_name: 'Primary SearXNG', provider: 'searxng', endpoint, managed: false },
      ] };
      return { config, test: { ok: true, results: 1 } };
    },
    addWebSearchProfile: async (displayName, endpoint, options = {}) => {
      const profile = options.provider && options.provider !== 'searxng'
        ? { id: 'tavily', display_name: displayName, provider: options.provider, endpoint: 'https://api.tavily.com/search', managed: false,
          ...(options.keyEnv ? { key_env: options.keyEnv } : {}) }
        : { id: 'backup', display_name: displayName, provider: 'searxng', endpoint, managed: false };
      config = { enabled: true, version: 2, profiles: [...config.profiles, profile] };
      return { config, test: { ok: true, results: 1, profile_id: profile.id } };
    },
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
  await beginWebSearchManagementSelection(workspace.projection.overlay.items[0], workspace, workspace.projection.overlay);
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

test('/websearch requires explicit confirmation before removing a profile', async () => {
  const workspace = fixture();
  await workspace.configureWebSearch('https://primary.example');
  await workspace.addWebSearchProfile('Backup', 'https://backup.example');
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  const remove = workspace.projection.overlay.items.find((item) => item.id === 'remove-profile:backup');
  assert.equal(await beginWebSearchManagementSelection(remove, workspace, workspace.projection.overlay), true);
  assert.equal(workspace.projection.overlay.kind, 'websearch-remove-confirm');
  assert.equal(workspace.projection.overlay.items[workspace.projection.overlay.selected].id, 'cancel');
  workspace.projection.moveOverlaySelection(1);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch');
  assert.equal((await workspace.webSearchStatus(false)).config.profiles.length, 1);
});

test('/websearch adds a hosted provider keyless through the provider picker', async () => {
  const workspace = fixture();
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  const addHosted = workspace.projection.overlay.items.find((item) => item.id === 'action:add-hosted');
  assert.equal(await beginWebSearchManagementSelection(addHosted, workspace, workspace.projection.overlay), true);
  assert.equal(workspace.projection.overlay.kind, 'websearch-provider-select');
  assert.deepEqual(workspace.projection.overlay.items.map((item) => item.id),
    ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish']);
  workspace.projection.moveOverlaySelection(3);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-form');
  assert.match(workspace.projection.overlay.title, /Add Tavily search provider/u);
  assert.match(workspace.projection.overlay.lines.join('\n'), /keyless access/u);
  // A blank display name falls back to the provider name and a blank key stays keyless.
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch');
  const lines = workspace.projection.overlay.lines.join('\n');
  assert.match(lines, /Primary    Tavily · tavily \(keyless\)/u);
  const saved = (await workspace.webSearchStatus(false)).config.profiles.at(-1);
  assert.equal(saved.provider, 'tavily');
  assert.equal(saved.key_env, undefined);
  // Backing out of the name step returns to the provider picker, not the main menu.
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'action:add-hosted'), workspace,
    workspace.projection.overlay);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  workspace.projection.overlay.editor.set('Lab Tavily');
  await handleWebSearchSetupAction({ action: 'back' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch-provider-select');
});

test('/websearch hosted form accepts a key environment variable and reports it', async () => {
  const workspace = fixture();
  workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false)));
  await beginWebSearchManagementSelection(
    workspace.projection.overlay.items.find((item) => item.id === 'action:add-hosted'), workspace,
    workspace.projection.overlay);
  workspace.projection.moveOverlaySelection(3);
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  workspace.projection.overlay.editor.set('Lab Tavily');
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  workspace.projection.overlay.editor.set('TAVILY_API_KEY');
  await handleWebSearchSetupAction({ action: 'submit' }, workspace);
  assert.equal(workspace.projection.overlay.kind, 'websearch');
  assert.match(workspace.projection.overlay.lines.join('\n'), /Lab Tavily · tavily \(key: TAVILY_API_KEY\)/u);
});
