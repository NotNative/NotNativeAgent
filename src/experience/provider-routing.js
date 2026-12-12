// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';
import { withPrimaryRoute, withRoleRoute, withRouteSetting, withoutProvider, withoutRoleRoute } from '../provider/route-configuration.js';
import { assertProviderUnused } from './provider-catalog.js';
import { publishWorkspaceConfiguration } from './configuration-publication.js';
import { configurationIntent } from './configuration-intents.js';

const PRIMARY_ROLE = 'primary';
const SCOPES = Object.freeze({ global: 'workspace_global', conversation: 'conversation', default: 'workspace_default' });

// Why: one provider lookup — shape-guarded and own-property only, so a config
// without the map fails with the contract error and prototype keys cannot pass.
function providerProfile(config, providerId) {
  if (!config?.connectionRecords || typeof config.connectionRecords !== 'object'
    || !Object.hasOwn(config.connectionRecords, providerId)) {
    throw new ContractError('provider_missing', `provider ${providerId} is not configured`);
  }
  return config.connectionRecords[providerId];
}

// Why: a model menu pick for a specialist role names both the connection and the exact model, so
// the route pins that pair instead of silently following the connection's default model.
export async function selectWorkspaceRoleModel(workspace, role, providerId, model) {
  if (role === PRIMARY_ROLE) return selectWorkspaceModel(workspace, providerId, model);
  if (typeof model !== 'string' || model.length === 0 || model.length > 256) {
    throw new ContractError('invalid_model', 'model name is required and bounded');
  }
  const active = workspace._active();
  const current = routeConfiguration(active);
  providerProfile(current, providerId);
  workspace._requireMainSpecialistManagement();
  await workspace._publishSpecialistRoutes(withRoleRoute(workspace.config, role, providerId, model),
    configurationIntent('route', { role }));
  return { scope: SCOPES.global, role, providerId, model };
}

export async function selectWorkspaceProviderRole(workspace, role, providerId) {  const active = workspace._active();
  const current = routeConfiguration(active);
  const profile = providerProfile(current, providerId);
  if (role !== PRIMARY_ROLE) {
    workspace._requireMainSpecialistManagement();
    await workspace._publishSpecialistRoutes(withRoleRoute(workspace.config, role, providerId, profile.model), configurationIntent('route', { role }));
    return { scope: SCOPES.global, role, providerId, model: profile.model };
  }
  const sessionNext = withRoleRoute(current, role, providerId, profile.model);
  const scope = await updatePrimaryRoute(workspace, active, sessionNext,
    withRoleRoute(workspace.config, role, providerId, profile.model),
    () => workspace._projectRoute(active.id, sessionNext.config.routes.primary), configurationIntent('route', { role }));
  return { scope, role, providerId, model: profile.model };
}

export async function selectWorkspaceModel(workspace, providerId, model) {
  if (typeof model !== 'string' || model.length === 0 || model.length > 256) {
    throw new ContractError('invalid_model', 'model name is required and bounded');
  }
  const active = workspace._active();
  const current = routeConfiguration(active);
  providerProfile(current, providerId);
  // Why: a pick is conversation-scoped, except in Main, where it also becomes the workspace default
  // that new conversations copy once.
  const sessionNext = withPrimaryRoute(current, providerId, model);
  const scope = await updatePrimaryRoute(workspace, active, sessionNext,
    withPrimaryRoute(workspace.config, providerId, model),
    () => workspace._projectRoute(active.id, sessionNext.config.routes.primary), configurationIntent('route', { role: PRIMARY_ROLE }));
  return { scope, providerId, model };
}

export async function clearWorkspaceProviderRole(workspace, role) {
  // Invariant: the primary route must always keep a provider profile — rejecting
  // here gives the operator the real reason instead of an internal transition error.
  if (role === PRIMARY_ROLE) {
    throw new ContractError('primary_route_required', 'the primary route must keep a provider profile');
  }
  workspace._requireMainSpecialistManagement();
  await workspace._publishSpecialistRoutes(withoutRoleRoute(workspace.config, role), configurationIntent('route', { role }));
  return { scope: SCOPES.global, role, assigned: false };
}

export async function configureWorkspaceProviderRoute(workspace, role, setting, value) {
  const active = workspace._active();
  const current = routeConfiguration(active);
  if (role !== PRIMARY_ROLE) {
    workspace._requireMainSpecialistManagement();
    await workspace._publishSpecialistRoutes(withRouteSetting(workspace.config, role, setting, value), configurationIntent('route', { role, setting }));
    return { scope: SCOPES.global, role, setting, value };
  }
  const sessionNext = withRouteSetting(current, role, setting, value);
  const scope = await updatePrimaryRoute(workspace, active, sessionNext,
    withRouteSetting(workspace.config, role, setting, value), null, configurationIntent('route', { role, setting }));
  return { scope, role, setting, value };
}

async function updatePrimaryRoute(workspace, active, sessionNext, globalNext, project = null, intent = configurationIntent('route', { role: PRIMARY_ROLE })) {
  const activeProjection = workspace.projection.active();
  if (!activeProjection) throw new ContractError('tui_session_missing', 'no active provider route is available');
  const isWorkspaceDefault = activeProjection.role === PRIMARY_ROLE;
  if (isWorkspaceDefault) {
    await publishWorkspaceConfiguration(workspace, [{ session: active, manifest: sessionNext.manifest }], globalNext, intent);
  } else await workspace._updateSession(active, sessionNext.manifest);
  project?.();
  workspace.onChange();
  await workspace._savePoolRecoverable();
  return isWorkspaceDefault ? SCOPES.default : SCOPES.conversation;
}

function routeConfiguration(active) {
  const config = active.engine.pendingConfig ?? active.engine.config;
  if (!config) throw new ContractError('provider_configuration_missing', 'the active provider configuration is unavailable');
  return config;
}

export async function deleteWorkspaceProvider(workspace, id) {
  workspace._requireMainProviderManagement();
  assertProviderUnused(workspace.sessions, workspace.config, id);
  await workspace._publishProviderCatalog(withoutProvider(workspace.config, id));
  return { id, deleted: true };
}
