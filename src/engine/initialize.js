// SPDX-License-Identifier: Apache-2.0
import { assertResumeProvenance } from '../persistence/session-provenance.js';
import { dispatchSessionHook, SESSION_START_EVENT } from './hooks.js';
import { ContractError } from '../ids.js';
import { restoreSessionLineage } from '../session-lineage.js';

export async function initializeEngine(engine, operations, options = {}) {
  await engine.lock?.acquire();
  try {
    const telemetry = await engine.telemetry.initialize();
    if (telemetry.status === 'degraded') {
      await engine.output({ type: 'telemetry_status', status: 'degraded', code: telemetry.code, local_only: true });
    }
    await engine.reliability.initialize();
    const hookStatus = await engine.hooks.initialize();
    // Why: guarded like skills.diagnostics — a subsystem initialize() resolving to a
    // non-iterable must not abort startup into the destructive failure-cleanup path.
    for (const status of hookStatus ?? []) await engine.output({ type: 'hook_status', ...status });
    await engine.skills.initialize();
    for (const diagnostic of engine.skills.diagnostics?.() ?? []) {
      await engine.output({ type: 'skill_status', ...diagnostic });
    }
    await engine.tools.initialize();
    if (!options.deferMcp) await initializeMcp(engine);
    await engine.governance.initialize();
    await engine.ledger.initialize();
    if (engine.store) await restoreDurableEngine(engine, operations);
    await dispatchSessionHook(engine, SESSION_START_EVENT, 'post');
    if (options.deferMcp) {
      engine.mcpInitialization = initializeMcp(engine).catch(async (error) => {
        await engine.output({
          type: 'mcp_status', id: null, status: 'failed',
          reason: typeof error?.code === 'string' && error.code ? error.code : 'mcp_initialization_failed',
          message: error?.message ?? null,
        }).catch(() => undefined);
      });
    }
  } catch (error) {
    await closeAfterInitializationFailure(engine);
    throw error;
  }
}

async function initializeMcp(engine) {
  const statuses = await engine.mcp.initialize();
  for (const status of statuses) await engine.output({ type: 'mcp_status', ...status });
}

async function restoreDurableEngine(engine, operations) {
  const recovered = await engine.store.open();
  if (recovered.corruptTail) {
    throw new ContractError('journal_corrupt', `verified prefix preserved at ${recovered.recoveryPath}`);
  }
  assertResumeProvenance(recovered.headerRecords, engine.config.executionManifest, engine.config.mission);
  if (recovered.headerRecords.length > 0) restoreSessionLineage(engine, recovered.headerRecords);
  engine.restoredJournalRecords = recovered.records;
  engine.resumeBoundary = { beforeSequence: recovered.records[0]?.sequence ?? null, hasMore: recovered.truncated };
  const interrupted = await operations.restore(recovered.records, recovered.truncated, recovered);
  engine.attachments.restore(recovered.records);
  let restoreRecords = recovered.records;
  let restoredInterrupted = [...interrupted];
  if (recovered.records.length === 0 && engine.forkIngest) {
    // Native fork: the child journal is seeded with the parent's validated
    // prefix through its own append path, so the hash chain, provenance, and
    // any interrupted seed stay self-consistent without cross-session reads.
    await operations.createSessionRecord();
    for (const record of engine.forkIngest.records) await engine.store.append(record.type, record.payload);
    await operations.ingestFork(engine.forkIngest);
    // Why: the seeded prefix is restored like a resumed journal — its interrupted
    // turns must reach the same repair and marker path, not vanish with the seed.
    const forkInterrupted = await operations.restore(engine.forkIngest.records, false, {});
    engine.attachments.restore(engine.forkIngest.records);
    await operations.repairInterruptedTools([]);
    restoreRecords = engine.forkIngest.records;
    restoredInterrupted = [...restoredInterrupted, ...forkInterrupted];
  } else if (recovered.records.length === 0) {
    await operations.createSessionRecord();
  }
  const interruptedToolRepairs = engine.reliability.interruptedToolRepairs(restoreRecords, restoredInterrupted);
  await operations.repairInterruptedTools(interruptedToolRepairs);
  for (const turnId of restoredInterrupted) await operations.markInterrupted(turnId);
}

async function closeAfterInitializationFailure(engine) {
  // Why: symmetric with performEngineShutdown — a failure after initializeMcp or
  // tools/telemetry startup must not leak those subsystems either.
  await Promise.allSettled([
    () => engine.hooks.close(), () => engine.extensions?.close(), () => engine.ledger.close(),
    () => engine.governance?.close(),
    () => engine.reliability?.close(), () => engine.store?.close(),
    () => engine.mcp?.close?.(), () => engine.tools?.close?.(),
    () => engine.attachments?.close?.(), () => engine.telemetry?.close?.(),
  ].map((operation) => Promise.resolve().then(operation)));
  // Why: a synchronous throw from release() must not replace the original
  // initialization error the caller needs for diagnosis.
  try {
    await engine.lock?.release();
  } catch { /* teardown remains best-effort */ }
}
