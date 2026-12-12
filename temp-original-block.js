async function compactContext(engine, records, content, active, operations, plan) {
  const { routes, runtime, planned, hardLimit } = plan;
  const beforeEstimatedTokens = measureCompactionInput(engine, routes[0], plan.beforeContext, active, planned).estimated_input_tokens;
  const targetTokens = desiredCompactionTarget(planned, beforeEstimatedTokens);
  if (targetTokens === null) {
    throw new ContractError('context_compaction_input_too_small', 'complete provider input has no smaller positive compaction target');
  }
  engine.state.transition('compacting_context', { trigger: 'context_preflight', turnId: active.turnId });
  const budget = Math.min(plan.budget, Math.max(MIN_COMPACTION_BUDGET_TOKENS, targetTokens));
  const started = { ...compactionStartedDetail(active, planned, beforeEstimatedTokens, targetTokens),
    journal_estimated_tokens: estimateUtf8Tokens(JSON.stringify(records)) + estimateUtf8Tokens(content) };
  await emitCompactionStatus(engine, active, 'started', started);
  recordCompactionTelemetry(engine, active, 'started', started);
  const lifecycle = engine.lifecycles.start('compaction', active.turnId);
  // Invariant: the terminal is settled exactly once — an internal success path that
  // already closed the lifecycle must not be re-published as 'failed' by this catch.
  let settled = false;
  const settleTerminal = (outcome, payload) => {
    if (settled) return Promise.resolve(null);
    settled = true;
    engine.lifecycles.finish(lifecycle.id, outcome);
    // Why: an absent payload must stay absent — EventFactory rejects null payloads.
    return payload === undefined
      ? operations.publish('compaction.terminal', 'compaction', 'terminal', active, outcome)
      : operations.publish('compaction.terminal', 'compaction', 'terminal', active, outcome, payload);
  };
  try {
    const pre = await operations.publish('compaction.pre', 'compaction', 'pre', active, null, hookPayload(engine, active));
    await addHookContexts(engine, active, pre);
    await operations.publish('compaction.started', 'compaction', 'active', active);
    const fitted = await fitCompactedContext(engine, records, active, operations, {
      budget, validationBudget: plan.budget, hardLimit, planned, route: routes[0], runtime,
      cacheAlignedRequest: plan.cacheAlignedRequest, beforeContext: plan.beforeContext, beforeEstimatedTokens,
    });
    const { fact, context } = fitted;
    if (!fact) {
      await settleTerminal('skipped');
      const detail = { ...started, after_estimated_tokens: beforeEstimatedTokens,
        candidate_estimated_tokens: fitted.rejectedEstimatedTokens, reason_code: 'context_compaction_no_reduction' };
      await emitCompactionStatus(engine, active, 'skipped', detail);
      recordCompactionTelemetry(engine, active, 'skipped', detail);
      if (active.contextCompressionTriggerKey) rememberSkippedRefresh(active, active.contextCompressionTriggerKey);
      active.contextCompressionTrigger = null;
      return context;
    }
    return await completeCompaction(engine, active, operations, settleTerminal, fact, context, plan, started, beforeEstimatedTokens);
  } catch (error) {
    if (!settled) {
      engine.lifecycles.finish(lifecycle.id, 'failed');
      await operations.publish('compaction.terminal', 'compaction', 'terminal', active, 'failed');
    }
    // Why: unwind the pressure trigger on failure — a stale trigger would mislabel
    // later unrelated compactions (e.g. a provider-context-limit recovery).
    active.contextCompressionTrigger = null;
    active.contextCompressionTriggerKey = null;
    const failed = { ...started, reason_code: error.code ?? 'compaction_failed' };
    await emitCompactionStatus(engine, active, 'failed', failed);
    recordCompactionTelemetry(engine, active, 'failed', failed, failed.reason_code);
    throw error;
  }
}

async function completeCompaction(engine, active, operations, settleTerminal, fact, context, plan, started, beforeEstimatedTokens) {
  const post = await settleTerminal('completed', hookPayload(engine, active));
  if (post) await addHookContexts(engine, active, post);
  const afterEstimatedTokens = measureCompactionInput(engine, plan.routes[0], context, active, plan.planned).estimated_input_tokens;
  const completed = { ...started, ...compactionCompletedDetail(active, fact, beforeEstimatedTokens),
    after_estimated_tokens: afterEstimatedTokens,
    input_growth_tokens: Math.max(0, afterEstimatedTokens - beforeEstimatedTokens),
    outcome_reason: compactionTrigger(active) === COMPACTION_TRIGGERS.staleContinuationArtifact
      ? 'continuation_integrity_repair' : 'input_reduction' };
  await emitCompactionStatus(engine, active, 'completed', completed);
  recordCompactionTelemetry(engine, active, 'succeeded', { ...compactionProjectionDetail(active, fact), ...completed });
  recordCompressionEfficacy(engine, active, plan.beforeContext, context, [
    { name: 'content_identity_dedup_v1', class: 'recoverable', records: fact.projection?.duplicateResultRecords ?? 0, bytesSaved: fact.projection?.duplicateResultBytesSaved ?? 0 },
    { name: 'same_target_supersession_v1', class: 'recoverable', records: fact.projection?.supersededRecords ?? 0 },
    { name: 'ledger_backed_receipt_v1', class: 'recoverable', records: fact.projection?.boundedReceiptRecords ?? 0 },
    { name: 'validated_continuation_v1', class: 'semantic', records: 1 },
  ], 'full_compaction', 'rendered_provider_context');
  active.contextCompressionTrigger = null;
  return context;
}

async function fitCompactedContext(engine, records, active, operations, plan) {
  let budget = plan.budget; let lastError = null;
  let bestCandidateTokens = Number.POSITIVE_INFINITY;
  let bestProjection = null;
  for (let attempt = 0; attempt < MAX_COMPACTION_ATTEMPTS; attempt += 1) {
    const candidate = await createCompactionCandidate(engine, records, active, { ...plan, budget });
    // Security: a rejected candidate must not leave its measurement in the live turn
    // state — the pre-validation snapshot is restored on every rejection path.
    const snapshot = measurementSnapshot(engine, active);
    try {
      let fact = candidate;
      let context = await validateCompactionCandidate(engine, fact, active, plan);
      const after = measureCompactionInput(engine, plan.route, context, active, plan.planned).estimated_input_tokens;
      if (after < bestCandidateTokens) {
        bestCandidateTokens = after;
        bestProjection = candidate.projection;
      }
      // Invariant: optional refresh cannot increase input or create a checkpoint merely for cadence.
      if (after >= plan.beforeEstimatedTokens && compactionTrigger(active) !== COMPACTION_TRIGGERS.staleContinuationArtifact) {
        if (compactionTrigger(active) === COMPACTION_TRIGGERS.completedTurnInterval
          && plan.beforeEstimatedTokens <= plan.validationBudget) {
          assertCompleteEnvelope(engine, plan.route, plan.beforeContext, plan.planned, active);
          return { fact: null, context: plan.beforeContext, rejectedEstimatedTokens: after };
        }
        throw new ContractError('context_compaction_no_reduction', 'compaction cannot reduce complete provider input');
      }
      ({ fact, context } = await selectTaskCheckpointVariant(engine, fact, context, after, active, plan));
      await commitCompactionCandidate(engine, fact, active, operations);
      return { fact, context };
    } catch (error) {
      restoreMeasurement(engine, active, snapshot);
      if (!['context_too_large', 'context_compaction_no_reduction'].includes(error.code)) throw error;
      lastError = error;
      if (Number.isSafeInteger(active.contextTokens) && active.contextTokens < bestCandidateTokens) {
        bestCandidateTokens = active.contextTokens;
        bestProjection = candidate.projection;
      }
      const next = Math.max(MIN_COMPACTION_BUDGET_TOKENS, Math.floor(budget * COMPACTION_REDUCTION_FACTOR));
      // Why: once the budget floor is reached the next attempt would repeat identical
      // inputs — stop instead of burning two more provider round-trips on a known answer.
      if (next === budget) break;
      budget = next;
    }
  }
  const diagnostic = compactionFloorDiagnostic(engine, active, plan, bestCandidateTokens, bestProjection, lastError);
  engine.telemetry?.record('context.compaction_floor', 'measured', diagnostic,
    { turnId: active.turnId, stepId: active.stepId });
  if (lastError && ['context_too_large', 'context_compaction_no_reduction'].includes(lastError.code)) {
    throw compactionFloorError(diagnostic, lastError, compactionTrigger(active) === COMPACTION_TRIGGERS.providerContextLimit);
  }
  // Invariant: unreachable while every non-handled error rethrows inside the loop;
  // this guard keeps a null lastError from ever surfacing as `throw null`.
  throw new ContractError('context_compaction_failed', 'bounded compaction ended without a classified failure');
}

async function selectTaskCheckpointVariant(engine, fact, context, after, active, plan) {
  try {
    const checkpointPath = taskCheckpointPath(engine);
    if (!checkpointPath) return { fact, context };
    const checkpointFact = engine.reliability.attachTaskCheckpoint(fact, checkpointPath);
    const probeActive = probeActiveFor(active);
    const checkpointContext = await validateCompactionCandidate(engine, checkpointFact, probeActive, plan, true);
    const checkpointTokens = measureCompactionInput(engine, plan.route, checkpointContext, active, plan.planned).estimated_input_tokens;
    if (checkpointTokens >= after || (checkpointTokens >= plan.beforeEstimatedTokens
      && compactionTrigger(active) !== COMPACTION_TRIGGERS.staleContinuationArtifact)) return { fact, context };
    // Invariant: a rejected checkpoint variant must not replace the durable task file.
    await writeTaskCheckpoint(engine, fact);
    adoptMeasurement(engine, active, probeActive, plan.planned);
    return { fact: checkpointFact, context: checkpointContext };
  } catch (error) {
    engine.telemetry?.record('context.task_checkpoint', 'failed', {
      reason_code: error.code ?? 'task_checkpoint_write_failed',
    }, { turnId: active.turnId, stepId: active.stepId });
    return { fact, context };
  }
}

const MEASUREMENT_FIELDS = ['contextMeasurementEnrichment', 'contextLimitTokens', 'contextLimitBytes',
  'contextBytes', 'contextTokens', 'rawContextBytes', 'rawContextTokens'];

function measurementSnapshot(engine, active) {
  return {
    fields: Object.fromEntries(MEASUREMENT_FIELDS.map((field) => [field, active[field]])),
    cold: new Set(active.coldEvidenceFingerprints ?? []),
    skipped: new Set(active.skippedCompactionTriggers ?? []),
    checkpoints: new Set(active.contextCheckpointFingerprints ?? []),
    fingerprints: new Set(active.compactionFingerprints ?? []),
    lastMeasurement: engine.lastContextMeasurement ?? null,
  };
}

function restoreMeasurement(engine, active, snapshot) {
  for (const [field, value] of Object.entries(snapshot.fields)) active[field] = value;
  active.coldEvidenceFingerprints = snapshot.cold;
  active.skippedCompactionTriggers = snapshot.skipped;
  active.contextCheckpointFingerprints = snapshot.checkpoints;
  active.compactionFingerprints = snapshot.fingerprints;
  engine.lastContextMeasurement = snapshot.lastMeasurement;
}

function probeActiveFor(active) {
  // Why: a shallow spread shares nested mutable containers — clone the ones the
  // validation path can touch so a discarded probe cannot leak into turn state.
  return { ...active,
    coldEvidenceFingerprints: new Set(active.coldEvidenceFingerprints ?? []),
    skippedCompactionTriggers: new Set(active.skippedCompactionTriggers ?? []),
    contextCheckpointFingerprints: new Set(active.contextCheckpointFingerprints ?? []),
    compactionFingerprints: new Set(active.compactionFingerprints ?? []),
    enrichment: { ...active.enrichment } };
}

function adoptMeasurement(engine, active, probeActive, planned) {
  for (const field of MEASUREMENT_FIELDS) active[field] = probeActive[field];
  engine.lastContextMeasurement = { tokens: active.contextTokens, windowTokens: planned.windowTokens ?? null,
    limitTokens: planned.effectiveInputTokens ?? null, bytes: active.contextBytes };
}

async function createCompactionCandidate(engine, records, active, plan) {
  const source = includeUnprojectedActiveRecords(records, engine.transcript, active.turnId);
  const compacted = engine.reliability.compactTranscript(source, plan.budget, {
    activeTurnId: active.turnId, activeStepId: active.stepId,
    protectedActiveSteps: PROTECTED_ACTIVE_STEPS, requireProgress: true, unit: 'tokens',
  });
  const repeated = active.lastCompactionSourceFingerprint === compacted.fact.sourceFingerprint
    ? active.compactionNoProgressAttempts + 1 : 0;
  if (repeated >= 2) {
    throw new ContractError('context_compaction_stalled', 'context compaction made no observable source progress');
  }
  return engine.reliability.refineContinuation(
    compacted.fact, engine.router, plan.route, plan.runtime, active.controller.signal, {
      cacheAlignedRequest: plan.cacheAlignedRequest,
      cacheUsage: engine.reliability.cacheUsage(plan.route),
      allowCacheAligned: active.contextRetryScale >= 1,
    },
  );
}

function validateCompactionCandidate(engine, fact, active, plan, probe = false) {
  // Invariant: a candidate is validated against the same reserve the dispatch will
  // send, so a compaction is never planned against an inflated input ceiling.
  return buildReportedContext(
    engine, [...engine.transcript, fact], '', active.enrichment, active,
    plan.validationBudget, plan.hardLimit, plan.planned, { probe, outputReserveTokens: plan.planned.outputReserveTokens },
  ).then((context) => {
    assertCompleteEnvelope(engine, plan.route, context, plan.planned, active);
    return context;
  });
}

function assertCompleteEnvelope(engine, route, context, budget, active) {
  // Invariant: admission measures the request the wire will carry, including the
  // planned output reserve; otherwise the reserve silently vanishes at preflight.
  const reserve = budget?.outputReserveTokens; // Invariant: the wire carries this reserve.
  const request = providerRequest(engine, route, context, { outputReserveTokens: reserve,
    conversationIntent: active.conversationIntent, approvedProposal: active.approvedProposal });
  const envelope = engine.reliability.providerEnvelope(request, context, { outputReserveTokens: reserve });
  engine.reliability.assertProviderEnvelopeFits(envelope, budget);
}

async function commitCompactionCandidate(engine, fact, active, operations) {
  await operations.persist('compaction', fact);
  active.compactionNoProgressAttempts = active.lastCompactionSourceFingerprint === fact.sourceFingerprint
    ? active.compactionNoProgressAttempts + 1 : 0;
  active.compactionAttempts += 1;
  active.lastCompactionSourceFingerprint = fact.sourceFingerprint;
  active.compactionFingerprints.add(fact.sourceFingerprint);
  if (fact.continuation?.taskStatePath) engine.telemetry?.record('context.task_checkpoint', 'succeeded', {
    path_attached: true,
  }, { turnId: active.turnId, stepId: active.stepId });
}

function includeUnprojectedActiveRecords(records, transcript, turnId) {
  const source = [...records];
  const identities = new Set(source.map(recordIdentity));
  for (const record of transcript) {
    const identity = recordIdentity(record);
    if ((record.turnId ?? record.turn_id) !== turnId || identities.has(identity)) continue;
    source.push(record);
    identities.add(identity);
  }
  return source;
}

function recordIdentity(record) {
  try {
    return createHash('sha256').update(JSON.stringify({
      type: record.type, role: record.role, turnId: record.turnId ?? record.turn_id,
      stepId: record.stepId ?? record.step_id, providerCallId: record.providerCallId,
      requestId: record.requestId, toolName: record.toolName,
      toolLifecycleStatus: toolLifecycleStatus(record), reviewOutcome: toolReviewOutcome(record),
      content: record.content, args: record.args,
    })).digest('hex');
  } catch {
    // Why: fall back to a cycle-safe serialization — two distinct records must not
    // collapse into one identity, or active-turn records would be dropped as duplicates.
    try {
      return createHash('sha256').update(stableStringify(record)).digest('hex');
    } catch { /* unserializable even with cycle handling */ }
    return `${record.type}:${record.turnId ?? record.turn_id}:${record.stepId ?? record.step_id}:${record.providerCallId ?? ''}:${record.toolName ?? ''}`;
  }
}

function stableStringify(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (seen.has(value)) return '"[circular]"';
  seen.add(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item, seen)).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key], seen)}`).join(',')}}`;
}

const MEASUREMENT_FIELDS = ['contextMeasurementEnrichment', 'contextLimitTokens', 'contextLimitBytes',
  'contextBytes', 'contextTokens', 'rawContextBytes', 'rawContextTokens'];

function measurementSnapshot(engine, active) {
  return {
    fields: Object.fromEntries(MEASUREMENT_FIELDS.map((field) => [field, active[field]])),
    cold: new Set(active.coldEvidenceFingerprints ?? []),
    skipped: new Set(active.skippedCompactionTriggers ?? []),
    checkpoints: new Set(active.contextCheckpointFingerprints ?? []),
    fingerprints: new Set(active.compactionFingerprints ?? []),
    lastMeasurement: engine.lastContextMeasurement ?? null,
  };
}

function restoreMeasurement(engine, active, snapshot) {
  for (const [field, value] of Object.entries(snapshot.fields)) active[field] = value;
  active.coldEvidenceFingerprints = snapshot.cold;
  active.skippedCompactionTriggers = snapshot.skipped;
  active.contextCheckpointFingerprints = snapshot.checkpoints;
  active.compactionFingerprints = snapshot.fingerprints;
  engine.lastContextMeasurement = snapshot.lastMeasurement;
}

function probeActiveFor(active) {
  // Why: a shallow spread shares nested mutable containers — clone the ones the
  // validation path can touch so a discarded probe cannot leak into turn state.
  return { ...active,
    coldEvidenceFingerprints: new Set(active.coldEvidenceFingerprints ?? []),
    skippedCompactionTriggers: new Set(active.skippedCompactionTriggers ?? []),
    contextCheckpointFingerprints: new Set(active.contextCheckpointFingerprints ?? []),
    compactionFingerprints: new Set(active.compactionFingerprints ?? []),
    enrichment: { ...active.enrichment } };
}

function adoptMeasurement(engine, active, probeActive, planned) {
  for (const field of MEASUREMENT_FIELDS) active[field] = probeActive[field];
  engine.lastContextMeasurement = { tokens: active.contextTokens, windowTokens: planned.windowTokens ?? null,
    limitTokens: planned.effectiveInputTokens ?? null, bytes: active.contextBytes };
}

async function createCompactionCandidate(engine, records, active, plan) {
  const source = includeUnprojectedActiveRecords(records, engine.transcript, active.turnId);
  const compacted = engine.reliability.compactTranscript(source, plan.budget, {
    activeTurnId: active.turnId, activeStepId: active.stepId,
    protectedActiveSteps: PROTECTED_ACTIVE_STEPS, requireProgress: true, unit: 'tokens',
  });
  const repeated = active.lastCompactionSourceFingerprint === compacted.fact.sourceFingerprint
    ? active.compactionNoProgressAttempts + 1 : 0;
  if (repeated >= 2) {
    throw new ContractError('context_compaction_stalled', 'context compaction made no observable source progress');
  }
  return engine.reliability.refineContinuation(
    compacted.fact, engine.router, plan.route, plan.runtime, active.controller.signal, {
      cacheAlignedRequest: plan.cacheAlignedRequest,
      cacheUsage: engine.reliability.cacheUsage(plan.route),
      allowCacheAligned: active.contextRetryScale >= 1,
    },
  );
}

function validateCompactionCandidate(engine, fact, active, plan, probe = false) {
  // Invariant: a candidate is validated against the same reserve the dispatch will
  // send, so a compaction is never planned against an inflated input ceiling.
  return buildReportedContext(
    engine, [...engine.transcript, fact], '', active.enrichment, active,
    plan.validationBudget, plan.hardLimit, plan.planned, { probe, outputReserveTokens: plan.planned.outputReserveTokens },
  ).then((context) => {
    assertCompleteEnvelope(engine, plan.route, context, plan.planned, active);
    return context;
  });
}

function assertCompleteEnvelope(engine, route, context, budget, active) {
  // Invariant: admission measures the request the wire will carry, including the
  // planned output reserve; otherwise the reserve silently vanishes at preflight.
  const reserve = budget?.outputReserveTokens; // Invariant: the wire carries this reserve.
  const request = providerRequest(engine, route, context, { outputReserveTokens: reserve,
    conversationIntent: active.conversationIntent, approvedProposal: active.approvedProposal });
  const envelope = engine.reliability.providerEnvelope(request, context, { outputReserveTokens: reserve });
  engine.reliability.assertProviderEnvelopeFits(envelope, budget);
}

async function commitCompactionCandidate(engine, fact, active, operations) {
  await operations.persist('compaction', fact);
  active.compactionNoProgressAttempts = active.lastCompactionSourceFingerprint === fact.sourceFingerprint
    ? active.compactionNoProgressAttempts + 1 : 0;
  active.compactionAttempts += 1;
  active.lastCompactionSourceFingerprint = fact.sourceFingerprint;
  active.compactionFingerprints.add(fact.sourceFingerprint);
  if (fact.continuation?.taskStatePath) engine.telemetry?.record('context.task_checkpoint', 'succeeded', {
    path_attached: true,
  }, { turnId: active.turnId, stepId: active.stepId });
}

function includeUnprojectedActiveRecords(records, transcript, turnId) {
  const source = [...records];
  const identities = new Set(source.map(recordIdentity));
  for (const record of transcript) {
    const identity = recordIdentity(record);
    if ((record.turnId ?? record.turn_id) !== turnId || identities.has(identity)) continue;
    source.push(record);
    identities.add(identity);
  }
  return source;
}

function recordIdentity(record) {
  try {
    return createHash('sha256').update(JSON.stringify({
      type: record.type, role: record.role, turnId: record.turnId ?? record.turn_id,
      stepId: record.stepId ?? record.step_id, providerCallId: record.providerCallId,
      requestId: record.requestId, toolName: record.toolName,
      toolLifecycleStatus: toolLifecycleStatus(record), reviewOutcome: toolReviewOutcome(record),
      content: record.content, args: record.args,
    })).digest('hex');
  } catch {
    // Why: fall back to a cycle-safe serialization — two distinct records must not
    // collapse into one identity, or active-turn records would be dropped as duplicates.
    try {
      return createHash('sha256').update(stableStringify(record)).digest('hex');
    } catch { /* unserializable even with cycle handling */ }
    return `${record.type}:${record.turnId ?? record.turn_id}:${record.stepId ?? record.step_id}:${record.providerCallId ?? ''}:${record.toolName ?? ''}`;
  }
}

function stableStringify(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (seen.has(value)) return '"[circular]"';
  seen.add(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item, seen)).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key], seen)}`).join(',')}}`;
}

function compactionStartedDetail(active, planned, beforeEstimatedTokens, targetTokens) {
  return {
    trigger: compactionTrigger(active), before_estimated_tokens: beforeEstimatedTokens,
    target_tokens: targetTokens, admissible_ceiling_tokens: planned.scaledTokens,
    ...compactionBudgetDetail(planned, active.contextRetryScale),
  };
}

export function desiredCompactionTarget(planned, beforeEstimatedTokens) {
  if (!Number.isSafeInteger(beforeEstimatedTokens) || beforeEstimatedTokens <= 1) return null;
  const proportional = Math.max(1, Math.floor(beforeEstimatedTokens * COMPACTION_TARGET_RATIO));
  const configured = planned.compressionThresholdTokens ?? proportional;
  return Math.max(1, Math.min(beforeEstimatedTokens - 1, proportional, configured));
}

function compactionCompletedDetail(active, fact, beforeEstimatedTokens) {
  return {
    trigger: compactionTrigger(active), before_estimated_tokens: beforeEstimatedTokens,
    after_estimated_tokens: active.contextTokens, omitted_records: fact.omitted,
    retained_records: fact.retainedRecords?.length ?? 0,
    protected_turns: fact.projection?.protectedTurnCount ?? 0,
    payload_compacted_records: fact.projection?.payloadCompactedRecords ?? 0,
    bounded_receipt_records: fact.projection?.boundedReceiptRecords ?? 0,
    hierarchy_chunks: fact.projection?.hierarchyChunks ?? 1,
    summary_budget_tokens: fact.projection?.summaryBudgetTokens ?? null,
    settled_receipts: fact.continuation?.settledReceipts?.length ?? 0,
    task_checkpoint: Boolean(fact.continuation?.taskStatePath),
  };
}

function compactionProjectionDetail(active, fact) {
  return {
    trigger: compactionTrigger(active), policy: fact.projection?.policy ?? 'legacy',
    protected_completed_turns: fact.projection?.protectedCompletedTurns ?? 0,
    protected_turn_count: fact.projection?.protectedTurnCount ?? 0,
    protected_record_count: fact.projection?.protectedRecordCount ?? 0,
    payload_compacted_records: fact.projection?.payloadCompactedRecords ?? 0,
    oversized_protected_records: fact.projection?.oversizedProtectedRecords ?? 0,
    superseded_records: fact.projection?.supersededRecords ?? 0,
    duplicate_result_records: fact.projection?.duplicateResultRecords ?? 0,
    duplicate_result_bytes_saved: fact.projection?.duplicateResultBytesSaved ?? 0,
    original_bytes: fact.projection?.originalBytes ?? null,
    projected_bytes: fact.projection?.projectedBytes ?? null,
    summary_budget_bytes: fact.projection?.summaryBudgetBytes ?? null,
    hierarchy_chunks: fact.projection?.hierarchyChunks ?? 1,
    task_checkpoint: Boolean(fact.continuation?.taskStatePath),
    source_fingerprint: fact.sourceFingerprint,
  };
}

function compactionTrigger(active) {
  if (active.contextRetryScale < 1) return COMPACTION_TRIGGERS.providerContextLimit;
  return active.contextCompressionTrigger ?? 'automatic_threshold';
}

function recordCompactionTelemetry(engine, active, status, detail, reasonCode = null) {
  engine.telemetry?.record('context.compaction', status, detail, {
    turnId: active.turnId, stepId: active.stepId, ...(reasonCode ? { reasonCode } : {}),
  });
}

function recordCompressionEfficacy(engine, active, before, after, reducers, trigger, measurementBasis = 'serialized_record_projection') {
  const measurement = engine.reliability.measureContextCompression(before, after, { reducers });
  engine.telemetry?.record('context.compression_efficacy', 'measured', {
    trigger, measurement_basis: measurementBasis,
    before_bytes: measurement.before_bytes,
    after_bytes: measurement.after_bytes,
    bytes_saved: measurement.bytes_saved,
    byte_reduction_ratio: measurement.byte_reduction_ratio,
    before_tokens: measurement.before_tokens,
    after_tokens: measurement.after_tokens,
    tokens_saved: measurement.tokens_saved,
    token_reduction_ratio: measurement.token_reduction_ratio,
    net_tokens_saved: measurement.net_tokens_saved,
    tokenizer_identity: measurement.tokenizer.identity,
    tokenizer_requested_identity: measurement.tokenizer.requested_identity,
    tokenizer_exact: measurement.tokenizer.exact,
    tokenizer_degraded: measurement.tokenizer.degraded,
    reducers: measurement.reducers,
    source_fingerprint: measurement.source_fingerprint,
    projection_fingerprint: measurement.projection_fingerprint,
  }, { turnId: active.turnId, stepId: active.stepId });
}

