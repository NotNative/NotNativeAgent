// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from 'node:util';
import { AttachmentManager, AttachmentObservationRouter } from '../attachments.js';
import { MemoryBoundary } from '../memory.js';
import { McpManager } from '../mcp-manager.js';
import { ModelRouter } from '../provider/router.js';
import { InteractivePermissionBroker } from '../permission-broker.js';
import { QuestionBroker } from '../question-broker.js';
import { integrationQuestionBroker } from '../integration-questions.js';
import { ProviderRunner } from '../provider/runner.js';
import { RoutedSemanticReviewer } from '../provider/model-reviewer.js';
import { ReviewerLedger } from '../persistence/reviewer-ledger.js';
import { pathIdentity } from '../path-identity.js';
import { MandatoryReviewer } from '../reviewer.js';
import { mandatoryReviewEventTimeout, ToolGovernor } from '../tools/governor.js';
import { ToolLoop } from '../tools/loop.js';
import { ToolRegistry } from '../tool-registry.js';
import { integrationToolWorkspaceIdentityCheck } from '../integration-workspace-binding.js';
import { FairScheduler } from '../provider/fair-scheduler.js';
import { userDataPaths } from '../product.js';
import { HookRuntime } from '../hook-runtime.js';
import { ExtensionRegistry } from '../extensions.js';
import { ProjectGuidance } from '../guidance/project.js';
import { ProjectIntake } from '../project-intake.js';
import { ModelRuntimeRegistry } from '../provider/model-runtime.js';
import { ReliabilityEngine } from '../reliability-engine.js';
import { SkillRegistry } from '../skill-registry.js';
import { GovernanceEngine } from '../governance-engine.js';
import { GroundingPolicy } from '../governance/grounding-policy.js';
import { ContractError } from '../ids.js';
import { join } from 'node:path';
import { ConversationWork } from '../conversation-work.js';
import { TelegramNotificationQueue } from '../notifications/telegram.js';
import { CredentialResolver } from '../credential-bindings.js';
import { WindowsAdministrator } from '../windows-admin.js';

// Why: one desktop-surface vocabulary — the same boundary decision is made by the
// workspace-control checks and must not drift into divergent literal sets.
const DESKTOP_SURFACES = new Set(['desktop', 'desktop_subagent']);

export function installEngineComponents(engine, options, storeRoot, hooks) {
  installRouting(engine, options);
  engine.scheduler ??= options.scheduler ?? new FairScheduler({
    limit: engine.config.limits.providerConcurrency, maxQueued: engine.config.limits.providerQueueLimit,
  });
  installOutput(engine, options);
  installReliability(engine, options, hooks);
  installExtensions(engine, options);
  installGovernance(engine, options, storeRoot);
  installCapabilities(engine, options, storeRoot, hooks);
  installReview(engine, options);
  engine.toolLoop = toolLoop(engine, hooks);
  engine.providerRunner = providerRunner(engine, hooks);
}

function installRouting(engine, options) {
  engine.workspaceChanged = options.workspaceChanged ?? null;
  engine.credentialResolver = options.credentialResolver ?? new CredentialResolver({ secretBroker: options.secretBroker });
  engine.router = new ModelRouter(engine.config, options.providerFactory, {
    credentialResolver: engine.credentialResolver, sessionId: engine.sessionId,
  });
  engine.projectGuidance = options.projectGuidance ?? new ProjectGuidance(engine.config.workspaceRoot, {
    telemetry: engine.telemetry,
  });
  engine.projectIntake = options.projectIntake ?? new ProjectIntake(engine.config.workspaceRoot, {
    telemetry: engine.telemetry,
  });
  engine.modelRuntime = options.modelRuntime ?? new ModelRuntimeRegistry({ telemetry: engine.telemetry });
}

function installReliability(engine, options, hooks) {
  const recorder = (facts) => recordAuxiliaryProviderReceipt(engine, hooks, facts);
  const captureReceiptOwner = () => captureAuxiliaryReceiptOwner(engine);
  engine.reliability = options.reliability ?? new ReliabilityEngine({
    modelDialects: options.modelDialects,
    modelDialectPath: options.modelDialectPath ?? (process.env.NODE_TEST_CONTEXT ? null : engine.dataPaths.modelDialects ?? userDataPaths().modelDialects),
    continuationCompactor: options.continuationCompactor,
    scheduler: engine.scheduler,
    telemetry: engine.telemetry,
    contextTokenCounter: options.contextTokenCounter,
    contextRequestTokenCounter: options.contextRequestTokenCounter,
    contextTokenizerIdentity: options.contextTokenizerIdentity,
    contextTokenizerExact: options.contextTokenizerExact,
    tokenReceiptRecorder: recorder,
    captureTokenReceiptOwner: captureReceiptOwner,
  });
  engine.reliability.continuationCompactor?.setTokenReceiptRecorder?.(recorder);
  engine.reliability.continuationCompactor?.setTokenReceiptOwner?.(captureReceiptOwner);
  engine.recordProviderAttempt = recorder;
  engine.captureProviderAttemptOwner = captureReceiptOwner;
}

function installOutput(engine, options) {
  const output = options.output ?? (async () => undefined);
  engine.output = async (record) => {
    try {
      engine.telemetry?.record('runtime.output', outputStatus(record), outputTelemetry(record), {
        turnId: record?.turn_id ?? engine.active?.turnId,
        stepId: record?.step_id ?? engine.active?.stepId,
        attemptId: record?.attempt_id ?? engine.active?.attemptId,
        toolRequestId: record?.tool_request_id,
        outcome: record?.outcome,
        reasonCode: record?.reason_code ?? record?.code,
        effectCertainty: record?.effect_certainty,
      });
    } catch { /* Invariant: failed telemetry cannot suppress delivery to the output host. */ }
    return output(record);
  };
  engine.surface = options.surface ?? 'headless';
  engine.emitContextStatus = options.emitContextStatus === true;
}

function installExtensions(engine, options) {
  engine.extensions = options.extensionRegistry ?? new ExtensionRegistry();
  engine.hooks = new HookRuntime({
    root: options.hookRoot ?? engine.dataPaths.hooks ?? userDataPaths().hooks, events: engine.events,
    roots: options.hookRoots,
    runner: options.hookRunner,
  });
  engine.permissionBroker = permissionBroker(engine, options);
  engine.questionBroker = questionBroker(engine, options);
}

function boundedToolSurface(engine, options) {
  // Security: selected integration sessions must not inherit the Console's host-wide file paths.
  return engine.config.executionManifest !== null || DESKTOP_SURFACES.has(engine.surface);
}

function installCapabilities(engine, options, storeRoot, hooks) {
  installNotifications(engine, options); const imageObserver = createImageObserver(engine);
  installConversationWork(engine, options, hooks);
  engine.skills = options.skillRegistry ?? new SkillRegistry({ hosted: engine.config.executionManifest !== null,
    hostSkills: engine.config.skills, allowedTools: engine.config.executionManifest?.allowedTools,
    roots: options.skillRoots ?? (engine.dataPaths.skills ? [{ scope: 'user', path: engine.dataPaths.skills }] : []) });
  engine.tools = new ToolRegistry(engine.config.workspaceRoot, {
    workspaceIdentityCheck: integrationToolWorkspaceIdentityCheck(engine, options.workspaceBinding, options.workspaceBindingResolver),
    browserSurface: browserSurfaceFor(options),
    hostedBrowserTransport: options.hostedBrowserTransport ?? null,
    ...(options.hostedBrowserContext ? { hostedBrowserContext: options.hostedBrowserContext } : {}),
    hosted: engine.config.executionManifest !== null, boundedToWorkspace: boundedToolSurface(engine, options),
    administrator: administratorAdapter(engine, options),
    enabled: toolsAllowed(engine.config.executionManifest),
    allowedTools: engine.config.executionManifest?.allowedTools,
    sessionRankedOptions: rankedSessionOptions(engine),
    webSearchConfigPath: options.webSearchConfigPath ?? engine.dataPaths.webSearchConfig ?? userDataPaths().webSearchConfig,
    webSearchClient: options.webSearchClient,
    webFetchConfigPath: options.webFetchConfigPath ?? engine.dataPaths.webFetchConfig ?? userDataPaths().webFetchConfig,
    ...browserToolOptions(engine, options, imageObserver), integrationBrowserCallback: options.surface === 'desktop' && engine.subagentDepth === 0 ? options.integrationBrowserCallback : null, integrationAgentToolCallback: options.surface === 'desktop' && engine.subagentDepth === 0 ? options.integrationAgentToolCallback : null,
    lspConfigPath: options.lspConfigPath,
    lspSpawnProcess: options.lspSpawnProcess,
    skillRegistry: engine.skills,
    diagnosticContext: () => ({
      journalPath: engine.store?.path ?? null,
      sessionsRoot: engine.storeRoot,
      sessionId: engine.sessionId, consoleId: engine.consoleId ?? null,
      activeTurnId: engine.active?.turnId ?? null,
      state: engine.state.state,
    }),
    mcpControl: options.mcpControl,
    subagentControl: engine.config.executionManifest === null && engine.subagentDepth === 0 ? {
      workspaceRoot: engine.config.workspaceRoot,
      run: (input, signal, launch) => engine.runSubagent(input, signal, launch),
    } : null,
    workspaceControl: workspaceControl(engine),
    conversationWork: engine.work, terminalControl: { declare: (value) => declareTerminalOutcome(engine, value) }, questionBroker: engine.questionBroker,
    telegramNotifications: engine.telegramNotifications,
    activeTurnId: () => engine.active?.turnId ?? null, sessionHistory: historyToolOptions(engine),
  });
  engine.memory = new MemoryBoundary(engine.config.memory ?? { enabled: false }, options.memoryAdapter, { grounding: engine.grounding });
  engine.attachments = new AttachmentManager({
    config: engine.config.attachments ?? { enabled: false },
    root: options.attachmentRoot ?? join(storeRoot, 'attachments', engine.sessionId),
    router: imageObserver,
    persist: hooks.persist,
    status: (item) => engine.output({
      version: '1.0', type: 'attachment_status', session_id: engine.sessionId,
      turn_id: engine.active?.turnId ?? null, attachment_id: item.id, state: item.state,
      reason: item.reason ?? null, guidance: item.guidance ?? null,
    }),
    removeFile: options.attachmentRemoveFile, resolveUpload: options.attachmentUploadRead,
    cleanupOnClose: engine.config.persistence === 'ephemeral',
  });
  engine.mcp = new McpManager({
    registry: engine.tools, configs: engine.config.mcpServers ?? [],
    transportFactory: options.mcpTransportFactory,
    credentialResolver: engine.credentialResolver, sessionId: engine.sessionId,
  });
}

function installConversationWork(engine, options, hooks) {
  engine.work = options.conversationWork ?? new ConversationWork({
    persist: hooks.persist, output: engine.output, telemetry: engine.telemetry, sessionId: engine.sessionId,
    deferCompletion: () => engine.active !== null,
  });
}

function workspaceControl(engine) {
  // integration's native principal is bound to one configured workspace.
  if (engine.config.executionManifest !== null || ['desktop', 'desktop_subagent'].includes(engine.surface)) return null;
  return { change: (path) => engine.changeWorkspace(path) };
}

function administratorAdapter(engine, options) {
  if (process.platform !== 'win32' || engine.surface !== 'interactive_tui' || engine.config.executionManifest !== null) return null;
  return options.administrator ?? new WindowsAdministrator({
    output: ({ request, phase }) => engine.output({
      type: 'tool_status', version: '1.0', session_id: engine.sessionId, turn_id: engine.active?.turnId,
      tool_request_id: request.id, provider_call_id: request.providerCallId,
      tool: 'shell_run', status: 'running', execution_phase: phase,
    }),
  });
}

function declareTerminalOutcome(engine, value) {
  if (!engine.active) throw new ContractError('turn_inactive', 'turn_finish requires an active turn');
  const prior = engine.active.terminalDeclaration;
  if (prior?.declaredAtStepId === engine.active.stepId) {
    // Security: an identical re-declaration must match the whole declaration — a
    // second turn_finish differing only in a field not compared here must conflict,
    // not silently alias the first declaration.
    const priorDeclaration = { ...prior };
    delete priorDeclaration.declaredAtStepId;
    if (isDeepStrictEqual(priorDeclaration, value)) return prior;
    // Invariant: competing declarations in one provider step cannot select a terminal outcome by execution order.
    throw new ContractError('turn_declaration_conflict', 'Conflicting turn_finish declarations in one model step');
  }
  engine.active.terminalDeclaration = Object.freeze({ ...value, declaredAtStepId: engine.active.stepId });
  return engine.active.terminalDeclaration;
}

function createImageObserver(engine) {
  return new AttachmentObservationRouter(engine.router, /* observer */ undefined, {
    recordTokenReceipt: engine.recordProviderAttempt,
    captureTokenReceiptOwner: engine.captureProviderAttemptOwner,
  });
}

function historyToolOptions(engine) {
  return {
    transcript: () => engine.transcript,
    telemetry: engine.telemetry,
    compressionState: () => ({
      tier: engine.active?.contextPressureTier ?? 'none',
      compactionAttempts: engine.active?.compactionAttempts ?? 0,
    }),
  };
}

function installNotifications(engine, options) {
  if (engine.surface !== 'interactive_tui' || engine.config.executionManifest !== null) return;
  engine.telegramNotifications = options.telegramNotifications ?? new TelegramNotificationQueue(
    engine.dataPaths.telegramOutbox ?? userDataPaths().telegramOutbox, engine.sessionId,
    {
      durable: engine.config.persistence === 'durable',
      recoveryAvailable: sameRecoveryRoot(engine.storeRoot, engine.dataPaths.sessions ?? userDataPaths().sessions),
    },
  );
}

function sameRecoveryRoot(left, right) {
  return pathIdentity(left, right);
}

/** Which browser this conversation drives.
 *
 *  Why explicit rather than derived from `surface`: they answer different
 *  questions. `surface` describes how the conversation talks to the operator â€” a
 *  hosted chat still takes mid-turn questions, so it reports interactive_tui â€”
 *  while this says which browser it drives. Conflating them gave the OpenChamber
 *  surface the TUI's headless browser beside the pane already on screen.
 */
function browserSurfaceFor(options) {
  if (options.browserSurface) return options.browserSurface;
  return ['desktop', 'desktop_subagent'].includes(options.surface) ? 'desktop' : 'playwright';
}

/** The reviewer-ledger root the session rank reads; one directory scan at start. */
function rankedSessionOptions(engine) {
  return { root: engine.dataPaths.reviewerLedger ?? userDataPaths().reviewerLedger };
}

function browserToolOptions(engine, options, imageObserver) {  const defaults = engine.dataPaths.root ? engine.dataPaths : userDataPaths();
  return {
    browserManager: options.browserManager,
    browserRoot: join(engine.dataPaths.root ?? defaults.root, 'runtime', 'browser', engine.sessionId),
    managedPlaywrightRoot: options.managedPlaywrightRoot ?? engine.dataPaths.managedPlaywright ?? defaults.managedPlaywright,
    secretBroker: options.secretBroker, sessionId: engine.sessionId,
    observeImage: (path, mimeType, prompt, signal) => imageObserver.observe({
      managedPath: path, mimeType,
    }, prompt, signal),
    imageMaxBytes: () => engine.config.attachments?.maxBytes,
  };
}

function installReview(engine, options) {
  const semanticTimeoutMs = options.semanticReviewTimeoutMs ?? engine.config.limits.semanticReviewMs;
  engine.reviewerRoot = options.reviewerRoot ?? engine.dataPaths.reviewerLedger ?? userDataPaths().reviewerLedger;
  engine.ledger = new ReviewerLedger({
    durable: engine.config.persistence === 'durable',
    root: engine.reviewerRoot, sessionId: engine.sessionId,
    retentionEntries: engine.config.reviewerLedger.retentionEntries,
    persistenceDeadlineMs: engine.config.limits.persistenceFlushMs,
  });
  engine.reviewer = new MandatoryReviewer({
    ledger: engine.ledger,
    governance: engine.governance,
    telemetry: engine.telemetry,
    // Why a shared transport reviewer is accepted: a RoutedSemanticReviewer is
    // bound to routes and scheduler slots, not to one conversation, so a hosted
    // fan-out reuses the parent's instance instead of building a second one per
    // launch. The ledger below stays per-conversation; only transport is shared.
    semanticReviewer: options.semanticReviewer ?? options.sharedSemanticReviewer ?? new RoutedSemanticReviewer(engine.router, {
      scheduler: engine.scheduler, telemetry: engine.telemetry, modelRuntime: engine.modelRuntime,
      dialects: engine.reliability, sessionId: engine.sessionId,
      recordTokenReceipt: engine.recordProviderAttempt,
      captureTokenReceiptOwner: engine.captureProviderAttemptOwner,
    }),
    semanticTimeoutMs,
    decisionTtlMs: engine.config.limits.approvalMs,
  });
  engine.governor = new ToolGovernor({
    events: engine.events, reviewer: engine.reviewer, registry: engine.tools,
    governance: engine.governance,
    permissionBroker: engine.permissionBroker,
    reviewTimeoutMs: mandatoryReviewEventTimeout(semanticTimeoutMs),
  });
}

function installGovernance(engine, options, storeRoot) {
  // Why: only an explicitly supplied options.storeRoot redirects governance — the
  // positional root is derived from data paths and must not override explicit ones.
  engine.governanceRoot = options.governanceRoot ?? (options.storeRoot
    ? join(storeRoot, '.governance') : engine.dataPaths.governanceLedger ?? userDataPaths().governanceLedger);
  engine.governance = options.governance ?? new GovernanceEngine({
    durable: engine.config.persistence === 'durable',
    root: engine.governanceRoot,
    sessionId: engine.sessionId,
    telemetry: engine.telemetry,
    persistenceDeadlineMs: engine.config.limits.persistenceFlushMs,
  });
  engine.grounding = options.grounding ?? new GroundingPolicy({
    governance: engine.governance,
    telemetry: engine.telemetry,
  });
}

function outputStatus(record) {
  if (record?.type === 'error' || record?.outcome === 'failed' || record?.status === 'failed') return 'failed';
  if (record?.outcome === 'cancelled' || record?.status === 'cancelled') return 'cancelled';
  if (record?.outcome === 'denied' || record?.decision === 'deny') return 'denied';
  return 'succeeded';
}

function outputTelemetry(record) {
  return {
    type: typeof record?.type === 'string' ? record.type : 'unknown',
    status: typeof record?.status === 'string' ? record.status : null,
    outcome: typeof record?.outcome === 'string' ? record.outcome : null,
    reason_code: typeof record?.reason_code === 'string' ? record.reason_code : null,
    effect_certainty: typeof record?.effect_certainty === 'string' ? record.effect_certainty : null,
  };
}

function toolsAllowed(executionManifest) {
  return executionManifest === null || (Array.isArray(executionManifest?.allowedCapabilities)
    && executionManifest.allowedCapabilities.includes('tools'));
}

function permissionBroker(engine, options) {
  // Why: an explicit `false` opts an interactive surface out of the permission
  // card transport; escalations then fail closed through the governor's
  // interactive_escalation_unavailable path instead of parking on an unreachable voice.
  if (options.permissionBroker === false) return null;
  if (options.permissionBroker) return options.permissionBroker;
  if (engine.surface !== 'interactive_tui') return null;
  return new InteractivePermissionBroker({
    output: engine.output, timeoutMs: options.permissionTimeoutMs ?? engine.config.limits.approvalMs,
  });
}

function questionBroker(engine, options) {
  if (options.questionBroker === false) return null;
  if (options.questionBroker) return options.questionBroker;
  if (engine.surface === 'desktop') return integrationQuestionBroker(engine);
  if (engine.surface !== 'interactive_tui') return null;
  return new QuestionBroker({ output: engine.output });
}

function toolLoop(engine, hooks) {
  return new ToolLoop({
    engine, state: engine.state, lifecycles: engine.lifecycles,
    tools: engine.tools, governor: engine.governor, events: engine.events,
    eventFactory: engine.eventFactory, output: engine.output,
    telemetry: engine.telemetry,
    persist: hooks.persist, publish: hooks.publish,
    toolContext: hooks.toolContext, executionContext: hooks.executionContext,
    surface: engine.surface,
    parallelLimit: (group, signal) => group === 'read_only'
      ? engine.config.limits.toolConcurrency : engine.subagentParallelLimit(group, signal),
  });
}

function providerRunner(engine, hooks) {
  return new ProviderRunner({
    state: engine.state, lifecycles: engine.lifecycles,
    telemetry: engine.telemetry,
    dialects: engine.reliability,
    reliability: engine.reliability,
    publish: hooks.publish, acceptText: hooks.acceptText, status: hooks.providerStatus,
    settleAttempt: hooks.settleAttempt, recordRecovery: hooks.recordRecovery,
    scheduler: engine.scheduler,
    queueStatus: hooks.queueStatus,
    runtimeResolver: (route, signal) => engine.modelRuntime.resolve(engine.router, route, signal),
    admitRoute: (request, route, active, context) => {
      const budget = engine.reliability.planContextBudget(
        engine.config, [route], active.runtimeModel, active.contextRetryScale,
      );
      active.routeContextBudget = budget;
      const envelope = engine.reliability.providerEnvelope(request, context, {
        outputReserveTokens: budget.outputReserveTokens,
      });
      try {
        engine.reliability.assertProviderEnvelopeFits(envelope, budget);
      } catch (error) {
        if (error.code !== 'context_too_large') throw error;
        // Why: preparation uses the primary window; a smaller fallback requires its own
        // compaction pass before any provider request is dispatched.
        active.contextBudgetRoute = { targetRole: route.targetRole, profileId: route.profile.id, model: route.model };
        active.contextTokens = envelope.estimated_input_tokens;
        active.contextPreflightTokens = envelope.estimated_input_tokens;
        engine.telemetry?.record('context.route_preflight', 'failed', {
          provider_profile: route.profile.id, model: route.model,
          estimated_input_tokens: envelope.estimated_input_tokens,
          allowed_input_tokens: budget.scaledTokens, context_window_tokens: budget.windowTokens,
        }, { turnId: active.turnId, stepId: active.stepId });
        throw new ContractError('provider_context_limit', 'candidate provider request exceeds its model context window');
      }
    },
    prepareRequest: async (request, route, active, context) => {
      const manifest = engine.reliability.providerRequestManifest(request, context, route, active, {
        outputReserveTokens: active.routeContextBudget?.outputReserveTokens,
      });
      await hooks.persist('provider_request_manifest', manifest);
      return manifest;
    },
    verifyRequest: (request, manifest, route, active, context) => (
      engine.reliability.assertProviderRequestManifest(request, manifest, route, active, context)
    ),
    recordTokenReceipt: (manifest, active, detail) => recordProviderReceipt(engine, hooks, manifest, active, detail),
  });
}

async function recordAuxiliaryProviderReceipt(engine, hooks, facts) {
  if (!facts?.request || !facts?.route) return null;
  const owner = facts.receiptOwner ?? { active: null, snapshot: null };
  const active = owner.snapshot;
  const context = facts.context ?? facts.request.messages ?? [];
  const manifest = engine.reliability.providerRequestManifest(
    facts.request, context, facts.route, active,
    { outputReserveTokens: facts.request.maxOutputTokens },
  );
  return recordProviderReceipt(engine, hooks, manifest, active, {
    ...facts, providerProfile: facts.route.profile?.id ?? facts.route.providerId,
    model: facts.route.model,
  }, owner.active);
}

function captureAuxiliaryReceiptOwner(engine) {
  const active = engine.active;
  if (!active) return Object.freeze({ active: null, snapshot: null });
  // Invariant: a late provider result keeps the origin's identity, never a later turn's mutable state.
  return Object.freeze({ active, snapshot: Object.freeze({
    turnId: active.turnId, stepId: active.stepId, logicalRequestId: active.logicalRequestId,
    providerToolSurface: active.providerToolSurface,
    contextBudget: active.contextBudget && { outputReserveTokens: active.contextBudget.outputReserveTokens },
    attemptId: active.attemptId, finishReason: active.finishReason,
    providerResource: active.providerResource, modelName: active.modelName,
  }) });
}

async function recordProviderReceipt(engine, hooks, manifest, active, detail, auxiliaryOwner = undefined) {
  const receipt = engine.reliability.providerTokenReceipt(manifest, active, detail);
  await hooks.persist('provider_token_receipt', receipt);
  // Invariant: a receipt that settles after its turn finalized is journaled but must
  // not re-open settled accounting — the freshness guard applies to the primary path
  // exactly as it already does to the auxiliary path.
  const turn = auxiliaryOwner ?? active;
  const ownerMatches = auxiliaryOwner !== undefined ? engine.active === auxiliaryOwner : engine.active === turn;
  const accountToTurn = turn?.tokenReceipts != null && !turn.finalized && ownerMatches;
  if (accountToTurn) {
    turn.tokenReceipts.push(receipt);
    turn.tokenAccounting = engine.reliability.aggregateTokenReceipts(turn.tokenReceipts);
  }
  engine.telemetry?.record('provider.token_accounting', 'recorded', {
    receipt_id: receipt.receipt_id, role: receipt.role, outcome: receipt.outcome,
    measurement: receipt.accounting.measurement,
    measured_total_tokens: receipt.accounting.measured_total_tokens,
    estimated_unreported_tokens: receipt.accounting.estimated_unreported_tokens,
    attribution: accountToTurn ? 'turn' : auxiliaryOwner ? 'late' : 'standalone',
  }, {
    turnId: active?.turnId, stepId: active?.stepId, attemptId: receipt.attempt_id,
    providerRequestId: active?.logicalRequestId,
  });
  return receipt;
}
