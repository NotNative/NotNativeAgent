// SPDX-License-Identifier: Apache-2.0
import { buildContext } from '../context.js';
import { ContractError } from '../ids.js';
import { measureCompactionInput } from './compaction-measurement.js';

// Why: shared with fitCompactedContext's retry loop — the diagnostic must report the
// bound that actually produced it, not a literal that can drift from the loop.
export const MAX_COMPACTION_ATTEMPTS = 3;
// The static envelope is measured with no transcript and no byte cap so it reflects
// only the irreducible per-request overhead (system prompt, tool schemas, attachments).
const NO_BYTE_CAP = Number.MAX_SAFE_INTEGER;

export function compactionFloorDiagnostic(engine, active, plan, bestCandidateTokens, bestProjection, lastError) {
  const staticEnvelope = measureCompactionInput(engine, plan.route,
    buildContext(engine.config, [], '', active.contextMeasurementEnrichment ?? active.enrichment,
      NO_BYTE_CAP), active, plan.planned);
  return {
    before_estimated_tokens: plan.beforeEstimatedTokens,
    best_candidate_estimated_tokens: Number.isFinite(bestCandidateTokens) ? bestCandidateTokens : null,
    static_envelope_estimated_tokens: staticEnvelope.estimated_input_tokens,
    static_envelope_exceeds_ceiling: staticEnvelope.estimated_input_tokens > plan.validationBudget
      || staticEnvelope.reserved_total_tokens > plan.planned.windowTokens,
    floor_status: 'bounded_attempt_diagnostic',
    compaction_attempts: MAX_COMPACTION_ATTEMPTS,
    last_failure_code: lastError?.code ?? null,
    admissible_ceiling_tokens: plan.validationBudget,
    protected_record_count: bestProjection?.protectedRecordCount ?? null,
    oversized_protected_records: bestProjection?.oversizedProtectedRecords ?? null,
    largest_sections: staticEnvelope.sections?.slice().sort((a, b) => b.estimated_tokens - a.estimated_tokens)
      .slice(0, 4).map(({ id, estimated_tokens }) => ({ id, estimated_tokens })) ?? [],
  };
}

export function compactionFloorError(diagnostic, lastError, providerRejected) {
  // Compatibility: a provider rejection remains a provider-context-limit failure;
  // bounded candidates cannot establish a structural floor unless the static envelope exceeds capacity.
  let reason;
  if (providerRejected) reason = 'provider_context_limit';
  else if (diagnostic.static_envelope_exceeds_ceiling) reason = 'context_compaction_irreducible';
  // Why: guarded like compactionFloorDiagnostic — lastError is optional for callers
  // and a null deref would mask the real floor failure with a TypeError.
  else reason = lastError?.code ?? 'context_compaction_floor_reached';
  const error = new ContractError(reason, providerRejected
    ? 'provider rejected the input and bounded compaction cannot produce a smaller request'
    : `bounded compaction could not fit complete provider input within ${diagnostic.admissible_ceiling_tokens} tokens; reduce attachments, tool schemas, or protected conversation input`);
  error.detail = diagnostic;
  return error;
}
