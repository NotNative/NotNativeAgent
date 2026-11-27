// SPDX-License-Identifier: Apache-2.0
import { governanceFingerprint } from './governance/contracts.js';
import { ContractError } from './ids.js';

// Why: named — the confidence curves and the id truncation are the candidate grammar;
// scattering them across two builders (and learning-candidates) made every tune a
// multi-site edit.
const ID_DIGEST_CHARS = 24;
const RELIABILITY_CONFIDENCE_CAP = 0.95;
const RELIABILITY_CONFIDENCE_BASE = 0.5;
const RELIABILITY_CONFIDENCE_STEP = 0.05;
const CAPACITY_CONFIDENCE_CAP = 0.9;
const CAPACITY_CONFIDENCE_BASE = 0.4;
const CAPACITY_CONFIDENCE_STEP = 0.02;

export function reliabilityCandidate(issue, evidenceId, scopeKey = null) {
  if (!issue || typeof issue.reason !== 'string' || issue.reason.length === 0) {
    throw new ContractError('dream_candidate_invalid', 'reliability candidate requires a failure reason');
  }
  // Why: normalized — a missing or non-numeric count otherwise yields a NaN confidence
  // that fails far away with a misleading bounds message, and a zero count produces a
  // recurrence the store refuses.
  const count = Number.isSafeInteger(issue.count) && issue.count > 0 ? issue.count : 1;
  const reason = issue.reason;
  // Why: the scope discriminator is part of the identity — the store keys candidates
  // globally by id, so the same failure reason in two runtimes or scopes must not
  // collapse onto one row and merge unrelated evidence.
  const condition = governanceFingerprint({ reason, scope: scopeKey });
  return buildCandidate({
    id: `candidate-recovery-${condition.slice(0, ID_DIGEST_CHARS)}`,
    kind: 'recovery.failure_pattern',
    confidence: Math.min(RELIABILITY_CONFIDENCE_CAP, RELIABILITY_CONFIDENCE_BASE + count * RELIABILITY_CONFIDENCE_STEP),
    recurrenceCount: count, evidenceRefs: [evidenceId],
    expectedBenefit: `Reduce repeated ${reason} failures without weakening safety policy.`,
    successCriteria: [
      `A bounded replay of ${reason} completes without the repeated failure.`,
      'Existing safety and regression checks continue to pass.',
    ],
    payload: { failure_code: reason, proposed_action: 'investigate' },
  });
}

/** A per-route operating point learned from the scheduler's own evidence.
 *
 *  Why a candidate and not a direct limit: learned capacity bounds scheduling
 *  and never permission, so it enters through the same governed lifecycle as
 *  every other learned fact — observed, validated, proposed, operator-approved
 *  before anything constrains admission. The payload cites the route, the
 *  concurrency it was measured at, and the queue-wait evidence behind it. */
export function capacityCandidate(point) {
  const { route, concurrency, samples, medianQueueWaitMs, p95QueueWaitMs, evidenceId } = point ?? {};
  if (typeof route !== 'string' || route.length === 0 || !Number.isSafeInteger(concurrency) || concurrency < 1
    || !Number.isSafeInteger(samples) || samples < 1) {
    throw new ContractError('dream_candidate_invalid', 'capacity candidate requires a route, a positive concurrency, and a sample count');
  }
  // Why: finite and checked — JSON.stringify turns NaN into null, so a non-finite wait
  // would be persisted losslessly-looking while the payload fingerprint hashed the
  // lossy value.
  if (!Number.isFinite(medianQueueWaitMs) || !Number.isFinite(p95QueueWaitMs)
    || medianQueueWaitMs < 0 || p95QueueWaitMs < 0) {
    throw new ContractError('dream_candidate_invalid', 'capacity candidate requires finite non-negative queue-wait measurements');
  }
  const condition = governanceFingerprint({ route, concurrency });
  return buildCandidate({
    id: `candidate-capacity-${condition.slice(0, ID_DIGEST_CHARS)}`,
    kind: 'capacity.route_operating_point',
    confidence: Math.min(CAPACITY_CONFIDENCE_CAP, CAPACITY_CONFIDENCE_BASE + samples * CAPACITY_CONFIDENCE_STEP),
    recurrenceCount: samples, evidenceRefs: [evidenceId],
    expectedBenefit: `Bound admission on ${route} at concurrency ${concurrency} before queue waits grow, so held turns surface honestly instead of overflowing the provider.`,
    successCriteria: [
      // Why: like with like — comparing a higher-load p95 against a lower-load median
      // is satisfiable by any healthy route, so the criterion could never fail and
      // provided no evidence that the learned ceiling helps.
      `At concurrency ${concurrency + 1} the route's p95 queue wait exceeds the measured p95 at ${concurrency} by at least half.`,
      'A declared ceiling still caps the learned value; the operator bound is never widened.',
    ],
    payload: {
      route, measured_concurrency: concurrency, samples,
      median_queue_wait_ms: medianQueueWaitMs, p95_queue_wait_ms: p95QueueWaitMs,
      proposed_action: 'propose_declared_ceiling',
    },
  });
}

function buildCandidate({ id, kind, confidence, recurrenceCount, evidenceRefs, expectedBenefit, successCriteria, payload }) {
  return {
    id, kind, confidence, recurrenceCount,
    evidenceRefs: Object.freeze([...evidenceRefs]),
    expectedBenefit,
    successCriteria: Object.freeze([...successCriteria]),
    riskClass: 'diagnostic',
    payload: Object.freeze({ ...payload }),
  };
}

export function candidateSummary(candidate, detail = false) {
  // Why: strict flag and finite fallbacks — candidateSummary is passed directly to
  // Array.prototype.map, whose second argument is the index, so a truthy coercion
  // leaked detail fields for every candidate except the first; a non-numeric
  // confidence reached renderers as NaN.
  const numeric = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const summary = {
    id: candidate.id, kind: candidate.kind, state: candidate.state,
    confidence: numeric(candidate.confidence), recurrence_count: numeric(candidate.recurrence_count),
    risk_class: candidate.risk_class, expected_benefit: candidate.expected_benefit,
    updated_at: candidate.updated_at,
  };
  if (detail === true) Object.assign(summary, {
    evidence_refs: Object.freeze([...(candidate.evidence_refs ?? [])]),
    success_criteria: Object.freeze([...(candidate.success_criteria ?? [])]),
    rejection_reason: candidate.rejection_reason, expires_at: candidate.expires_at,
    payload_fingerprint: candidate.payload_fingerprint,
    payload: Object.freeze({ ...(candidate.payload ?? {}) }),
  });
  return Object.freeze(summary);
}
