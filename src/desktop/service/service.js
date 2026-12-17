// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveManifest } from '../../config.js';
import { ContractError, newId } from '../../ids.js';
import { VERSION } from '../../product.js';
import { SecretBroker } from '../../secret-broker.js';
import { DesktopActionRunner } from './action-runner.js';
import { DesktopAttention } from './attention.js';
import { DesktopAuth, CSRF_HEADER } from './auth.js';
import { DesktopDevServerDiscovery } from './dev-servers.js';
import { DesktopEventBus } from './event-bus.js';
import { DesktopFolderStore } from './folders.js';
import { DesktopGoalLoop } from './goal-loop.js';
import { DesktopServiceLock } from './lock.js';
import { DesktopMessageQueue } from './message-queue.js';
import { DesktopPreferences } from './preferences.js';
import { DesktopProjectActionStore } from './project-actions.js';
import { DesktopProjectStore } from './projects.js';
import { DesktopProviderService } from './providers.js';
import { DesktopScheduledTasks } from './scheduled-tasks.js';
import { createDesktopSession } from './session-create.js';
import { DesktopSessionHost } from './session-host.js';
import { DesktopSessionStore } from './sessions.js';
import { DesktopSnippetStore } from './snippets.js';
import { DesktopSourceControl } from './source-control-status.js';
import { DesktopTerminalManager } from './terminal-manager.js';
import { DesktopThemeStore } from './themes.js';
import { dispatchAttentionRequest } from './routes-attention.js';
import { dispatchCoreRequest } from './routes.js';
import { dispatchOverviewRequest } from './routes-overview.js';
import { dispatchDiagnosticsRequest } from './routes-diagnostics.js';
import { dispatchDevServerRequest } from './routes-dev-servers.js';
import { dispatchProjectActionRequest } from './routes-project-actions.js';
import { dispatchWorkspaceRequest } from './routes-workspace.js';
import { readJsonBody, sendFailure, sendJson, HttpError, methodNotAllowed } from './http-util.js';
import { serveStaticAsset } from './static-files.js';

const LOOPBACK_BIND = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_CLIENT_ROOT = fileURLToPath(new URL('../client', import.meta.url));

export async function startDesktopService(options = {}) {
  const paths = requireDesktopPaths(options);
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_BIND.has(host)) throw new ContractError('desktop_bind_invalid', 'desktop service must bind to loopback');
  const manifestPath = options.manifestPath ?? join(paths.config, 'manifest.json');
  const clientRoot = options.clientRoot ?? DEFAULT_CLIENT_ROOT;
  const lock = new DesktopServiceLock(paths.desktopLocks);
  await lock.acquire();
  let resources = null;
  let server = null;
  try {
    await ensureDesktopManifest(manifestPath);
    resources = await createServiceResources(options, paths, manifestPath);
    const auth = resources.auth;
    server = createServer((request, response) => {
      void handleRequest(request, response, resources.baseContext, clientRoot, auth).catch((error) => sendFailure(response, error));
    });
    server.headersTimeout = 15_000;
    server.keepAliveTimeout = 5_000;
    server.requestTimeout = 0;
    await listen(server, options.port ?? 0, host);
    const address = server.address();
    auth.setPort(address.port);
    const baseUrl = `http://127.0.0.1:${address.port}`;
    return serviceHandle({ server, address, baseUrl, resources, lock });
  } catch (error) {
    if (server && server.listening) await new Promise((resolve) => server.close(() => resolve()));
    await resources?.scheduledTasks?.stop?.().catch(() => undefined);
    resources?.goalLoop?.stop?.();
    resources?.messageQueue?.stop?.();
    await resources?.actionRunner?.closeAll?.().catch(() => undefined);
    resources?.eventBus?.closeAll?.();
    await resources?.host.shutdown?.().catch(() => undefined);
    await lock.release().catch(() => undefined);
    throw error;
  }
}

function requireDesktopPaths(options) {
  const paths = options.paths;
  if (!paths || typeof paths.root !== 'string' || typeof paths.desktopChats !== 'string') {
    throw new ContractError('desktop_paths_missing', 'desktop service requires resolved user data paths');
  }
  return paths;
}

function serviceHandle(parts) {
  const { server, address, baseUrl, resources, lock } = parts;
  const auth = resources.auth;
  let closing = null;
  return Object.freeze({
    server, address, port: address.port, baseUrl,
    launchUrl: `${baseUrl}/?token=${encodeURIComponent(auth.launchToken)}`,
    instanceId: resources.instanceId, startedAt: resources.startedAt, auth,
    eventBus: resources.eventBus, host: resources.host, projects: resources.projects,
    sessions: resources.sessions, folders: resources.folders, snippets: resources.snippets,
    preferences: resources.preferences, providers: resources.providers, terminals: resources.terminals,
    scheduledTasks: resources.scheduledTasks, messageQueue: resources.messageQueue, goalLoop: resources.goalLoop,
    projectActions: resources.projectActions, actionRunner: resources.actionRunner, devServers: resources.devServers,
    attention: resources.attention,
    close: () => {
      closing ??= closeService({
        server, eventBus: resources.eventBus, host: resources.host,
        terminals: resources.terminals, scheduledTasks: resources.scheduledTasks,
        goalLoop: resources.goalLoop, messageQueue: resources.messageQueue,
        actionRunner: resources.actionRunner, lock,
      });
      return closing;
    },
  });
}

async function createServiceResources(options, paths, manifestPath) {
  const projects = await new DesktopProjectStore({ path: paths.desktopProjects, trustedWorkspacesPath: paths.trustedWorkspaces }).initialize();
  const sessions = await new DesktopSessionStore({ sessionsPath: paths.desktopSessions, trashRoot: paths.desktopTrash }).initialize();
  const folders = await new DesktopFolderStore({ path: paths.desktopFolders }).initialize();
  const snippets = await new DesktopSnippetStore({ path: paths.desktopSnippets }).initialize();
  const themes = await new DesktopThemeStore({ path: paths.desktopThemes }).initialize();
  const preferences = await new DesktopPreferences(paths.desktopPreferences).initialize();
  const secretBroker = options.secretBroker ?? new SecretBroker({
    vaultPath: paths.secretVault,
    keyPath: paths.secretKey,
    auditPath: paths.secretAudit,
  });
  const providers = new DesktopProviderService({
    manifestPath, configRoot: paths.config, environment: options.environment, fetch: options.providerFetch, secretBroker,
  });
  const projectActions = await new DesktopProjectActionStore({ path: paths.desktopProjectActions }).initialize();
  const eventBus = new DesktopEventBus({ ringLimit: options.eventRingLimit, heartbeatMs: options.heartbeatMs });
  const auth = new DesktopAuth({ launchToken: options.launchToken, port: 0 });
  const instanceId = newId('desktop');
  const startedAt = Date.now();
  const sessionContext = { paths, projects, sessions, providers, host: null, eventBus };
  const host = new DesktopSessionHost({
    paths, sessions, projects, manifestPath, eventBus, providerFactory: options.providerFactory,
    semanticReviewer: options.semanticReviewer, engineClass: options.engineClass, maxHot: options.maxHot, secretBroker,
    sessionCreator: (body) => createDesktopSession(sessionContext, body),
  });
  sessionContext.host = host;
  const attention = new DesktopAttention({
    sessions, eventBus, describe: (session) => host.describe(session), now: options.clock,
  });
  host.setAttention(attention);
  const messageQueue = await new DesktopMessageQueue({
    path: paths.desktopMessageQueue,
    host,
    sessions,
    eventBus,
    retryMs: options.queueRetryMs,
  }).initialize();
  host.setMessageQueue(messageQueue);
  const goalLoop = new DesktopGoalLoop({ host, sessions, eventBus, messageQueue, now: options.clock });
  host.setGoalLoopRunner(goalLoop);
  const terminals = new DesktopTerminalManager({
    eventBus,
    spawnProcess: options.spawnProcess,
    platform: options.platform,
    env: options.terminalEnv,
    detectShells: options.terminalShellDetector,
  });
  const actionRunner = new DesktopActionRunner({
    eventBus,
    spawnProcess: options.actionSpawnProcess,
    platform: options.platform,
    shutdownTimeoutMs: options.actionShutdownTimeoutMs,
    clock: options.clock,
  });
  const devServers = new DesktopDevServerDiscovery({
    spawnProcess: options.devServerSpawnProcess,
    fetchImpl: options.devServerFetch,
    platform: options.platform,
    timeoutMs: options.devServerTimeoutMs,
    probeTimeoutMs: options.devServerProbeTimeoutMs,
    getOwnPorts: () => [auth.port],
    getOwnPids: () => [process.pid],
  });
  const sourceControl = new DesktopSourceControl({
    ghCommand: options.sourceControlGhCommand, ghRunner: options.sourceControlGhRunner, ghTimeoutMs: options.sourceControlGhTimeoutMs,
  });
  const scheduledTasks = await new DesktopScheduledTasks({
    path: paths.desktopScheduledTasks,
    clock: options.clock,
    pollMs: options.scheduledTasksPollMs,
    projects,
    sessions,
    host,
    paths,
    eventBus,
    runCheck: options.scheduledCheckRunner,
    checkTimeoutMs: options.scheduledCheckTimeoutMs,
    worktreeCleanupTimeoutMs: options.scheduledWorktreeCleanupTimeoutMs,
    loopsRoot: options.scheduledLoopsRoot,
    createSession: (body) => createDesktopSession(sessionContext, body),
  }).initialize();
  scheduledTasks.start();
  messageQueue.start();
  goalLoop.start();
  const baseContext = {
    paths, manifestPath, projects, sessions, folders, snippets, themes, preferences, providers, eventBus, host, terminals,
    scheduledTasks, messageQueue, projectActions, actionRunner, devServers, attention, auth, sourceControl,
    configChanged: () => void host.invalidateIdleEngines(),
    info: () => ({
      name: 'NNA Desktop', product: 'NotNativeAgent', version: VERSION, protocol: 1, instanceId, startedAt,
      capabilities: { events: true, workspace: true, terminal: true, providers: true, themes: ['system', 'light', 'dark'] },
    }),
  };
  return {
    projects, sessions, folders, snippets, themes, preferences, providers, scheduledTasks, messageQueue, goalLoop, eventBus, host,
    terminals, projectActions, actionRunner, devServers, attention, auth, sourceControl, baseContext, instanceId, startedAt,
  };
}

export async function ensureDesktopManifest(manifestPath) {
  try {
    await readFile(manifestPath, 'utf8');
    return;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await mkdir(dirname(manifestPath), { recursive: true, mode: 0o700 });
  const deferred = { format_version: 1, persistence: 'durable', provider_setup: 'deferred' };
  resolveManifest(deferred);
  const temporary = `${manifestPath}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, `${JSON.stringify(deferred, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, manifestPath);
}

async function handleRequest(request, response, baseContext, clientRoot, auth) {
  auth.assertHost(request);
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/api/auth/exchange') {
    if (request.method !== 'POST') throw methodNotAllowed(['POST']);
    auth.assertOrigin(request);
    const contentType = request.headers['content-type'];
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
      throw new HttpError(415, 'desktop_content_type_invalid', 'mutating requests require application/json');
    }
    const body = await readJsonBody(request, 16_384);
    const exchanged = auth.exchange(body.token);
    return sendJson(response, 200, {
      authenticated: true,
      principal: exchanged.principal,
      csrfToken: exchanged.csrfToken,
      credential: exchanged.credential,
      csrfHeader: CSRF_HEADER,
      info: baseContext.info(),
    }, { 'set-cookie': auth.cookieHeader(exchanged.credential) });
  }
  if (!url.pathname.startsWith('/api/')) {
    return serveStaticAsset(request, response, url, clientRoot);
  }
  const session = auth.authenticate(request);
  if (!['GET', 'HEAD'].includes(request.method)) auth.assertMutation(request, session);
  const context = { ...baseContext, authSession: session };
  const actionHandled = await dispatchProjectActionRequest(context, request, response, url);
  if (actionHandled !== false) return;
  const devServerHandled = await dispatchDevServerRequest(context, request, response, url);
  if (devServerHandled !== false) return;
  const attentionHandled = await dispatchAttentionRequest(context, request, response, url);
  if (attentionHandled !== false) return;
  const overviewHandled = await dispatchOverviewRequest(context, request, response, url);
  if (overviewHandled !== false) return;
  const diagnosticsHandled = await dispatchDiagnosticsRequest(context, request, response, url);
  if (diagnosticsHandled !== false) return;
  const handled = await dispatchCoreRequest(context, request, response, url);
  if (handled !== false) return;
  const workspaceHandled = await dispatchWorkspaceRequest(context, request, response, url);
  if (workspaceHandled !== false) return;
  if (url.pathname === '/api/events') {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    const cursor = request.headers['last-event-id'] ?? url.searchParams.get('cursor');
    const sessionId = url.searchParams.get('sessionId') ?? undefined;
    baseContext.eventBus.subscribe(request, response, { cursor, sessionId });
    return;
  }
  throw new HttpError(404, 'desktop_endpoint_missing', 'desktop endpoint was not found');
}

async function closeService(parts) {
  await parts.scheduledTasks.stop().catch(() => undefined);
  parts.goalLoop?.stop?.();
  parts.messageQueue?.stop?.();
  parts.terminals.closeAll();
  await parts.actionRunner?.closeAll?.().catch(() => undefined);
  await parts.host.shutdown().catch(() => undefined);
  parts.eventBus.closeAll();
  if (parts.server.listening) {
    await new Promise((resolve) => parts.server.close(() => resolve()));
  }
  parts.server.closeAllConnections?.();
  await parts.lock.release().catch(() => undefined);
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}
