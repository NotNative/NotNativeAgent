// SPDX-License-Identifier: Apache-2.0
import { cacheHitRate } from '../reliability/token-accounting.js';

const NUMERIC_ACCOUNTING_FIELDS = Object.freeze([
  'attempts', 'measured_attempts', 'estimated_attempts', 'mixed_attempts',
  'measured_total_tokens', 'estimated_unreported_tokens',
  'accounted_input_tokens', 'accounted_output_tokens', 'accounted_total_tokens',
]);
const CACHE_ACCOUNTING_FIELDS = Object.freeze(['cache_read_tokens', 'cache_write_tokens', 'cache_observed_attempts']);

export function accumulateTokenAccounting(current, update) {
  if (!update || update.schema !== 'nna.token-accounting.v1') return current;
  const result = { schema: 'nna.token-accounting.v1' };
  for (const key of NUMERIC_ACCOUNTING_FIELDS) result[key] = addCounts(current?.[key], update[key]);
  result.measurement = result.estimated_unreported_tokens > 0
    ? (result.measured_total_tokens > 0 ? 'mixed' : 'estimated')
    : result.measured_total_tokens > 0 ? 'provider' : 'unavailable';
  const cache = accumulateCache(current, update);
  if (cache) {
    Object.assign(result, cache);
    // Why recompute instead of summing rates: a per-attempt rate cannot be added.
    // The session rate is the ratio of total cache reads to total processed input.
    result.cache_hit_rate = cacheHitRate(result);
  }
  result.by_role = mergeRoles(current?.by_role, update.by_role);
  return Object.freeze(result);
}

// Why absent rather than zero: a host that reports no cache fields has no measured
// reuse. Carrying zeros forward would surface as a confirmed total miss.
function accumulateCache(current, update) {
  const observed = addCounts(current?.cache_observed_attempts, update.cache_observed_attempts);
  if (observed < 1) return null;
  const cache = {};
  for (const key of CACHE_ACCOUNTING_FIELDS) cache[key] = addCounts(current?.[key], update[key]);
  return cache;
}

function mergeRoles(left = {}, right = {}) {
  left = roleRecord(left);
  right = roleRecord(right);
  const roles = {};
  for (const role of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const measured = addCounts(left[role]?.measured_total_tokens, right[role]?.measured_total_tokens);
    const estimated = addCounts(left[role]?.estimated_unreported_tokens, right[role]?.estimated_unreported_tokens);
    Object.defineProperty(roles, role, { enumerable: true, value: Object.freeze({
      attempts: addCounts(left[role]?.attempts, right[role]?.attempts),
      measured_total_tokens: measured, estimated_unreported_tokens: estimated,
      accounted_total_tokens: addCounts(measured, estimated),
    }) });
  }
  return Object.freeze(roles);
}

function roleRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function addCounts(left, right) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return Math.min(Number.MAX_SAFE_INTEGER, count(left) + count(right));
}

export function statusTokenText(usage, accounting) {
  const measured = accounting?.measured_total_tokens;
  const total = Number.isFinite(measured) && measured > 0 ? measured : usage?.total_tokens ?? usage?.totalTokens;
  const estimated = accounting?.estimated_unreported_tokens;
  if (Number.isFinite(total) && Number.isFinite(estimated) && estimated > 0) return `${total}+~${estimated} tokens`;
  if (!Number.isFinite(total) && Number.isFinite(estimated) && estimated > 0) return `~${estimated} tokens`;
  return Number.isFinite(total) ? `${total} tokens` : 'tokens --';
}

export function receiptTokenText(record) {
  const usage = record?.usage;
  const measured = record?.token_accounting?.measured_total_tokens;
  const total = Number.isFinite(measured) && measured > 0 ? measured : usage?.total_tokens ?? usage?.totalTokens;
  const estimated = record?.token_accounting?.estimated_unreported_tokens;
  if (Number.isFinite(total) && Number.isFinite(estimated) && estimated > 0) return `${total}+~${estimated} tokens`;
  if (!Number.isFinite(total) && Number.isFinite(estimated) && estimated > 0) return `~${estimated} tokens`;
  if (Number.isFinite(total)) return `${total} tokens`;
  const prompt = usage?.prompt_tokens;
  const completion = usage?.completion_tokens;
  return Number.isFinite(prompt) && Number.isFinite(completion) ? `${prompt + completion} tokens` : null;
}

export function detailedTokenText(record) {
  const usage = record?.usage;
  const prompt = usage?.prompt_tokens;
  const completion = usage?.completion_tokens;
  const estimated = record?.token_accounting?.estimated_unreported_tokens;
  const measured = record?.token_accounting?.measured_total_tokens;
  const suffix = Number.isFinite(estimated) && estimated > 0 ? ` + ~${estimated} unreported` : '';
  const primaryTotal = usage?.total_tokens ?? usage?.totalTokens;
  if (Number.isFinite(measured) && measured > 0 && (measured !== primaryTotal || suffix)) {
    return `${measured} measured tokens${suffix}`;
  }
  if (Number.isFinite(prompt) && Number.isFinite(completion)) return `${prompt} in + ${completion} out${suffix}`;
  const total = usage?.total_tokens ?? usage?.totalTokens;
  if (Number.isFinite(total)) return `${total} tokens${suffix}`;
  return Number.isFinite(estimated) && estimated > 0 ? `~${estimated} tokens` : null;
}
