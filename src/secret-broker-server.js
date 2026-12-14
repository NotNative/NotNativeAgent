// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http';
import { ContractError } from './ids.js';
import { SecretBroker } from './secret-broker.js';
import { assertNnoIntegrationActivation } from './nno-integration-activation.js';
import { secretReferences } from './secret-management.js';
import {
  authenticateIntegrationRequest, canAccessSecretScope, readIntegrationPrincipal,
  requireIntegrationPermission, requireToken,
} from './integration-principal.js';

const BODY_LIMIT = 96 * 1024;
const ALLOWED_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

// Compatibility export for focused tests. The CLI no longer exposes this as an authority path.
export async function startSecretBrokerServer(options) {
  assertNnoIntegrationActivation(options.activation);
  const host = options.host ?? '127.0.0.1';
  if (!ALLOWED_HOSTS.has(host)) throw new ContractError('secret_broker_bind_invalid', 'secret broker must bind to loopback');
  const port = boundedPort(options.port ?? 0);
  const token = requireToken(options.token);
  const broker = options.broker ?? new SecretBroker(options);
  const server = createServer((request, response) => {
    void authenticatedDispatch(request, response, { broker, token }).catch((error) => sendFailure(response, error));
  });
  setServerBounds(server, options);
  await listen(server, port, host);
  return service(server);
}

export async function dispatchSecretBrokerRequest(request, response, context) {
  const { broker, principal, url } = context;
  if (await dispatchSecretObservation(request, response, context)) return true;
  const match = /^\/v1\/secrets(?:\/([^/]+))?(?:\/(values|status|use))?$/u.exec(url.pathname);
  if (!match) return false;
  const id = match[1] ? decodeURIComponent(match[1]) : null;
  const subresource = match[2] ?? null;
  if (request.method === 'GET' && !id) {
    requireIntegrationPermission(principal, 'secret.read');
    return send(response, 200, { secrets: (await broker.list()).filter((item) => canAccessSecretScope(principal, item.scope)) });
  }
  if (request.method === 'GET' && id && !subresource) {
    requireIntegrationPermission(principal, 'secret.read');
    const secret = await visible(broker, principal, id);
    return secret ? send(response, 200, { secret }) : send(response, 404, failure('not_found', 'secret not found'));
  }
  if (request.method === 'POST' && !id) {
    requireIntegrationPermission(principal, 'secret.manage');
    const body = await readJsonBody(request);
    requireScope(principal, body.scope);
    return send(response, 201, { secret: await broker.create(body) });
  }
  if (request.method === 'PATCH' && id && !subresource) {
    requireIntegrationPermission(principal, 'secret.manage');
    const body = await readJsonBody(request);
    if (body.scope !== undefined) requireScope(principal, body.scope);
    return send(response, 200, { secret: await broker.update(id, body, authorizeSecret(principal)) });
  }
  if (request.method === 'PUT' && id && subresource === 'values') {
    requireIntegrationPermission(principal, 'secret.manage');
    return send(response, 200, { secret: await broker.rotate(id, (await readJsonBody(request)).fields, authorizeSecret(principal)) });
  }
  if (request.method === 'PATCH' && id && subresource === 'status') {
    requireIntegrationPermission(principal, 'secret.manage');
    const body = await readJsonBody(request);
    if (typeof body.enabled !== 'boolean') throw new ContractError('secret_status_invalid', 'enabled must be boolean');
    return send(response, 200, { secret: await broker.setEnabled(id, body.enabled, authorizeSecret(principal)) });
  }
  if (request.method === 'DELETE' && id && !subresource) {
    // Delete guard (census secrets:delete_guard): never delete a secret
    // still bound in provider or MCP configuration.
    requireIntegrationPermission(principal, 'secret.manage');
    await refuseIfReferenced(context, id);
    await broker.remove(id, authorizeSecret(principal));
    return send(response, 200, { ok: true });
  }
  if (request.method === 'POST' && id && subresource === 'use') {
    requireIntegrationPermission(principal, 'secret.use');
    if (!await visible(broker, principal, id)) return send(response, 404, failure('not_found', 'secret not found'));
    const body = await readJsonBody(request);
    return send(response, 200, { fields: await broker.withSecret(id, body, async (values) => values) });
  }
  return send(response, 405, failure('method_not_allowed', 'method is not supported for this endpoint'));
}

async function dispatchSecretObservation(request, response, { broker, principal, url }) {
  if (request.method !== 'GET') return false;
  if (url.pathname === '/v1/secrets/scopes') {
    requireIntegrationPermission(principal, 'secret.read');
    return send(response, 200, { scopes: manageableScopes(principal, broker.realm),
      can_manage: ['*', 'secret.*', 'secret.manage'].some(permission => principal.permissions.includes(permission)) });
  }
  if (url.pathname === '/v1/secrets/audit') {
    requireIntegrationPermission(principal, 'secret.audit');
    const events = await broker.auditEvents(Number(url.searchParams.get('limit') ?? 500));
    return send(response, 200, { events: events.filter(event => canAccessSecretScope(principal, event.scope)) });
  }
  return false;
}

function manageableScopes(principal, realm) {
  const candidates = [{ kind: 'user', id: principal.subjectId },
    ...(principal.workspaceIds ?? []).map(id => ({ kind: 'workspace', id })),
    ...(principal.groupIds ?? []).map(id => ({ kind: 'group', id })),
    ...principal.permissions.filter(permission => permission.startsWith('secret.scope.role:'))
      .map(permission => ({ kind: 'role', id: permission.slice('secret.scope.role:'.length) })),
    { kind: 'deployment', id: realm }];
  // Security: this reports finite existing scope access; it never modifies the principal or grants authority.
  const unique = new Map();
  for (const scope of candidates) {
    if (typeof scope.id === 'string' && scope.id.length > 0 && scope.id.length <= 128 && canAccessSecretScope(principal, scope))
      unique.set(`${scope.kind}:${scope.id}`, scope);
  }
  return [...unique.values()];
}

export async function readJsonBody(request, maxBytes = BODY_LIMIT) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new ContractError('request_too_large', 'integration request exceeds size bound');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  catch {
    throw new ContractError('request_invalid', 'request body must be valid JSON');
  }
}

export function sendFailure(response, error) {
  const code = error?.code ?? 'internal_failure';
  const status = failureStatus(code);
  return send(response, status, failure(code, status === 500 ? 'integration request failed' : error.message));
}

export function send(response, status, value) {
  securityHeaders(response);
  response.statusCode = status;
  response.end(`${JSON.stringify(value)}\n`);
  return true;
}

async function authenticatedDispatch(request, response, context) {
  if (!authenticateIntegrationRequest(request, context.token)) return send(response, 401, failure('unauthenticated', 'valid integration credential required'));
  const principal = readIntegrationPrincipal(request);
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (await dispatchSecretBrokerRequest(request, response, { ...context, principal, url })) return;
  return send(response, 404, failure('not_found', 'integration endpoint not found'));
}

async function visible(broker, principal, id) {
  const secret = await broker.get(id);
  return secret && canAccessSecretScope(principal, secret.scope) ? secret : null;
}
async function refuseIfReferenced(context, id) {
  if (typeof context.secretReferences !== 'function') return;
  const bound = secretReferences(await context.secretReferences(), id);
  if (bound.length > 0) throw new ContractError('secret_in_use',
    `Secret is used by ${bound.map((item) => item.label).join(', ')}. Remove those bindings first.`);
}

function authorizeSecret(principal) {  return (secret) => {
    if (!canAccessSecretScope(principal, secret.scope)) throw new ContractError('secret_not_found', 'secret not found');
  };
}
function requireScope(principal, scope) {
  if (!canAccessSecretScope(principal, scope)) throw new ContractError('secret_scope_forbidden', 'principal cannot manage the requested secret scope');
}
function failure(code, message) {
  return { error: { code,
  message } };
}
const UPLOAD_STATUS = Object.freeze({ desktop_attachment_upload_scope_denied: 403,
  desktop_attachment_upload_expired: 410, desktop_attachment_upload_conflict: 409, desktop_attachment_upload_capacity: 409 });
function failureStatus(code) {
  if (UPLOAD_STATUS[code]) return UPLOAD_STATUS[code];
  if (code === 'desktop_trial_mutation_denied') return 403;
  if (code === 'desktop_trial_admission_invalid' || code === 'desktop_configuration_unavailable') return 503;
  // Failed installation verification closes its read surface.
  if (['desktop_install_descriptor_unavailable', 'desktop_install_descriptor_invalid', 'desktop_install_runtime_unavailable', 'desktop_skills_catalog_unavailable'].includes(code)) return 503;
  if (code === 'desktop_setup_activation_timeout' || code === 'desktop_setup_shutdown_timeout') return 504;
  if (code === 'desktop_setup_required' || code === 'desktop_setup_stopped' || code === 'desktop_setup_cleanup_failed') return 503;
  if (code === 'desktop_setup_busy' || code === 'secret_in_use' || code === 'desktop_session_exists' || code === 'provider_revision_conflict') return 409;
  // The manifest may already have been published. The caller must inspect its
  // original operation ID before deciding whether any retry is safe.
  if (['manifest_publication_unknown', 'manifest_publication_failed', 'manifest_cleanup_failed'].includes(code)) return 503;
  if (['desktop_configuration_resolution_conflict', 'desktop_configuration_repair_unnecessary', 'configuration_source_shadowed', 'manifest_revision_conflict', 'manifest_operation_conflict'].includes(code)) return 409;
  if (['principal_required', 'principal_invalid', 'principal_stale'].includes(code)) return 401;
  // Renewable-capability failures are authentication failures, never 500s.
  if (code.startsWith('capability_')) return 401;
  if (code.includes('permission') || code.includes('forbidden')) return 403;
  if (code.includes('not_found') || ['provider_missing', 'desktop_session_unavailable', 'question_unknown', 'desktop_fork_boundary_unknown'].includes(code)) return 404;
  if (['desktop_goal_conflict', 'desktop_goal_audit_conflict', 'desktop_goal_audit_busy', 'desktop_walkthrough_busy', 'desktop_assist_busy',
    'desktop_fork_busy', 'desktop_fork_boundary_unsettled', 'desktop_revert_busy', 'desktop_revert_none', 'desktop_shutdown_busy'].includes(code)) return 409;
  if (['desktop_goal_audit_unavailable', 'desktop_pending_unavailable',
    'desktop_activity_tombstones_unavailable', 'desktop_walkthrough_unavailable', 'desktop_assist_unavailable',
    'desktop_fork_unavailable', 'desktop_revert_unavailable'].includes(code)) return 503;
  if (['desktop_goal_audit_timeout', 'desktop_walkthrough_timeout', 'desktop_assist_timeout', 'desktop_notification_timeout'].includes(code)) return 504;
  if (code.startsWith('desktop_goal_audit_output_') || code === 'desktop_goal_audit_tool_violation') return 502;
  if (code.startsWith('desktop_walkthrough_output_') || code === 'desktop_walkthrough_tool_violation') return 502;
  if (code.startsWith('desktop_assist_output_') || code === 'desktop_assist_tool_violation') return 502;
  if (['desktop_walkthrough_context_large', 'desktop_environment_value_too_large',
    'desktop_skills_catalog_too_large'].includes(code)) return 413;
  if (code === 'desktop_activity_tombstones_invalid' || code === 'desktop_configuration_internal_failure') return 500;
  // Trust rows must never degrade to an empty list; repairs retry after the honest failure surfaces.
  // F1 admission: conflicts 409, missing 404, unavailable 503, grammar 400.
  if (['desktop_workspace_admission_root_conflict', 'desktop_workspace_admission_secondary_clear', 'desktop_workspace_in_use',
    'workspace_trust_busy'].includes(code)) return 409;
  if (code === 'workspace_trust_target_missing' || code === 'desktop_workspace_admission_target_missing') return 404;
  if (['desktop_workspace_admission_unavailable'].includes(code)) return 503;
  // Broken server builds (projection drift) are 500s, not client errors.
  if (['desktop_compatibility_projection_invalid', 'desktop_secrets_projection_invalid',
    'desktop_hooks_projection_invalid', 'desktop_update_projection_invalid',
    'desktop_package_projection_invalid', 'desktop_service_projection_invalid',
    'desktop_installation_projection_invalid', 'desktop_browser_projection_invalid',
    'desktop_skills_projection_invalid', 'desktop_action_triage_projection_invalid',
    'desktop_invocation_projection_invalid', 'desktop_mcp_advanced_projection_invalid', 'desktop_provider_observation_projection_invalid'].includes(code)) return 500;
  // Compatibility-service lifecycle: grammar stays at the default 400, but the
  // operational failures are honest 503s — the runtime could not be started or
  // its identity could not be verified, and the surface refuses harmlessly.
  if (['opencode_start_failed', 'opencode_identity_unavailable', 'opencode_identity_unverifiable',
    'opencode_startup_folder_unavailable', 'opencode_startup_folder_empty',
    'opencode_login_wiring_probe_failed', 'opencode_user_environment_failed',
    'opencode_user_environment_probe_failed'].includes(code)) return 503;
  // Native stores fail closed on damage: vault, key, integrity, MCP, and the
  // notification store's busy/contention conflicts are honest outcomes.
  if (['secret_vault_corrupt', 'secret_key_invalid', 'secret_vault_integrity_failed',
    'mcp_credentials_invalid'].includes(code)) return 503;
  if (code === 'workspace_trust_invalid') return 503;
  if (['mcp_credentials_busy', 'mcp_credentials_full', 'desktop_notification_busy'].includes(code)) return 409;
  if (code === 'desktop_notification_unavailable') return 503;
  if (code.startsWith('desktop_notification_output_') || code === 'desktop_notification_tool_violation') return 502;
  return code === 'internal_failure' ? 500 : 400;
}
function securityHeaders(response) {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Pragma', 'no-cache');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
}
function boundedPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new ContractError('secret_broker_port_invalid', 'secret broker port is invalid');
  return port;
}
function setServerBounds(server, options) {
  server.requestTimeout = options.requestTimeoutMs ?? 15_000;
  server.headersTimeout = options.headersTimeoutMs ?? 10_000;
  server.keepAliveTimeout = options.keepAliveTimeoutMs ?? 5_000;
  server.maxRequestsPerSocket = 100;
}
function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}
function service(server) {
  return Object.freeze({ server, address: server.address(), close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) });
}
