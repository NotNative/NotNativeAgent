// SPDX-License-Identifier: Apache-2.0
import { activeContextRecords, buildContext, measureContext } from '../context.js';
import { estimateContextTokens } from '../reliability/context-budget.js';
import { buildColdEvidence } from '../reliability/cold-context.js';
import { providerRequest, synchronizeWorkCadence } from './runtime-helpers.js';
import { ContractError } from '../ids.js';
import { shouldInspectProject } from '../project-intake.js';

const INTERACTIVE_SURFACE = 'interactive_tui';
const CONTEXT_STATUS_EVENT = 'context_status';
const CONTEXT_USAGE_EVENT = 'context_usage';
const COLD_EVIDENCE_TELEMETRY = 'context.cold_evidence';

export async function buildReportedContext(
  engine, records, content, enrichment, active, budgetBytes, limitBytes, budget = null, options = {},
) {
  const resolvedGuidance = engine.projectGuidance?.resolve ? await engine.projectGuidance.resolve(records) : [];
  const projectGuidance = engine.grounding?.admitProjectGuidance
    ? (await engine.grounding.admitProjectGuidance(resolvedGuidance, {
      turnId: active.turnId, authorityRef: active.authority?.id,
      scope: `project:${engine.config.workspaceRoot}`,
    })).admitted : resolvedGuidance;
  if (!enrichment.projectIntake && content && shouldInspectProject(content) && engine.projectIntake?.inspect) {
    enrichment.projectIntake = await engine.projectIntake.inspect();
  }
  const work = engine.work?.snapshot();
  const workCadence = synchronizeWorkCadence(active, work);
  const baseEnrichment = {
    ...enrichment, projectGuidance, pinnedContext: engine.pinnedContext ?? [],
    skillCatalog: engine.skills?.catalog() ?? [], work, workCadence,
    toolConstraints: active.toolConstraints ?? [],
  };
  active.contextMeasurementEnrichment = baseEnrichment;
  active.contextLimitTokens = budget?.effectiveInputTokens ?? null;
  active.contextLimitBytes = limitBytes;
  const rawContext = buildContext(engine.config, records, content, baseEnrichment, Number.MAX_SAFE_INTEGER);
  const rawContextBytes = measureContext(rawContext);
  const rawContextTokens = completeInputTokens(engine, rawContext, active, budget, options.outputReserveTokens);
  const projection = options.projectContext ? await options.projectContext({
    records, rawContextBytes, rawContextTokens,
    effectiveInputTokens: budget?.effectiveInputTokens ?? null,
  }) : null;
  const contextRecords = projection?.records ?? records;
  const providerRecords = activeContextRecords(contextRecords);
  const coldEvidence = engine.reliability?.buildColdEvidence(records, providerRecords, content)
    ?? buildColdEvidence(records, providerRecords, content);
  const resolvedEnrichment = { ...baseEnrichment, coldEvidence };
  if (!options.probe) recordColdEvidence(engine, active, coldEvidence);
  const context = buildContext(engine.config, contextRecords, content, resolvedEnrichment, Number.MAX_SAFE_INTEGER);
  active.contextBytes = measureContext(context);
  active.contextTokens = completeInputTokens(engine, context, active, budget);
  active.rawContextBytes = rawContextBytes;
  active.rawContextTokens = rawContextTokens;
  if (!options.probe) engine.lastContextMeasurement = { tokens: active.contextTokens, windowTokens: budget?.windowTokens ?? null, limitTokens: budget?.effectiveInputTokens ?? null, bytes: active.contextBytes };
  if (budget?.scaledTokens !== undefined && budget?.scaledTokens !== null
    && active.contextTokens > budget.scaledTokens) {
    throw new ContractError('context_too_large', 'context exceeds conservative token bound');
  }
  if (!options.probe && (engine.surface === INTERACTIVE_SURFACE || engine.emitContextStatus)) {
    await emitContextStatusEvent(engine, active, { budget, limitBytes, projection, rawContextTokens });
  }
  return context;
}

// Why: the status event is a reporting projection of a measurement that buildReportedContext
// already made. Keeping the payload assembly here leaves the report builder about the size
// the gate asks for, and keeps the event surface in one place.
async function emitContextStatusEvent(engine, active, measurement) {
  const { budget, limitBytes, projection, rawContextTokens } = measurement;
  await engine.output({
    version: '1.0', type: CONTEXT_STATUS_EVENT, session_id: engine.sessionId,
    turn_id: active.turnId, bytes: active.contextBytes,
    limit_bytes: limitBytes,
    estimated_tokens: active.contextTokens,
    limit_tokens: budget?.effectiveInputTokens ?? null,
    compression_threshold_tokens: budget?.compressionThresholdTokens ?? null,
    compression_level_2_threshold_tokens: budget?.compressionLevel2ThresholdTokens ?? null,
    compression_level_3_threshold_tokens: budget?.compressionLevel3ThresholdTokens ?? null,
    compaction_threshold_tokens: budget?.thresholdTokens ?? null,
    compression_threshold: budget?.compressionThreshold ?? null,
    compression_level_2_threshold: budget?.compressionLevel2Threshold ?? null,
    compression_level_3_threshold: budget?.compressionLevel3Threshold ?? null,
    compaction_threshold: budget?.compactionThreshold ?? null,
    output_reserve_tokens: budget?.outputReserveTokens ?? null,
    parallel_capacity: budget?.parallelCapacity ?? null,
    raw_estimated_tokens: rawContextTokens,
    pressure_tier: projection?.tier ?? 'none',
    measurement: 'estimated', source: budget?.source ?? 'configured_bytes',
  });
}

export async function emitCurrentContextUsage(engine, active, stepId = active.stepId) {
  if (engine.surface !== INTERACTIVE_SURFACE && !engine.emitContextStatus) return;
  const records = [...engine.transcript];
  if (typeof active.stepText === 'string' && active.stepText.length > 0
    && active.stepText !== active.committedStepText) {
    records.push({
      type: 'message', role: 'assistant', content: active.stepText, trust: 'model',
      turnId: active.turnId, stepId, partial: false,
    });
  }
  const enrichment = {
    ...(active.contextMeasurementEnrichment ?? active.enrichment),
    work: engine.work?.snapshot(), toolConstraints: active.toolConstraints ?? [],
  };
  const context = buildContext(engine.config, records, '', enrichment, Number.MAX_SAFE_INTEGER);
  active.rawContextBytes = measureContext(context);
  active.rawContextTokens = completeInputTokens(engine, context, active, active.contextBudget);
  await engine.output({
    version: '1.0', type: CONTEXT_USAGE_EVENT, session_id: engine.sessionId,
    turn_id: active.turnId, step_id: stepId,
    current_bytes: active.rawContextBytes,
    limit_bytes: active.contextLimitBytes,
    current_estimated_tokens: active.rawContextTokens,
    limit_tokens: active.contextLimitTokens,
    measurement: 'estimated',
  });
}

function recordColdEvidence(engine, active, catalog) {
  // Why: guarded — buildColdEvidence is an indirect reliability collaborator whose
  // shape is not contract-checked here; a fingerprint-less catalog cannot be deduped.
  if (!catalog?.fingerprint) return;
  active.coldEvidenceFingerprints ??= new Set();
  if (active.coldEvidenceFingerprints.has(catalog.fingerprint)) return;
  active.coldEvidenceFingerprints.add(catalog.fingerprint);
  engine.telemetry?.record(COLD_EVIDENCE_TELEMETRY, 'indexed', {
    available_records: catalog.available_records, available_turns: catalog.available_turns,
    record_types: catalog.record_types, relevant_hints: catalog.hints?.length ?? 0,
    catalog_fingerprint: catalog.fingerprint,
  }, { turnId: active.turnId, stepId: active.stepId });
}

function completeInputTokens(engine, context, active, budget, outputReserveTokens = undefined) {
  const routes = engine.router?.candidates('primary', { requiredCapabilities: ['tools'] }) ?? [];
  const route = routes.find((candidate) => candidate.targetRole === active.contextBudgetRoute?.targetRole
    && candidate.profile.id === active.contextBudgetRoute?.profileId
    && candidate.model === active.contextBudgetRoute?.model) ?? routes[0];
  if (!route || !engine.reliability?.providerEnvelope) return estimateContextTokens(context);
  const reserve = outputReserveTokens ?? budget?.outputReserveTokens;
  const request = providerRequest(engine, route, context, { outputReserveTokens: reserve,
    conversationIntent: active.conversationIntent, approvedProposal: active.approvedProposal });
  return engine.reliability.providerEnvelope(request, context, { outputReserveTokens: reserve }).estimated_input_tokens;
}
