// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { requireConfiguredProvider } from './primary-routes.js';
import { buildReportedContext } from './context-status.js';
import { buildContext } from '../context.js';
import { providerRequest } from './runtime-helpers.js';
import { hookPayload } from './hooks.js';
import { ContractError } from '../ids.js';
import { compactionBudgetDetail } from './compaction-measurement.js';
import { assertCompleteEnvelope, compactContext, recordCompressionEfficacy } from './compaction-phase.js';

export { desiredCompactionTarget } from './compaction-phase.js';

export async function prepareEngineContext(engine, records, content, active, force, operations) {
  requireConfiguredProvider(engine);
  const routes = engine.router.candidates('primary', { requiredCapabilities: ['tools'] });
  if (routes.length === 0) throw new ContractError('provider_route_missing', 'no Primary provider route can satisfy the required capabilities');
  // Invariant: retain the primary model's full context until a fallback is actually needed.
  // A smaller fallback that failed preflight becomes the planning route for this turn.
  const planningRoute = routes.find((route) => route.targetRole === active.contextBudgetRoute?.targetRole
    && route.profile?.id === active.contextBudgetRoute?.profileId
    && route.model === active.contextBudgetRoute?.model) ?? routes[0];
  if (planningRoute === routes[0]) active.contextBudgetRoute = null;
  const planningRoutes = [planningRoute];
  const runtime = await engine.modelRuntime.resolve(engine.router, planningRoute, active.controller.signal);
  active.runtimeModel = runtime;
  const planned = engine.reliability.planContextBudget(engine.config, planningRoutes, runtime, active.contextRetryScale);
  active.contextBudget = planned;
  recordBudget(engine, runtime, planned, active);
  const hardLimit = planned.hardLimitBytes;
  const budget = planned.scaledTokens;
  active.contextLimitBytes = hardLimit;
  if (!force) {
    try {
      const context = await buildReportedContext(
        engine, records, content, active.enrichment, active, Number.MAX_SAFE_INTEGER, hardLimit, planned,
        { projectContext: (measurement) => pressureProjection(engine, active, operations, measurement) },
      );
      assertCompleteEnvelope(engine, planningRoute, context, planned, active);
      return context;
    } catch (error) {
      if (error.code !== 'context_too_large') throw error;
    }
  }
  const rawContext = buildContext(
    engine.config, records, content,
    active.contextMeasurementEnrichment ?? active.enrichment,
    Number.MAX_SAFE_INTEGER,
  );
  const cacheAlignedRequest = providerRequest(engine, planningRoute, rawContext, {
    outputReserveTokens: planned.outputReserveTokens,
    conversationIntent: active.conversationIntent,
    approvedProposal: active.approvedProposal,
  });
  return compactContext(engine, records, content, active, operations, {
    routes: planningRoutes, runtime, planned, budget, hardLimit, cacheAlignedRequest, beforeContext: rawContext,
  });
}

async function pressureProjection(engine, active, operations, measurement) {
  const ratio = measurement.effectiveInputTokens
    ? measurement.rawContextTokens / measurement.effectiveInputTokens : null;
  const policy = engine.reliability.contextPolicy(
    engine.config.limits.contextCompressionThreshold,
    engine.config.limits.contextCompressionLevel2Threshold,
    engine.config.limits.contextCompressionLevel3Threshold,
    engine.config.limits.contextCompactionThreshold,
  );
  const horizon = engine.reliability.longHorizonTrigger(measurement.records, {
    activeTurnId: active.turnId, effectiveInputTokens: measurement.effectiveInputTokens,
    estimatedInputTokens: measurement.rawContextTokens, refreshThreshold: policy.receipts,
  });
  const { refresh, triggerKey } = compactionRefreshDecision(active, horizon, measurement.records);
  const tier = engine.reliability.pressureTier(measurement.rawContextTokens, measurement.effectiveInputTokens, policy);
  active.contextPressureTier = tier;
  if (refresh) {
    // Why: cadence is useful only under measured pressure; capacity alone does not
    // establish stale behavior or justify repeatedly replacing a capable model's evidence.
    engine.telemetry?.record('context.compression', 'escalated', {
      ...horizon, tier, ratio,
    }, { turnId: active.turnId, stepId: active.stepId });
  }
  const projection = engine.reliability.projectActiveTurn(measurement.records, {
    turnId: active.turnId, stepId: active.stepId, tier,
  });
  if (tier !== 'none') {
    recordCompressionEfficacy(engine, active, measurement.records, projection.records, [
      { name: 'content_identity_dedup_v1', class: 'recoverable', records: projection.duplicateResultRecords, bytesSaved: projection.duplicateResultBytesSaved },
      { name: `active_pressure_${tier}_v1`, class: 'recoverable', records: projection.coldRecords },
    ], `active_pressure_${tier}`);
  }
  if (projection.checkpoint && tier !== 'receipts'
    && !active.contextCheckpointFingerprints.has(projection.sourceFingerprint)) {
    await operations.persist('context_checkpoint', projection.checkpoint);
    active.contextCheckpointFingerprints.add(projection.sourceFingerprint);
    await operations.publish(
      'context_checkpoint.terminal', 'context_checkpoint', 'terminal', active, 'completed',
      hookPayload(engine, active, {
        checkpoint_summary: projection.checkpoint.summary,
        checkpoint_tier: tier,
        checkpoint_fingerprint: projection.sourceFingerprint,
      }),
    );
  }
  recordPressureTelemetry(engine, active, measurement, projection, tier, ratio);
  if (tier === 'compact' || refresh) {
    active.contextCompressionTrigger = refresh?.reason ?? null;
    active.contextCompressionTriggerKey = triggerKey;
    throw new ContractError(
      'context_too_large',
      refresh
        ? 'context reached the long-horizon continuation refresh boundary'
        : 'context reached the automatic compaction pressure boundary',
    );
  }
  return projection;
}

export function compactionRefreshDecision(active, horizon, records) {
  // Why: most steps have no long-horizon trigger; hashing their entire journal adds
  // avoidable work exactly when large tool payloads make context preparation costly.
  if (!horizon) return { refresh: null, triggerKey: null };
  const sourceFingerprint = sourceRecordsFingerprint(records);
  const triggerKey = compressionTriggerKey(horizon, sourceFingerprint);
  if (active.skippedCompactionSourceFingerprint !== sourceFingerprint) {
    active.skippedCompactionTriggers = new Set();
    active.skippedCompactionSourceFingerprint = sourceFingerprint;
  }
  const refresh = horizon && !active.skippedCompactionTriggers?.has(triggerKey) ? horizon : null;
  return { refresh, triggerKey };
}

function compressionTriggerKey(horizon, sourceFingerprint) {
  if (!horizon) return null;
  return createHash('sha256').update(JSON.stringify({
    reason: horizon.reason, checkpointIndex: horizon.checkpointIndex,
    completedTurns: horizon.completedTurns, payloadTokens: horizon.payloadTokens,
    sourceFingerprint,
  })).digest('hex');
}

function sourceRecordsFingerprint(records) {
  const hash = createHash('sha256');
  for (const record of records) {
    try {
      hash.update(JSON.stringify(record));
    }
    catch {
      hash.update(recordIdentity(record));
    }
    hash.update('\n');
  }
  return hash.digest('hex');
}

function rememberSkippedRefresh(active, key) {
  active.skippedCompactionTriggers ??= new Set();
  active.skippedCompactionTriggers.add(key);
  while (active.skippedCompactionTriggers.size > MAX_SKIPPED_REFRESHES) {
    active.skippedCompactionTriggers.delete(active.skippedCompactionTriggers.values().next().value);
  }
}

function recordPressureTelemetry(engine, active, measurement, projection, tier, ratio) {
  engine.telemetry?.record('context.pressure', tier === 'none' ? 'measured' : 'projected', {
    tier, ratio, raw_estimated_tokens: measurement.rawContextTokens,
    effective_input_tokens: measurement.effectiveInputTokens,
    cold_records: projection.coldRecords,
    retained_active_steps: projection.retainedActiveSteps,
    source_tool_result_bytes: projection.evidenceRetention.sourceToolResultBytes,
    projected_tool_result_bytes: projection.evidenceRetention.projectedToolResultBytes,
    checkpoint_bytes: projection.evidenceRetention.checkpointBytes,
    repeated_read_requests: projection.evidenceRetention.repeatedReadRequests,
    duplicate_result_records: projection.duplicateResultRecords,
    duplicate_result_bytes_saved: projection.duplicateResultBytesSaved,
    source_fingerprint: projection.sourceFingerprint,
  }, { turnId: active.turnId, stepId: active.stepId });
}

function compactionStartedDetail(active, planned, beforeEstimatedTokens, targetTokens) {
  return {
    trigger: compactionTrigger(active), before_estimated_tokens: beforeEstimatedTokens,
    target_tokens: targetTokens, admissible_ceiling_tokens: planned.scaledTokens,
    ...compactionBudgetDetail(planned, active.contextRetryScale),
  };
}

function recordBudget(engine, runtime, planned, active) {
  engine.telemetry?.record('context.budget', 'measured', {
    provider_profile: runtime.providerId, model: runtime.model,
    source: planned.source, authoritative: runtime.authoritative,
    context_window_tokens: planned.windowTokens,
    effective_input_tokens: planned.effectiveInputTokens,
    compression_threshold_tokens: planned.compressionThresholdTokens,
    compaction_threshold_tokens: planned.thresholdTokens,
    output_reserve_tokens: planned.outputReserveTokens,
    context_estimate_scale: planned.estimateScale,
    parallel_capacity: planned.parallelCapacity,
    hard_limit_bytes: planned.hardLimitBytes,
    threshold_bytes: planned.thresholdBytes, scaled_tokens: planned.scaledTokens,
    retry_scale: active.contextRetryScale, binding_ceiling: compactionBudgetDetail(planned, active.contextRetryScale).binding_ceiling,
  }, { turnId: active.turnId, stepId: active.stepId });
}
