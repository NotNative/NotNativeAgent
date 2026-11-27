// SPDX-License-Identifier: Apache-2.0

// Why: the wire type and schema version are duplicated by several consumers
// (experience, gateway, tui, opencode wire) — bump them from one place.
export const COMPACTION_STATUS_EVENT = Object.freeze({ version: '1.0', type: 'context_compaction_status' });

export async function emitCompactionStatus(engine, active, status, detail) {
  try {
    await engine.output({
      // Invariant: reserved envelope fields win — a colliding detail key must never
      // re-label a compaction status event for downstream type dispatch.
      ...detail,
      version: COMPACTION_STATUS_EVENT.version, type: COMPACTION_STATUS_EVENT.type,
      session_id: engine.sessionId, turn_id: active.turnId, status,
    });
  } catch (error) {
    // Invariant: observational failures cannot replace the compaction outcome.
    try {
      engine.telemetry?.record('context.compaction_status_output', 'failed', {
        status, reason_code: error?.code ?? 'output_failed',
        error_name: error?.name ?? null, error_message: error?.message ?? null,
      }, { turnId: active?.turnId ?? null, stepId: active?.stepId ?? null });
    } catch {
      // The telemetry sink is observational too.
    }
  }
}
