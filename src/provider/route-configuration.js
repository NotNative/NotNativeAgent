// SPDX-License-Identifier: Apache-2.0
import { resolveManifest } from '../config.js';
import { ContractError } from '../ids.js';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { withManifestLock, readLockedManifestSnapshot, transactLockedManifest } from '../persistence/manifest-transaction.js';
import { backupManifestSnapshot } from './manifest-backup.js';
import { OUTPUT_HEADROOM_VERSION } from '../reliability/output-headroom.js';
import { credentialManifest } from '../credential-bindings.js';
import { isRecord } from '../values.js';
import {
  providersManifest as storedRecords, profilesFromManifest as flatRecords, legacyProviderRows as flatRows,
} from './connection-records.js';
import { CONNECTION_FORMAT_VERSION } from '../persistence/manifest-migration.js';

export const SPECIALIST_ROUTE_ROLES = Object.freeze(['subagent', 'reviewer', 'vision']);
export function manifestFromConfig(config) {
  const providers = providersManifest(config.connectionRecords);
  const providerless = Object.keys(config.connectionRecords ?? {}).length === 0;
  return compact({
    format_version: CONNECTION_FORMAT_VERSION,
    manifest_connection_version: 1,
    routing_inheritance_version: 1,
    output_headroom_version: OUTPUT_HEADROOM_VERSION,
    persistence: config.persistence,
    // Why: a providerless configuration is only valid with the explicit deferred marker;
    // dropping it on a config-to-manifest round trip makes every Console start fail validation.
    provider_setup: providerless ? 'deferred' : undefined,
    ...providers,
    // Compatibility: surfaces that read a flat provider row keep working while the stored document
    // holds connections and selections. This projection is derived, never read back or persisted.
    providers: flatRows(config.connectionRecords, compact, providerCapabilitiesManifest, credentialManifest),
    routes: routeManifests(config.routes),
    application_system_prompt: config.applicationPolicy || undefined,
    skills: config.executionManifest ? config.skills?.map((item) => ({
      id: item.id, version: item.version, description: item.description, invocation: item.invocation,
      body: item.body, source: item.source, requires_tools: [...item.requiresTools],
    })) : undefined,
    mission: config.mission ?? undefined,
    allowed_capabilities: config.executionManifest?.allowedCapabilities,
    allowed_tools: config.executionManifest?.allowedTools ?? undefined,
    disconnect_policy: config.executionManifest?.disconnectPolicy,
    workspace_root: config.workspaceRoot,
    provider_timeout_ms: config.limits.providerOverrideMs ?? undefined,
    provider_connect_timeout_ms: config.limits.connectMs,
    first_token_timeout_ms: config.limits.firstTokenOverrideMs ?? undefined,
    idle_timeout_ms: config.limits.idleOverrideMs ?? undefined,
    semantic_review_timeout_ms: config.limits.semanticReviewMs,
    approval_timeout_ms: config.limits.approvalMs,
    provider_concurrency: config.limits.providerConcurrency,
    provider_queue_limit: config.limits.providerQueueLimit,
    tool_concurrency: config.limits.toolConcurrency,
    persistence_flush_timeout_ms: config.limits.persistenceFlushMs,
    shutdown_timeout_ms: config.limits.shutdownMs,
    context_limit_bytes: config.limits.maxContextBytes,
    context_compression_threshold: config.limits.contextCompressionThreshold,
    context_compression_level_2_threshold: config.limits.contextCompressionLevel2Threshold,
    context_compression_level_3_threshold: config.limits.contextCompressionLevel3Threshold,
    context_compaction_threshold: config.limits.contextCompactionThreshold,
    attachments: {
      enabled: config.attachments.enabled, max_bytes: config.attachments.maxBytes, retain: config.attachments.retain,
    },
    memory: {
      enabled: config.memory.enabled, required: config.memory.required, timeout_ms: config.memory.timeoutMs,
      max_items: config.memory.maxItems, max_bytes: config.memory.maxBytes,
    },
    dream: dreamManifest(config.dream),
    mcp_servers: config.mcpServers.map(mcpManifest),
    tui: {
      reduced_motion: config.tui.reducedMotion, color: config.tui.color, key_bindings: config.tui.keyBindings,
    },
    telemetry: config.telemetry,
    reviewer_ledger: { retention_entries: config.reviewerLedger.retentionEntries },
    recovery: {
      max_model_steps: config.recovery.maxModelSteps,
      local_retry_limit: config.recovery.localLimit, ladder: config.recovery.ladder,
      turn_wall_clock_ms: config.recovery.turnWallClockMs ?? undefined,
    },
  });
}

function routeManifests(routes) {
  return Object.fromEntries(Object.entries(routes).map(([role, route]) => [role, compact({
    selection_id: role === 'primary' || route.assigned !== false ? route.providerId : undefined,
    model: role === 'primary' || route.assigned !== false ? route.model : undefined,
    context_limit_bytes: route.contextLimitBytes ?? undefined,
    required_capabilities: [...route.requiredCapabilities], temperature: route.temperatureOverride,
    max_output_tokens: route.maxOutputTokens, budget: route.budget,
    deadline_ms: role === 'primary' ? undefined : (route.deadlineOverrideMs ?? undefined),
    reasoning_effort: route.reasoningEffort, enable_thinking: route.enableThinking,
  })]));
}

function dreamManifest(dream) {
  return {
    enabled: dream.enabled, idle_ms: dream.idleMs, inter_stage_ms: dream.interStageMs,
    inference_idle_ms: dream.inferenceIdleMs, hygiene_idle_ms: dream.hygieneIdleMs,
    retention_days: dream.retentionDays,
  };
}

export function withPrimaryRoute(config, providerId, model) {
  if (!config.connectionRecords[providerId]) throw new ContractError('provider_missing', `provider ${providerId} is not configured`);
  const manifest = manifestFromConfig(config);
  const profile = config.connectionRecords[providerId];
  manifest.routes.primary = {
    ...manifest.routes.primary, ...selectedConnection(profile), model,
    context_limit_bytes: profile.model === model ? (profile.contextLimitBytes ?? undefined) : undefined,
  };
  return { manifest, config: resolveManifest(manifest) };
}

export function withRoleRoute(config, role, providerId, model) {
  if (!Object.hasOwn(config.routes, role)) throw new ContractError('route_role_invalid', `unknown route role ${role}`);
  if (!config.connectionRecords[providerId]) throw new ContractError('provider_missing', `provider ${providerId} is not configured`);
  const manifest = manifestFromConfig(config);
  const profile = config.connectionRecords[providerId];
  manifest.routes[role] = {
    ...manifest.routes[role], ...selectedConnection(profile), model,
    context_limit_bytes: profile.model === model ? (profile.contextLimitBytes ?? undefined) : undefined,
  };
  return { manifest, config: resolveManifest(manifest) };
}

// Why: a route names the model selection that serves it. The connection that selection runs on
// is read from the selection itself, so one endpoint can host several selectable models.
function selectedConnection(profile) {
  if (typeof profile.id !== 'string') {
    throw new ContractError('provider_missing', 'the selected provider has no stored identity');
  }
  return { selection_id: profile.id };
}
export function withoutRoleRoute(config, role) {
  if (role === 'primary') throw new ContractError('primary_route_required', 'the primary role must have a provider profile');
  if (!Object.hasOwn(config.routes, role)) throw new ContractError('route_role_invalid', `unknown route role ${role}`);
  const manifest = manifestFromConfig(config);
  delete manifest.routes[role].selection_id;
  delete manifest.routes[role].model;
  delete manifest.routes[role].context_limit_bytes;
  return { manifest, config: resolveManifest(manifest) };
}

export function withGlobalSpecialistRoutes(config, globalConfig) {
  const manifest = manifestFromConfig(config);
  const globalManifest = manifestFromConfig(globalConfig);
  const knownProviders = new Set(profilesFromManifest(manifest).map((provider) => provider.id));
  const missing = profilesFromManifest(globalManifest).filter((provider) => !knownProviders.has(provider.id));
  if (missing.length > 0) assignProviders(manifest, [...profilesFromManifest(manifest), ...missing]);
  // Why: a global route names the selection that serves it, and selections carry the same
  // identity in both documents, so the citation transfers without a remapping step.
  for (const role of SPECIALIST_ROUTE_ROLES) {
    manifest.routes[role] = { ...globalManifest.routes[role] };
  }
  return { manifest, config: resolveManifest(manifest) };
}

export function withProvider(config, input) {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(input.id ?? '')) {
    throw new ContractError('provider_id_invalid', 'provider id must use letters, numbers, underscores, or hyphens');
  }
  if (Object.hasOwn(config.connectionRecords, input.id)) throw new ContractError('provider_duplicate', `provider ${input.id} already exists`);
  const manifest = manifestFromConfig(config);
  assignProviders(manifest, [...profilesFromManifest(manifest), compact({
    id: input.id, display_name: input.displayName ?? input.id, endpoint: input.endpoint, model: input.model,
    trust_zone: endpointTrustZone(input.endpoint),
    credential: input.credential?.source === 'secret' ? credentialManifest(input.credential) : undefined,
    credential_env: input.credential?.source === 'environment' ? input.credential.name : input.credentialEnv,
    context_limit_bytes: input.contextLimitBytes,
    output_limit_tokens: input.outputLimitTokens,
    tool_call_mode: input.toolCallMode,
    capabilities: providerCapabilitiesManifest(input.capabilities),
  })]);
  return { manifest, config: resolveManifest(manifest) };
}

export function withUpdatedProvider(config, id, input) {
  const current = config.connectionRecords[id];
  if (!current) throw new ContractError('provider_missing', `provider ${id} is not configured`);
  const manifest = manifestFromConfig(config);
  const providers = profilesFromManifest(manifest);
  const index = providers.findIndex((provider) => provider.id === id);
  const endpoint = input.endpoint ?? current.endpoint;
  const model = input.model ?? current.model;
  const preserveLimits = model === current.model;
  // Why: an endpoint edit changes the network identity, so the connection it belongs to must be
  // re-derived rather than reusing the old keyed connection with a different endpoint.
  delete providers[index].connection_id;
  providers[index] = compact({
    ...providers[index],
    display_name: input.displayName ?? current.displayName,
    endpoint,
    model,
    trust_zone: endpointTrustZone(endpoint),
    credential: input.credential !== undefined
      ? (input.credential?.source === 'secret' ? credentialManifest(input.credential) : undefined)
      : Object.hasOwn(input, 'credentialEnv') ? undefined
        : current.credential?.source === 'secret' ? credentialManifest(current.credential) : undefined,
    credential_env: input.credential !== undefined
      ? (input.credential?.source === 'environment' ? input.credential.name : undefined)
      : Object.hasOwn(input, 'credentialEnv')
        ? (input.credentialEnv === null ? undefined : input.credentialEnv)
        : current.credentialEnv,
    context_limit_bytes: input.contextLimitBytes ?? (preserveLimits ? current.contextLimitBytes ?? undefined : undefined),
    output_limit_tokens: input.outputLimitTokens ?? (preserveLimits ? current.outputLimitTokens ?? undefined : undefined),
    tool_call_mode: input.toolCallMode ?? current.toolCallMode,
    ...(input.capabilities ? {
      capabilities: providerCapabilitiesManifest({ ...current.capabilities, ...input.capabilities }),
    } : {}),
  });
  assignProviders(manifest, providers);
  for (const route of Object.values(manifest.routes)) {
    if (route.selection_id === id && route.model === current.model) route.model = model;
  }
  return { manifest, config: resolveManifest(manifest) };
}

export function withContextSettings(config, maxContextBytes,
  compactionThreshold = config.limits.contextCompactionThreshold,
  compressionThreshold = config.limits.contextCompressionThreshold,
  compressionLevel2Threshold = config.limits.contextCompressionLevel2Threshold,
  compressionLevel3Threshold = config.limits.contextCompressionLevel3Threshold) {
  const manifest = manifestFromConfig(config);
  manifest.context_limit_bytes = maxContextBytes;
  manifest.context_compression_threshold = compressionThreshold;
  manifest.context_compression_level_2_threshold = compressionLevel2Threshold;
  manifest.context_compression_level_3_threshold = compressionLevel3Threshold;
  manifest.context_compaction_threshold = compactionThreshold;
  return { manifest, config: resolveManifest(manifest) };
}

export function withRecoverySettings(config, maxModelSteps, localLimit, ladder, turnWallClockMs = config.recovery?.turnWallClockMs ?? null) {
  const manifest = manifestFromConfig(config);
  manifest.recovery = {
    max_model_steps: maxModelSteps, local_retry_limit: localLimit, ladder,
    turn_wall_clock_ms: turnWallClockMs ?? undefined,
  };
  return { manifest, config: resolveManifest(manifest) };
}

export function withRouteDeadline(config, role, deadlineMs = null) {
  if (!Object.hasOwn(config.routes, role)) throw new ContractError('route_role_invalid', `unknown route role ${role}`);
  const manifest = manifestFromConfig(config);
  if (role === 'primary') {
    // Why: one knob, one persisted meaning. The primary route deadline and the
    // global provider timeout are the same value, so this write stores it only as
    // provider_timeout_ms and clears the routes.primary.deadline_ms alias.
    // manifestFromConfig never serializes the primary deadline, so the pair value
    // round-trips through every later canonical transaction.
    // Compatibility: the generic integration intent contract normalizes its primary-deadline
    // operations onto this same pair, so all entry points converge on this state.
    if (deadlineMs === null) delete manifest.provider_timeout_ms;
    else manifest.provider_timeout_ms = deadlineMs;
    delete manifest.routes.primary.deadline_ms;
  } else if (deadlineMs === null) delete manifest.routes[role].deadline_ms;
  else manifest.routes[role].deadline_ms = deadlineMs;
  return { manifest, config: resolveManifest(manifest) };
}

export function withRouteSetting(config, role, setting, value) {
  if (setting === 'timeout') return withRouteDeadline(config, role, value);
  const fields = {
    temperature: 'temperature', output: 'max_output_tokens', budget: 'budget',
    reasoning_effort: 'reasoning_effort', enable_thinking: 'enable_thinking',
  };
  if (!fields[setting]) throw new ContractError('route_setting_invalid', `unknown route setting ${setting}`);
  if (!Object.hasOwn(config.routes, role)) throw new ContractError('route_role_invalid', `unknown route role ${role}`);
  const manifest = manifestFromConfig(config);
  if (value === null) delete manifest.routes[role][fields[setting]];
  else manifest.routes[role][fields[setting]] = value;
  return { manifest, config: resolveManifest(manifest) };
}

export function withoutProvider(config, id) {
  if (!config.connectionRecords[id]) throw new ContractError('provider_missing', `provider ${id} is not configured`);
  if (Object.keys(config.connectionRecords).length === 1) {
    throw new ContractError('provider_last_profile', 'the final provider profile cannot be deleted');
  }
  const roles = Object.entries(config.routes)
    .filter(([role, route]) => route.providerId === id && (role === 'primary' || route.assigned !== false))
    .map(([role]) => role);
  if (roles.length > 0) {
    throw new ContractError('provider_in_use', `provider ${id} is assigned to: ${roles.join(', ')}`);
  }
  // Why: the connection record is shared with any other model on the same endpoint, so removing
  // one selection leaves the connection in place while it still carries another selection.
  const manifest = manifestFromConfig(config);
  assignProviders(manifest, profilesFromManifest(manifest).filter((provider) => provider.id !== id));
  return { manifest, config: resolveManifest(manifest) };
}
export function withBooleanSetting(config, setting, value) {
  if (typeof value !== 'boolean') throw new ContractError('setting_value_invalid', 'setting value must be boolean');
  const manifest = manifestFromConfig(config);
  if (setting === 'memory.enabled') {
    manifest.memory.enabled = value;
    if (!value) manifest.memory.required = false;
  } else if (setting === 'memory.required') {
    manifest.memory.required = value;
    if (value) manifest.memory.enabled = true;
  } else if (setting === 'attachments.enabled') manifest.attachments.enabled = value;
  else if (setting === 'attachments.retain') manifest.attachments.retain = value;
  else throw new ContractError('setting_unknown', `setting ${setting} is not editable`);
  return { manifest, config: resolveManifest(manifest) };
}

export function withRuntimeLimits(config, values) {
  const manifest = manifestFromConfig(config);
  const fields = {
    providerMs: 'provider_timeout_ms',
    connectMs: 'provider_connect_timeout_ms', semanticReviewMs: 'semantic_review_timeout_ms',
    approvalMs: 'approval_timeout_ms', providerConcurrency: 'provider_concurrency',
    providerQueueLimit: 'provider_queue_limit', toolConcurrency: 'tool_concurrency',
  };
  for (const [key, field] of Object.entries(fields)) {
    if (values[key] !== undefined) {
      if (values[key] === null) delete manifest[field];
      else manifest[field] = values[key];
    }
  }
  return { manifest, config: resolveManifest(manifest) };
}

export function withKeyBindings(config, bindings) {
  const manifest = manifestFromConfig(config);
  manifest.tui.key_bindings = { ...bindings };
  return { manifest, config: resolveManifest(manifest) };
}

export function booleanSettingValue(config, setting) {
  if (setting === 'memory.enabled') return config.memory.enabled;
  if (setting === 'memory.required') return config.memory.required;
  if (setting === 'attachments.enabled') return config.attachments.enabled;
  if (setting === 'attachments.retain') return config.attachments.retain;
  throw new ContractError('setting_unknown', `setting ${setting} is not editable`);
}

export function withMcpServer(config, input) {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(input.id ?? '')) {
    throw new ContractError('invalid_mcp_config', 'MCP server id must use letters, numbers, underscores, or hyphens');
  }
  if (config.mcpServers.some((server) => server.id === input.id)) {
    throw new ContractError('mcp_duplicate', `MCP server ${input.id} already exists`);
  }
  const manifest = manifestFromConfig(config);
  manifest.mcp_servers.push(compact({
    id: input.id, transport: input.transport, enabled: input.enabled !== false,
    endpoint: input.endpoint, command: input.command, args: input.args,
    cwd: input.cwd,
    credential: input.credential?.source === 'secret' ? credentialManifest(input.credential) : undefined,
    credential_env: input.credential?.source === 'environment' ? input.credential.name : input.credentialEnv,
    credential_target: input.credentialTarget,
    header_env: input.headerEnv, header_credentials: credentialMapManifest(input.headerCredentials),
    trusted: input.trusted === true,
    connect_timeout_ms: input.connectTimeoutMs, list_timeout_ms: input.listTimeoutMs,
    call_timeout_ms: input.callTimeoutMs, shutdown_timeout_ms: input.shutdownTimeoutMs,
  }));
  return { manifest, config: resolveManifest(manifest) };
}

export function withMcpEnabled(config, id, enabled) {
  const manifest = manifestFromConfig(config);
  const server = manifest.mcp_servers.find((entry) => entry.id === id);
  if (!server) throw new ContractError('mcp_server_missing', `MCP server ${id} is not configured`);
  server.enabled = enabled === true;
  return { manifest, config: resolveManifest(manifest) };
}

export function withMcpServerUpdate(config, id, input) {
  const manifest = manifestFromConfig(config);
  const server = manifest.mcp_servers.find((entry) => entry.id === id);
  if (!server) throw new ContractError('mcp_server_missing', `MCP server ${id} is not configured`);
  if (server.transport !== input.transport) {
    throw new ContractError('invalid_mcp_transport', 'an existing MCP server transport cannot be changed in place');
  }
  if (server.transport === 'streamable_http') {
    server.endpoint = input.endpoint;
  } else {
    server.command = input.command;
    server.args = input.args ?? [];
    setOptional(server, 'cwd', input.cwd);
  }
  if (Object.hasOwn(input, 'credential')) {
    setOptional(server, 'credential', input.credential?.source === 'secret' ? credentialManifest(input.credential) : undefined);
    setOptional(server, 'credential_env', input.credential?.source === 'environment' ? input.credential.name : undefined);
  } else if (Object.hasOwn(input, 'credentialEnv')) {
    setOptional(server, 'credential', undefined);
    setOptional(server, 'credential_env', input.credentialEnv);
  }
  if (Object.hasOwn(input, 'credentialTarget')) setOptional(server, 'credential_target', input.credentialTarget);
  if (Object.hasOwn(input, 'headerCredentials')) {
    setOptional(server, 'header_credentials', credentialMapManifest(input.headerCredentials));
  }
  if (Object.hasOwn(input, 'headerEnv')) setOptional(server, 'header_env', input.headerEnv);
  return { manifest, config: resolveManifest(manifest) };
}

export function withoutMcpServer(config, id) {
  if (!config.mcpServers.some((server) => server.id === id)) {
    throw new ContractError('mcp_server_missing', `MCP server ${id} is not configured`);
  }
  const manifest = manifestFromConfig(config);
  manifest.mcp_servers = manifest.mcp_servers.filter((server) => server.id !== id);
  return { manifest, config: resolveManifest(manifest) };
}

function setOptional(target, key, value) {
  if (value === undefined || value === null || value === '') delete target[key];
  else target[key] = value;
}

export async function persistManifest(path, manifest, options = {}) {
  if (!path) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  return withManifestLock(path, options, async (lease) => {
    const snapshot = await readLockedManifestSnapshot(lease);
    const revision = options.expectedRevision ?? 'absent';
    if (snapshot.revision !== revision) throw new ContractError('manifest_revision_conflict', 'reload the source before replacing configuration');
    if (snapshot.state === 'present') await backupManifestSnapshot(lease, snapshot);
    return transactLockedManifest(lease, { expectedRevision: revision, operationId: options.operationId ?? randomUUID(),
      payload: { action: 'replace-manifest', manifest }, transform: () => manifest,
      validate: options.validate ?? (() => undefined), signal: options.signal });
  });
}

function providerManifest(profile) {
  const capabilities = providerCapabilitiesManifest(profile.capabilities);
  return compact({
    id: profile.id, display_name: profile.displayName, endpoint: profile.endpoint, model: profile.model,
    trust_zone: profile.trustZone,
    credential: profile.credential?.source === 'secret' ? credentialManifest(profile.credential) : undefined,
    credential_env: profile.credential?.source === 'environment' ? profile.credential.name : profile.credentialEnv,
    context_limit_bytes: profile.contextLimitBytes ?? undefined,
    output_limit_tokens: profile.outputLimitTokens ?? undefined,
    tool_call_mode: profile.toolCallMode === 'single' ? undefined : profile.toolCallMode,
    capabilities,
  });
}

export function providersManifest(profiles) {
  return storedRecords(profiles, compact, providerCapabilitiesManifest);
}

export function profilesFromManifest(manifest) {
  return flatRecords(manifest, compact);
}

export function assignProviders(manifest, providers) {
  const { connections, model_selections: selections } = providersManifest(providers);
  manifest.connections = connections;
  manifest.model_selections = selections;
  if (connections.length > 0) delete manifest.provider_setup;
  delete manifest.providers;
  delete manifest.provider;
  return manifest;
}

function providerCapabilitiesManifest(capabilities = {}) {
  const value = compact({
    tools: typeof capabilities.tools === 'boolean' ? capabilities.tools : undefined,
    images: typeof capabilities.images === 'boolean' ? capabilities.images : undefined,
    structured_output: typeof capabilities.structuredOutput === 'boolean' ? capabilities.structuredOutput : undefined,
    usage: typeof capabilities.usage === 'boolean' ? capabilities.usage : undefined,
    cancellation: typeof capabilities.cancellation === 'boolean' ? capabilities.cancellation : undefined,
  });
  return Object.keys(value).length > 0 ? value : undefined;
}

function mcpManifest(value) {
  return compact({
    id: value.id, transport: value.transport, enabled: value.enabled, timeout_ms: value.timeoutMs,
    connect_timeout_ms: value.connectTimeoutMs, list_timeout_ms: value.listTimeoutMs,
    call_timeout_ms: value.callTimeoutMs, shutdown_timeout_ms: value.shutdownTimeoutMs,
    tool_effects: value.effects,
    credential: value.credential?.source === 'secret' ? credentialManifest(value.credential) : undefined,
    credential_env: value.credential?.source === 'environment' ? value.credential.name : value.credentialEnv,
    credential_target: value.credentialTarget,
    header_credentials: credentialMapManifest(value.headerCredentials),
    protocol_version: value.protocolVersion,
    header_env: value.headerEnv, trusted: value.trusted,
    command: value.command, args: value.args, cwd: value.cwd, endpoint: value.endpoint,
  });
}

function credentialMapManifest(value = {}) {
  const entries = Object.entries(value).map(([name, binding]) => [name, credentialManifest(binding)]);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function endpointTrustZone(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ContractError('invalid_endpoint', 'provider endpoint must be a URL');
  }
  const host = url.hostname.toLowerCase();
  if (['localhost', '127.0.0.1', '::1'].includes(host)) return 'loopback';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(host)) return 'private_network';
  return 'public_network';
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
