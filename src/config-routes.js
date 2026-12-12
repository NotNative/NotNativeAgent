// SPDX-License-Identifier: Apache-2.0
// Why: route construction is a cohesive, contract-pinned unit of manifest resolution; keeping it
// out of config.js lets each file stay under the 500-line gate without scattering the semantics.
import { ContractError } from './ids.js';
import { ROLES } from './contracts.js';
import { isRecord } from './values.js';
import { resolveConfigurationScalar as scalar } from './configuration-rules.js';
import { providerRouteDeadlineOverride } from './config-bounds.js';
import { validateEnableThinking, validateReasoningEffort } from './provider/reasoning.js';

const ROUTE_CAPABILITIES = new Set(['streaming', 'tools', 'images', 'structured_output', 'usage', 'cancellation']);

export function buildRoutes(value, profile, profiles, providerMs) {
  const input = isRecord(value) ? value : {}, result = {};
  // Why: a deferred-setup manifest has no connection to route to. Routes still exist so
  // readers find the expected shape; turn execution reports setup_required instead.
  if (Object.keys(profiles).length === 0) return providerlessRoutes(input, providerMs);
  for (const role of ROLES) {
    const route = isRecord(input[role]) ? input[role] : {};
    // Compatibility: a stored route names the connection that serves it. Older documents named
    // the provider that served it, so both keys resolve the same assignment.
    const citations = [route.selection_id, route.connection_id, route.provider_id]
      .filter((item) => item !== undefined && item !== null);
    // Why: disagreeing aliases during a format migration must not silently bind the route
    // to whichever key sorts first; the operator named one connection.
    if (new Set(citations).size > 1) {
      throw new ContractError('route_inheritance_invalid', `route ${role} cites conflicting connection identities`);
    }
    const cited = citations[0] ?? null;
    const assigned = role === 'primary' || cited !== null || (route.model !== undefined && route.model !== null);
    // Compatibility: routes.primary.deadline_ms is a supported setting; the primary
    // deadline canonicalizes through the provider timeout setting, not this override slot.
    const deadlineOverrideMs = role === 'primary' ? null : providerRouteDeadlineOverride(route.deadline_ms);
    const temperatureOverride = scalar('routes.{role}.temperature', route.temperature);
    const inherited = role === 'primary' ? null : result.primary;
    // Invariant: a route that names only a model deliberately inherits the primary's
    // connection (endpoint, zone, credential); that is the documented specialist-route
    // behavior pinned by the route contract tests, not an accident to reject.
    if (!assigned && !inherited) throw new ContractError('route_inheritance_invalid', `route ${role} has no Primary route to inherit`);
    const providerId = assigned ? (cited ?? inherited?.providerId ?? profile.id) : inherited.providerId;
    const model = assigned ? (route.model ?? profiles[providerId]?.model ?? profile.model) : inherited.model;
    // Why: a route selecting the connection's own model inherits its limit. Any other model inherits
    // nothing, because a limit measured for one model never describes another.
    const selected = profiles[providerId];
    const selectionLimits = model === selected?.model;
    result[role] = Object.freeze({
      role, assigned, providerId, model,
      contextLimitBytes: scalar('routes.{role}.context_limit_bytes', route.context_limit_bytes)
        ?? (selectionLimits ? selected?.contextLimitBytes : null) ?? null,
      requiredCapabilities: validateRouteCapabilities(route.required_capabilities),
      temperature: temperatureOverride === null || temperatureOverride === 0 ? null : temperatureOverride, temperatureOverride,
      maxOutputTokens: scalar('routes.{role}.max_output_tokens', route.max_output_tokens),
      budget: scalar('routes.{role}.budget', route.budget),
      reasoningEffort: validateReasoningEffort(route.reasoning_effort), enableThinking: validateEnableThinking(route.enable_thinking),
      deadlineMs: deadlineOverrideMs === null ? providerMs : deadlineOverrideMs || null, deadlineOverrideMs,
    });
    if (!profiles[result[role].providerId]) {
      throw new ContractError('route_profile_missing', `route ${role} references an unavailable provider`);
    }
  }
  return result;
}

function providerlessRoutes(value, providerMs) {
  const input = isRecord(value) ? value : {}, result = {};
  for (const role of ROLES) {
    const route = isRecord(input[role]) ? input[role] : {};
    const cited = [route.selection_id, route.connection_id, route.provider_id]
      .filter((item) => item !== undefined && item !== null)[0] ?? null;
    if (cited !== null) {
      throw new ContractError('route_profile_missing', `route ${role} references an unavailable provider`);
    }
    result[role] = Object.freeze({
      role, assigned: role === 'primary', providerId: null, model: route.model ?? null,
      contextLimitBytes: null, requiredCapabilities: validateRouteCapabilities(route.required_capabilities),
      temperature: null, temperatureOverride: null, maxOutputTokens: null, budget: null,
      reasoningEffort: null, enableThinking: null, deadlineMs: providerMs, deadlineOverrideMs: null,
    });
  }
  return result;
}

export function validateRouteCapabilities(value) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > ROUTE_CAPABILITIES.size
    || value.some((item) => !ROUTE_CAPABILITIES.has(item)) || new Set(value).size !== value.length) {
    throw new ContractError('invalid_route_capability', 'route capability requirements are invalid');
  }
  return Object.freeze([...value]);
}
