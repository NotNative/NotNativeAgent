// SPDX-License-Identifier: Apache-2.0
// Why: /model is the single place a role's model is chosen; the sweep runs once per entry
// and its results stream into the open menu.
import { ContractError } from '../ids.js';
import { modelOverlay } from './model-overlay.js';

const ROLES = Object.freeze(['primary', 'subagent', 'reviewer', 'vision']);

export async function openModelMenu(workspace, options = {}) {
  const projected = workspace.projection.active();
  if (!projected) throw new ContractError('provider_session_missing', 'no active conversation is available');
  const base = {
    role: options.role ?? 'primary',
    selectedId: options.selectedId,
    status: options.status,
    isMain: projected?.role === 'primary',
    canManage: projected?.role === 'primary',
    inheritRoute: projected?.role === 'primary' ? null : workspace.config?.routes?.primary ?? null,
  };
  // Why: one sweep per menu entry. The configured rows render immediately and the probe
  // results stream into the open menu; tab switches and saves reuse the stored sweep
  // instead of re-querying on every navigation. An explicit retry re-runs the sweep.
  // Compatibility: a workspace without the sweep keeps the single-provider discovery path,
  // computed before the menu opens so its failures surface at this boundary.
  let discoveryError = options.discoveryError ?? null;
  let models = options.models ?? [];
  if (typeof workspace.modelSweep !== 'function' && !discoveryError && !options.rows) {
    try {
      models = await workspace.availableModels();
    }
    catch (error) {
      discoveryError = error.code ?? error.message ?? 'provider unavailable';
    }
  }
  const probing = !options.rows && !discoveryError && typeof workspace.modelSweep === 'function';
  workspace.projection.openOverlay(modelOverlay({ config: workspace.activeConfig() }, {
    ...base, rows: options.rows ?? [], models, discoveryError,
    status: probing ? 'Probing connections · results appear as each connection answers.' : options.status,
  }));
  workspace.onChange?.();
  if (!probing) return;
  const rows = [];
  const reopen = (patch) => {
    const overlay = workspace.projection.overlay;
    if (overlay?.kind === 'model' && overlay.role === base.role) {
      workspace.projection.openOverlay(modelOverlay({ config: workspace.activeConfig() }, {
        ...base, rows: [...rows], discoveryError: overlay.discoveryError, status: null, ...patch,
      }));
      workspace.onChange?.();
    }
  };
  try {
    const finalRows = await workspace.modelSweep( {
      onRow: (row) => {
        rows.push(row);
        reopen({ selectedId: workspace.projection.overlay?.items?.[workspace.projection.overlay.selected]?.id });
      }
    });
    if (finalRows.length === 0) reopen({ models: await workspace.availableModels() });
    else if (rows.length !== finalRows.length) reopen({ rows: finalRows });
  } catch (error) {
    reopen({ discoveryError: error.code ?? error.message ?? 'provider unavailable' });
  }
}

// Why: navigation and saves rebuild from the sweep already stored on the open menu, so the
// only network query happens once, when the operator enters /model.
function storedOptions(overlay, patch = {}) {
  return {
    role: overlay.role, rows: overlay.sweep ?? [], models: overlay.models ?? [],
    discoveryError: overlay.discoveryError ?? null,
    isMain: overlay.isMain, canManage: overlay.canManage, inheritRoute: overlay.inheritRoute,
    ...patch,
  };
}

export async function handleModelMenuAction(action, workspace) {
  const overlay = workspace.projection.overlay;
  if (overlay?.kind !== 'model') return false;
  if (action.action === 'left' || action.action === 'right') {
    const current = Math.max(0, ROLES.indexOf(overlay.role));
    const next = ROLES[(current + (action.action === 'left' ? -1 : 1) + ROLES.length) % ROLES.length];
    await openModelMenu(workspace, storedOptions(overlay, { role: next }));
    return true;
  }
  if (['cancel', 'help', 'back'].includes(action.action)) return false;
  if (['history_up', 'history_down'].includes(action.action)) {
    workspace.projection.moveOverlaySelection(action.action === 'history_up' ? -1 : 1);
    return true;
  }
  if (action.action !== 'submit' || !overlay.items?.length) return true;
  const selected = overlay.items[overlay.selected];
  const options = storedOptions(overlay);
  if (selected.id === 'settings') return false; // beginProviderRouteSettingsSelection owns this pick.
  if (selected.id === 'retry') {
    await openModelMenu(workspace, { role: overlay.role });
    return true;
  }
  if (selected.id === 'inherit') {
    await workspace.usePrimaryRoute();
    await openModelMenu(workspace, storedOptions(overlay, { status: 'Primary copied from Main for this conversation.' }));
    return true;
  }
  if (selected.id === 'follow-primary') {
    try {
      await workspace.clearProviderForRole(overlay.role);
      await openModelMenu(workspace, storedOptions(overlay, { status: `${selected.label} · this job now follows the Primary model.` }));
    } catch (error) {
      workspace.projection.showNotice('model', `Cannot clear · ${error.message}`);
    }
    return true;
  }
  if (typeof selected.value?.providerId !== 'string' || typeof selected.value.model !== 'string') return true;
  if (options.canManage === false && overlay.role !== 'primary') {
    workspace.projection.showNotice('model', 'Specialist roles are managed from the Main conversation.');
    return true;
  }
  try {
    if (overlay.role === 'primary') await workspace.selectRoute(selected.value.providerId, selected.value.model);
    else await workspace.selectRoleModel(overlay.role, selected.value.providerId, selected.value.model);
    await openModelMenu(workspace, storedOptions(overlay, {
      selectedId: selected.id,
      status: savedStatus(overlay.role, selected.value, workspace),
    }));
  } catch (error) {
    workspace.projection.showNotice('model', `Cannot save · ${error.message}`);
  }
  return true;
}

function savedStatus(roleId, value, workspace) {
  const role = ROLES.find((item) => item === roleId);
  const connection = workspace.activeConfig().connectionRecords[value.providerId]?.displayName ?? value.providerId;
  if (roleId === 'primary') {
    const scope = workspace.projection.active()?.role === 'primary'
      ? 'the Main workspace default, which new conversations copy' : 'this conversation only';
    return `Primary now uses ${value.model} · ${connection} for ${scope}.`;
  }
  return `${role ?? roleId} now use ${value.model} · ${connection} in every conversation.`;
}
