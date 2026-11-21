// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';
import { CONFIGURATION_RULES, resolveConfigurationScalar as scalar } from './configuration-rules.js';
import { isRecord } from './values.js';
export { boundedInteger, boundedNumber } from './configuration-rules.js';

const DEFAULT_PROVIDER_TIMEOUT_MS = CONFIGURATION_RULES.provider_timeout_ms.default.value;
const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = CONFIGURATION_RULES.first_token_timeout_ms.default.value;
const DEFAULT_IDLE_TIMEOUT_MS = CONFIGURATION_RULES.idle_timeout_ms.default.value;
const LEGACY_FIRST_TOKEN_TIMEOUT_MS = 30_000;
const LEGACY_IDLE_TIMEOUT_MS = 45_000;
const LEGACY_SEMANTIC_REVIEW_TIMEOUT_MS = 15_000;
const MAX_TELEMETRY_URL_LENGTH = 2048;

export function migrateLegacyProviderTimeoutDefaults(manifest) {
  const migrated = { ...manifest };
  // Why: delete, not an undefined assignment — the migrated manifest may be persisted
  // or diffed, and canonical writers remove the key instead of keeping an own property
  // whose value is undefined.
  if (migrated.first_token_timeout_ms === LEGACY_FIRST_TOKEN_TIMEOUT_MS) delete migrated.first_token_timeout_ms;
  if (migrated.idle_timeout_ms === LEGACY_IDLE_TIMEOUT_MS) delete migrated.idle_timeout_ms;
  // These values were persisted as mandatory defaults before trusted local
  // inference adopted opt-in stream deadlines. Treat the exact former pair as
  // inherited policy so existing installations receive the safer behavior.
  if (migrated.first_token_timeout_ms === DEFAULT_FIRST_TOKEN_TIMEOUT_MS
    && migrated.idle_timeout_ms === DEFAULT_IDLE_TIMEOUT_MS) {
    delete migrated.first_token_timeout_ms;
    delete migrated.idle_timeout_ms;
  }
  return migrated;
}

export function providerTimeouts(manifest) {
  const input = migrateLegacyProviderTimeoutDefaults(manifest);
  // Compatibility: a raw manifest may still carry routes.primary.deadline_ms from
  // a legacy or external writer; while present it overrides provider_timeout_ms so
  // the operator's override survives. The canonical write (withRouteDeadline, and
  // the normalized integration primary-deadline operation) stores the value under
  // provider_timeout_ms and clears this alias, so the next canonical rebuild keeps
  // the saved value instead of reverting it.
  const primaryDeadline = input.routes?.primary?.deadline_ms;
  // Why: a legacy or external writer may carry an explicit null alias; null is absent
  // here, not a value, because provider_timeout_ms rejects null and a whole manifest
  // resolution must not fail over an unset alias.
  const configured = primaryDeadline === undefined || primaryDeadline === null
    ? input.provider_timeout_ms : primaryDeadline;
  const firstTokenConfigured = input.first_token_timeout_ms;
  const idleConfigured = input.idle_timeout_ms;
  return {
    providerMs: scalar('provider_timeout_ms', configured),
    providerOverrideMs: streamOverride('provider_timeout_ms', configured),
    firstTokenMs: scalar('first_token_timeout_ms', firstTokenConfigured),
    firstTokenOverrideMs: streamOverride('first_token_timeout_ms', firstTokenConfigured),
    idleMs: scalar('idle_timeout_ms', idleConfigured),
    idleOverrideMs: streamOverride('idle_timeout_ms', idleConfigured),
  };
}

export function providerRouteDeadlineOverride(value) {
  return scalar('routes.{role}.deadline_ms', value);
}

export function semanticReviewTimeout(manifest, providerMs) {
  // Why: this reads unvalidated manifests; a null or non-object input is an absent
  // configuration, not a TypeError from the deadline module.
  const input = isRecord(manifest) ? manifest : {};
  const configured = input.semantic_review_timeout_ms;
  // Fifteen seconds was an early default that is too short for local models and
  // was persisted into existing manifests. Migrate that exact legacy value.
  if (configured === undefined || configured === LEGACY_SEMANTIC_REVIEW_TIMEOUT_MS) return providerMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  return scalar('semantic_review_timeout_ms', configured, providerMs ?? DEFAULT_PROVIDER_TIMEOUT_MS);
}

function streamOverride(key, configured) {
  if (configured === undefined) return null;
  if (configured === 0) return 0;
  return scalar(key, configured, null);
}

export function telemetryDestination(value) {
  // Why: bound before parsing, so an oversized value is rejected as a length problem
  // without running it through the URL parser at all.
  if (typeof value !== 'string' || value.length > MAX_TELEMETRY_URL_LENGTH) {
    throw new ContractError('telemetry_destination_invalid', `telemetry destination must be a credential-free HTTP(S) URL of at most ${MAX_TELEMETRY_URL_LENGTH} characters`);
  }
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid');
    return url.href;
  } catch {
    throw new ContractError('telemetry_destination_invalid', 'telemetry destination must be a credential-free HTTP(S) URL');
  }
}
