// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';

const literal = (value) => ({ kind: 'literal', value });
const inherited = (source) => ({ kind: 'inherited', source });
const computed = (resolver) => ({ kind: 'computed', resolver });
// Why: named, so a rule table entry referencing an unknown resolver fails at load
// instead of at whatever call site happens to resolve it.
const COMPUTED_RESOLVERS = new Set(['compression_plus_three_sevenths_span', 'compression_plus_six_sevenths_span']);
const UNSET_POLICIES = new Set(['unset', 'disabled', 'value', 'reject']);
const RULE_OPTIONS = new Set(['null', 'zero', 'canonicalZero', 'effectiveZero', 'classification', 'compatibility', 'aliases', 'dependencies']);

const RULE_ENTRIES = [
  // Compatibility: the dependency names a manifest path, not a rule key — the primary
  // deadline alias lives at routes.primary.deadline_ms in stored documents and has no
  // rule of its own; it is deliberately not resolvable through this table.
  integer('provider_timeout_ms', 1_800_000, 100, 86_400_000, { zero: 'disabled', dependencies: ['routes.primary.deadline_ms'] }),
  integer('first_token_timeout_ms', 600_000, 100, 86_400_000, { zero: 'disabled', compatibility: 'legacy_stream_timeouts' }),
  integer('idle_timeout_ms', 300_000, 100, 86_400_000, { zero: 'disabled', compatibility: 'legacy_stream_timeouts' }),
  integer('provider_connect_timeout_ms', 10_000, 100, 600_000),
  integer('semantic_review_timeout_ms', inherited('provider_timeout_ms'), 100, 86_400_000, { compatibility: 'legacy_semantic_timeout' }),
  integer('approval_timeout_ms', 120_000, 1_000, 3_600_000),
  integer('provider_concurrency', 1, 1, 16),
  integer('provider_queue_limit', 256, 1, 4096),
  integer('tool_concurrency', 1, 1, 16),
  integer('persistence_flush_timeout_ms', 10_000, 100, 120_000),
  integer('shutdown_timeout_ms', 15_000, 100, 120_000),
  integer('context_limit_bytes', 2_097_152, 65_536, 16_777_216),
  number('context_compression_threshold', 0.40, 0.20, 0.90),
  number('context_compaction_threshold', 0.75, 0.30, 0.99),
  number('context_compression_level_2_threshold', computed('compression_plus_three_sevenths_span'), 0.20, 0.99),
  number('context_compression_level_3_threshold', computed('compression_plus_six_sevenths_span'), 0.20, 0.99),
  integer('recovery.max_model_steps', 1024, 16, 100_000),
  integer('recovery.local_retry_limit', 3, 2, 5),
  integer('recovery.turn_wall_clock_ms', null, 1_000, 86_400_000, { null: 'unset', zero: 'unset' }),
  integer('reviewer_ledger.retention_entries', 10_000, 1, 100_000),
  integer('providers[*].context_limit_bytes', null, 65_536, 16_777_216, { aliases: ['provider.context_limit_bytes'] }),
  integer('providers[*].output_limit_tokens', null, 1, 1_048_576, { aliases: ['provider.output_limit_tokens'] }),
  // Why a per-provider ceiling: the operator's hard bound on a route's
  // concurrency; the shared scheduler caps every other capacity source with it.
  integer('providers[*].concurrency_limit', null, 1, 16, { aliases: ['provider.concurrency_limit'], null: 'unset', zero: 'reject' }),
  // Compatibility: these aliases name another live rule's canonical path on purpose —
  // a stored selection record stores the same setting under the selection path, and
  // the equivalence (not a legacy spelling) is what makes one stored value serve both.
  integer('model_selections[*].context_limit_bytes', null, 65_536, 16_777_216, { aliases: ['providers[*].context_limit_bytes'] }),
  integer('model_selections[*].output_limit_tokens', null, 1, 1_048_576, { aliases: ['providers[*].output_limit_tokens'] }),
  integer('routes.{role}.context_limit_bytes', null, 65_536, 16_777_216, { dependencies: ['providers[*].context_limit_bytes'] }),
  number('routes.{role}.temperature', null, 0, 2, { null: 'unset', zero: 'value', effectiveZero: 'unset' }),
  integer('routes.{role}.max_output_tokens', null, 1, 1_048_576, { null: 'unset', zero: 'unset' }),
  integer('routes.{role}.budget', null, 1, 64, { null: 'unset', zero: 'unset' }),
  integer('routes.{role}.deadline_ms', null, 100, 86_400_000, { zero: 'value', canonicalZero: true, effectiveZero: 'disabled', dependencies: ['provider_timeout_ms'] }),
  integer('attachments.max_bytes', 10_485_760, 1_024, 104_857_600),
  integer('memory.timeout_ms', 750, 50, 30_000),
  integer('memory.max_items', 8, 1, 64),
  integer('memory.max_bytes', 16_384, 1_024, 262_144),
  integer('mcp_servers[*].timeout_ms', 20_000, 100, 120_000),
  integer('mcp_servers[*].connect_timeout_ms', inherited('mcp_servers[*].timeout_ms'), 100, 120_000),
  integer('mcp_servers[*].list_timeout_ms', inherited('mcp_servers[*].timeout_ms'), 100, 120_000),
  integer('mcp_servers[*].call_timeout_ms', inherited('mcp_servers[*].timeout_ms'), 100, 120_000),
  integer('mcp_servers[*].shutdown_timeout_ms', 2_000, 100, 30_000),
  integer('dream.idle_ms', 45_000, 5_000, 3_600_000),
  integer('dream.inter_stage_ms', 5_000, 1_000, 300_000),
  integer('dream.inference_idle_ms', 120_000, 10_000, 3_600_000),
  integer('dream.hygiene_idle_ms', 300_000, 30_000, 7_200_000),
  integer('dream.retention_days', 30, 1, 365),
  integer('mission.bounds.max_turns', 1, 1, 1_000_000, { classification: 'authority_grant' }),
  integer('mission.bounds.max_tool_calls', 256, 0, 1_000_000, { classification: 'authority_grant' }),
  integer('mission.bounds.max_duration_ms', 3_600_000, 1_000, 604_800_000, { classification: 'authority_grant' }),
].map((rule) => [rule.path, rule]);
export const CONFIGURATION_RULES = Object.freeze(Object.fromEntries(RULE_ENTRIES));

// Why: cross-references are validated after the table exists, so a typo in an
// inherited source or a computed resolver fails at load, not at an arbitrary call site.
for (const descriptor of Object.values(CONFIGURATION_RULES)) {
  if (descriptor.default.kind === 'inherited' && !Object.hasOwn(CONFIGURATION_RULES, descriptor.default.source)) {
    throw new ContractError('configuration_rule_invalid', `configuration rule ${descriptor.path} inherits from unknown rule ${descriptor.default.source}`);
  }
  if (descriptor.default.kind === 'computed' && !COMPUTED_RESOLVERS.has(descriptor.default.resolver)) {
    throw new ContractError('configuration_rule_invalid', `configuration rule ${descriptor.path} declares unknown computed resolver ${descriptor.default.resolver}`);
  }
}

function integer(path, fallback, minimum, maximum, options) {
  return rule(path, 'integer', fallback, minimum, maximum, options);
}
function number(path, fallback, minimum, maximum, options) {
  return rule(path, 'number', fallback, minimum, maximum, options);
}
function rule(path, type, fallback, minimum, maximum, options = {}) {
  for (const key of Object.keys(options)) {
    if (!RULE_OPTIONS.has(key)) throw new ContractError('configuration_rule_invalid', `configuration rule ${path} declares unknown option ${key}`);
  }
  if (options.null !== undefined && !UNSET_POLICIES.has(options.null)) {
    throw new ContractError('configuration_rule_invalid', `configuration rule ${path} declares an invalid null policy`);
  }
  if (options.zero !== undefined && !UNSET_POLICIES.has(options.zero)) {
    throw new ContractError('configuration_rule_invalid', `configuration rule ${path} declares an invalid zero policy`);
  }
  if (options.classification !== undefined && typeof options.classification !== 'string') {
    throw new ContractError('configuration_rule_invalid', `configuration rule ${path} declares an invalid classification`);
  }
  if (options.compatibility !== undefined && typeof options.compatibility !== 'string') {
    throw new ContractError('configuration_rule_invalid', `configuration rule ${path} declares an invalid compatibility note`);
  }
  for (const list of ['aliases', 'dependencies']) {
    if (options[list] !== undefined && (!Array.isArray(options[list]) || options[list].some((item) => typeof item !== 'string'))) {
      throw new ContractError('configuration_rule_invalid', `configuration rule ${path} declares invalid ${list}`);
    }
  }
  validateRuleBounds(path, type, fallback, minimum, maximum);
  return Object.freeze({ path, type, minimum, maximum, validator: type === 'integer' ? 'boundedInteger' : 'boundedNumber',
    default: Object.freeze(fallback !== null && typeof fallback === 'object' ? fallback : literal(fallback)),
    unset: Object.freeze({ absent: 'default', null: options.null ?? 'reject', zero: options.zero ?? (minimum <= 0 ? 'value' : 'reject') }),
    classification: options.classification ?? 'operator_setting',
    aliases: Object.freeze(options.aliases ?? []), dependencies: Object.freeze(options.dependencies ?? []),
    ...(options.compatibility ? { compatibility: options.compatibility } : {}),
    ...(options.effectiveZero ? { effectiveZero: options.effectiveZero } : {}),
    ...(options.canonicalZero ? { canonicalZero: true } : {}),
  });
}

function validateRuleBounds(path, type, fallback, minimum, maximum) {
  const validBound = type === 'integer' ? Number.isSafeInteger : Number.isFinite;
  if (!validBound(minimum) || !validBound(maximum) || minimum > maximum) {
    throw new ContractError('configuration_rule_invalid', `configuration rule ${path} has invalid bounds`);
  }
  // Invariant: null means no native default; inherited and computed values
  // resolve at their call sites. Numeric literals must fit their own ranges;
  // inherited and computed default objects are cross-validated after the table loads.
  if (fallback === null || typeof fallback === 'object') return;
  if (!validBound(fallback) || fallback < minimum || fallback > maximum) {
    throw new ContractError('configuration_rule_invalid', `configuration rule ${path} has an invalid default`);
  }
}

export function resolveConfigurationScalar(key, value, ...fallbackOverride) {
  if (!Object.hasOwn(CONFIGURATION_RULES, key)) throw new ContractError('configuration_rule_unknown', 'configuration scalar rule is unavailable');
  const descriptor = CONFIGURATION_RULES[key];
  if (descriptor.unset.null === 'unset' && value === null) return null;
  if (value === 0 && ['unset', 'disabled'].includes(descriptor.unset.zero)) return null;
  // Why the ternary is not a no-op: on this branch value is 0, and the arms differ only
  // for negative zero — canonicalZero rules normalise -0 to 0, others keep it signed.
  if (value === 0 && descriptor.unset.zero === 'value') return descriptor.canonicalZero ? 0 : value;
  // Why: the override is what was actually supplied. An explicit undefined third
  // argument is the same as no override, so the native-default requirement still
  // fires instead of letting undefined masquerade as a resolved value; an explicit
  // null override stays meaningful (config-bounds resolves nullable defaults with it).
  const override = fallbackOverride.length ? fallbackOverride[0] : undefined;
  const hasOverride = override !== undefined;
  const fallback = hasOverride ? override : descriptor.default.value;
  if (value === undefined && hasOverride) {
    // Why: a null override resolves a nullable rule to null, matching its native
    // no-default shape; a rule with a real default may not inherit null past its bounds.
    if (fallback === null) {
      if (descriptor.default.value === null) return null;
      throw new ContractError('invalid_limit', `inherited limit must satisfy ${key} bounds ${descriptor.minimum} to ${descriptor.maximum}`);
    }
    // Why: an inherited fallback arrives from another rule whose bounds may be wider
    // than this one; it must satisfy the target rule's own bounds, not bypass them.
    if (typeof fallback !== 'number' || !Number.isFinite(fallback)
      || (descriptor.type === 'integer' && !Number.isInteger(fallback))
      || fallback < descriptor.minimum || fallback > descriptor.maximum) {
      throw new ContractError('invalid_limit', `inherited limit must satisfy ${key} bounds ${descriptor.minimum} to ${descriptor.maximum}`);
    }
    return fallback;
  }
  if (value === undefined && !hasOverride && descriptor.default.kind !== 'literal') {
    throw new ContractError('configuration_rule_default_required', 'configuration scalar requires its native computed or inherited default');
  }
  return (descriptor.type === 'integer' ? boundedInteger : boundedNumber)(value, fallback, descriptor.minimum, descriptor.maximum);
}

export function boundedInteger(value, fallback, minimum, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new ContractError('invalid_limit', `limit must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

export function boundedNumber(value, fallback, minimum, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new ContractError('invalid_limit', `value must be a number from ${minimum} to ${maximum}`);
  }
  return value;
}
