// SPDX-License-Identifier: Apache-2.0
// Why: /model is the single place a role's model is chosen. Selection saves and rebuilds the
// same menu with an updated active badge, so several roles can be set in one visit.
import { ContractError } from '../ids.js';
import { modelOverlay } from './model-overlay.js';

const ROLES = Object.freeze(['primary', 'subagent', 'reviewer', 'vision']);

export async function openModelMenu(workspace, options = {}) {
  const projected = workspace.projection.active();
  if (!projected) throw new ContractError('provider_session_missing', 'no active conversation is available');
  const sweep = await sweepModels(workspace);
  workspace.projection.openOverlay(modelOverlay({ config: workspace.activeConfig() }, {
    ...sweep,
    role: options.role ?? 'primary',
    selectedId: options.selectedId,
    status: options.status,
    isMain: projected?.role === 'primary',
    canManage: projected?.role === 'primary',
    inheritRoute: projected?.role === 'primary' ? null : workspace.config?.routes?.primary ?? null,
  }));
}

async function sweepModels(workspace) {
  try {
    // Compatibility: a workspace without the sweep keeps the single-provider discovery path.
    const rows = typeof workspace.modelSweep === 'function' ? await workspace.modelSweep() : [];
    if (rows.length > 0) return { rows, models: [], discoveryError: null };
    return { rows: [], models: await workspace.availableModels(), discoveryError: null };
  } catch (error) {
    return { rows: [], models: [], discoveryError: error.code ?? error.message ?? 'provider unavailable' };
  }
}

export async function handleModelMenuAction(action, workspace) {
  const overlay = workspace.projection.overlay;
  if (overlay?.kind !== 'model') return false;
  if (action.action === 'left' || action.action === 'right') {
    const roles = ROLES;
    const current = Math.max(0, roles.indexOf(overlay.role));
    const next = roles[(current + (action.action === 'left' ? -1 : 1) + roles.length) % roles.length];
    await openModelMenu(workspace, { role: next });
    return true;
  }
  if (['cancel', 'help', 'back'].includes(action.action)) return false;
  if (['history_up', 'history_down'].includes(action.action)) {
    workspace.projection.moveOverlaySelection(action.action === 'history_up' ? -1 : 1);
    return true;
  }
  if (action.action !== 'submit' || !overlay.items?.length) return true;
  const selected = overlay.items[overlay.selected];
  const options = { role: overlay.role, isMain: overlay.isMain, canManage: overlay.canManage };
  if (selected.id === 'settings') return false; // beginProviderRouteSettingsSelection owns this pick.
  if (selected.id === 'retry') { await openModelMenu(workspace, options); return true; }
  if (selected.id === 'inherit') {
    await workspace.usePrimaryRoute();
    await openModelMenu(workspace, { ...options, status: 'Primary copied from Main for this conversation.' });
    return true;
  }
  if (selected.id === 'follow-primary') {
    try {
      await workspace.clearProviderForRole(overlay.role);
      await openModelMenu(workspace, { ...options, status: `${selected.label} · this job now follows the Primary model.` });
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
    await openModelMenu(workspace, {
      ...options, selectedId: selected.id,
      status: savedStatus(overlay.role, selected.value, workspace),
    });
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
