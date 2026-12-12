// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';
import { ROLES } from './contracts.js';
import { resolve } from 'node:path';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { validateKeyBindings } from './experience/key-bindings.js';
import { validateNestedManifestKeys } from './configuration-shape.js';
import { providerRouteDeadlineOverride,
  providerTimeouts, semanticReviewTimeout, telemetryDestination } from './config-bounds.js';
import { resolveContextLimits } from './config-context.js';
import { resolveConfigurationScalar as scalar } from './configuration-rules.js';
import { MANIFEST_KEYS } from './configuration-keys.js';
import { validateAllowedTools, validateHostIdentity } from './execution-policy.js';
import { skillGrantDigest, validateHostedSkills } from './skill-registry.js';
import { migrateRoutingInheritance, storedManifestShape, CONNECTION_FORMAT_VERSION } from './persistence/manifest-migration.js';
import { validateConnections as connectionsFor } from './provider/connection-validation.js';
import { validateDream } from './dream-config.js';
import { validateEnableThinking, validateReasoningEffort } from './provider/reasoning.js';
import { providerToolCallMode } from './provider/tool-call-mode.js';
import { credentialReference, credentialTarget, normalizeCredentialBinding, validateCredentialHeaders } from './credential-bindings.js';
import { isRecord } from './values.js';
import { deepFreeze } from './values.js';
const TRUST_ZONES = new Set(['loopback', 'private_network', 'public_network']), ROUTE_CAPABILITIES = new Set(['streaming', 'tools', 'images', 'structured_output', 'usage', 'cancellation']);
const PRINCIPAL_IDS = Object.freeze({ host: 'authenticated-stdio-host', localOperator: 'authenticated-local-operator' }), MAX_MISSION_OUTCOME_BYTES = 131_072;
const MISSION_EFFECTS = new Set(['read_only', 'reversible', 'irreversible', 'unknown']), MISSION_CONDITIONS = new Set([
  'review_denial', 'provider_failure', 'tool_failure', 'unknown_effect', 'cancellation',
  'budget_exhaustion', 'expiration', 'disconnect',
]);
const KNOWN_KEYS = new Set(MANIFEST_KEYS);
function manifestWarnings(manifest) {
  return [...validateManifestKeys(manifest), ...validateNestedManifestKeys(manifest)];
}
export function resolveManifest(manifest = {}, options = {}) {
  if (!isRecord(manifest)) throw new ContractError('invalid_manifest', 'manifest must be an object');
  assertManifestVersion(manifest.format_version);
  manifest = storedManifestShape(manifest);
  rejectReviewOverrides(manifest);
  const warnings = manifestWarnings(manifest);
  const profiles = validateProviders(manifest);
  const profile = Object.values(profiles)[0];
  const persistence = manifest.persistence ?? 'durable';
  if (!['durable', 'ephemeral'].includes(persistence)) {
    throw new ContractError('invalid_persistence', 'persistence must be durable or ephemeral');
  }
  const { providerMs, providerOverrideMs, firstTokenMs, firstTokenOverrideMs, idleMs, idleOverrideMs } = providerTimeouts(manifest);
  const connectMs = scalar('provider_connect_timeout_ms', manifest.provider_connect_timeout_ms);
  const semanticReviewMs = semanticReviewTimeout(manifest, providerMs);
  const approvalMs = scalar('approval_timeout_ms', manifest.approval_timeout_ms);
  const providerConcurrency = scalar('provider_concurrency', manifest.provider_concurrency);
  const providerQueueLimit = scalar('provider_queue_limit', manifest.provider_queue_limit);
  const toolConcurrency = scalar('tool_concurrency', manifest.tool_concurrency);
  const persistenceFlushMs = scalar('persistence_flush_timeout_ms', manifest.persistence_flush_timeout_ms);
  const shutdownMs = scalar('shutdown_timeout_ms', manifest.shutdown_timeout_ms);
  const routes = buildRoutes(manifest.routes, profile, profiles, providerMs);
  const context = resolveContextLimits(manifest);
  const skills = validateManifestSkills(manifest.skills, options);
  const executionManifest = validateExecutionManifest(manifest, options, routes, profiles, skills);
  const attachments = validateAttachments(manifest.attachments);
  const memory = validateMemory(manifest.memory);
  const dream = validateDream(manifest.dream, executionManifest);
  const mcpServers = validateMcpServers(manifest.mcp_servers);
  const recovery = validateRecovery(manifest.recovery);
  return deepFreeze({
    version: 1,
    persistence,
    connectionRecords: profiles,
    providerless: Object.keys(profiles).length === 0,
    routes,
    applicationPolicy: stringOrEmpty(manifest.application_system_prompt),
    skills: executionManifest && !executionManifest.allowedCapabilities.includes('skills') ? Object.freeze([]) : skills,
    mission: validateMission(manifest.mission, options.missionPrincipal),
    workspaceRoot: workspaceRootOf(manifest),
    attachments: capabilityConfig(attachments, executionManifest, 'attachments'),
    memory: capabilityConfig(memory, executionManifest, 'memory'),
    dream,
    mcpServers: executionManifest && !executionManifest.allowedCapabilities.includes('mcp')
      ? mcpServers.map((server) => ({ ...server, enabled: false })) : mcpServers,
    limits: {
      providerMs, providerOverrideMs, connectMs, firstTokenMs, firstTokenOverrideMs,
      idleMs, idleOverrideMs, semanticReviewMs, approvalMs,
      providerConcurrency, providerQueueLimit, toolConcurrency, persistenceFlushMs, shutdownMs,
      maxOutputBytes: 2_097_152, maxModelSteps: recovery.maxModelSteps, turnWallClockMs: recovery.turnWallClockMs,
      ...context, maxSteering: 32,
    },
    provenance: options.principal ?? PRINCIPAL_IDS.localOperator,
    executionManifest,
    reviewerLedger: validateReviewerLedger(manifest.reviewer_ledger),
    recovery,
    warnings,
    tui: validateTui(manifest.tui),
    telemetry: validateTelemetry(manifest.telemetry),
  });
}
function validateRecovery(value) {
  const input = isRecord(value) ? value : {};
  const maxModelSteps = scalar('recovery.max_model_steps', input.max_model_steps);
  const localLimit = scalar('recovery.local_retry_limit', input.local_retry_limit);
  const turnWallClockMs = scalar('recovery.turn_wall_clock_ms', input.turn_wall_clock_ms);
  const ladder = input.ladder ?? ['nudge', 'compact', 'compact', 'compact'];
  if (!Array.isArray(ladder) || ladder.length < localLimit - 1 || ladder.length > 4
    || ladder.some((item) => !['nudge', 'compact'].includes(item))) {
    throw new ContractError('recovery_config_invalid', 'recovery ladder must provide one to four supported bounded actions');
  }
  return { maxModelSteps, localLimit, turnWallClockMs, ladder: ladder.slice(0, localLimit - 1) };
}
function validateReviewerLedger(value) {
  const input = isRecord(value) ? value : {};
  if (Object.keys(input).some((key) => key !== 'retention_entries')) {
    throw new ContractError('reviewer_ledger_config_invalid', 'reviewer_ledger contains an unknown setting');
  }
  return { retentionEntries: scalar('reviewer_ledger.retention_entries', input.retention_entries) };
}
function validateManifestSkills(value, options) {
  if (value === undefined) return Object.freeze([]);
  if (options.principal !== PRINCIPAL_IDS.host) {
    throw new ContractError('hosted_skills_forbidden', 'only an authenticated headless host may supply inline skills');
  }
  return validateHostedSkills(value);
}
function validateExecutionManifest(manifest, options, routes, profiles, skills) {
  const supplied = manifest.allowed_capabilities !== undefined || manifest.allowed_tools !== undefined
    || manifest.disconnect_policy !== undefined || manifest.skills !== undefined;
  if (!options.executionManifestId && !supplied) return null;
  if (options.principal !== PRINCIPAL_IDS.host) {
    throw new ContractError('execution_manifest_forbidden', 'only an authenticated headless host may supply execution policy');
  }
  const allowed = manifest.allowed_capabilities ?? ['tools', 'steering', 'attachments', 'memory', 'mcp', 'skills'];
  const known = new Set(['tools', 'steering', 'attachments', 'memory', 'mcp', 'skills']);
  if (!Array.isArray(allowed) || allowed.length > known.size
    || allowed.some((item) => typeof item !== 'string' || !known.has(item)) || new Set(allowed).size !== allowed.length) {
    throw new ContractError('execution_capabilities_invalid', 'allowed_capabilities contains an invalid or duplicate capability');
  }
  const disconnectPolicy = manifest.disconnect_policy ?? 'cancel';
  if (disconnectPolicy !== 'cancel') {
    throw new ContractError('disconnect_policy_unsupported', 'only cancel-on-disconnect is supported');
  }
  const primary = routes.primary;
  const provider = profiles[primary.providerId];
  const allowedTools = validateAllowedTools(manifest.allowed_tools);
  return {
    id: options.executionManifestId, hostOrigin: options.hostOrigin ?? 'stdio-parent',
    principal: options.principal, hostIdentity: validateHostIdentity(options.hostIdentity),
    allowedCapabilities: [...allowed], allowedTools, disconnectPolicy,
    workspaceRoot: workspaceRootOf(manifest),
    persistence: manifest.persistence ?? 'durable', configurationVersion: 1,
    primaryRoute: {
      providerId: primary.providerId, model: primary.model, endpoint: provider.endpoint,
      trustZone: provider.trustZone, credentialRef: credentialReference(provider.credential),
    },
    applicationPolicy: {
      present: typeof manifest.application_system_prompt === 'string' && manifest.application_system_prompt.length > 0,
      sha256: createHash('sha256').update(stringOrEmpty(manifest.application_system_prompt)).digest('hex'),
    },
    skillGrant: skillGrantDigest(skills),
  };
}
function capabilityConfig(value, executionManifest, capabilityName) {
  if (!executionManifest || executionManifest.allowedCapabilities.includes(capabilityName)) return value;
  return Object.freeze({ ...value, enabled: false, required: false });
}
export function migrateManifestDocument(manifest) {
  if (!isRecord(manifest)) throw new ContractError('invalid_manifest', 'manifest must be an object');
  assertManifestVersion(manifest.format_version);
  return migrateRoutingInheritance(manifest);
}
function assertManifestVersion(value) {
  if (value === undefined || value === 1 || value === CONNECTION_FORMAT_VERSION) return;
  if (Number.isInteger(value) && value > CONNECTION_FORMAT_VERSION) {
    throw new ContractError('manifest_version_future',
      `configuration format ${value} is newer than supported format ${CONNECTION_FORMAT_VERSION}`);
  }
  throw new ContractError('manifest_version_invalid',
    `configuration format_version must be the integer 1 or ${CONNECTION_FORMAT_VERSION}`);
}
function validateProviders(manifest) {
  // Why: a stored connection owns the endpoint and the credential; a stored selection owns
  // one model on that connection. One connection can carry several selections, so two models
  // on one endpoint no longer need two stored records.
  if (Array.isArray(manifest.connections)) return validateConnections(manifest);
  // Why: an explicit deferred-setup marker permits a providerless document; the validator's
  // one-to-sixteen invariant still rejects an empty manifest that never declared deferral.
  if (manifest.provider_setup === 'deferred') return validateConnections(manifest);
  if (!Array.isArray(manifest.providers) && manifest.provider === undefined) {
    throw new ContractError('missing_provider', 'manifest requires a connection or connections array');
  }
  const values = Array.isArray(manifest.providers) ? manifest.providers : [manifest.provider];
  if (values.length === 0 || values.length > 16) {
    throw new ContractError('invalid_providers', 'one to sixteen providers are required');
  }
  const result = Object.create(null);
  for (const value of values) {
    const profile = validateProvider(value);
    if (Object.hasOwn(result, profile.id)) throw new ContractError('duplicate_provider', `duplicate provider ${profile.id}`);
    result[profile.id] = profile;
  }
  return result;
}
function validateConnections(manifest) {
  // Why: the connection and selection records have their own module so this reader stays one
  // cohesive file; the validator receives the shared scalar and capability helpers it depends on.
  return connectionsFor(manifest, {
    parseEndpoint, endpointZone, trustZones: TRUST_ZONES, scalar, capability,
  });
}
function validateProvider(value) {
  if (!isRecord(value)) throw new ContractError('missing_provider', 'manifest provider is required');
  if (value.id !== undefined && (typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(value.id))) {
    throw new ContractError('provider_id_invalid', 'provider id must use one to 64 letters, numbers, underscores, or hyphens');
  }
  const endpoint = parseEndpoint(value.endpoint);
  const expectedZone = endpointZone(endpoint);
  if (!TRUST_ZONES.has(value.trust_zone) || value.trust_zone !== expectedZone) {
    throw new ContractError('invalid_trust_zone', `endpoint requires trust zone ${expectedZone}`);
  }
  if (typeof value.model !== 'string' || value.model.length === 0 || value.model.length > 256) {
    throw new ContractError('invalid_model', 'provider model is required and bounded');
  }
  const credentialEnv = optionalString(value.credential_env), credential = normalizeCredentialBinding(value.credential, credentialEnv);
  return {
    id: typeof value.id === 'string' ? value.id : 'manifest-primary',
    displayName: optionalString(value.display_name) ?? (typeof value.id === 'string' ? value.id : 'Manifest primary'),
    endpoint: endpoint.href.replace(/\/$/u, ''),
    model: value.model,
    trustZone: value.trust_zone,
    credential, credentialEnv: credential?.source === 'environment' ? credential.name : undefined,
    contextLimitBytes: scalar('providers[*].context_limit_bytes', value.context_limit_bytes),
    outputLimitTokens: scalar('providers[*].output_limit_tokens', value.output_limit_tokens),
    // Why a per-provider declared concurrency ceiling: the operator's hard bound
    // on a route. The shared scheduler treats it as a cap over every other
    // capacity source; a provider or measurement may go lower, never higher.
    concurrencyLimit: scalar('providers[*].concurrency_limit', value.concurrency_limit),
    toolCallMode: providerToolCallMode(value.tool_call_mode),
    capabilities: Object.freeze({
      streaming: true,
      tools: capability(value.capabilities?.tools),
      images: capability(value.capabilities?.images),
      structuredOutput: capability(value.capabilities?.structured_output),
      usage: capability(value.capabilities?.usage),
      cancellation: capability(value.capabilities?.cancellation),
    }),
  };
}
function validateManifestKeys(manifest) {
  const warnings = [];
  // Why: a narrower, top-level-only screening pattern, deliberately divergent from the
  // nested shape walk's secret-flavoured list: at the document top level unknown
  // secret-flavoured keys are ordinary warnings (pinned by configuration-keys.test.js,
  // 'future_secret'), while inside nested records they fail closed. Word-boundary
  // aligned so 'preview_max_bytes' and 'interview_mode' stay warnings at both layers.
  const securityTokens = /(?:^|_)(?:review|permission|ledger|revalid|approv|security|sandbox)[a-z]*(?:_|$)/iu;
  for (const key of Object.keys(manifest)) {
    if (KNOWN_KEYS.has(key)) continue;
    if (securityTokens.test(key)) {
      throw configurationError('unknown_security_key', `unknown security-relevant manifest key ${key}`, key);
    }
    warnings.push(`unknown manifest key ignored: ${key}`);
  }
  return warnings;
}
function validateTui(value) {
  const input = isRecord(value) ? value : {};
  const bindings = isRecord(input.key_bindings) ? { ...input.key_bindings } : {};
  for (const [action, key] of Object.entries(bindings)) {
    if (!/^[a-z_]{1,32}$/u.test(action) || typeof key !== 'string' || key.length > 32) {
      throw new ContractError('invalid_key_binding', 'TUI key binding is invalid');
    }
  }
  validateKeyBindings(bindings);
  return { reducedMotion: input.reduced_motion === true, color: input.color !== false, keyBindings: bindings };
}
function validateTelemetry(value) {
  const input = isRecord(value) ? value : {};
  const enabled = input.enabled === true;
  if (enabled && typeof input.destination !== 'string') {
    throw new ContractError('telemetry_destination_required', 'enabled telemetry requires an explicit destination');
  }
  const destination = enabled ? telemetryDestination(input.destination) : null;
  return { enabled, destination, retention: enabled ? optionalString(input.retention) : null };
}
function buildRoutes(value, profile, profiles, providerMs) {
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
function validateAttachments(value) {
  const input = isRecord(value) ? value : {};
  return {
    enabled: input.enabled !== false,
    maxBytes: scalar('attachments.max_bytes', input.max_bytes),
    retain: input.retain !== false,
  };
}
function validateMemory(value) {
  const input = isRecord(value) ? value : {};
  return {
    enabled: input.enabled !== false,
    required: input.required === true,
    timeoutMs: scalar('memory.timeout_ms', input.timeout_ms),
    maxItems: scalar('memory.max_items', input.max_items),
    maxBytes: scalar('memory.max_bytes', input.max_bytes),
  };
}
function validateMcpServers(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) {
    throw new ContractError('invalid_mcp_config', 'mcp_servers must be an array of at most sixteen entries');
  }
  const ids = new Set();
  return value.map((entry) => {
    // Why: the id must be a string before the pattern check; a coerced numeric id would
    // pass the pattern and then never match its own string form in downstream lookups.
    if (!isRecord(entry) || typeof entry.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(entry.id) || ids.has(entry.id)) {
      throw new ContractError('invalid_mcp_config', 'MCP server ids must be unique safe identifiers');
    }
    ids.add(entry.id);
    return validateMcpServer(entry);
  });
}
function validateMcpServer(entry) {
  if (!['stdio', 'streamable_http'].includes(entry.transport)) {
    throw new ContractError('invalid_mcp_transport', 'MCP transport must be stdio or streamable_http');
  }
  // Why: credential and header validation run before the timeout scalars; a malformed
  // credential must be reported even when the timeout value is also invalid.
  const credentialEnv = optionalString(entry.credential_env), credential = normalizeCredentialBinding(entry.credential, credentialEnv);
  const target = credentialTarget(optionalString(entry.credential_target));
  const timeoutMs = scalar('mcp_servers[*].timeout_ms', entry.timeout_ms);
  const common = {
    id: entry.id, transport: entry.transport, enabled: entry.enabled === true,
    timeoutMs,
    connectTimeoutMs: scalar('mcp_servers[*].connect_timeout_ms', entry.connect_timeout_ms, timeoutMs),
    listTimeoutMs: scalar('mcp_servers[*].list_timeout_ms', entry.list_timeout_ms, timeoutMs),
    callTimeoutMs: scalar('mcp_servers[*].call_timeout_ms', entry.call_timeout_ms, timeoutMs),
    shutdownTimeoutMs: scalar('mcp_servers[*].shutdown_timeout_ms', entry.shutdown_timeout_ms),
    effects: isRecord(entry.tool_effects) ? { ...entry.tool_effects } : {},
    credential, credentialEnv: credential?.source === 'environment' ? credential.name : undefined,
    credentialTarget: target,
    headerEnv: validateHeaderEnvironment(entry.header_env),
    headerCredentials: validateCredentialHeaders(entry.header_credentials),
    trusted: entry.trusted === true,
    protocolVersion: entry.protocol_version ?? '2026-07-28',
  };
  if (entry.transport === 'stdio') {
    if (typeof entry.command !== 'string' || entry.command.length === 0) {
      throw new ContractError('invalid_mcp_command', 'stdio MCP requires an explicit command');
    }
    return { ...common, command: entry.command, args: stringArray(entry.args), cwd: optionalString(entry.cwd) };
  }
  const endpoint = parseEndpoint(entry.endpoint, 'MCP server');
  assertCredentialTransport(endpoint, credential, 'MCP server');
  return { ...common, endpoint: endpoint.href };
}
function validateHeaderEnvironment(value) {
  if (value === undefined) return {};
  if (!isRecord(value) || Object.keys(value).length > 16) {
    throw new ContractError('invalid_mcp_headers', 'MCP header_env must be an object with at most sixteen entries');
  }
  const result = {};
  for (const [header, environmentName] of Object.entries(value)) {
    if (!/^[A-Za-z0-9-]{1,64}$/u.test(header) || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(environmentName)) {
      throw new ContractError('invalid_mcp_headers', 'MCP header_env entries must map safe header names to environment variables');
    }
    if (['authorization', 'content-type', 'accept', 'mcp-protocol-version'].includes(header.toLowerCase())) {
      throw new ContractError('invalid_mcp_headers', `MCP header ${header} is reserved`);
    }
    result[header] = environmentName;
  }
  return result;
}
function stringArray(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || value.some((item) => typeof item !== 'string')) {
    throw new ContractError('invalid_mcp_args', 'MCP args must be a bounded string array');
  }
  return [...value];
}
function capability(value) {
  if (value === true) return true;
  if (value === false) return false;
  return 'unknown';
}
function validateRouteCapabilities(value) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > ROUTE_CAPABILITIES.size
    || value.some((item) => !ROUTE_CAPABILITIES.has(item)) || new Set(value).size !== value.length) {
    throw new ContractError('invalid_route_capability', 'route capability requirements are invalid');
  }
  return Object.freeze([...value]);
}
function validateMission(value, principal) {
  if (value === undefined) return null;
  if (principal !== PRINCIPAL_IDS.host) {
    throw new ContractError('mission_authority_forbidden', 'only an authenticated headless host may supply mission authority');
  }
  if (!isRecord(value) || typeof value.outcome !== 'string' || value.outcome.length === 0) {
    throw new ContractError('invalid_mission', 'mission requires an intended outcome');
  }
  // Why: the identity fields must be strings before the pattern check; RegExp.test
  // coerces, so a numeric id would pass here and then never match a string comparison
  // downstream — a revocation check that fails open.
  if (typeof value.id !== 'string' || typeof value.revocation_id !== 'string'
    || !/^[A-Za-z0-9_-]{1,128}$/u.test(value.id) || !/^[A-Za-z0-9_-]{1,128}$/u.test(value.revocation_id)) {
    throw new ContractError('invalid_mission', 'mission and revocation identities must be bounded safe identifiers');
  }
  const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
  const notBefore = isoTimestamp.test(value.not_before ?? '') ? Date.parse(value.not_before) : Number.NaN;
  const expiresAt = isoTimestamp.test(value.expires_at ?? '') ? Date.parse(value.expires_at) : Number.NaN;
  if (!Number.isFinite(notBefore) || !Number.isFinite(expiresAt) || notBefore >= expiresAt) {
    throw new ContractError('invalid_mission', 'mission requires an ordered not_before and expires_at schedule');
  }
  const bounds = isRecord(value.bounds) ? value.bounds : {};
  const allowed = new Set(['max_turns', 'max_tool_calls', 'max_duration_ms']);
  if (Object.keys(bounds).some((key) => !allowed.has(key))) throw new ContractError('invalid_mission', 'mission resource bounds are invalid');
  const resources = missionStrings(value.resources, 'resources', 32, /^[A-Za-z0-9_.:-]{1,128}$/u);
  // Why: the target bound is in bytes, not code units, and the pattern admits line
  // terminators: a target may be a multi-line statement, and the byte bound matches
  // the semantics used for the mission outcome above.
  const targets = missionStrings(value.targets, 'targets', 128, /^[\s\S]{1,4096}$/u, null, false, 4_096);
  const sideEffects = missionStrings(value.side_effects, 'side_effects', MISSION_EFFECTS.size, null, MISSION_EFFECTS);
  const credentialRefs = missionStrings(value.credential_refs, 'credential_refs', 64, /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, null, true);
  const termination = isRecord(value.termination) ? value.termination : null;
  if (!termination || Object.keys(termination).some((key) => !['suspend_on', 'terminate_on'].includes(key))) {
    throw new ContractError('invalid_mission', 'mission requires bounded suspension and termination conditions');
  }
  const suspendOn = missionStrings(termination.suspend_on, 'termination.suspend_on', MISSION_CONDITIONS.size, null, MISSION_CONDITIONS, true);
  const terminateOn = missionStrings(termination.terminate_on, 'termination.terminate_on', MISSION_CONDITIONS.size, null, MISSION_CONDITIONS);
  for (const required of ['budget_exhaustion', 'expiration', 'disconnect']) {
    if (!terminateOn.includes(required)) throw new ContractError('invalid_mission', `mission termination must include ${required}`);
  }
  if (Buffer.byteLength(value.outcome, 'utf8') > MAX_MISSION_OUTCOME_BYTES) {
    throw new ContractError('invalid_mission', 'mission outcome exceeds its supported bound');
  }
  return {
    id: value.id, outcome: value.outcome, revocationId: value.revocation_id,
    resources, targets, sideEffects, credentialRefs,
    schedule: { notBefore: new Date(notBefore).toISOString(), expiresAt: new Date(expiresAt).toISOString() },
    expiresAt: new Date(expiresAt).toISOString(),
    bounds: {
      maxTurns: scalar('mission.bounds.max_turns', bounds.max_turns),
      maxToolCalls: scalar('mission.bounds.max_tool_calls', bounds.max_tool_calls),
      maxDurationMs: scalar('mission.bounds.max_duration_ms', bounds.max_duration_ms),
    },
    termination: { suspendOn, terminateOn },
    provenance: principal,
  };
}
function missionStrings(value, field, maximum, pattern = null, choices = null, allowEmpty = false, maxBytes = null) {
  if (!Array.isArray(value) || value.length > maximum || (!allowEmpty && value.length === 0)
    || value.some((item) => typeof item !== 'string' || (pattern && !pattern.test(item))
      || (choices && !choices.has(item)) || (maxBytes !== null && Buffer.byteLength(item, 'utf8') > maxBytes))
    || new Set(value).size !== value.length) {
    throw new ContractError('invalid_mission', `mission ${field} must be a bounded unique list`);
  }
  return Object.freeze([...value]);
}
function rejectReviewOverrides(manifest) {
  const forbidden = ['skip_review', 'disable_review', 'permission_mode', 'review_history'];
  for (const key of forbidden) {
    if (Object.hasOwn(manifest, key)) throw configurationError('review_floor_violation', `${key} is forbidden`, key);
  }
}
function configurationError(code, message, key) {
  const error = new ContractError(code, message);
  error.configurationKey = key;
  return error;
}
function parseEndpoint(value, label = 'provider') {
  let url;
  try {
    url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('scheme');
    // Security: the URL is kept verbatim, including any query string, on purpose: an
    // operator may carry a per-endpoint token in the query, and downstream surfaces
    // (integration MCP inventory, diagnostics) own its redaction; this reader rejects
    // userinfo credentials because those never have a redaction path.
    if (url.username || url.password) throw new Error('credentials');
  } catch {
    throw new ContractError('invalid_endpoint', `${label} endpoint must be credential-free HTTP(S)`);
  }
  return url;
}

// Security: plaintext is accepted for loopback and private-network endpoints — a
// local-first LAN provider or MCP server stays inside the network boundary the
// operator already grants, so a credential on it never crosses that boundary. A
// public-network endpoint leaves the host, so a credential on it requires https.
function assertCredentialTransport(url, credential, label) {
  if (credential && url.protocol !== 'https:' && endpointZone(url) === 'public_network') {
    throw new ContractError('invalid_endpoint', `${label} endpoint requires https on a public network when a credential is configured`);
  }
}

export function endpointZone(url) {
  const raw = url.hostname.toLowerCase();
  // Why: URL.hostname keeps the brackets of an IPv6 literal; isIP answers 0 for them,
  // so every bracketed address would be misread as a public DNS name.
  const host = (raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw).replace(/\.$/u, '');
  if (host === 'localhost') return 'loopback';
  const family = isIP(host);
  if (family === 4) return ipv4Zone(host);
  if (family === 6) return ipv6Zone(host);
  // Security: a hostname that starts with private-IP digits is still a public hostname;
  // DNS classification cannot distinguish an internal name from an Internet one.
  // A single-label name or an mDNS name is different: neither can be a public DNS
  // name — single-label names resolve through the operator's own resolver
  // infrastructure (LLMNR, NetBIOS, mDNS, or its suffix search), and `.local` is
  // link-local multicast DNS by protocol. Both stay inside the network the
  // operator's resolver already serves.
  if (host.endsWith('.local') || !host.includes('.')) return 'private_network';
  return 'public_network';
}

function ipv4Zone(host) {
  const [first, second] = host.split('.').map(Number);
  if (first === 127 || first === 0) return 'loopback';
  if (first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31
    // Link-local carries the cloud-metadata endpoint; CGNAT space is carrier-internal.
    || first === 169 && second === 254 || first === 100 && second >= 64 && second <= 127) {
    return 'private_network';
  }
  return 'public_network';
}

function ipv6Zone(host) {
  const groups = expandIPv6(host);
  if (!groups) return 'public_network';
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return 'loopback';
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) return 'loopback';
  // IPv4-mapped (::ffff:a.b.c.d): classify by the embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return ipv4Zone(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }
  // fe80::/10 link-local and fc00::/7 unique-local reach private networks.
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xfe00) === 0xfc00) return 'private_network';
  return 'public_network';
}

function expandIPv6(host) {
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0].split(':');
  const right = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
  if (halves.length < 2 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length > 7) return null;
  const middle = halves.length === 2 ? new Array(8 - left.length - right.length).fill(0) : [];
  const groups = [...left, ...middle, ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}
function optionalString(value) { return typeof value === 'string' && value.length > 0 ? value : null; }
// Why: one normalization for the authority boundary and the runtime root; duplicated
// inline expressions could let the execution manifest and the runtime disagree about
// which directory is the workspace.
function workspaceRootOf(manifest) {
  return resolve(optionalString(manifest.workspace_root) ?? process.cwd());
}
function stringOrEmpty(value) {
  return typeof value === 'string' ? value : '';
}
