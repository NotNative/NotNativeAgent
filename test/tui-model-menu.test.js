// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveManifest } from '../src/config.js';
import { withPrimaryRoute, withRoleRoute } from '../src/provider/route-configuration.js';
import { openModelMenu, handleModelMenuAction } from '../src/tui/model-menu.js';
import { modelOverlay } from '../src/tui/model-overlay.js';
import { providerOverlay } from '../src/tui/overlays.js';
import { providerManageOverlay } from '../src/tui/provider-management-overlays.js';
import { beginProviderManagementSelection, handleProviderSetupAction } from '../src/tui/provider-setup.js';

function workspace(routes = { primary: { provider_id: 'big' }, reviewer: { provider_id: 'fast' } }) {
  let config = resolveManifest({
    providers: [
      { id: 'big', display_name: 'Big box', endpoint: 'http://127.0.0.1:1/v1', model: 'glm', trust_zone: 'loopback' },
      { id: 'fast', display_name: 'Fast box', endpoint: 'http://127.0.0.1:2/v1', model: 'qwen', trust_zone: 'loopback' },
    ],
    routes,
  });
  const calls = [];
  const state = { overlay: null, notice: null, sweeps: 0 };
  const projection = {
    active: () => ({ role: 'primary' }),
    get overlay() { return state.overlay; },
    openOverlay(value) { state.overlay = Object.freeze({ ...value }); },
    closeOverlay() { state.overlay = null; },
    moveOverlaySelection(delta) {
      const length = state.overlay.items.length;
      state.overlay = Object.freeze({ ...state.overlay, selected: (state.overlay.selected + delta + length) % length });
    },
    showNotice(kind, text) { state.notice = { kind, text }; },
  };
  const engine = { config, pendingConfig: config };
  return {
    state, calls, projection, config, engine,
    config: () => config,
    activeConfig: () => config,
    activeEngine: () => engine,
    async modelSweep() {
      state.sweeps += 1;
      return [
        { connection_id: 'big', connection_name: 'Big box', model: 'glm', status: 'observed' },
        { connection_id: 'big', connection_name: 'Big box', model: 'glm-air', status: 'observed' },
        { connection_id: 'fast', connection_name: 'Fast box', model: 'qwen', status: 'observed' },
      ];
    },
    async selectRoute(providerId, model) {
      calls.push(['route', providerId, model]);
      config = withPrimaryRoute(config, providerId, model).config;
    },
    async selectRoleModel(role, providerId, model) {
      calls.push(['role-model', role, providerId, model]);
      config = withRoleRoute(config, role, providerId, model).config;
    },
    async clearProviderForRole(role) { calls.push(['clear', role]); },
    async usePrimaryRoute() { calls.push(['inherit']); },
  };
}

test('the model menu lists the sweep with the role tabs and the active badge', async () => {
  const w = workspace();
  await openModelMenu(w, {});
  assert.equal(w.state.overlay.kind, 'model');
  assert.deepEqual(w.state.overlay.tabs.map((tab) => tab.id), ['primary', 'subagent', 'reviewer', 'vision']);
  assert.equal(w.state.overlay.tabs[0].active, true);
  assert.deepEqual(w.state.overlay.items.map((item) => item.id), ['big/glm', 'big/glm-air', 'fast/qwen', 'settings']);
  assert.match(w.state.overlay.items[0].badge, /(^| · )active/u);
  assert.doesNotMatch(w.state.overlay.items[1].badge, /active/u);
  assert.match(w.state.overlay.lines.join('\n'), /Current       glm · Big box/u);
  assert.equal(w.calls.length, 0, 'opening the menu changes nothing by itself');
});

test('left and right switch the role tab without leaving the menu', async () => {
  const w = workspace();
  await openModelMenu(w, {});
  await handleModelMenuAction({ action: 'right' }, w);
  assert.equal(w.state.overlay.role, 'subagent');
  assert.equal(w.state.overlay.tabs[1].active, true);
  await handleModelMenuAction({ action: 'left' }, w);
  assert.equal(w.state.overlay.role, 'primary');
});

test('a primary pick saves the pair and stays inside the menu with the badge updated', async () => {
  const w = workspace();
  await openModelMenu(w, {});
  const index = w.state.overlay.items.findIndex((item) => item.id === 'fast/qwen');
  w.state.overlay = Object.freeze({ ...w.state.overlay, selected: index });
  await handleModelMenuAction({ action: 'submit' }, w);
  assert.deepEqual(w.calls, [['route', 'fast', 'qwen']]);
  assert.equal(w.state.overlay.kind, 'model', 'the menu stays open after a save');
  assert.match(w.state.overlay.items[index].badge, /(^| · )active/u);
  assert.match(w.state.overlay.lines.join('\n'), /Primary now uses qwen · Fast box/u);
  assert.equal(w.state.sweeps, 1, 'a save reuses the stored sweep instead of re-querying');
});

test('a specialist pick pins the exact model on that connection', async () => {
  const w = workspace();
  await openModelMenu(w, { role: 'reviewer' });
  assert.equal(w.state.overlay.role, 'reviewer');
  assert.match(w.state.overlay.lines.join('\n'), /Current       qwen · Fast box/u);
  const index = w.state.overlay.items.findIndex((item) => item.id === 'big/glm-air');
  w.state.overlay = Object.freeze({ ...w.state.overlay, selected: index });
  await handleModelMenuAction({ action: 'submit' }, w);
  assert.deepEqual(w.calls, [['role-model', 'reviewer', 'big', 'glm-air']]);
  assert.equal(w.state.overlay.kind, 'model');
  assert.match(w.state.overlay.items[index].badge, /(^| · )active/u);
});

test('follow-primary clears a specialist and keeps the menu open', async () => {
  const w = workspace();
  await openModelMenu(w, { role: 'reviewer' });
  const index = w.state.overlay.items.findIndex((item) => item.id === 'follow-primary');
  w.state.overlay = Object.freeze({ ...w.state.overlay, selected: index });
  await handleModelMenuAction({ action: 'submit' }, w);
  assert.deepEqual(w.calls, [['clear', 'reviewer']]);
  assert.equal(w.state.overlay.kind, 'model');
  assert.match(w.state.overlay.lines.join('\n'), /follows the Primary model/u);
});

test('a failed save names the failure and leaves the menu open', async () => {
  const w = workspace();
  w.selectRoute = async () => { throw Object.assign(new Error('endpoint refused'), { code: 'provider_unreachable' }); };
  await openModelMenu(w, {});
  const index = w.state.overlay.items.findIndex((item) => item.id === 'fast/qwen');
  w.state.overlay = Object.freeze({ ...w.state.overlay, selected: index });
  await handleModelMenuAction({ action: 'submit' }, w);
  assert.equal(w.state.overlay.kind, 'model');
  assert.match(w.state.notice.text, /Cannot save · endpoint refused/u);
});

test('a conversation without management rights is refused a specialist write', async () => {
  const w = workspace();
  w.projection.active = () => ({ role: 'standard' });
  await openModelMenu(w, { role: 'reviewer' });
  assert.equal(w.state.overlay.canManage, false);
  const index = w.state.overlay.items.findIndex((item) => item.id === 'big/glm-air');
  w.state.overlay = Object.freeze({ ...w.state.overlay, selected: index });
  await handleModelMenuAction({ action: 'submit' }, w);
  assert.equal(w.calls.length, 0);
  assert.match(w.state.notice.text, /Main conversation/u);
});

test('a vanished active session is classified, not rendered', async () => {
  const w = workspace();
  w.projection.active = () => null;
  await assert.rejects(openModelMenu(w, {}), { code: 'provider_session_missing' });
});

test('/providers lists connections only and Enter opens the connection manage menu', async () => {
  const w = workspace();
  const providers = providerOverlay({ config: w.activeConfig() }, { canManage: true });
  assert.equal(providers.tabs, undefined);
  assert.deepEqual(providers.items.slice(0, 2).map((item) => item.id), ['big', 'fast']);
  assert.equal(providers.items.some((item) => item.id === 'route-settings'), false);
  assert.doesNotMatch(providers.lines.join('\n'), /Active|assign/u);
  const profile = w.activeConfig().connectionRecords.fast;
  const manage = providerManageOverlay(profile, providers);
  assert.equal(manage.kind, 'provider-manage');
  assert.deepEqual(manage.items.map((item) => item.id), ['edit', 'limits', 'tool-calls', 'test', 'delete']);
  // Why: the manage menu rides the provider-setup handler; a pick routes into the same
  // edit/test flows the manage actions always used.
  const state = { overlay: manage };
  const stub = { projection: { overlay: manage, openOverlay(value) { state.overlay = value; } } };
  await handleProviderSetupAction({ action: 'submit' }, new Proxy(stub, {
    get(target, property) {
      if (property === 'projection') return target.projection;
      if (property === 'activeConfig') return w.activeConfig;
      return Reflect.get(w, property);
    },
  }));
  assert.equal(state.overlay.kind, 'provider-form', 'edit opens the guided form');
});

test('beginProviderManagementSelection keeps routing manage actions from the providers menu', () => {
  const w = workspace();
  const providers = providerOverlay({ config: w.activeConfig() }, { canManage: true });
  const selected = providers.items.find((item) => item.id === 'action:edit');
  assert.equal(beginProviderManagementSelection(selected, w, providers), true);
  assert.equal(w.state.overlay.kind, 'provider-profile-select');
});
