// SPDX-License-Identifier: Apache-2.0
import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { constants as fileConstants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ContractError } from './ids.js';
import { startIntegrationServer } from './integration-server.js';
import { withPrimaryRoute } from './provider/route-configuration.js';
import { validateNnoIntegrationActivation } from './nno-integration-activation.js';
import { ProviderProfileStore } from './provider/profile-store.js';
import { SecretBroker } from './secret-broker.js';
import { resolveManifest } from './config.js';
import { SessionEngine } from './engine.js';
import { IntegrationEngineHost } from './integration-engine-host.js';
import { createIntegrationWorkspaceBindingResolver } from './integration-workspace-selection.js';
import { integrationMcpInventory } from './integration-mcp-inventory.js';
import { integrationSkillsInventory } from './integration-skills-inventory.js';
import { integrationAgentInventory } from './integration-agent-inventory.js';
import { SkillRegistry } from './skill-registry.js';
import { runtimeSkillRoots } from './startup-configuration.js';
import { workspaceIsTrusted } from './experience/trust.js';
import { INTEGRATION_CONFIGURATION_OPTIONS, readIntegrationConfigurationSources } from './integration-configuration-sources.js';

const INTEGRATION_MANIFEST_LIMIT = 1_048_576;

export async function runIntegrationCommand(args, paths, options = {}) {
  if ((args[0] ?? '') !== 'serve' || args.length !== 1) {
    throw new ContractError('integration_command_invalid', 'integration command supports serve');
  }
  const environment = options.environment ?? process.env;
  const activation = await validateNnoIntegrationActivation(environment.NNA_NNO_INSTALL_ROOT);
  return runActivatedIntegrationCommand(paths, options, activation);
}

async function runActivatedIntegrationCommand(paths, options, activation) {
  const environment = options.environment ?? process.env;
  const token = randomBytes(32).toString('base64url');
  const instanceId = `nna_${randomUUID()}`;
  const broker = new SecretBroker({
    // NNO deployments retain their own realm; the retired local-GUI realm is gone
    // with ADR 0075, so no hosting child shares the TUI secret realm.
    realm: integrationSecretRealm('nno', activation.deploymentId),
    vaultPath: paths.secretVault, keyPath: paths.secretKey, auditPath: paths.secretAudit,
  });
  const providerStore = new ProviderProfileStore({ configRoot: paths.config, environment, secretBroker: broker });
  const lifecycle = await createIntegrationLifecycle(paths, options);
  const integrationEngineHost = lifecycle.getHost();
  let service;
  try {
    service = await startIntegrationServer({
      activation, token, instanceId, broker, providerStore, integrationEngineHost, integrationWorkspaceRoot: integrationEngineHost?.workspaceRoot,
      // Why: /path advertises the serving instance's NNA data inventory; the
      // server module must not silently re-derive it from a different NNA_HOME
      // than the one that created this process's lease and stores.
      dataPaths: paths,
      host: '127.0.0.1', port: 0,
    });
  } catch (error) {
    try {
      await lifecycle.close();
    }
    catch (shutdownError) {
      if (Object.isExtensible(error)) error.secondaryFailures = [...(error.secondaryFailures ?? []), shutdownError];
    }
    throw error;
  }
  const endpoint = `http://127.0.0.1:${service.address.port}`;
  const output = options.output ?? process.stdout;
  let failure = null;
  try {
    // Security: stdout is one readiness frame for the owning local process; the token is not logged.
    output.write(`${JSON.stringify({ type: 'ready', protocol: activation.protocol, endpoint, instance_id: instanceId, token })}\n`);
    await waitForShutdown(options.signal, service.server);
  } catch (error) {
    failure = error;
  }
  try {
    await closeIntegrationLifecycle(service, lifecycle);
  } catch (error) {
    if (!failure) failure = error;
    else if (Object.isExtensible(failure)) failure.secondaryFailures = [...(failure.secondaryFailures ?? []), error];
  }
  if (failure) throw failure;
  return { stopped: true };
}

async function closeIntegrationLifecycle(service, lifecycle) {
  let failure;
  try {
    await service.close();
  } catch (error) {
    failure = error;
  }
  try {
    await lifecycle.close();
  } catch (error) {
    if (!failure) failure = error;
    else if (Object.isExtensible(failure)) failure.secondaryFailures = [...(failure.secondaryFailures ?? []), error];
  }
  if (failure) throw failure;
}

export async function createIntegrationLifecycle(paths, options = {}) {
  const host = await createIntegrationEngineHost(paths, options);
  return { getHost: () => host, close: () => host.shutdown() };
}

export function integrationSecretRealm(owner, deploymentId) {
  return `${owner}:${deploymentId}`;
}

export async function createIntegrationEngineHost(paths, options = {}) {
  const configOptions = INTEGRATION_CONFIGURATION_OPTIONS;
  // Compat: direct embedding hosts may supply a prepared configuration (the retired
  // setup runtime was the ordinary producer); CLI startup resolves the manifest itself.
  const config = options.preparedConfig ?? resolveManifest(await readIntegrationManifest(join(paths.config, 'manifest.json')), configOptions);
  let activeConfig = config;
  const trusted = typeof paths.trustedWorkspaces === 'string'
    ? await workspaceIsTrusted(paths.trustedWorkspaces, config.workspaceRoot) : false;
  const skillRoots = options.skillRoots ?? runtimeSkillRoots(paths, {
    trusted, skillRoot: join(config.workspaceRoot, '.nna', 'skills'),
  });
  const host = new IntegrationEngineHost({
    primaryWorkspaceBinding: createIntegrationWorkspaceBindingResolver(config.workspaceRoot, options.workspaceAdmissionService),
    catalogPath: config.persistence === 'durable' ? join(paths.sessions, 'integration-contexts.json') : null,
    createEngine: (input) => createSelectedIntegrationEngine(paths, options, config, () => activeConfig, trusted, input),
  });
  host.workspaceRoot = config.workspaceRoot;
  // Security: expose only the configured route identity to the hosting surface, never provider credentials or endpoints.
  host.integrationModel = Object.freeze({ providerID: config.routes.primary.providerId, modelID: config.routes.primary.model });
  host.integrationMcpInventory = integrationMcpInventory(config);
  host.integrationAgentInventory = integrationAgentInventory(config);
  host.providerRoutingPending = (latest) => !isDeepStrictEqual(activeConfig.connectionRecords, latest.connectionRecords)
    || !isDeepStrictEqual(activeConfig.routes, latest.routes);
  host.activateProviderRoute = async () => {
    // Compatibility: legacy NNO/direct hosts retain their original user-only configuration scope.
    const latest = options.preparedConfig
      ? (await readIntegrationConfigurationSources(paths)).config
      : resolveManifest(await readIntegrationManifest(join(paths.config, 'manifest.json')), configOptions);
    if (latest.workspaceRoot !== config.workspaceRoot || latest.persistence !== config.persistence) {
      throw new ContractError('desktop_manifest_invalid', 'integration provider activation cannot change workspace or persistence scope');
    }
    activeConfig = Object.freeze({ ...activeConfig, connectionRecords: latest.connectionRecords, routes: latest.routes });
    const route = activeConfig.routes.primary;
    host.integrationModel = Object.freeze({ providerID: route.providerId, modelID: route.model });
    host.integrationAgentInventory = integrationAgentInventory(activeConfig);
    return host.integrationModel;
  };
  // A newly created session discovers these same roots at initialization.
  // Read again per request so the UI does not freeze a startup-only catalog.
  host.readIntegrationSkillsInventory = async () => {
    const skills = new SkillRegistry({ roots: skillRoots });
    try {
      await skills.initialize();
    }
    catch {
      throw new ContractError('desktop_skills_unavailable', 'NNA skill discovery is unavailable');
    }
    return integrationSkillsInventory(skills.catalog());
  };
  return initializeIntegrationHost(host);
}

async function createSelectedIntegrationEngine(paths, options, startupConfig, activeConfig, startupTrusted, input) {
  const selectedRoot = input.workspaceBinding?.configured_root ?? activeConfig().workspaceRoot;
  const selectedTrusted = selectedRoot === startupConfig.workspaceRoot ? startupTrusted
    : typeof paths.trustedWorkspaces === 'string'
      ? await workspaceIsTrusted(paths.trustedWorkspaces, selectedRoot) : false;
  const selectedSkillRoots = options.skillRoots ?? runtimeSkillRoots(paths, {
    trusted: selectedTrusted, skillRoot: join(selectedRoot, '.nna', 'skills'),
  });
  const routed = input.modelRoute
    ? withPrimaryRoute(activeConfig(), input.modelRoute.providerId, input.modelRoute.model).config : activeConfig();
  return new SessionEngine({
    config: Object.freeze({ ...routed, workspaceRoot: selectedRoot }),
    sessionId: input.sessionId, surface: 'desktop', integrationSessionRegistry: input.integrationSessionRegistry,
    workspaceBinding: input.workspaceBinding, workspaceBindingResolver: input.workspaceBindingResolver,
    attachmentUploadRead: input.attachmentUploadRead,
    storeRoot: paths.sessions, reviewerRoot: paths.reviewerLedger,
    providerFactory: options.providerFactory, semanticReviewer: options.semanticReviewer,
    secretBroker: options.secretBroker,
    // Compat: direct callers may still pass a static callback; engines prefer
    // the registry's current value when one is present.
    integrationBrowserCallback: options.integrationBrowserCallbackRegistry?.current?.() ?? options.integrationBrowserCallback ?? null,
    integrationAgentToolCallback: options.integrationAgentToolCallback ?? null,
    mcpTransportFactory: options.mcpTransportFactory, memoryAdapter: options.memoryAdapter,
    hookRoot: options.hookRoot ?? paths.hooks, hookRoots: options.hookRoots ?? [],
    skillRoots: selectedSkillRoots, emitContextStatus: true, output: input.output,
    forkIngest: input.forkIngest ?? null, modelRoute: input.modelRoute ?? null,
  });
}

async function initializeIntegrationHost(host) {
  try {
    await host.initialize();
    return host;
  }
  catch (error) {
    try {
      await host.shutdown();
    }
    catch (cleanup) {
      const cause = new AggregateError([error, cleanup], 'integration host initialization and cleanup failed.');
      throw new ContractError('desktop_setup_cleanup_failed', 'integration host cleanup failed. Restart the native process before retrying.', { cause });
    }
    throw error;
  }
}

async function readIntegrationManifest(path) {
  let bytes;
  try {
    // Invariant: reject a named pipe before open; nonblocking open also closes the replacement race on POSIX.
    if (!(await stat(path)).isFile()) throw new ContractError('desktop_manifest_invalid', 'integration integration manifest must be a regular file');
    const file = await open(path, fileConstants.O_RDONLY | (fileConstants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new ContractError('desktop_manifest_invalid', 'integration integration manifest must be a regular file');
      if (info.size > INTEGRATION_MANIFEST_LIMIT) throw oversizedIntegrationManifest();
      // Invariant: a manifest that grows after stat cannot cause unbounded allocation.
      const buffer = Buffer.alloc(INTEGRATION_MANIFEST_LIMIT + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size > INTEGRATION_MANIFEST_LIMIT) throw oversizedIntegrationManifest();
      bytes = buffer.subarray(0, size);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof ContractError) throw error;
    throw new ContractError('desktop_manifest_unavailable', 'integration integration requires the NNA manifest', { cause: error });
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  }
  catch (error) {
    throw new ContractError('desktop_manifest_invalid', 'integration integration manifest is invalid', { cause: error });
  }
}

function oversizedIntegrationManifest() {
  return new ContractError('manifest_too_large', 'integration integration manifest exceeds the size limit');
}

function waitForShutdown(signal, server) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', finish);
      server.off('close', finish);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      resolve();
    };
    signal?.addEventListener('abort', finish, { once: true });
    server.once('close', finish);
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
  });
}
