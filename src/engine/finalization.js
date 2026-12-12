// SPDX-License-Identifier: Apache-2.0
import { assistantMessage, terminalRecord } from './records.js';
import { emitEngineText } from './output.js';
import { hookPayload } from './hooks.js';
import { settleEngineChildren } from './lifecycle-settlement.js';
import { FinalizationFaults } from '../finalization-faults.js';
import { dropUnconsumedSteering } from './steering-restore.js';
import { refreshReviewerCompletion } from './reviewer-completion.js';

export async function finalizeEngineTurn(engine, outcome, text, failureDetail, options, operations) {
  const active = engine.active;
  if (active?.finalizationPromise) return active.finalizationPromise;
  if (!active || active.finalized) operations.rejectDuplicate();
  const faults = new FinalizationFaults(failureDetail, outcome, active.turnId);
  active.finalized = true;
  // Invariant: concurrent finalization joins one operation and cannot emit a second terminal record.
  active.finalizationPromise = Promise.resolve().then(() => finalizeOnce(engine, active, text, options, operations, faults));
  return active.finalizationPromise;
}

async function persistFinalDeliverable(engine, active, text, options, operations, faults, deliverableStepId) {
  let finalMessagePersisted = text.length > 0 && text === active.committedStepText;
  if (text.length > 0 && text !== active.committedStepText) await faults.capture('persistence', async () => {
    await operations.persist('message', assistantMessage(active.turnId, text, { ...faults.primary, stepId: deliverableStepId }));
    finalMessagePersisted = true;
  });
  if (faults.outcome === 'completed' && finalMessagePersisted && engine.work?.snapshot()?.pendingCompletion) {
    await faults.capture('persistence', () => engine.work.commitPendingCompletion(
      `assistant_message:${active.turnId}:${deliverableStepId ?? 'terminal'}`,
    ));
  }
}

async function finalizeOnce(engine, active, text, options, operations, faults) {
  const outcome = faults.outcome;
  // Why: child settlement clears stepId. The deliverable reference must retain its message identity.
  const deliverableStepId = options.deliverableStepId ?? active.stepId;
  clearTimeout(active.missionTimer);
  if (engine.state.state !== 'finalizing_turn') {
    await faults.capture('state', () => engine.state.transition(
      'finalizing_turn', { trigger: `terminal_${outcome}`, turnId: active.turnId },
    ));
  }
  await faults.capture('lifecycle', () => settleEngineChildren(
    engine, active, faults.outcome, operations.publish,
  ));
  await persistFinalDeliverable(engine, active, text, options, operations, faults, deliverableStepId);
  if (text.length > 0 && options.emitText === true) {
    await faults.capture('output', () => emitEngineText(engine, text, active, 'recovery_explanation'));
  }
  await faults.capture('lifecycle', () => engine.lifecycles.finish(active.turnId, faults.outcome));
  await faults.capture('event', () => operations.publish(
    'turn.terminal', 'turn', 'terminal', active, faults.outcome, hookPayload(engine, active, { model_response: text }),
  ));
  const work = engine.work?.snapshot();
  if (work && (work.goal || work.tasks?.length > 0)) {
    await faults.capture('persistence', () => operations.persist('work_state', work));
  }
  // Invariant: the durable terminal record is the commit point. The runtime must
  // remain non-idle and retain the active turn if this append cannot be verified.
  await faults.capture('reviewer_completion', () => {
    if (engine.ledger) refreshReviewerCompletion(engine, active);
  });
  const terminalBeforePersistence = terminalRecord(engine, active, faults.outcome, text, faults.primary, faults.secondary);
  await operations.persist('turn_outcome', terminalBeforePersistence);
  faults.latchCommit();
  // Invariant: unconsumed steering belongs to this turn and cannot authorize the next;
  // each drop records a durable steering_abandoned successor, never a silent removal.
  await faults.capture('persistence', () => dropUnconsumedSteering(engine, active,
    (type, payload) => operations.persist(type, payload)));
  await faults.capture('state', () => engine.state.transition(
    'idle', { trigger: 'finalization_committed', turnId: active.turnId },
  ));
  // Browser sessions are turn-scoped evidence collectors. Closing them here is
  // deterministic lifecycle work and must not consume another provider/review step.
  await faults.capture('cleanup', () => engine.tools?.close?.());
  if (engine.state.state === 'idle') engine.active = null;
  const terminalBeforeOutput = terminalRecord(engine, active, faults.outcome, text, faults.primary, faults.secondary);
  // Both post-commit effects are captured before the terminal record returns —
  // pinned by AC-STATE-05: the caller's record must already carry the output fault.
  await Promise.all([
    faults.capture('output', () => engine.output(terminalBeforeOutput)),
    faults.capture('notification', () => engine.telegramNotifications?.terminal(terminalBeforeOutput)),
  ]);
  return terminalRecord(engine, active, faults.outcome, text, faults.primary, faults.secondary);
}
