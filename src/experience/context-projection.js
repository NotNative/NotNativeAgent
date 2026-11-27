// SPDX-License-Identifier: Apache-2.0
// Why: fields with no wire value keep their previous projection — the opencode wire
// path emits partial context_status events, and overwriting with undefined would
// wipe known context state for the status line.
const FIELD_PROJECTION = Object.freeze([
  ['contextBytes', 'bytes'], ['contextLimitBytes', 'limit_bytes'],
  ['contextTokens', 'estimated_tokens'], ['rawContextTokens', 'raw_estimated_tokens'],
  ['contextLimitTokens', 'limit_tokens'], ['contextThresholdTokens', 'compaction_threshold_tokens'],
  ['contextCompressionThresholdTokens', 'compression_threshold_tokens'],
  ['contextCompressionLevel2ThresholdTokens', 'compression_level_2_threshold_tokens'],
  ['contextCompressionLevel3ThresholdTokens', 'compression_level_3_threshold_tokens'],
  ['contextCompressionThreshold', 'compression_threshold'],
  ['contextCompressionLevel2Threshold', 'compression_level_2_threshold'],
  ['contextCompressionLevel3Threshold', 'compression_level_3_threshold'],
  ['contextCompactionThreshold', 'compaction_threshold'],
  ['contextOutputReserveTokens', 'output_reserve_tokens'], ['contextParallelCapacity', 'parallel_capacity'],
]);

export function applyContextStatus(session, event) {
  // Why: replay and wire frames can carry malformed payloads — a raw TypeError must
  // not escape into projection.apply() for every applied record.
  if (!session || typeof session !== 'object' || !event || typeof event !== 'object') return;
  for (const [field, key] of FIELD_PROJECTION) {
    if (event[key] !== undefined) session[field] = event[key];
  }
  if (event.measurement !== undefined) session.contextMeasurement = event.measurement;
  if (event.source !== undefined) session.contextSource = event.source;
}
