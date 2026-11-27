// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';

test('candidate construction validates inputs and separates scopes into distinct identities', async () => {
  const { reliabilityCandidate, capacityCandidate, candidateSummary } = await import('../src/dream-candidate-projection.js');
  assert.throws(() => reliabilityCandidate(null, 'ev_1'), { code: 'dream_candidate_invalid' });
  assert.throws(() => reliabilityCandidate({ code: 'repeated_reason' }, 'ev_1'), { code: 'dream_candidate_invalid' });
  // A missing count normalizes instead of producing a NaN confidence.
  const sane = reliabilityCandidate({ code: 'repeated_reason', reason: 'provider_timeout' }, 'ev_1');
  assert.equal(sane.recurrenceCount, 1);
  assert.ok(sane.confidence > 0 && sane.confidence <= 1);
  // The same reason in two scopes yields two distinct identities.
  const left = reliabilityCandidate({ code: 'repeated_reason', reason: 'provider_timeout', count: 2 }, 'ev_1', 'runtime-a');
  const right = reliabilityCandidate({ code: 'repeated_reason', reason: 'provider_timeout', count: 2 }, 'ev_1', 'runtime-b');
  assert.notEqual(left.id, right.id);
  // Capacity candidates refuse malformed measurements instead of persisting NaN as null.
  assert.throws(() => capacityCandidate({ route: 'main', concurrency: 2, samples: 1,
    medianQueueWaitMs: Number.NaN, p95QueueWaitMs: 10, evidenceId: 'ev_1' }), { code: 'dream_candidate_invalid' });
  assert.throws(() => capacityCandidate({ route: 'main', concurrency: 0, samples: 1,
    medianQueueWaitMs: 1, p95QueueWaitMs: 10, evidenceId: 'ev_1' }), { code: 'dream_candidate_invalid' });
});

test('candidate summaries coerce the detail flag strictly and fall back to finite numbers', async () => {
  const { candidateSummary } = await import('../src/dream-candidate-projection.js');
  const row = { id: 'candidate-1', kind: 'k', state: 'observed', confidence: 'junk',
    recurrence_count: undefined, risk_class: 'diagnostic', payload: { proposed_action: 'investigate' },
    evidence_refs: ['ev_1'] };
  // The map-callback trap: detail receives the element index as the second argument.
  const summaries = [row, row, row].map(candidateSummary);
  assert.ok(summaries.every((summary) => summary.payload === undefined));
  assert.equal(summaries[0].confidence, 0);
  assert.equal(summaries[0].recurrence_count, 0);
  const detailed = candidateSummary(row, true);
  assert.deepEqual(detailed.evidence_refs, ['ev_1']);
  // The nested copies are frozen at this layer; mutating them cannot touch the source.
  assert.throws(() => { detailed.evidence_refs.push('ev_2'); }, TypeError);
  assert.throws(() => { detailed.payload.proposed_action = 'mutated'; }, TypeError);
  assert.equal(row.payload.proposed_action, 'investigate');
});
