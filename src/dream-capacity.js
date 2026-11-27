// SPDX-License-Identifier: Apache-2.0
// The capacity evidence extractor: groups the instrumentation facts the
// provider runner records (queue wait, admitted concurrency, duration) into
// per-route operating points a dream diagnosis can learn from. Why derived
// here rather than in the runner: the runner records raw facts per attempt;
// deciding what they mean for a route is dream's learning judgment.
import { ContractError } from './ids.js';
import { capacityCandidate } from './dream-candidate-projection.js';

const MIN_SAMPLES_FOR_A_POINT = 5;
const WAITING_QUEUE_MS = 50;

/** Observe learned capacity candidates from provider telemetry.
 *  Why here and not in the coordinator: the coordinator orchestrates dream
 *  stages; deriving and registering operating points is one concern with its
 *  own evidence rules. Failures are advisory — telemetry read problems must
 *  not fail a diagnosis stage. */
export async function observeCapacityCandidates({ engine, registry, evidenceId, limit = 10_000 }) {
  if (!engine?.telemetry) return [];
  try {
    if (typeof registry?.observe !== 'function') {
      throw new ContractError('capacity_evidence_failed', 'capacity observation requires a candidate registry');
    }
    const rows = await engine.telemetry.query({ limit });
    if (!Array.isArray(rows)) {
      throw new ContractError('capacity_evidence_failed', 'capacity telemetry query did not return rows');
    }
    const points = routeCapacityEvidence(rows);
    const observed = [];
    for (const point of points) {
      observed.push(await registry.observe(capacityCandidate({ ...point, evidenceId })));
    }
    return observed;
  } catch (error) {
    try {
      engine.telemetry?.record('dream.capacity_evidence', 'failed', {
        code: error?.code ?? 'capacity_evidence_failed',
        message: typeof error?.message === 'string' ? error.message.slice(0, 200) : null,
      });
    } catch { /* Observability cannot change diagnosis flow. */ }
    return [];
  }
}

// Why: a single identifier helper — the group key and the group literal duplicated the
// fallback expression, and the 'unknown' fallback pooled unrelated providers into one
// synthetic operating point; a row without any route identity is skipped instead.
function routeIdOf(row) {
  if (typeof row.route === 'string' && row.route.length > 0) return row.route;
  if (typeof row.provider_profile === 'string' && row.provider_profile.length > 0) return row.provider_profile;
  return null;
}

/** Derive per-route operating points from provider.request telemetry rows.
 *  A route earns a point at a concurrency level when enough attempts ran there
 *  and their queue waits show the endpoint held its latency — sustained
 *  success at concurrency N is the evidence that N is sustainable. */
export function routeCapacityEvidence(rows) {
  const requests = rows.filter((row) => row.event_name === 'provider.request'
    && row.status === 'succeeded'
    // Why: a positive integer — concurrency 0, negative or fractional values come from
    // clamped or corrupt records and cannot be a sustained operating point, and the
    // candidate's success criterion cites concurrency + 1.
    && Number.isSafeInteger(row.admitted_concurrency) && row.admitted_concurrency > 0
    && routeIdOf(row) !== null);
  const groups = new Map();
  for (const row of requests) {
    const route = routeIdOf(row);
    const key = `${route}@${row.admitted_concurrency}`;
    const group = groups.get(key) ?? { route, concurrency: row.admitted_concurrency, attempts: 0, waits: [] };
    // Why: attempts and wait samples are counted separately — rows lacking a wait
    // measurement still count as attempts at this concurrency, so a missing field
    // cannot reject a valid operating point or understate the observed volume.
    group.attempts += 1;
    if (Number.isFinite(row.queue_wait_ms)) group.waits.push(row.queue_wait_ms);
    groups.set(key, group);
  }
  const points = [];
  for (const group of groups.values()) {
    if (group.attempts < MIN_SAMPLES_FOR_A_POINT || group.waits.length === 0) continue;
    const sorted = [...group.waits].sort((a, b) => a - b);
    // Why: a true median — the upper middle element biased the published value upward
    // for even sample counts.
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
    const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
    // Why: conjunction — with the p95 index resolving to the maximum for small groups,
    // a single outlier satisfied the disjunction and proposed a ceiling off five rows.
    if (median >= WAITING_QUEUE_MS && p95 >= WAITING_QUEUE_MS) {
      points.push({ route: group.route, concurrency: group.concurrency, samples: group.attempts,
        medianQueueWaitMs: median, p95QueueWaitMs: p95 });
    }
  }
  return points;
}
