// SPDX-License-Identifier: Apache-2.0
import { SessionEngine } from './engine.js';
import { ConversationRegistry } from './engine/conversation-state.js';
import { ContractError, newId } from './ids.js';
import { TuiProjection } from './experience/projection.js';
import { FairScheduler } from './provider/fair-scheduler.js';
import { resolveUserDataPaths, userDataPaths } from './product.js';
import {
  booleanSettingValue, withBooleanSetting, withContextSettings, withRecoverySettings,
  withPrimaryRoute, withUpdatedProvider,
  withGlobalSpecialistRoutes,
  withKeyBindings, withMcpEnabled, withMcpServer, withMcpServerUpdate, withRuntimeLimits,
} from './provider/route-configuration.js';
import { SearxngClient } from './searxng-client.js';
import { HostedSearchClient } from './web-search-hosted.js';
import { CredentialResolver } from './credential-bindings.js';
import { SearxngDeployment } from './searxng-deployment.js';
import { cleanupUnreferencedMcpCredential, configuredMcpStatus, deleteConfiguredMcpServer, isMcpCredentialCleanupPending, testConfiguredMcpServer, withMcpCredentialMutation } from './experience/mcp.js';
import {
  addWebSearchProfile, bindWebSearchProviderKey, configureWebSearch, deleteWebSearchProfile,
  deployWebSearch, disableWebSearch, enableWebSearch, manageWebSearch, removeWebSearchDeployment,
  resetWebSearch, setPrimaryWebSearchProfile, setWebSearchProviderState, webSearchStatus,
} from './experience/websearch.js';
import { nextReviewPosture, reviewPostureNotice } from './review-posture.js';
import { tabPoolRecords } from './experience/presentation.js';
import { createNextConversation, createWorkspaceConversation, observeWorkspaceChange } from './experience/directory.js';
import { restoreWorkspace } from './experience/restore.js';
import { validateKeyBindings } from './experience/key-bindings.js';
import { WorkspaceTabPersistence } from './experience/tab-persistence.js';
import { maybeAutoNameConversation, renameWorkspaceConversation } from './experience/conversation-title.js';
import { attachCreatedSession, rollbackCreatedSession } from './experience/create.js';
const INTERACTIVE_OPERATOR = 'authenticated-interactive-operator';
import { appliedProviderTestResult, testProviderProfile } from './experience/provider-test.js';
import { availableWorkspaceModels, qualifyWorkspaceModel } from './experience/models.js';
import { sweepWorkspaceModels } from './experience/model-sweep.js';
import { publishWorkspaceConfiguration } from './experience/configuration-publication.js';
import { configurationIntent } from './experience/configuration-intents.js';
import { providerAdditionPlan, providerCatalogEntries, projectSessionRoute, publishProviderCatalog, publishSpecialistRoutes, specialistRouteEntries } from './experience/provider-catalog.js';
import { clearWorkspaceProviderRole, configureWorkspaceProviderRoute, deleteWorkspaceProvider, selectWorkspaceModel, selectWorkspaceProviderRole, selectWorkspaceRoleModel } from './experience/provider-routing.js';
import { runGatewayCommand } from './gateway-cli.js';
import { runOpencodeServiceCommand } from './opencode-cli.js';
import { runWebFetchCommand } from './web-fetch-cli.js';
import { discoverWorkspaceProviderModels, qualifyWorkspaceProvider } from './experience/provider-discovery.js';
import { listManagedMcpCredentials, saveManagedMcpCredential } from './mcp-credentials.js';
import { initializeWorkspaceDream, runWorkspaceDreamCommand } from './experience/dream.js';
import { resumeWorkspaceConversation } from './experience/resume.js';
import { SecretBroker } from './secret-broker.js';
import { ConsoleAuthority } from './experience/console-authority.js';
import { deleteUnreferencedSecret, listSecretsWithReferences } from './secret-management.js';
import { cancelWorkspaceSession, clearWorkspaceSession, compactWorkspaceSession, handoffWorkspaceSession, initializeWorkspaceSessionBroker, submitWorkspaceSession, workspaceBrokerSessions } from './experience/session-broker.js';
import { settleConsoleQuestion } from './experience/question-control.js';
import { acceptPendingSubmission, beginSessionSubmission, presentSubmissionFailure } from './experience/submission.js';
import { throwWorkspaceShutdownFailures } from './experience/shutdown-failure.js';
export class ExperienceEngine {
  #tasks = new Set();
  #creatingSessions = new Map();
  #closing = false;
  constructor(options) {
    this.config = options.config;
    this.dataPaths = resolveUserDataPaths(options.dataPaths);
    this.options = options.dataPaths?.root ? { ...options, dataPaths: this.dataPaths } : options;
    const defaults = this.dataPaths.root ? this.dataPaths : userDataPaths();
    this.projection = options.projection ?? new TuiProjection();
    this.sessions = new Map();
    this.consoleId = options.consoleId ?? newId('console');
    this.consoleAuthority = new ConsoleAuthority(options.tabPoolPath, options.authorityLock);
    this.restoreFailures = [];
    this.onChange = options.onChange ?? (() => undefined);
    this.scheduler = options.scheduler ?? new FairScheduler({
      limit: this.config.limits.providerConcurrency, maxQueued: this.config.limits.providerQueueLimit,
    });
    // Why a surface-wide family registry: every console conversation joins one map.
    this.conversations = options.conversations ?? new ConversationRegistry();
    this.webSearchConfigPath = options.webSearchConfigPath ?? this.dataPaths.webSearchConfig ?? defaults.webSearchConfig;
    this.gatewayConfigPath = options.gatewayConfigPath ?? this.dataPaths.gatewayConfig ?? defaults.gatewayConfig;
    this.secretBroker = options.secretBroker ?? new SecretBroker({
      vaultPath: this.dataPaths.secretVault ?? defaults.secretVault,
      keyPath: this.dataPaths.secretKey ?? defaults.secretKey,
      auditPath: this.dataPaths.secretAudit ?? defaults.secretAudit,
      audit: async (event) => this.options.logger?.record({ type: 'secret_broker_event', ...event }),
    });
    this.webSearchClient = options.webSearchClient ?? new SearxngClient();
    this.hostedWebSearchClient = options.hostedWebSearchClient
      ?? new HostedSearchClient({ credentialResolver: new CredentialResolver({ secretBroker: this.secretBroker }) });
    this.searxngDeployment = options.searxngDeployment ?? new SearxngDeployment({
      root: options.managedSearxngRoot ?? this.dataPaths.managedSearxng ?? defaults.managedSearxng,
      client: this.webSearchClient,
    });
    this.tabPersistence = new WorkspaceTabPersistence({
      path: options.tabPoolPath, writer: options.tabPoolWriter,
      consoleId: this.consoleId,
      enabled: () => this.config.persistence === 'durable' && options.tabPoolPath && this.restoreFailures.length === 0,
      snapshot: () => ({ tabs: tabPoolRecords(this.sessions, this.projection), activeId: this.projection.activeId }),
      onFailure: (error) => {
        this.projection.showNotice('persistence',
          `Console tab state was not saved (${error.code ?? 'tab_pool_write_failed'}); it will retry on the next change.`);
        this.onChange();
      },
    });
  }
  initializeDream() {
    return initializeWorkspaceDream(this);
  }
  initializeSessionBroker() {
    return initializeWorkspaceSessionBroker(this);
  }
  dreamCommand(action) {
    return runWorkspaceDreamCommand(this, action);
  }
  async restore() {
    const result = await restoreWorkspace(this);
    if (result.complete) await this._savePoolRecoverable();
    return result.mainId;
  }
  acquireConsoleAuthority() {
    return this.consoleAuthority.acquire();
  }
  async toggleWorkSummary() {
    if (!this.projection.toggleWorkSummary()) return false;
    this.onChange();
    await this._savePoolRecoverable();
    return true;
  }
  async create(name = 'Main', sessionId = newId('session'), options = {}) {
    if (isMcpCredentialCleanupPending(this)) throw new ContractError('mcp_credentials_busy', 'MCP credential cleanup is in progress');
    if (this.#closing) throw new ContractError('session_engine_unavailable', 'console is shutting down');
    if (this.sessions.has(sessionId) || this.#creatingSessions.has(sessionId)) {
      throw new ContractError('session_duplicate', 'conversation is already attached');
    }
    if (this.projection.sessions.has(sessionId)) throw new ContractError('session_duplicate', 'conversation tab is already attached');
    const output = async (event) => {
      acceptPendingSubmission(this, this.sessions.get(sessionId), event);
      this.projection.apply(sessionId, event);
      this.options.logger?.record(event, { sessionId });
      this.onChange();
    };
    const paths = this.dataPaths;
    const defaults = paths.root ? paths : userDataPaths();
    const sourceConfig = options.config ?? this.config;
    const synchronizedConfig = withGlobalSpecialistRoutes(sourceConfig, this.config).config;
    const sessionConfig = Object.freeze({ ...synchronizedConfig, version: sourceConfig.version });
    const engine = new SessionEngine({
      config: sessionConfig, sessionId, surface: 'interactive_tui', output,
      dataPaths: paths,
      storeRoot: this.options.storeRoot ?? paths.sessions ?? defaults.sessions,
      reviewerRoot: this.options.reviewerRoot ?? paths.reviewerLedger ?? defaults.reviewerLedger,
      attachmentRoot: this.options.attachmentRoot,
      // Why: the private tab pool is shared by concurrent Consoles; a diagnostic session claims only its own labels.
      consoleId: this.consoleId,
      providerFactory: this.options.providerFactory,
      semanticReviewer: this.options.semanticReviewer, memoryAdapter: this.options.memoryAdapter,
      mcpTransportFactory: this.options.mcpTransportFactory, hookRoot: this.options.hookRoot,
      hookRoots: options.hookRoots ?? this.options.hookRoots,
      skillRoots: options.skillRoots ?? this.options.skillRoots,
      scheduler: this.scheduler, secretBroker: this.secretBroker,
      conversationRegistry: this.conversations,
      webSearchConfigPath: this.webSearchConfigPath, webSearchClient: this.webSearchClient,
      workspaceChanged: (event) => observeWorkspaceChange(this, sessionId, event),
      mcpControl: {
        status: () => ({ configured: this.config.mcpServers, active: sessionConfig.mcpServers }),
        test: (id) => this.testMcpServer(id),
      },
    });
    const previousActiveId = this.projection.activeId;
    const settled = Promise.withResolvers();
    this.#creatingSessions.set(sessionId, settled.promise);
    try {
      await engine.initialize({ deferMcp: true });
      if (this.#closing) throw new ContractError('session_engine_unavailable', 'console is shutting down');
      return await attachCreatedSession(this, name, sessionId, options, sessionConfig, engine);
    } catch (error) {
      await rollbackCreatedSession(this, sessionId, engine, previousActiveId, options.persist !== false);
      throw error;
    } finally {
      this.#creatingSessions.delete(sessionId);
      settled.resolve();
    }
  }
  resume(sessionId) {
    return resumeWorkspaceConversation(this, sessionId);
  }
  createNext() {
    return createNextConversation(this);
  }
  createAtWorkspace(value) {
    return createWorkspaceConversation(this, value);
  }
  submitActive(content, options = {}) {
    const session = this._active();
    return this.#own(beginSessionSubmission(this, session, content, {
      principal: INTERACTIVE_OPERATOR, requestPrefix: 'tui', includeAttachments: true,
      fromEditor: options.fromEditor === true, reportRejection: true,
    }), session.id);
  }
  brokerSessions() {
    return workspaceBrokerSessions(this);
  }
  submitSession(sessionId, content, requestId) {
    return submitWorkspaceSession(this, sessionId, content, requestId);
  }
  cancelSession(sessionId, expectedTurnId, fenceRequestIds) {
    return cancelWorkspaceSession(this, sessionId, expectedTurnId, fenceRequestIds);
  }
  compactSession(sessionId) {
    return compactWorkspaceSession(this, sessionId);
  }
  handoffSession(sessionId) {
    return handoffWorkspaceSession(this, sessionId);
  }
  clearSession(sessionId) {
    return clearWorkspaceSession(this, sessionId);
  }
  _savePoolForBroker() {
    return this.#savePool();
  }
  _tasksForBroker() {
    return this.#tasks;
  }
  steerActive(content) {
    const session = this._active();
    return session.ingress.submit({
      version: '1.0', type: 'steer', request_id: newId('tui'), content,
    }, INTERACTIVE_OPERATOR).then((result) => {
      if (result.accepted) this.projection.apply(session.id, {
        type: 'user_input', text: content, steering: true,
      });
      this.onChange();
      return result;
    });
  }
  decideActive(choice) {
    const session = this._active();
    const pending = this.projection.active().pendingPermission;
    if (!pending) throw new ContractError('permission_missing', 'no interactive permission is pending');
    return session.ingress.submit({
      version: '1.0', type: 'permission_decision', request_id: newId('tui'),
      permission_token: pending.permission_token, tool_request_id: pending.tool_request_id, choice,
    }, INTERACTIVE_OPERATOR);
  }
  answerActiveQuestion(answers) {
    return settleConsoleQuestion(this, 'answer', answers, INTERACTIVE_OPERATOR);
  }
  declineActiveQuestion() {
    return settleConsoleQuestion(this, 'decline', null, INTERACTIVE_OPERATOR);
  }
  cancelActive() {
    const session = this._active();
    if (this.projection.active().pendingPermission) return this.decideActive('cancel');
    return session.ingress.submit({
      version: '1.0', type: 'cancel', request_id: newId('tui'),
    }, INTERACTIVE_OPERATOR);
  }
  retryActiveAttachment(id, content) {
    const session = this._active();
    this.projection.apply(session.id, { type: 'user_input', text: content });
    return this.#own(session.ingress.submit({
      version: '1.0', type: 'attachment_retry', request_id: newId('tui'), attachment_id: id, content,
    }, INTERACTIVE_OPERATOR), session.id);
  }
  removeActiveAttachment(id) {
    const session = this._active();
    return session.ingress.submit({
      version: '1.0', type: 'attachment_remove', request_id: newId('tui'), attachment_id: id,
    }, INTERACTIVE_OPERATOR);
  }
  cycleReviewPosture() {
    const session = this._active();
    const projected = this.projection.active();
    projected.reviewPosture = nextReviewPosture(projected.reviewPosture);
    session.engine.reviewPosture = projected.reviewPosture;
    this.projection.showNotice('review', reviewPostureNotice(projected.reviewPosture));
    this.onChange();
    this.tabPersistence.observe(this.#savePool(), this.#tasks);
    return projected.reviewPosture;
  }
  switch(idOrName) {
    const session = [...this.sessions.values()].find((item) => item.id === idOrName || item.name === idOrName);
    if (!session) throw new ContractError('session_missing', 'conversation was not found');
    this.projection.activate(session.id);
    this.onChange();
    return { sessionId: session.id, name: session.name };
  }
  renameActive(name) {
    return renameWorkspaceConversation(this, name);
  }
  _maybeAutoName(session) {
    return maybeAutoNameConversation(this, session);
  }
  async closeActive(confirm = false) {
    const session = this._active();
    const projected = this.projection.active();
    if (session.main) {
      this.projection.showNotice('session', 'This Console\'s Main conversation remains attached until NNA exits.');
      this.onChange();
      return { protected: true };
    }
    if (projected.activeTurnId && !confirm) {
      projected.confirmClose = true;
      this.projection.showNotice('session', 'Active work is still running; use /confirm close to cancel and close it.');
      this.onChange();
      return { confirmation_required: true };
    }
    await session.engine.shutdown({ request_id: newId('tui_close'), type: 'shutdown' });
    this.sessions.delete(session.id);
    this.projection.remove(session.id);
    await this._savePoolRecoverable();
    this.onChange();
    return { closed: true };
  }
  async shutdown() {
    this.#closing = true;
    await Promise.allSettled([...this.#creatingSessions.values(), this.dreamStartup].filter(Boolean));
    this.projection.dispose();
    this.dream?.close();
    await this.sessionBroker?.close?.();
    let poolFailure = null;
    try {
      await this.#savePool();
    } catch (error) {
      poolFailure = error;
    }
    const shutdowns = await Promise.allSettled([...this.sessions.values()].map((session) => session.engine.shutdown({
      request_id: newId('tui_shutdown'), type: 'shutdown',
    })));
    await Promise.allSettled([...this.#tasks]);
    const cleanupFailures = [];
    for (const cleanup of [() => this.options.clipboardClose?.(),
      () => this.tabPersistence.wait(), () => this.consoleAuthority.release()]) {
      try {
        await cleanup();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    throwWorkspaceShutdownFailures(poolFailure, shutdowns, cleanupFailures);
  }
  activeEngine() {
    return this._active().engine;
  }
  activeConfig() {
    const engine = this.activeEngine();
    return engine.pendingConfig ?? engine.config;
  }
  async selectProvider(providerId) {
    const profile = this.activeConfig().connectionRecords[providerId];
    if (!profile) throw new ContractError('provider_missing', `provider ${providerId} is not configured`);
    return this.selectProviderForRole('primary', providerId);
  }
  async selectModel(model) {
    if (!model || model.length > 256) throw new ContractError('invalid_model', 'model name is required and bounded');
    const route = this.activeConfig().routes.primary;
    return this.selectRoute(route.providerId, model);
  }
  async selectRoute(providerId, model) {
    return selectWorkspaceModel(this, providerId, model);
  }
  async usePrimaryRoute() {
    const active = this._active();
    if (this.projection.active().role === 'primary') return { scope: 'primary' };
    const current = active.engine.pendingConfig ?? active.engine.config;
    const primary = this.config.routes.primary;
    const copied = withPrimaryRoute(current, primary.providerId, primary.model);
    const manifest = withGlobalSpecialistRoutes(copied.config, this.config).manifest;
    await this._updateSession(active, manifest);
    this._projectRoute(active.id, this.config.routes.primary);
    this.onChange();
    await this._savePoolRecoverable();
    return { scope: 'copied' };
  }
  async followPrimaryRoute() {
    return this.usePrimaryRoute();
  }
  selectProviderForRole(role, providerId) {
    return selectWorkspaceProviderRole(this, role, providerId);
  }
  selectRoleModel(role, providerId, model) {
    return selectWorkspaceRoleModel(this, role, providerId, model);
  }
  clearProviderForRole(role) {
    return clearWorkspaceProviderRole(this, role);
  }
  configureProviderRoute(role, setting, value) {
    return configureWorkspaceProviderRoute(this, role, setting, value);
  }
  async addProvider(input) {
    if (this.projection.active().role !== 'primary') {
      throw new ContractError('provider_primary_required', 'add providers from the Main conversation');
    }
    const { next, entries } = providerAdditionPlan(this.sessions, this._active().id, this.config, input);
    await publishWorkspaceConfiguration(this, entries, next, configurationIntent('provider'));
    for (const entry of entries) {
      if (entry.route) this._projectRoute(entry.session.id, entry.route);
    }
    this.onChange();
    await this._savePoolRecoverable();
    return next.config.connectionRecords[input.id];
  }
  async editProvider(id, input) {
    this._requireMainProviderManagement();
    const globalNext = withUpdatedProvider(this.config, id, input);
    const entries = [];
    for (const session of this.sessions.values()) {
      const current = session.engine.pendingConfig ?? session.engine.config;
      const sessionNext = withUpdatedProvider(current, id, input);
      entries.push({ session, manifest: sessionNext.manifest, route: sessionNext.config.routes.primary });
    }
    await publishWorkspaceConfiguration(this, entries, globalNext, configurationIntent('provider'));
    for (const entry of entries) this._projectRoute(entry.session.id, entry.route);
    this.onChange();
    await this._savePoolRecoverable();
    return globalNext.config.connectionRecords[id];
  }
  deleteProvider(id) {
    return deleteWorkspaceProvider(this, id);
  }
  async testProvider(id) {
    this._requireMainProviderManagement();
    const config = this.activeConfig();
    const profile = config.connectionRecords[id];
    if (!profile) throw new ContractError('provider_missing', `provider ${id} is not configured`);
    const provider = this.activeEngine().router.providerForProfile(profile);
    const result = await testProviderProfile(profile, provider, this.options);
    if (result.configuration) await this.editProvider(id, result.configuration);
    return appliedProviderTestResult(result);
  }
  async discoverProviderModels(input) {
    this._requireMainProviderManagement();
    return discoverWorkspaceProviderModels(this, input);
  }
  async qualifyProvider(input) {
    this._requireMainProviderManagement();
    return qualifyWorkspaceProvider(this, input);
  }
  async toggleConfigSetting(setting) {
    const value = !booleanSettingValue(this.config, setting);
    const config = await this.#publishGlobalConfiguration((current) => withBooleanSetting(current, setting, value), configurationIntent('boolean', { setting, value }));
    return { setting, value, config };
  }
  async configureContext(maxContextBytes, compactionThreshold, compressionThreshold,
    compressionLevel2Threshold, compressionLevel3Threshold) {
    const config = await this.#publishGlobalConfiguration((current) => withContextSettings(
      current, maxContextBytes, compactionThreshold, compressionThreshold, compressionLevel2Threshold, compressionLevel3Threshold,
    ), configurationIntent('context', { values: [maxContextBytes, compactionThreshold, compressionThreshold, compressionLevel2Threshold, compressionLevel3Threshold] }));
    return { maxContextBytes, compactionThreshold: config.limits.contextCompactionThreshold,
      compressionThreshold: config.limits.contextCompressionThreshold, compressionLevel2Threshold: config.limits.contextCompressionLevel2Threshold,
      compressionLevel3Threshold: config.limits.contextCompressionLevel3Threshold,
    };
  }
  async configureRecovery(maxModelSteps, localLimit, ladder, turnWallClockMs = this.config.recovery?.turnWallClockMs ?? null) {
    return (await this.#publishGlobalConfiguration(
      (current) => withRecoverySettings(current, maxModelSteps, localLimit, ladder, turnWallClockMs), configurationIntent('recovery', { includeWallClock: arguments.length >= 4 }),
    )).recovery;
  }
  async configureRuntimeLimits(values) {
    return (await this.#publishGlobalConfiguration((current) => withRuntimeLimits(current, values), configurationIntent('limits', values))).limits;
  }
  async configureKeyBindings(bindings) {
    return validateKeyBindings((await this.#publishGlobalConfiguration((current) => withKeyBindings(current, bindings), configurationIntent('bindings'))).tui.keyBindings);
  }
  async #publishGlobalConfiguration(transform, intent) {
    const globalNext = transform(this.config);
    const entries = [];
    for (const session of this.sessions.values()) {
      const current = session.engine.pendingConfig ?? session.engine.config;
      entries.push({ session, manifest: transform(current).manifest });
    }
    await publishWorkspaceConfiguration(this, entries, globalNext, intent);
    this.onChange();
    await this._savePoolRecoverable();
    return globalNext.config;
  }
  mcpStatus() {
    return configuredMcpStatus(this.config, this.activeEngine());
  }
  async addMcpServer(input) {
    this.#requirePrimaryMcpManagement();
    return withMcpCredentialMutation(this, () => this.#publishMcpConfiguration(withMcpServer(this.config, input)));
  }
  saveMcpCredential(id, token) {
    // Security: credential writes are MCP management — gated like every sibling
    // mutation, or a specialist console could plant a primary-scoped credential.
    this.#requirePrimaryMcpManagement();
    return withMcpCredentialMutation(this, () => saveManagedMcpCredential(this.dataPaths, id, token));
  }
  listMcpCredentials() {
    this.#requirePrimaryMcpManagement();
    return listManagedMcpCredentials(this.dataPaths);
  }
  removeMcpCredential(reference, confirmUnshared = false) {
    this.#requirePrimaryMcpManagement();
    return cleanupUnreferencedMcpCredential(this, reference, confirmUnshared, this.#creatingSessions);
  }
  async editMcpServer(id, input) {
    this.#requirePrimaryMcpManagement();
    return withMcpCredentialMutation(this, () => this.#publishMcpConfiguration(withMcpServerUpdate(this.config, id, input)));
  }
  async setMcpEnabled(id, enabled) {
    this.#requirePrimaryMcpManagement();
    return withMcpCredentialMutation(this, () => this.#publishMcpConfiguration(withMcpEnabled(this.config, id, enabled)));
  }
  async deleteMcpServer(id) {
    this.#requirePrimaryMcpManagement();
    return withMcpCredentialMutation(this, () => deleteConfiguredMcpServer(this, id, (next) => this.#publishMcpConfiguration(next)));
  }
  async testMcpServer(id) {
    return testConfiguredMcpServer({
      config: this.config, webSearchConfigPath: this.webSearchConfigPath,
      webSearchClient: this.webSearchClient, transportFactory: this.options.mcpTransportFactory,
      secretBroker: this.secretBroker,
    }, id);
  }
  async availableModels() {
    return availableWorkspaceModels(this);
  }

  async modelSweep(options = {}) {
    return sweepWorkspaceModels(this, options);
  }

  async qualifyActiveModel() {
    return qualifyWorkspaceModel(this);
  }
  webSearchStatus(test = false, profileId = null) {
    return webSearchStatus(this.#webSearchState(), test, profileId);
  }
  configureWebSearch(endpoint, managed = false) {
    return configureWebSearch(this.#webSearchState(), endpoint, managed);
  }
  addWebSearchProfile(displayName, endpoint, options = {}) {
    return addWebSearchProfile(this.#webSearchState(), displayName, endpoint, options);
  }
  bindWebSearchProviderKey(provider, credential) {
    return bindWebSearchProviderKey(this.#webSearchState(), provider, credential);
  }
  setWebSearchProviderState(profileId, disabled) {
    return setWebSearchProviderState(this.#webSearchState(), profileId, disabled);
  }
  async enableWebSearch() {
    return enableWebSearch(this.#webSearchState());
  }
  setPrimaryWebSearchProfile(profileId) {
    return setPrimaryWebSearchProfile(this.#webSearchState(), profileId);
  }
  deleteWebSearchProfile(profileId) {
    return deleteWebSearchProfile(this.#webSearchState(), profileId);
  }
  async disableWebSearch() {
    return disableWebSearch(this.#webSearchState());
  }
  async resetWebSearch() {
    return resetWebSearch(this.#webSearchState());
  }
  async deployWebSearch() {
    return deployWebSearch(this.#webSearchState());
  }
  async removeWebSearchDeployment() {
    return removeWebSearchDeployment(this.#webSearchState());
  }
  manageWebSearch(action) {
    return manageWebSearch(this.#webSearchState(), action);
  }
  gatewayCommand(args) {
    return runGatewayCommand(args, this.dataPaths);
  }
  opencodeCommand(args) {
    return runOpencodeServiceCommand(args, this.dataPaths);
  }
  listSecrets() {
    this.#requirePrimarySecretManagement();
    return listSecretsWithReferences(this.secretBroker, this.config);
  }
  createSecret(input) {
    this.#requirePrimarySecretManagement();
    return this.secretBroker.create(input);
  }
  renameSecret(id, label) {
    this.#requirePrimarySecretManagement();
    return this.secretBroker.update(id, { label });
  }
  rotateSecret(id, fields) {
    this.#requirePrimarySecretManagement();
    return this.secretBroker.rotate(id, fields);
  }
  setSecretEnabled(id, enabled) {
    this.#requirePrimarySecretManagement();
    return this.secretBroker.setEnabled(id, enabled);
  }
  deleteSecret(id) {
    this.#requirePrimarySecretManagement();
    return deleteUnreferencedSecret(this.secretBroker, this.config, id);
  }
  webFetchCommand(args) {
    return runWebFetchCommand(args, this.dataPaths);
  }
  reportError(error) {
    this.projection.showNotice(error.code ?? 'console', error.message ?? 'Console input failed.');
    this.onChange();
  }
  _requireMainProviderManagement() {
    if (this.projection.active().role !== 'primary') {
      throw new ContractError('provider_primary_required', 'manage provider profiles from the Main conversation');
    }
  }
  _requireMainSpecialistManagement() {
    if (this.projection.active().role !== 'primary') {
      throw new ContractError('provider_main_required', 'assign global reviewer, sub-agent, and vision profiles from Main');
    }
  }
  #webSearchState() {
    return {
      path: this.webSearchConfigPath, client: this.webSearchClient,
      hostedClient: this.hostedWebSearchClient, deployment: this.searxngDeployment,
      secretBroker: this.secretBroker,
    };
  }
  #requirePrimaryMcpManagement() {
    if (this.projection.active().role !== 'primary') {
      throw new ContractError('mcp_primary_required', 'manage MCP servers from the Main conversation');
    }
  }
  #requirePrimarySecretManagement() {
    if (this.projection.active().role !== 'primary') {
      throw new ContractError('secret_primary_required', 'manage local secrets from the Main conversation');
    }
  }
  async #publishMcpConfiguration(next) {
    await publishWorkspaceConfiguration(this, [], next, configurationIntent('mcp'));
    this.onChange();
    await this._savePoolRecoverable();
    return { servers: next.config.mcpServers, restartRequired: true };
  }
  _publishProviderCatalog(next) {
    return publishProviderCatalog(this, next);
  }
  _publishSpecialistRoutes(next, intent) {
    return publishSpecialistRoutes(this, next, intent);
  }
  async _updateSession(session, manifest) {
    await session.engine.updateConfiguration({
      request_id: newId('tui_config'), type: 'configuration_update', manifest,
    });
  }
  _projectRoute(sessionId, route) {
    projectSessionRoute(this, sessionId, route);
  }
  _active() {
    const session = this.sessions.get(this.projection.activeId);
    if (!session) throw new ContractError('session_missing', 'no active conversation');
    return session;
  }
  #savePool() {
    return this.tabPersistence.save();
  }
  _savePoolRecoverable() {
    return this.tabPersistence.recover();
  }
  #own(operation, sessionId) {
    const task = Promise.resolve(operation).catch((error) => presentSubmissionFailure(this, sessionId, error))
      .finally(() => this.#tasks.delete(task));
    this.#tasks.add(task);
    return task;
  }
}
