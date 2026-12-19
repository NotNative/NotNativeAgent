// SPDX-License-Identifier: Apache-2.0
import {
  assignProviders, manifestFromConfig, profilesFromManifest,
  withGlobalSpecialistRoutes, withPrimaryRoute, withProvider, withoutProvider, withoutRoleRoute,
  SPECIALIST_ROUTE_ROLES,
} from '../provider/route-configuration.js';
import { resolveManifest } from '../config.js';
import { ContractError } from '../ids.js';
import { publishWorkspaceConfiguration } from './configuration-publication.js';
import { configurationIntent } from './configuration-intents.js';

// Why: one business identifier — onboarding and manifest migration write the same id.
const AUTO_DISCOVERED_PROVIDER_ID = 'auto-discovered-local';

export function providerAdditionPlan(sessions, activeId, globalConfig, input) {
  if (!input || typeof input !== 'object') throw new ContractError('provider_input_invalid', 'provider input is required');
  let next = withProvider(globalConfig, input);
  // Why: guarded like every other accessor here — a malformed global config must fail
  // with the contract error, not a TypeError off Object.keys.
  if (!globalConfig?.connectionRecords || typeof globalConfig.connectionRecords !== 'object') {
    throw new ContractError('provider_input_invalid', 'the global provider catalog is unavailable');
  }
  const ids = Object.keys(globalConfig.connectionRecords);
  if (ids.length !== 1 || ids[0] !== AUTO_DISCOVERED_PROVIDER_ID) {
    return { next, entries: providerCatalogEntries(sessions, next.config) };
  }
  next = withPrimaryRoute(next.config, input.id, input.model);
  // Compat: the bootstrap provider is being retired — a migrated config can still
  // assign it to global specialist routes, so clear those before the deletion or
  // withoutProvider would refuse with provider_in_use.
  for (const role of SPECIALIST_ROUTE_ROLES) {
    if (next.config.routes?.[role]?.providerId === AUTO_DISCOVERED_PROVIDER_ID) {
      next = withoutRoleRoute(next.config, role);
    }
  }
  next = withoutProvider(next.config, AUTO_DISCOVERED_PROVIDER_ID);
  const entries = [];
  for (const session of sessions.values()) {
    if (session.id === activeId) entries.push({ session, manifest: next.manifest, route: next.config.routes.primary });
    else {
      const current = currentSessionConfig(session);
      entries.push({ session, manifest: withProvider(current, input).manifest });
    }
  }
  return { next, entries };
}

export function routePresentation(config, route, prior = {}) {
  const validProvider = route?.providerId === null || typeof route?.providerId === 'string';
  const validModel = route?.model === null || typeof route?.model === 'string';
  if (!route || !validProvider || !validModel) {
    throw new ContractError('provider_route_invalid', 'provider route is unavailable');
  }
  const provider = route.providerId;
  return {
    ...prior, provider, model: route.model,
    endpoint: provider === null ? null : config?.connectionRecords?.[provider]?.endpoint ?? provider,
    ...(config?.launchOverrides?.ephemeral === true ? { temporaryRoute: true } : {}),
  };
}

export function providerCatalogEntries(sessions, catalogConfig) {
  const entries = [];
  for (const session of sessions.values()) {
    const current = currentSessionConfig(session);
    const synchronized = withGlobalSpecialistRoutes(resolveCatalog(current, catalogConfig), catalogConfig);
    entries.push({ session, manifest: synchronized.manifest });
  }
  return entries;
}

export function specialistRouteEntries(sessions, globalConfig) {
  return [...sessions.values()].map((session) => {
    const current = currentSessionConfig(session);
    return { session, manifest: withGlobalSpecialistRoutes(current, globalConfig).manifest };
  });
}

export function assertProviderUnused(sessions, globalConfig, id) {
  // Why: shared role vocabulary — a new specialist role must be covered by this
  // guard automatically, not skipped because a local list forgot it.
  const globalRoles = SPECIALIST_ROUTE_ROLES.filter((role) => {
    const route = globalConfig?.routes?.[role];
    return route?.providerId === id && route.assigned !== false;
  });
  if (globalRoles.length > 0) {
    throw new ContractError('provider_in_use', `provider ${id} is assigned to global ${globalRoles.join(', ')}`);
  }
  for (const session of sessions.values()) {
    const config = currentSessionConfig(session);
    if (config.routes?.primary?.providerId === id) {
      throw new ContractError('provider_in_use', `provider ${id} is the primary route in ${session.name}`);
    }
    // Why: sessions can hold conversation-scoped specialist assignments — a provider
    // used only as a session's reviewer/subagent/vision route is still in use.
    for (const role of SPECIALIST_ROUTE_ROLES) {
      if (config.routes?.[role]?.providerId === id && config.routes[role].assigned !== false) {
        throw new ContractError('provider_in_use', `provider ${id} is the ${role} route in ${session.name}`);
      }
    }
  }
}


function resolveCatalog(current, catalogConfig) {
  const manifest = manifestFromConfig(current);
  const catalogManifest = manifestFromConfig(catalogConfig);
  const currentProviders = profilesFromManifest(manifest);
  const primaryProviderId = current.routes?.primary?.providerId;
  // Why: a deferred providerless conversation has a null primary route, and the first catalog
  // provider added to it becomes its primary rather than failing synchronization.
  if (primaryProviderId !== null && typeof primaryProviderId !== 'string') {
    throw new ContractError('primary_route_required', 'current provider catalog has no primary route');
  }
  const merged = profilesFromManifest(catalogManifest);
  const known = new Set(merged.map((provider) => provider.id));
  // Why: carry over every provider a live session route still names — dropping a
  // session-local specialist provider would leave the route unresolvable after the merge.
  const referenced = new Set(Object.values(current.routes ?? {})
    .map((route) => route?.providerId).filter((providerId) => typeof providerId === 'string'));
  for (const provider of currentProviders) {
    if (referenced.has(provider.id) && !known.has(provider.id)) merged.push(provider);
  }
  assignProviders(manifest, merged);
  return resolveManifest(manifest);
}

function currentSessionConfig(session) {
  const config = session?.engine?.pendingConfig ?? session?.engine?.config;
  if (!config) throw new ContractError('session_engine_unavailable', 'session provider configuration is unavailable');
  return config;
}

// Why: the publication wrappers live beside the catalog entries they consume; the workspace
// class delegates to them so experience-engine.js stays under the 500-line gate.
export async function publishProviderCatalog(workspace, next) {
  const entries = providerCatalogEntries(workspace.sessions, next.config);
  await publishWorkspaceConfiguration(workspace, entries, next, configurationIntent('provider'));
  for (const { session } of entries) {
    projectSessionRoute(workspace, session.id, (session.engine.pendingConfig ?? session.engine.config).routes.primary);
  }
  workspace.onChange();
  await workspace._savePoolRecoverable();
}

export async function publishSpecialistRoutes(workspace, next, intent) {
  const entries = specialistRouteEntries(workspace.sessions, next.config);
  await publishWorkspaceConfiguration(workspace, entries, next, intent);
  workspace.onChange();
  await workspace._savePoolRecoverable();
}

export function projectSessionRoute(workspace, sessionId, route) {
  const projected = workspace.projection.sessions.get(sessionId);
  const session = workspace.sessions.get(sessionId);
  const config = session?.engine.pendingConfig ?? session?.engine.config;
  if (projected) projected.metadata = routePresentation(config, route, projected.metadata);
}
