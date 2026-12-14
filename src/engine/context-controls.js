// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';
import { writeTaskCheckpoint } from '../task-checkpoint.js';

const CONTEXT_OPERATION_TIMEOUT_MS = 300_000;

// Why: one in-flight gate per engine — two concurrent context controls would both
// splice summary facts into the transcript and double-write durable markers.
const CONTROL_INFLIGHT = new WeakMap();

async function serializeContextControl(engine, operation) {
  const prior = CONTROL_INFLIGHT.get(engine) ?? Promise.resolve();
  let release;
  const gate = new Promise((yes) => {
    release = yes;
  });
  CONTROL_INFLIGHT.set(engine, prior.then(() => gate));
  await prior.catch(() => undefined);
  try {
    return await operation();
  }
  finally {
    release();
  }
}

function assertIdle(engine, code, message) {
  if (engine.state.state !== 'idle') throw new ContractError(code, message);
}

// Why: a timeout DOMException carries a legacy numeric code (23); only string codes
// are meaningful reason codes — numeric ones would make timeouts indistinguishable
// from arbitrary failures in dashboards.
function stringReason(error, fallback) {
  return typeof error?.code === 'string' && error.code ? error.code : fallback;
}

function recordContextTelemetry(engine, stream, status, detail, correlation) {
  // Invariant: observability cannot change a context-control outcome.
  try {
    engine.telemetry?.record(stream, status, detail, correlation);
  }
  catch { /* The durable journal and in-memory transcript remain authoritative. */ }
}

export async function compactEngineConversation(engine) {
  assertIdle(engine, 'compaction_busy', 'wait for the active turn before compacting');
  return serializeContextControl(engine, async () => {
    assertIdle(engine, 'compaction_busy', 'wait for the active turn before compacting');
    recordContextTelemetry(engine, 'context.compaction', 'started', { trigger: 'operator_command' });
    try {
      const route = engine.router.resolve('primary');
      const signal = AbortSignal.timeout(CONTEXT_OPERATION_TIMEOUT_MS);
      const runtime = await engine.modelRuntime.resolve(engine.router, route, signal);
      const budget = engine.reliability.planContextBudget(engine.config, [route], runtime);
      const compacted = engine.reliability.compactTranscript(engine.transcript, budget.scaledTokens, {
        requireProgress: true, unit: 'tokens',
      });
      let fact = await engine.reliability.refineContinuation(compacted.fact, engine.router, route, runtime, signal);
      try {
        const checkpointPath = await writeTaskCheckpoint(engine, fact);
        if (checkpointPath) fact = engine.reliability.attachTaskCheckpoint(fact, checkpointPath);
      } catch (error) {
        recordContextTelemetry(engine, 'context.task_checkpoint', 'failed', {
          reason_code: stringReason(error, 'task_checkpoint_write_failed'), trigger: 'operator_command',
        });
      }
      // Invariant: re-validated before the commit — a turn that started during the
      // awaits must not have a summary fact spliced into its live transcript.
      assertIdle(engine, 'compaction_busy', 'wait for the active turn before compacting');
      if (engine.store) await engine.store.append('compaction_snapshot', {
        records: engine.transcript, fact,
      });
      engine.transcript.push(fact);
      recordContextTelemetry(engine, 'context.compaction', 'succeeded', {
        trigger: 'operator_command', policy: fact.projection?.policy ?? 'legacy',
        protected_completed_turns: fact.projection?.protectedCompletedTurns ?? 0,
        protected_turn_count: fact.projection?.protectedTurnCount ?? 0,
        protected_record_count: fact.projection?.protectedRecordCount ?? 0,
        payload_compacted_records: fact.projection?.payloadCompactedRecords ?? 0,
        oversized_protected_records: fact.projection?.oversizedProtectedRecords ?? 0,
        superseded_records: fact.projection?.supersededRecords ?? 0,
        original_bytes: fact.projection?.originalBytes ?? null,
        projected_bytes: fact.projection?.projectedBytes ?? null,
        summary_budget_bytes: fact.projection?.summaryBudgetBytes ?? null,
        hierarchy_chunks: fact.projection?.hierarchyChunks ?? 1,
        task_checkpoint: Boolean(fact.continuation?.taskStatePath),
        source_fingerprint: fact.sourceFingerprint,
      });
      return Object.freeze({
        omitted: fact.omitted,
        retained: fact.retainedRecords?.length ?? 0,
        reduced: fact.projection?.payloadCompactedRecords ?? 0,
        beforeBytes: fact.projection?.originalBytes ?? null,
        afterBytes: fact.projection?.projectedBytes ?? null,
        fact,
      });
    } catch (error) {
      recordContextTelemetry(engine, 'context.compaction', 'failed', {
        trigger: 'operator_command', reason_code: stringReason(error, 'compaction_failed'),
      }, { reasonCode: stringReason(error, 'compaction_failed') });
      throw error;
    }
  });
}

export async function handoffEngineConversation(engine) {
  assertIdle(engine, 'handoff_busy', 'wait for the active turn before creating a handoff');
  return serializeContextControl(engine, async () => {
    assertIdle(engine, 'handoff_busy', 'wait for the active turn before creating a handoff');
    recordContextTelemetry(engine, 'context.handoff', 'started', { trigger: 'operator_command' });
    try {
      const base = engine.reliability.createHandoffFact(engine.transcript);
      const route = engine.router.resolve('primary');
      const signal = AbortSignal.timeout(CONTEXT_OPERATION_TIMEOUT_MS);
      const runtime = await engine.modelRuntime.resolve(engine.router, route, signal);
      const fact = await engine.reliability.createHandoff(base, engine.router, route, runtime, signal);
      // Invariant: re-validated before the commit, as in compaction.
      assertIdle(engine, 'handoff_busy', 'wait for the active turn before creating a handoff');
      if (engine.store) await engine.store.append('compaction_snapshot', { records: engine.transcript, fact });
      engine.transcript.push(fact);
      recordContextTelemetry(engine, 'context.handoff', 'succeeded', {
        trigger: 'operator_command', omitted_records: fact.omitted,
        original_bytes: fact.projection?.originalBytes ?? null,
        projected_bytes: fact.projection?.projectedBytes ?? null,
        source_fingerprint: fact.sourceFingerprint,
      });
      return Object.freeze({
        omitted: fact.omitted, retained: 0, reduced: 0,
        beforeBytes: fact.projection?.originalBytes ?? null,
        afterBytes: fact.projection?.projectedBytes ?? null, fact,
      });
    } catch (error) {
      recordContextTelemetry(engine, 'context.handoff', 'failed', {
        trigger: 'operator_command', reason_code: stringReason(error, 'handoff_failed'),
      }, { reasonCode: stringReason(error, 'handoff_failed') });
      throw error;
    }
  });
}

export async function clearEngineConversation(engine) {
  assertIdle(engine, 'clear_busy', 'wait for the active turn before clearing context');
  if (!Array.isArray(engine.transcript) || typeof engine.authority?.clearConversation !== 'function') {
    throw new ContractError('clear_unavailable', 'conversation context cannot be cleared in the current runtime');
  }
  return serializeContextControl(engine, async () => {
    assertIdle(engine, 'clear_busy', 'wait for the active turn before clearing context');
    recordClearTelemetry(engine, 'started', { trigger: 'operator_command' });
    try {
      // Why: the counts are read at the commit point, after the in-flight gate, so the
      // durable marker cannot report removals for a transcript that changed meanwhile.
      const removed = engine.transcript.length;
      const workRevision = engine.work ? engine.work.snapshot().revision + 1 : 0;
      if (engine.store) await engine.store.append('conversation_cleared', {
        removed, clearedAt: new Date().toISOString(),
        workRevision,
      });
      // Invariant: the journal marker commits all conversation resets. No later
      // persistence or output failure may leave old authority or context live.
      engine.transcript = [];
      engine.latestTurnOutcome = null;
      engine.authority.clearConversation();
      await engine.work?.clear({ persist: false });
      recordClearTelemetry(engine, 'succeeded', { trigger: 'operator_command', removed_records: removed });
      return Object.freeze({ removed, cleared: true });
    } catch (error) {
      recordClearTelemetry(engine, 'failed', {
        trigger: 'operator_command', reason_code: stringReason(error, 'clear_failed'),
      }, { reasonCode: stringReason(error, 'clear_failed') });
      throw error;
    }
  });
}

function recordClearTelemetry(engine, status, detail, correlation) {
  // Invariant: telemetry cannot change the clear outcome, especially after its journal marker commits.
  try {
    engine.telemetry?.record('context.clear', status, detail, correlation);
  }
  catch { /* The durable journal and in-memory reset remain authoritative. */ }
}
