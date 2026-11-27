// SPDX-License-Identifier: Apache-2.0
import { RecoverySupervisor } from '../reliability/recovery-supervisor.js';
import { ToolCallAssembler } from '../reliability/tool-call-assembler.js';

const ENGINE_ORIGIN = 'engine';

export function createActiveTurn(turnId, requestId, recoveryOptions = {}, reliability = null) {
  const deferred = createDeferred();
  const makeToolAssembler = () => reliability?.createToolCallAssembler?.() ?? new ToolCallAssembler();
  return {
    // Lifecycle and cancellation ownership.
    turnId, requestId, stepId: null, attemptId: null, authority: null,
    controller: new AbortController(), cancelled: false, finalized: false,
    steeringAdmissions: 0, steeringAdmissionsDone: Promise.resolve(), steeringAdmissionsResolve: null,
    attentionWaiter: null, providerRecoveryWaiter: null,
    text: '', stepText: '', committedStepText: null, finalText: '', usage: null, finishReason: null, reasoningBytes: 0,
    stepReasoningBytes: 0, stepReasoningText: '', stepReasoningReplayable: false,
    attemptReasoningText: '', attemptReasoningReplayable: false, attemptReasoningOverflow: false,
    attemptOutputLimitTokens: null,
    // Why: these fields are mutated by other subsystems (provider runner, authority
    // deadlines) but read on hot paths — declaring them here keeps one documented
    // record shape instead of an append-only object discovered by grep.
    attemptUsage: null, attemptUsageAccounted: false, stepUsage: null, attemptOutputBytes: 0,
    missionTimer: null, missionFailure: null,
    reasoningContinuations: [],
    actionRepairStepPending: false,
    startedAt: Date.now(), toolCalls: 0,
    capabilityPhase: 'orientation', toolEvidenceObserved: false, providerToolSurface: null,
    observableStateRevision: 0, toolEvidenceRevision: 0, completionObligation: null,
    terminalDeclaration: null, completionEvidence: null, provisionalFinal: null,
    visualEvidence: null, browserEvidence: null, readOnlyBatchStreak: 0,
    carriedReviewerRequestIds: [], carriedReviewerTurnIds: [], carriedReviewerOverflow: false,
    reviewerCompletion: null,
    workCadence: null,
    providerTerminal: false, providerRoute: null, attemptEventShape: null,
    // Why: one construction expression — the factory must create the same assembler
    // type as the eager instance, and a supplied reliability factory must not be
    // invoked twice per turn.
    toolAssemblerFactory: makeToolAssembler,
    toolAssembler: makeToolAssembler(),
    deltaSequence: 1, origin: ENGINE_ORIGIN, completion: deferred.promise,
    resolveCompletion: deferred.resolve,
    recovery: reliability?.createTurnSupervisor?.(recoveryOptions) ?? new RecoverySupervisor(recoveryOptions),
    enrichment: { memory: [], attachments: [], hooks: [], skills: [], projectIntake: null }, admission: null,
    prompt: '', conversationIntent: [], approvedProposal: '', modelName: '', unresolvedToolFailures: [], correctableToolFailures: [], toolFailureLedger: new Map(), toolConstraints: [], contextRetryScale: 1,
    contextBytes: 0, contextTokens: 0,
    rawContextBytes: 0, rawContextTokens: 0, contextPressureTier: 'none',
    contextLimitTokens: null, contextMeasurementEnrichment: null,
    contextBudget: null, tokenReceipts: [], tokenAccounting: null, delegatedTokenAccounting: null,
    reasoningHeadroomRetryUsed: false,
    compactionAttempts: 0, compactionNoProgressAttempts: 0,
    lastCompactionSourceFingerprint: null, compactionFingerprints: new Set(),
    contextCheckpointFingerprints: new Set(),
    contextCompressionTrigger: null,
    contextCompressionTriggerKey: null, skippedCompactionTriggers: new Set(),
    skippedCompactionSourceFingerprint: null,
    blockedToolRequests: new Map(),
  };
}

export function admissionFromRetry(item) {
  const admitted = Boolean(item.admittedAt);
  return Object.freeze({
    admitted: Object.freeze(admitted ? [item] : []),
    failures: Object.freeze(admitted ? [] : [item]),
  });
}

function createDeferred() {
  let resolve;
  let settled = false;
  const promise = new Promise((yes) => {
    resolve = (value) => {
      if (settled) return false;
      settled = true;
      yes(value);
      return true;
    };
  });
  return { promise, resolve };
}
