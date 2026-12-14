// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';

const UNAVAILABLE_EVIDENCE_CODES = new Set(['learning_evidence_missing', 'learning_evidence_ineligible']);
const SETTLEMENT_CODE = 'maintenance_evidence_unavailable';
const SETTLEMENT_FAILED_CODE = 'maintenance_evidence_settlement_failed';
const SKIPPED_STATE = 'skipped';
const FAILED_STATE = 'failed';

export function settleUnavailableEvidence(store, context) {
  if (!context || typeof context !== 'object') return null;
  const { runtimeKey, configVersion, run, packet, started, error } = context;
  if (typeof error?.code !== 'string' || !UNAVAILABLE_EVIDENCE_CODES.has(error.code)) return null;
  // Why: the settlement commits the watermark from packet.evidence_end; a null or
  // missing evidence_end would silently reset the watermark's turn_sequence to 0 and
  // rewind the pipeline over the entire telemetry history while reporting success.
  if (!store || typeof store.transaction !== 'function' || typeof store.finishPacket !== 'function' || typeof store.finish !== 'function'
    || typeof store.commitWatermark !== 'function' || !run?.id || !packet?.id
    || !Number.isSafeInteger(packet.evidence_end)
    || !Number.isFinite(started) || typeof runtimeKey !== 'string') {
    throw settlementContextInvalid(configVersion);
  }
  try {
    store.transaction(() => {
      store.finishPacket(packet.id, SETTLEMENT_CODE);
      store.finish(run.id, SKIPPED_STATE, {
        resultCode: SETTLEMENT_CODE, durationMs: Math.max(0, performance.now() - started),
      });
      store.commitWatermark({
        runtimeKey, sessionId: null, turnSequence: packet.evidence_end,
        stage: 0, configGeneration: configVersion,
      });
    });
  } catch (settlementError) {
    // Invariant: a rolled-back settlement cannot retain the unique active-run slot —
    // the release is best-effort so the original evidence error keeps its meaning and
    // the caller's own finish fallback still runs.
    let releaseError = null;
    try {
      store.finish(run.id, FAILED_STATE, {
        resultCode: SETTLEMENT_FAILED_CODE, durationMs: Math.max(0, performance.now() - started),
      });
    } catch (failed) {
      releaseError = failed;
    }
    if (releaseError) throw settlementFailed(new AggregateError([settlementError, releaseError], 'settlement and run release failed'));
    throw settlementFailed(settlementError);
  }
  return { code: SETTLEMENT_CODE, packet_id: packet.id, reason_code: error.code };
}

// Why: one construction — the two throw sites differed only in the cause, and the
// codes must stay registered in error-code-registry.js in exactly one spelling.
function settlementFailed(cause) {
  return new ContractError(SETTLEMENT_FAILED_CODE, 'maintenance evidence could not be settled', { cause });
}
function settlementContextInvalid(configVersion) {
  return new ContractError('maintenance_evidence_context_invalid',
    'maintenance evidence settlement context is invalid', { cause: { configVersion } });
}
