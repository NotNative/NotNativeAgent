// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http';
import { ContractError } from './ids.js';
import {
  authenticateIntegrationRequest, readIntegrationPrincipal, requireIntegrationPermission, requireToken,
} from './integration-principal.js';
import { assertIntegrationActivation } from './nno-integration-activation.js';
import { discoverProviderModels } from './provider/bootstrap.js';
import { dispatchSecretBrokerRequest, readJsonBody, send, sendFailure } from './secret-broker-server.js';
import { dispatchIntegrationOperatorRequest } from './integration-operator-routes.js';
import { dispatchIntegrationHarnessRequest } from './integration-harness-routes.js';
import { dispatchIntegrationBrowserRegistrationRequest } from './integration-browser-registration.js';
import { dispatchIntegrationAttachmentUploadRequest } from './integration-attachment-upload-routes.js';
import { INTEGRATION_OPERATION_ID } from './integration-request-grammar.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const PROVIDER_ROUTE = /^\/v1\/provider-profiles(?:\/([^/]+))?(?:\/(discover|test))?$/u;
const PROVIDER_ID = INTEGRATION_OPERATION_ID;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const MAX_SERVER_TIMEOUT_MS = 300_000;

export async function startIntegrationServer(options) {
  assertIntegrationActivation(options.activation);
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) throw new ContractError('integration_bind_invalid', 'integration service must bind to loopback');
  const token = requireToken(options.token);
  const server = createServer((request, response) => {
    dispatch(request, response, { ...options, token }).catch((error) => sendFailure(response, error));
  });
  server.requestTimeout = boundedTimeout(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'request');
  server.headersTimeout = boundedTimeout(options.headersTimeoutMs, DEFAULT_HEADERS_TIMEOUT_MS, 'headers');
  server.keepAliveTimeout = boundedTimeout(options.keepAliveTimeoutMs, DEFAULT_KEEP_ALIVE_TIMEOUT_MS, 'keep-alive');
  server.maxRequestsPerSocket = 100;
  await listen(server, options.port ?? 0, host);
  return Object.freeze({
    server,
    address: server.address(),
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  });
}

async function dispatch(request, response, context) {
  if (!authenticateIntegrationRequest(request, context.token)) {
    return send(response, 401, failure('unauthenticated', 'valid integration credential required'));
  }
  // Security: an unpublished native listener denies ordinary mutations even
  // if a later principal resolver returns broader permissions.
  context.assertAdmission?.(request);
  // Security: supervised listeners derive authority natively, never from child headers.
  const principal = context.resolvePrincipal ? context.resolvePrincipal() : readIntegrationPrincipal(request);
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (request.method === 'GET' && url.pathname === '/v1/health') {
    requireIntegrationPermission(principal, 'integration.health');
    return send(response, 200, { status: 'ready', protocol: context.activation.protocol, instance_id: context.instanceId });
  }
  if (await dispatchIntegrationBrowserRegistrationRequest(request, response, { ...context, principal, url })) return;
  // ADR 0075: the settings-hub families (configuration hub, workspace admission/grant,
  // gateway/web/mcp settings, package and update actions, installation, compatibility,
  // hooks, trust, invocation, environment, provider observation) and the native setup
  // status/activate endpoints were wired only by the retired GUI service process and its
  // setup runtime, which alone injected their backing services. The NNO child never
  // served them, so the routes are removed rather than shipped dead.
  if (await dispatchIntegrationAttachmentUploadRequest(request, response, { ...context, principal, url })) return;
  if (await dispatchProviderRequest(request, response, { ...context, principal, url })) return;
  if (await dispatchIntegrationHarnessRequest(request, response, { ...context, principal, url })) return;
  if (await dispatchIntegrationOperatorRequest(request, response, { ...context, principal, url,
    integrationSessionResolver: context.integrationSessionResolver ?? context.integrationEngineHost?.resolveChildSession?.bind(context.integrationEngineHost) })) return;
  if (await dispatchSecretBrokerRequest(request, response, { ...context, principal, url })) return;
  return send(response, 404, failure('not_found', 'integration endpoint not found'));
}

const CONNECTION_ROUTE = /^\/v1\/connections(?:\/([^/]+))?(?:\/(discover|test))?$/u;

// Why: the connection and selection records are the operator-facing objects, so this contract serves
// them directly and leaves the profile contract serving its compatibility projection.
async function dispatchConnectionRequest(request, response, context) {
  const path = context.url.pathname;
  const known = path === '/v1/models' || path === '/v1/routes' || CONNECTION_ROUTE.test(path);
  if (!known) return false;
  if (request.method !== 'GET') {
    send(response, 405, failure('method_not_allowed', 'method is not supported for this endpoint'));
    return true;
  }
  requireIntegrationPermission(context.principal, 'provider.read');
  if (path === '/v1/models') {
    const inventory = await context.providerStore.connections();
    const models = inventory.selections.map((selection) => {
      const connection = inventory.connections.find((item) => item.connection_id === selection.connection_id);
      return Object.freeze({
        connection_id: selection.connection_id, connection_name: connection?.display_name ?? selection.connection_id,
        endpoint: connection?.endpoint ?? null, model: selection.model, selected: selection.active,
      });
    });
    send(response, 200, { models, configured_primary_route: inventory.configured_primary_route });
    return true;
  }
  if (path === '/v1/routes') {
    send(response, 200, await context.providerStore.routes());
    return true;
  }
  const match = CONNECTION_ROUTE.exec(path);
  const id = match[1] ? providerId(match[1]) : null;
  const inventory = await context.providerStore.connections();
  if (!id) {
    send(response, 200, inventory);
    return true;
  }
  const connection = inventory.connections.find((item) => item.connection_id === id);
  if (!connection) {
    send(response, 404, failure('provider_missing', 'connection not found'));
    return true;
  }
  send(response, 200, { connection, selections: inventory.selections.filter((item) => item.connection_id === id) });
  return true;
}

export async function dispatchProviderRequest(request, response, context) {
  if (await dispatchConnectionRequest(request, response, context)) return true;
  if (context.url.pathname === '/v1/provider-route/subagent') return dispatchSubagentRoute(request, response, context);
  if (context.url.pathname === '/v1/provider-route/activate') return dispatchProviderActivation(request, response, context);
  if (context.url.pathname === '/v1/provider-route') {
    if (request.method !== 'PATCH') return send(response, 405, failure('method_not_allowed', 'method is not supported for this endpoint'));
    requireIntegrationPermission(context.principal, 'provider.route.manage');
    assertProviderStore(context.providerStore, true);
    const body = await readJsonBody(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((key) => !['provider_id', 'model'].includes(key))) {
      throw new ContractError('provider_request_invalid', 'route request contains invalid fields');
    }
    const configured = await context.providerStore.setPrimaryRoute(body.provider_id, body.model);
    return send(response, 200, { configured_primary_route: configured, runtime_route: context.integrationEngineHost?.integrationModel ?? null });
  }
  const match = PROVIDER_ROUTE.exec(context.url.pathname);
  if (!match) return false;
  const id = match[1] ? providerId(match[1]) : null;
  const action = match[2] ?? null;
  const { principal, providerStore } = context;
  assertProviderStore(providerStore);
  if (request.method === 'GET' && !id) {
    requireIntegrationPermission(principal, 'provider.read');
    return send(response, 200, { ...await providerStore.inventory(context.integrationEngineHost?.providerRoutingPending),
      runtime_route: context.integrationEngineHost?.integrationModel ?? null });
  }
  if (request.method === 'GET' && id && !action) {
    requireIntegrationPermission(principal, 'provider.read');
    const profile = await providerStore.get(id);
    return profile ? send(response, 200, { profile }) : send(response, 404, failure('provider_missing', 'provider profile not found'));
  }
  if (request.method === 'POST' && !id) {
    requireProviderProfileWrite(principal);
    return send(response, 201, { profile: await providerStore.create(await readJsonBody(request)) });
  }
  if (request.method === 'PATCH' && id && !action) {
    requireProviderProfileWrite(principal);
    return send(response, 200, { profile: await providerStore.update(id, await readJsonBody(request)) });
  }
  if (request.method === 'DELETE' && id && !action) {
    requireIntegrationPermission(principal, 'provider.manage');
    return send(response, 200, await providerStore.remove(id));
  }
  if (request.method === 'POST' && id && action === 'discover') {
    requireIntegrationPermission(principal, 'provider.discover');
    const { models } = await discoverModels(providerStore, id, context.providerTimeoutMs);
    return send(response, 200, { profile_id: id, models });
  }
  if (request.method === 'POST' && id && action === 'test') {
    requireIntegrationPermission(principal, 'provider.test');
    const { profile, models } = await discoverModels(providerStore, id, context.providerTimeoutMs);
    return send(response, 200, {
      profile_id: id, status: models.includes(profile.model) ? 'ready' : 'model_unavailable',
      selected_model: profile.model, discovered_models: models.length,
    });
  }
  return send(response, 405, failure('method_not_allowed', 'method is not supported for this endpoint'));
}

async function dispatchSubagentRoute(request, response, context) {
  const { principal, providerStore } = context;
  if (request.method !== 'GET' && request.method !== 'PATCH') {
    return send(response, 405, failure('method_not_allowed', 'method is not supported for this endpoint'));
  }
  requireIntegrationPermission(principal, request.method === 'GET' ? 'provider.read' : 'provider.route.manage');
  if (typeof providerStore?.subagentRoute !== 'function' || typeof providerStore?.setSubagentRoute !== 'function') {
    throw new ContractError('provider_store_unavailable', 'provider route management is unavailable');
  }
  if (request.method === 'GET') return send(response, 200, {
    configured_route: await providerStore.subagentRoute(), runtime_route: context.integrationEngineHost?.integrationAgentInventory?.route ?? null,
  });
  const body = await readJsonBody(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => !['provider_id', 'model'].includes(key))) {
    throw new ContractError('provider_request_invalid', 'route request contains invalid fields');
  }
  const configured = await providerStore.setSubagentRoute(body.provider_id, body.model);
  return send(response, 200, { configured_route: configured, runtime_route: context.integrationEngineHost?.integrationAgentInventory?.route ?? null });
}

function requireProviderProfileWrite(principal) {
  if (principal.permissions.includes('provider.manage')) return;
  requireIntegrationPermission(principal, 'provider.profile.write');
}

async function dispatchProviderActivation(request, response, context) {
  if (request.method !== 'POST') return send(response, 405, failure('method_not_allowed', 'method is not supported for this endpoint'));
  requireIntegrationPermission(context.principal, 'provider.route.activate');
  if (typeof context.integrationEngineHost?.activateProviderRoute !== 'function') {
    throw new ContractError('desktop_engine_unavailable', 'integration provider activation is unavailable');
  }
  const route = await context.integrationEngineHost.activateProviderRoute();
  return send(response, 200, { runtime_route: route, existing_sessions_unchanged: true });
}

async function requiredProfile(store, id) {
  const profile = await store.get(id);
  if (!profile) throw new ContractError('provider_missing', `provider ${id} is not configured`);
  return profile;
}

async function discoverModels(store, id, configuredTimeoutMs) {
  const profile = await requiredProfile(store, id);
  const endpoint = providerEndpoint(profile.endpoint);
  const models = await store.withCredential(id, { purpose: 'Discover provider models' }, (credential) => (
    discoverProviderModels(endpoint, credential ?? '', {
      fetch: store.fetch, timeoutMs: boundedTimeout(configuredTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'provider'),
    })
  ));
  return { profile, models };
}

function providerEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ContractError('invalid_endpoint', 'provider endpoint must be an HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new ContractError('invalid_endpoint', 'provider endpoint must be a credential-free HTTP(S) URL');
  }
  return url.toString().replace(/\/$/u, '');
}

function providerId(encoded) {
  let id;
  try {
    id = decodeURIComponent(encoded);
  } catch {
    throw new ContractError('provider_id_invalid', 'provider id is invalid');
  }
  if (!PROVIDER_ID.test(id)) throw new ContractError('provider_id_invalid', 'provider id is invalid');
  return id;
}

function assertProviderStore(store, requiresRouteMutation = false) {
  const methods = ['inventory', 'get', 'create', 'update', 'remove', 'withCredential'];
  if (requiresRouteMutation) methods.push('setPrimaryRoute');
  if (!store || methods.some((method) => typeof store[method] !== 'function')) {
    throw new ContractError('provider_store_unavailable', 'provider profile store is unavailable');
  }
}

function boundedTimeout(value, fallback, label) {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 100 || selected > MAX_SERVER_TIMEOUT_MS) {
    throw new ContractError('integration_timeout_invalid', `${label} timeout is outside the supported range`);
  }
  return selected;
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

function failure(code, message) {
  return { error: { code,
  message } };
}
