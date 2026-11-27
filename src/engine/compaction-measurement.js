// SPDX-License-Identifier: Apache-2.0
import { providerRequest } from './runtime-helpers.js';
import { ContractError } from '../ids.js';

// Why: shared wire-facing vocabulary — callers must not re-declare the basis label.
export const COMPACTION_MEASUREMENT = Object.freeze({ basis: 'complete_provider_input', bindingCeiling: 'token_budget' });

export function measureCompactionInput(engine, route, context, active, budget) {
  const request = providerRequest(engine, route, context, {
    outputReserveTokens: budget.outputReserveTokens,
    conversationIntent: active.conversationIntent, approvedProposal: active.approvedProposal,
  });
  // Why: fail with a contract error, not a TypeError — an engine without a reliability
  // surface must not mask the real compaction-floor reason with an opaque crash.
  if (typeof engine.reliability?.providerEnvelope !== 'function') {
    throw new ContractError('context_measurement_unavailable', 'provider envelope measurement is unavailable for this engine');
  }
  return engine.reliability.providerEnvelope(request, context, { outputReserveTokens: budget.outputReserveTokens });
}

export function compactionBudgetDetail(budget, retryScale = 1) {
  return {
    measurement: 'estimated', measurement_basis: COMPACTION_MEASUREMENT.basis,
    context_window_tokens: budget.windowTokens, effective_input_tokens: budget.effectiveInputTokens,
    output_reserve_tokens: budget.outputReserveTokens, source: budget.source,
    hard_limit_bytes: budget.hardLimitBytes, threshold_bytes: budget.thresholdBytes,
    admissible_ceiling_tokens: budget.scaledTokens, context_estimate_scale: budget.estimateScale ?? 1,
    retry_scale: retryScale ?? 1,
    binding_ceiling: COMPACTION_MEASUREMENT.bindingCeiling,
  };
}
