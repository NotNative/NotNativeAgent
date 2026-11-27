// SPDX-License-Identifier: Apache-2.0
import { armMissionDeadline, assertMissionBudget, authorizeAndPersistTurn, missionFailureForError, persistAuthenticatedIntent } from './authority.js';
import { appendRecoveryHint } from './context.js';
import { EventFactory } from './event-factory.js';
import { EventHub, phaseIsCancelable } from './events.js';
import { ContractError, newId } from './ids.js';
import { acceptedRecord, assistantMessage, failure, normalizeFailure, submittedUserMessage, userMessage } from './engine/records.js';
import { admissionFromRetry, createActiveTurn } from './engine/active.js';
import { ConversationRegistry } from './engine/conversation-state.js';
import { HealthInspector } from './health.js';
import { JournalStore } from './store.js';
import { SessionLock } from './persistence/session-lock.js';
import { restoreSessionRecords } from './persistence/session-history.js';
import { clearAuthorityConstraints, mergeToolConstraints } from './tools/active-constraints.js';
import { installEngineComponents } from './engine/components.js';
import { applyPendingConfiguration, updateEngineConfiguration } from './runtime-config.js';
import { resolveUserDataPaths, userDataPaths } from './product.js';
import { dispatchTurnPreHook } from './engine/hooks.js';
import { boundedShutdown, performEngineShutdown } from './shutdown-boundary.js';
import {
  completeProviderToolCalls, deduplicateProviderToolCalls, executionContext, observeToolContracts,
  advanceWorkCadence, composeToolContinuationHint, discoveryCheckpoint, prepareTrustedToolHandoff,
  groundCapabilityPhase, observeToolState, primaryProviderDeadlines, resetReasoningRecovery, resetStep, setInitialCapabilityPhase, suppressPostToolReasoningReplay, toolContext, workConvergenceCheckpoint,
} from './engine/runtime-helpers.js';
import { clearEngineConversation, compactEngineConversation, handoffEngineConversation } from './engine/context-controls.js';
import { recoverContentFreeCompletion, recoverProviderContextLimit, recoverReasoningOnly } from './engine/provider-recovery.js';
import { settleEngineAttempt, settleEngineStep } from './engine/lifecycle-settlement.js';
import { acceptEngineText, emitEngineStatus } from './engine/output.js';
import { assertTurnActive, requestTurnCancel } from './turn-cancellation.js';
import { createEngineTelemetry } from './engine/telemetry.js';
import { prepareEngineContext } from './engine/context-preparation.js';
import { initializeEngine } from './engine/initialize.js';
import { persistEngineRecord } from './engine/persistence.js';
import { runEngineSubagent, subagentParallelLimit } from './subagent-runtime.js';
import { finalizeEngineTurn } from './engine/finalization.js';
import { projectConversationIntent, resolveApprovedAssistantProposal } from './engine/intent-projection.js';
import { runModelStepLoop } from './engine/step-loop.js';
import { changeEngineWorkspace, restoreEngineWorkspace } from './engine/workspace-transition.js';
import { continueAfterExactToolBoundary } from './engine/tool-recovery.js';
import { updateToolFailures } from './engine/tool-failures.js';
import { continueAfterTerminalDeclaration, persistSupervisedResponse } from './engine/terminal-declaration.js';
import { completionEvidence, completionEvidenceHint } from './engine/completion-evidence.js';
import { validateSessionLineage, SESSION_LINEAGE_SCHEMA } from './session-lineage.js'; import { forkIngestContract } from './persistence/fork-records.js';
import { supportConfiguration } from './support-configuration.js';
import { initializeReviewerCarry, refreshReviewerCompletion, reviewerCompletionHint } from './engine/reviewer-completion.js';
import { steerEngineTurn } from './engine/steering.js';
import { abandonOrphanedSteering } from './engine/steering-restore.js';
import { primaryProviderRequest } from './engine/route-request.js';
import { preparePrimaryRoutes } from './engine/primary-routes.js';
export class SessionEngine {
  #conversations = null;
  #conversation = null;
  get conversations() { return this.#conversations; }
  get state() { return this.#conversation.state; } get lifecycles() { return this.#conversation.lifecycles; } get authority() { return this.#conversation.authority; }
  get transcript() { return this.#conversation.transcript; } set transcript(v) { this.#conversation.transcript = v; }  get steering() { return this.#conversation.steering; } set steering(v) { this.#conversation.steering = v; }
  get latestTurnOutcome() { return this.#conversation.latestTurnOutcome; } set latestTurnOutcome(v) { this.#conversation.latestTurnOutcome = v; }
  get recoveryNotices() { return this.#conversation.recoveryNotices; } set recoveryNotices(v) { this.#conversation.recoveryNotices = v; }
  get active() { return this.#conversation.active; } set active(v) { this.#conversation.active = v; }
  constructor(options) {
    // Why the engine attaches its own conversation: the registry is the session-id
    // to state seam; a hosted child joins its parent's registry — one family, one map.
    const sessionId = options.sessionId ?? newId('session');
    this.#conversations = options.conversationRegistry ?? new ConversationRegistry();
    this.#conversation = this.#conversations.attach(sessionId); this.hostedConversation = options.conversationRegistry != null;
    this.config = options.config;
    this.reviewPosture = options.reviewPosture ?? 'auto-review'; this.runtimeId = options.runtimeId ?? newId('runtime');
    this.sessionId = sessionId;
    this.sessionLineage = validateSessionLineage(options.sessionLineage, this.sessionId); this.forkIngest = forkIngestContract(options.forkIngest); this.consoleId = options.consoleId || null;
    // Compatibility: hosted, gateway, and headless surfaces pass no Console identity; they claim no tab-pool labels.
    this.integrationSessionRegistry = options.integrationSessionRegistry ?? null; this.dataPaths = resolveUserDataPaths(options.dataPaths); this.subagentDepth = options.subagentDepth ?? 0;
    this.subagentOptions = {
      providerFactory: options.providerFactory, semanticReviewer: options.semanticReviewer, secretBroker: options.secretBroker,
      memoryAdapter: options.memoryAdapter, mcpTransportFactory: options.mcpTransportFactory,
      // Why the parent registry: a fan-out child is a family conversation identity; children resolve by id without owning a runtime.
      conversationRegistry: this.#conversations,
      hookRoot: options.hookRoot, hookRoots: options.hookRoots, skillRoots: options.skillRoots,
      webSearchConfigPath: options.webSearchConfigPath, webSearchClient: options.webSearchClient,
      webFetchConfigPath: options.webFetchConfigPath, lspConfigPath: options.lspConfigPath, lspSpawnProcess: options.lspSpawnProcess,
      attachmentRoot: options.attachmentRoot, reviewerRoot: options.reviewerRoot, governanceRoot: options.governanceRoot, telemetryRoot: options.telemetryRoot,
      workspaceBinding: options.workspaceBinding, workspaceBindingResolver: options.workspaceBindingResolver,
    };
    this.telemetry = createEngineTelemetry(this, options);
    this.state.setObserver(this.telemetry.stateObserver?.());
    this.lifecycles.setObserver(this.telemetry.lifecycleObserver?.());
    this.events = options.events ?? new EventHub();
    this.events.setObserver?.(this.telemetry.eventObserver());
    this.eventFactory = new EventFactory(this.runtimeId, this.sessionId);
    this.providerFactory = options.providerFactory;
    const storeRoot = options.storeRoot ?? this.dataPaths.sessions ?? userDataPaths().sessions;
    this.storeRoot = storeRoot;
    this.storeFactory = options.storeFactory ?? ((root, id, storeOptions) => new JournalStore(root, id, storeOptions));
    this.store = this.#createStore(storeRoot);
    this.lock = this.store ? new SessionLock(storeRoot, this.sessionId) : null;
    installEngineComponents(this, options, storeRoot, {
      persist: (type, payload) => this.#persist(type, payload),
      publish: (...args) => this.#publish(...args),
      toolContext: (active) => toolContext(this, active),
      executionContext: (active) => executionContext(this, active),
      acceptText: (text, active) => acceptEngineText(this, text, active),
      providerStatus: (semanticState, active) => emitEngineStatus(this, semanticState, active),
      settleAttempt: (active, outcome) => settleEngineAttempt(this, active, outcome, (...args) => this.#publish(...args)),
      recordRecovery: (action, active) => this.#recordRecovery(action, active),
      scheduler: options.scheduler,
      // Why the position hook exists: a held provider attempt must reach the
      // client as queue status, so waiting is observable without polling.
      queueStatus: (active, position) => this.output({ version: '1.0', type: 'queue_status',
        session_id: this.sessionId, turn_id: active.turnId, position }),
    });
  } async initialize(options = {}) {
    return initializeEngine(this, {
      restore: (records, truncated, recovery) => this.#restore(records, truncated, recovery),
      repairInterruptedTools: (repairs) => this.#repairInterruptedTools(repairs),
      createSessionRecord: () => this.#createSessionRecord(),
      markInterrupted: (turnId) => this.#markInterrupted(turnId),
      ingestFork: (ingest) => this.store.append('forked_from', { source_session_id: ingest.sourceSessionId,
        boundary_message_id: ingest.boundaryMessageId, record_count: ingest.records.length }),
    }, options);
  }
  async submit(command, principal) {
    if (this.state.state !== 'idle') return this.#rejectBusy(command);
    let turn = null;
    let active = null;
    let operation;
    try {
      turn = this.lifecycles.start('turn');
      this.active = createActiveTurn(turn.id, command.request_id, this.config.recovery, this.reliability);
      active = this.active;
      initializeReviewerCarry(active, this.latestTurnOutcome); active.principal = principal;
      active.enrichment.skills = this.skills.beginTurn();
      this.state.transition('preparing_turn', { trigger: 'submission_accepted', turnId: turn.id });
      active.prompt = command.content; setInitialCapabilityPhase(active, command.content);
      await persistAuthenticatedIntent(this.authority, command.content, principal, (intent) => this.#persist('authority_intent', intent), { turnId: turn.id });
      active.authority = this.authority.snapshot(this.config);
      active.authority = await authorizeAndPersistTurn(this.authority, this.config, (record) => this.#persist('mission_turn_authorized', record));
      active.conversationIntent = projectConversationIntent(active.authority, { anchor: active.prompt });
      active.approvedProposal = resolveApprovedAssistantProposal(this.transcript, command.content);
      armMissionDeadline(active);
      await this.#persist('message', submittedUserMessage(turn.id, command));
      await this.#persist('turn_accepted', { turnId: turn.id, requestId: command.request_id });
      await this.output(acceptedRecord(command.request_id, this, turn.id));
      await emitEngineStatus(this, 'preparing', active);
      operation = this.#runTurn(command.content, command.attachments ?? [], command.retry_attachment_id ?? null);
    } catch (error) {
      // Invariant: a turn whose activation throws must close its lifecycle and fail the
      // request — otherwise the engine reports busy forever and a later submit orphans it.
      if (!active) {
        if (turn) this.lifecycles.finish(turn.id, 'failed');
        throw error;
      }
      operation = this.#finalize('failed', '', normalizeFailure(missionFailureForError(active, error), false, this.active?.turnId));
    }
    operation.then(
      (result) => active.resolveCompletion(result),
      (error) => active.resolveCompletion(error),
    );
    return operation;
  }
  retryAttachment(command, principal) {
    return this.submit({ ...command, retry_attachment_id: command.attachment_id }, principal);
  }
  async removeAttachment(command) {
    if (this.state.state !== 'idle') throw new ContractError('attachment_busy', 'attachment cannot be removed during an active turn');
    const removed = await this.attachments.remove(command.attachment_id);
    await this.output({
      version: '1.0', type: 'accepted', request_id: command.request_id,
      command_type: 'attachment_remove', accepted: removed, attachment_id: command.attachment_id,
    });
    return { accepted: removed };
  }

  async cancel(command) {
    if (!this.active || command.expected_turn_id !== undefined
      && this.active.turnId !== command.expected_turn_id) return { accepted: true, already_terminal: true };
    this.active.cancelled = true;
    this.active.controller.abort();
    return requestTurnCancel(this, command);
  }

  decidePermission(command, principal) {
    if (!this.permissionBroker) throw new ContractError('interactive_decision_forbidden', 'interactive permission is unavailable');
    return this.permissionBroker.decide(command, principal);
  }

  decideQuestion(command, principal) {
    if (!this.questionBroker) throw new ContractError('interactive_decision_forbidden', 'interactive question is unavailable');
    return this.questionBroker.answer(command, principal);
  }

  declineQuestion(command, principal) {
    if (!this.questionBroker) throw new ContractError('interactive_decision_forbidden', 'interactive question is unavailable');
    return this.questionBroker.decline(command, principal);
  }

  async updateConfiguration(command, principal) {
    return updateEngineConfiguration(this, command, principal);
  }

  async steer(command, principal) { return steerEngineTurn(this, command, principal); }
  // Why detach after shutdown: a hosted conversation's registry entry is the host's fact about a live engine; shutdown ends that liveness, so the id can re-attach.
  async shutdown(command) {
    return boundedShutdown(this, async () => {
      const result = await performEngineShutdown(this, command);
      if (this.hostedConversation) this.#conversations.detach(this.sessionId);
      return result;
    });
  }
  reviewerAudit(limit = 100) { return this.ledger.audit(limit); } governanceAudit(limit = 100) { return this.governance.audit(limit); }
  health() {
    return new HealthInspector(this).inspect();
  }
  saveMemory(content, options) {
    return this.memory.saveExplicit(content, this.config.workspaceRoot, options);
  }
  inspectMemory() { return this.memory.inspect(this.config.workspaceRoot); }
  workStatus() { return this.work.snapshot(); } setGoal(objective) { return this.work.setGoal(objective); }
  completeGoal(evidence) { return this.work.completeGoal(evidence); }
  blockGoal(reason) { return this.work.blockGoal(reason); }
  reopenGoal() { return this.work.reopenGoal(); }
  addTask(title) { return this.work.addTask(title); } updateTask(id, status, detail) { return this.work.updateTask(id, status, detail); }
  clearWork() { return this.work.clear(); }
  deleteMemory(id, expectedVersion) { return this.memory.delete(id, this.config.workspaceRoot, expectedVersion); }
  async compactConversation() { return compactEngineConversation(this); }
  async handoffConversation() { return handoffEngineConversation(this); }
  async clearConversation() { return clearEngineConversation(this); }
  async runSubagent(input, signal, launch) { return runEngineSubagent(this, input, signal, (options) => new SessionEngine(options), launch); }
  async changeWorkspace(target) { return changeEngineWorkspace(this, target, { persist: (type, payload) => this.#persist(type, payload) }); }
  subagentParallelLimit(group, signal) { return subagentParallelLimit(this, group, signal); }
  async #runTurn(content, attachmentInputs, retryAttachmentId) {
    const active = this.active;
    try {
      assertTurnActive(active);
      const allowed = await dispatchTurnPreHook(this, active, content);
      assertTurnActive(active);
      if (!allowed) return this.#finalize('denied', '', failure('pre_turn_denied', false));
      if (attachmentInputs.length > 0 || retryAttachmentId) {
        active.admission = retryAttachmentId
          ? admissionFromRetry(await this.attachments.retry(retryAttachmentId, content, active.controller.signal))
          : await this.attachments.prepare(attachmentInputs, content, active.controller.signal);
        assertTurnActive(active);
        if (active.admission.failures.length > 0) {
          return this.#finalize('needs_input', '', {
            code: 'attachment_partial_admission', retryable: active.admission.failures.some((item) => item.state === 'pending_failed'),
            partial: false, side_effect_certainty: 'none', pending_text: content,
          });
        }
      }
      const recall = await this.memory.recall(content, this.config.workspaceRoot, active.controller.signal);
      assertTurnActive(active);
      active.enrichment.memory = recall.items ?? [];
      if (!['disabled', 'ready'].includes(recall.status)) {
        await this.output({ type: 'memory_status', status: recall.status, reason: recall.reason ?? null, turn_id: active.turnId });
      }
      const prior = this.transcript.filter((item) => !(item.type === 'message'
        && item.role === 'user' && item.turnId === active.turnId));
      applyPendingConfiguration(this, active);
      let context = await this.#prepareContext(prior, content, active); context = appendRecoveryHint(context, reviewerCompletionHint(refreshReviewerCompletion(this, active)));
      return await runModelStepLoop(this, active, context, {
        finalize: (...args) => this.#finalize(...args),
        prepareContext: (...args) => this.#prepareContext(...args),
        runModelStep: (...args) => this.#runModelStep(...args),
        completeFromStep: (result, turn) => this.#completeFromStep(result, turn),
        persist: (...args) => this.#persist(...args),
        consumeSteering: (turn) => this.#consumeSteering(turn),
      });
    } catch (error) {
      error = missionFailureForError(active, error);
      const outcome = active.cancelled ? 'cancelled' : 'failed';
      return this.#finalize(outcome, active.stepText, normalizeFailure(error, active.stepText.length > 0, active.turnId));
    }
  }
  async #runModelStep(context, active) {
    assertTurnActive(active);
    assertMissionBudget(active); advanceWorkCadence(active);
    const reasoningMode = resetStep(active);
    const step = this.lifecycles.start('model_step', active.turnId);
    active.stepId = step.id;
    await this.#publish('model_step.started', 'model_step', 'active', active);
    const routes = await preparePrimaryRoutes(this, active);
    try {
      active.providerRoute = await this.providerRunner.runRoutes(this.router, routes,
        (route) => primaryProviderRequest(this, route, context, reasoningMode, active),
        primaryProviderDeadlines(this.config), active, context);
    } catch (error) {
      if (error?.code !== 'provider_context_limit') throw error;
      return recoverProviderContextLimit(this, error, active, {
        settleAttempt: (outcome) => this.#settleAttempt(active, outcome), settleStep: (outcome) => this.#settleStep(active, outcome),
        recordRecovery: (action) => this.#recordRecovery(action, active),
      });
    }
    assertTurnActive(active);
    const calls = await deduplicateProviderToolCalls(completeProviderToolCalls(active), active, (...args) => this.#persist(...args));
    if (active.stepText.length > 0 || active.stepReasoningBytes > 0 || calls.length > 0) {
      resetReasoningRecovery(active);
      this.reliability.providerOutputObserved(active);
    }
    if (calls.length === 0) return this.#afterTextStep(active);
    await this.#settleAttempt(active, 'completed'); groundCapabilityPhase(active); this.reliability.captureReasoningContinuation(active, calls); suppressPostToolReasoningReplay(active);
    // Why: provider whitespace beside tool calls must not persist as an assistant message.
    if (active.stepText.trim().length > 0) {
      await this.#persist('message', assistantMessage(active.turnId, active.stepText, { stepId: active.stepId }));
      active.committedStepText = active.stepText;
    }
    const items = await this.toolLoop.process(calls, active); const trustedHandoff = prepareTrustedToolHandoff(this, items); active.toolCallsInTurn = (active.toolCallsInTurn ?? 0) + items.length;
    const delegatedAccounting = items.map((item) => item.result?.metadata?.token_accounting).filter(Boolean);
    if (delegatedAccounting.length > 0) active.delegatedTokenAccounting = this.reliability.combineTokenAccounting([
      active.delegatedTokenAccounting, ...delegatedAccounting,
    ]); observeToolContracts(this, active, items);
    active.toolConstraints = mergeToolConstraints(active.toolConstraints, items, { workspaceRoot: this.config.workspaceRoot });
    this.tools.grantWorkflowLease(active.toolConstraints.map((constraint) => constraint.required_tool).filter(Boolean), { source: 'tool_constraint' });
    updateToolFailures(active, items); refreshReviewerCompletion(this, active); active.completionEvidence = completionEvidence(this.transcript, active.turnId);
    const steeringApplied = await this.#consumeSteering(active);
    const declaration = await continueAfterTerminalDeclaration(this, active, items, trustedHandoff, (outcome) => this.#settleStep(active, outcome), (action) => this.#recordRecovery(action, active));
    if (declaration) return declaration;
    const behavior = observeToolState(active, items, (name) => this.tools.definition(name));
    const evidence = this.reliability.toolProgressEvidence(items, steeringApplied, { constraints: active.toolConstraints, stateRevision: active.observableStateRevision, workspaceRoot: this.config.workspaceRoot });
    const progress = this.reliability.noProgress(active, 'tool_no_progress', evidence, {}, { allowCompaction: active.contextPressureTier === 'compact',
      failureFingerprint: this.reliability.toolFailureFingerprint(items),
    });
    const behavioralAction = discoveryCheckpoint(this.reliability, active, behavior)
      ?? workConvergenceCheckpoint(this.reliability, active, this.work?.snapshot());
    if (progress.action) await this.#recordRecovery(progress.action, active);
    if (behavioralAction) await this.#recordRecovery(behavioralAction, active);
    await this.#settleStep(active, 'continued');
    if (!progress.continue) return continueAfterExactToolBoundary(this, active, items, progress, (action) => this.#recordRecovery(action, active));
    this.state.transition('preparing_continuation', { trigger: 'tool_results_committed', turnId: active.turnId });
    const supervisorHint = this.reliability.hint(behavioralAction) ?? this.reliability.hint(progress.action); const outcomeHint = reviewerCompletionHint(active.reviewerCompletion); return { continue: true,
      hint: [composeToolContinuationHint(items, trustedHandoff, supervisorHint, this.tools), outcomeHint, completionEvidenceHint(active.completionEvidence)].filter(Boolean).join('\n\n'),
      forceCompact: progress.action?.action === 'compact' || behavioralAction?.action === 'compact' };
  }
  async #afterTextStep(active) {
    const retry = await recoverReasoningOnly(this, active); if (retry) return retry;
    if (active.stepText.length === 0) {
      return recoverContentFreeCompletion(this, active, {
        settleAttempt: (outcome) => this.#settleAttempt(active, outcome),
        settleStep: (outcome) => this.#settleStep(active, outcome),
        recordRecovery: (action) => this.#recordRecovery(action, active),
        consumeSteering: () => this.#consumeSteering(active),
      });
    }
    if (this.steering.length > 0) {
      await this.#settleAttempt(active, 'completed');
      this.state.transition('evaluating_completion', { trigger: 'queued_steering', turnId: active.turnId });
      await this.#consumeSteering(active);
      await this.#settleStep(active, 'continued');
      this.state.transition('preparing_continuation', { trigger: 'steering_applied', turnId: active.turnId });
      return { continue: true };
    }
    const advisories = this.reliability.completionAdvisories(active.stepText);
    if (advisories.length > 0) this.telemetry?.record('completion.language_advisory', 'observed', {
      signals: advisories, declaration_present: Boolean(active.terminalDeclaration),
    }, { turnId: active.turnId, stepId: active.stepId }); refreshReviewerCompletion(this, active);
    active.completionEvidence = completionEvidence(this.transcript, active.turnId);
    const supervised = this.reliability.evaluateCompletion(active, active.stepText, this.work?.snapshot());
    if (supervised.disposition !== 'continue') return { continue: false, text: active.stepText, outcome: supervised.disposition };
    if (supervised.obligation) active.completionObligation = supervised.obligation;
    await this.#settleAttempt(active, 'completed');
    active.committedStepText = await persistSupervisedResponse(active, supervised, (...args) => this.#persist(...args));
    this.state.transition('recovering', { trigger: supervised.category, turnId: active.turnId });
    const plan = this.reliability.continuation(
      active, supervised.category, supervised.progressEvidence, this.reliability.partialOutputProgress(active.stepText),
      { allowCompaction: active.contextPressureTier === 'compact' },
    );
    if (plan.action) await this.#recordRecovery(plan.action, active);
    await this.#settleStep(active, plan.continue ? 'recovering' : 'incomplete');
    if (!plan.continue) return { exhausted: true, category: supervised.category, count: plan.count };
    this.state.transition('preparing_continuation', { trigger: supervised.category, turnId: active.turnId });
    return { continue: true, hint: supervised.hint ?? this.reliability.hint(plan.action) };
  }
  async #recordRecovery(action, active) {
    await emitEngineStatus(this, 'recovering', active);
    const lifecycle = this.lifecycles.start('recovery', active.stepId ?? active.turnId);
    let applied = false;
    try {
      await this.#publish('recovery.started', 'recovery', 'active', active);
      await this.#persist('recovery_decision', {
        ...action, turnId: active.turnId, stepId: active.stepId, lifecycleId: lifecycle.id,
      });
      applied = true;
    } finally {
      this.lifecycles.finish(lifecycle.id, applied ? 'applied' : 'failed');
      // Invariant: a published recovery terminal must never attest an outcome that was
      // not journalled — persistence failure reports 'failed', not 'applied'. Published
      // in finally so a failed journal append still closes the recovery phase.
      await this.#publish('recovery.terminal', 'recovery', 'terminal', active, applied ? 'applied' : 'failed');
    }
  }
  async #consumeSteering(active) {
    const consumed = [];
    while (this.steering.length > 0) {
      const steering = this.steering[0];
      const lifecycle = this.lifecycles.start('steering', active.stepId ?? active.turnId);
      await this.#publish('steering.started', 'steering', 'active', active);
      const message = userMessage(active.turnId, steering.content, { steeringId: steering.id });
      const consumedRecord = { id: steering.id, consumedAt: new Date().toISOString(), message };
      // Security: commit intent and consumption together. Replaying either alone would
      // lose the authenticated direction or apply it a second time after a crash.
      // The lifecycle is closed on every path: a failed commit leaves 'failed', never
      // an unpaired steering.started record.
      let consumedSteering = false;
      try {
        await persistAuthenticatedIntent(this.authority, steering.content, steering.principal, async (intent) => {
          await this.#persist('steering_consumed', { ...consumedRecord, intent });
        }, { turnId: active.turnId });
        this.transcript.push(message);
        this.steering.shift();
        active.authority = this.authority.snapshot(this.config);
        // Why: a terminal declaration was made against the pre-steering intent. Authenticated
        // steering changes that intent, so the model must explicitly declare the new outcome.
        active.terminalDeclaration = null; active.provisionalFinal = null;
        active.conversationIntent = projectConversationIntent(active.authority, { anchor: active.prompt });
        active.approvedProposal = resolveApprovedAssistantProposal(this.transcript, steering.content)
          || active.approvedProposal;
        this.reliability.externalEvidence(active, steering.id);
        active.toolConstraints = clearAuthorityConstraints(active.toolConstraints);
        consumedSteering = true;
      } finally {
        this.lifecycles.finish(lifecycle.id, consumedSteering ? 'consumed' : 'failed');
        if (consumedSteering) await this.#publish('steering.terminal', 'steering', 'terminal', active, 'consumed');
      }
      consumed.push(steering.id);
    }
    return Object.freeze(consumed);
  }
  async #prepareContext(records, content, active, force = false) {
    return prepareEngineContext(this, records, content, active, force, {
      persist: (type, payload) => this.#persist(type, payload),
      publish: (...args) => this.#publish(...args),
    });
  }
  async #completeFromStep(result, active) {
    assertMissionBudget(active);
    if (result.terminalDeclarationSettled !== true) {
      this.state.transition('evaluating_completion', { trigger: 'stream_sealed', turnId: active.turnId });
    }
    active.finalText = result.text;
    return this.#finalize(result.outcome ?? 'incomplete', result.text, null, { deliverableStepId: result.deliverableStepId });
  }
  async #finalize(outcome, text, failureDetail, options = {}) {
    return finalizeEngineTurn(this, outcome, text, failureDetail, options, {
      persist: (type, payload) => this.#persist(type, payload),
      publish: (...args) => this.#publish(...args),
      rejectDuplicate: () => { throw new ContractError('duplicate_finalization', 'turn already finalized'); },
    });
  }
  #settleAttempt(active, outcome) {
    return settleEngineAttempt(this, active, outcome, (...args) => this.#publish(...args));
  }
  #settleStep(active, outcome) {
    return settleEngineStep(this, active, outcome, (...args) => this.#publish(...args));
  }
  async #publish(name, category, phase, active, outcome = null, payload = {}) {
    const event = this.eventFactory.create(name, category, phase, active, payload, outcome);
    const signal = phaseIsCancelable(category, phase) ? active?.controller?.signal : undefined;
    // Invariant: the journal append precedes dispatch, so the durable record is the
    // authoritative prefix of what was published — a crash cannot leave a
    // client-visible event without a journal record to replay.
    await this.#persist('lifecycle_event', event);
    return this.events.dispatch(event, signal);
  }
  async #persist(type, payload) {
    return persistEngineRecord(this, type, payload);
  }
  #createStore(root) {
    return this.config.persistence === 'ephemeral' ? null
      : this.storeFactory(root ?? this.dataPaths.sessions ?? userDataPaths().sessions, this.sessionId, { persistenceDeadlineMs: this.config.limits.persistenceFlushMs });
  }
  async #createSessionRecord() {
    await this.#persist('session_created', {
      sessionId: this.sessionId, runtimeId: this.runtimeId,
      lineage: this.sessionLineage,
      diagnostic_configuration: supportConfiguration(this.config),
      session_lineage_schema: SESSION_LINEAGE_SCHEMA,
      configVersion: this.config.version, manifestProvenance: this.config.provenance,
      executionManifest: this.config.executionManifest, mission: this.config.mission, workspaceRoot: this.config.workspaceRoot,
    });
  }
  async #markInterrupted(turnId) {
    const record = {
      turnId, outcome: 'failed', reason: 'process_interrupted', replayed: false,
      detected_at: new Date().toISOString(),
    };
    // Why: through the #persist seam like every other writer, so validation and
    // persistence telemetry apply locally instead of relying on caller guards.
    await this.#persist('turn_interrupted', record);
    this.recoveryNotices.push(Object.freeze(record));
  }
  async #repairInterruptedTools(repairs) {
    for (const repair of repairs) await this.#persist('tool_result', repair);
  }
  async #rejectBusy(command) {
    await this.output({ type: 'accepted', request_id: command.request_id, accepted: false, reason: 'busy' });
    return { accepted: false, reason: 'busy' };
  }
  async #restore(records, truncated = false, recovery = {}) {
    const restored = restoreSessionRecords(records, {
      controlRecords: recovery?.controlRecords, controlComplete: recovery?.controlComplete,
    });
    await restoreEngineWorkspace(this, restored.workspaceRoot);
    if (truncated && !records.some((record) => record.type === 'work_state'
      || record.type === 'conversation_cleared')) {
      // Invariant: a bounded transcript tail cannot attest that no older work
      // goal or clear marker exists. Use only the genesis-verified boundary.
      if (recovery.controlComplete !== true) {
        throw new ContractError('work_state_invalid', 'conversation work history is outside the verified recovery window');
      }
      this.work.restore(recovery.workBoundary ? [recovery.workBoundary] : []);
    } else this.work.restore(records);
    // Invariant: restart preserves the live context inputs; terminal carry has separate state.
    this.transcript.push(...restored.transcript.filter((item) => item.type !== 'turn_outcome'));
    this.latestTurnOutcome = restored.latestTurnOutcome;
    const lineageComplete = typeof recovery?.controlComplete === 'boolean' ? recovery.controlComplete : null;
    this.authority.restore(restored.authority, restored.missionTurns, {
      conversationComplete: lineageComplete ?? (!truncated || restored.authorityReset),
      requireMissionUsage: Boolean(this.config.mission),
      missionUsageComplete: lineageComplete ?? (!truncated || restored.missionTurns.length > 0),
    });
    this.toolLoop.restore(restored.transcript, records);
    await this.toolLoop.reconcilePendingSettlements();
    this.steering.push(...restored.steering);
    // Why: an orphaned admission (its turn boundary outside the recovery window) can
    // neither be resumed nor silently dropped; record durable abandonment and surface it.
    await abandonOrphanedSteering(this, restored.orphanedSteering);
    return restored.interrupted;
  }
}
