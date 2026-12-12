// SPDX-License-Identifier: Apache-2.0
// Why: session-state restoration from durable records is one cohesive recovery unit; keeping it
// out of engine.js lets each file stay under the 500-line gate.
import { ContractError } from '../ids.js';
import { restoreSessionRecords } from '../persistence/session-history.js';
import { restoreEngineWorkspace } from './workspace-transition.js';
import { abandonOrphanedSteering } from './steering-restore.js';

export async function restoreEngineState(engine, records, truncated = false, recovery = {}) {
  const restored = restoreSessionRecords(records, {
    controlRecords: recovery?.controlRecords, controlComplete: recovery?.controlComplete,
  });
  await restoreEngineWorkspace(engine, restored.workspaceRoot);
  if (truncated && !records.some((record) => record.type === 'work_state'
    || record.type === 'conversation_cleared')) {
    // Invariant: a bounded transcript tail cannot attest that no older work
    // goal or clear marker exists. Use only the genesis-verified boundary.
    if (recovery.controlComplete !== true) {
      throw new ContractError('work_state_invalid', 'conversation work history is outside the verified recovery window');
    }
    engine.work.restore(recovery.workBoundary ? [recovery.workBoundary] : []);
  } else engine.work.restore(records);
  // Invariant: restart preserves the live context inputs; terminal carry has separate state.
  engine.transcript.push(...restored.transcript.filter((item) => item.type !== 'turn_outcome'));
  engine.latestTurnOutcome = restored.latestTurnOutcome;
  const lineageComplete = typeof recovery?.controlComplete === 'boolean' ? recovery.controlComplete : null;
  engine.authority.restore(restored.authority, restored.missionTurns, {
    conversationComplete: lineageComplete ?? (!truncated || restored.authorityReset),
    requireMissionUsage: Boolean(engine.config.mission),
    missionUsageComplete: lineageComplete ?? (!truncated || restored.missionTurns.length > 0),
  });
  engine.toolLoop.restore(restored.transcript, records);
  await engine.toolLoop.reconcilePendingSettlements();
  engine.steering.push(...restored.steering);
  // Why: an orphaned admission (its turn boundary outside the recovery window) can
  // neither be resumed nor silently dropped; record durable abandonment and surface it.
  await abandonOrphanedSteering(engine, restored.orphanedSteering);
  return restored.interrupted;
}
