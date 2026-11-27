// SPDX-License-Identifier: Apache-2.0
import { resolveConfigurationScalar as scalar } from './configuration-rules.js';
import { isRecord } from './values.js';
import { ContractError } from './ids.js';

const DREAM_LIMITS = Object.freeze({
  idleMs: 'idle_ms', interStageMs: 'inter_stage_ms', inferenceIdleMs: 'inference_idle_ms',
  hygieneIdleMs: 'hygiene_idle_ms', retentionDays: 'retention_days',
});

export function validateDream(value, executionManifest) {
  // Why: reject a non-object block instead of coercing it to {} — for inputs that are
  // clearly meant to disable the feature (dream: false, "off", []), the coercion made
  // enabled evaluate true and kept retention/hygiene running against the operator's
  // intent. An omitted block keeps the default configuration.
  if (value !== undefined && !isRecord(value)) {
    throw new ContractError('dream_state_invalid', 'dream configuration must be an object');
  }
  const input = value ?? {};
  // Why: the two disable policies stay distinct — the operator's explicit opt-out is
  // boolean-typed (a mis-typed disable must fail loudly rather than be read as consent
  // to data-deletion work), while authenticated hosted execution always disables it.
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new ContractError('dream_state_invalid', 'dream enabled must be a boolean');
  }
  const operatorEnabled = input.enabled !== false;
  if (!operatorEnabled || executionManifest) {
    // Why: short-circuit to rule defaults — a stale or disabled block (or a host-
    // supplied block whose enabled is forced false) must not abort resolution of an
    // otherwise valid manifest with an unrelated invalid_limit.
    const defaults = Object.fromEntries(Object.keys(DREAM_LIMITS).map((output) => [
      output, scalar(`dream.${DREAM_LIMITS[output]}`, undefined),
    ]));
    return { enabled: false, ...defaults };
  }
  const limits = Object.fromEntries(Object.entries(DREAM_LIMITS).map(([output, key]) => [
    output, scalar(`dream.${key}`, input[key]),
  ]));
  return { enabled: true, ...limits };
}
