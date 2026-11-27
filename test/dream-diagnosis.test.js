// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnoseDreamEvidence } from '../src/dream-diagnosis.js';

test('idle diagnosis quarantines uncertain turns and classifies repeated stable reasons', () => {
  const diagnosis = diagnoseDreamEvidence([
    { turn_id: 'one', status: 'succeeded', reason_code: null },
    { turn_id: 'two', status: 'timed_out', reason_code: 'provider_timeout' },
    { turn_id: 'two', status: 'failed', reason_code: 'provider_timeout' },
    { turn_id: 'three', status: 'failed', reason_code: 'provider_timeout' },
  ]);
  assert.equal(diagnosis.status, 'attention');
  assert.equal(diagnosis.turns, 3);
  assert.equal(diagnosis.eligible_turns, 1);
  assert.equal(diagnosis.quarantined_turns, 2);
  assert.ok(diagnosis.issues.some((issue) => issue.code === 'terminal_timed_out'));
  assert.equal(diagnosis.issues.some((issue) => issue.code === 'repeated_reason'), false);
});

test('idle diagnosis reports clean evidence without inventing issues', () => {
  const diagnosis = diagnoseDreamEvidence([{ turn_id: 'one', status: 'succeeded', reason_code: null }]);
  assert.equal(diagnosis.status, 'clean');
  assert.equal(diagnosis.quarantined_turns, 0);
  assert.deepEqual(diagnosis.issues, []);
});

test('diagnosis fails closed on unknown statuses, separates pipe failures, and reports truncation', async () => {
  const { diagnoseDreamEvidence } = await import('../src/dream-diagnosis.js');
  // A non-array evidence source is a distinct pipe failure, not one malformed row.
  const broken = diagnoseDreamEvidence(undefined);
  assert.equal(broken.invalid_evidence_source, true);
  assert.equal(broken.turns, 0);
  // An unrecognized producer status is fail-closed: it is invalid, never a healthy turn.
  const misspelled = diagnoseDreamEvidence([
    { turn_id: 't1', status: 'faied', reason_code: 'x' },
    { turn_id: 't2', status: 'succeeded' },
  ]);
  assert.equal(misspelled.eligible_turns, 1);
  assert.equal(misspelled.quarantined_turns, 0);
  assert.equal(misspelled.issues[0].code, 'invalid_evidence_rows');
  assert.equal(misspelled.issues[0].count, 1);
  // Duplicated rows for one turn count per turn, not per row.
  const duplicated = diagnoseDreamEvidence([
    ...Array.from({ length: 5 }, () => ({ turn_id: 't1', status: 'failed', reason_code: 'provider_timeout' })),
    { turn_id: 't2', status: 'succeeded' },
  ]);
  const failedIssue = duplicated.issues.find((issue) => issue.code === 'terminal_failed');
  assert.equal(failedIssue.count, 1);
  assert.equal(duplicated.quarantined_turns, 1);
  // Truncation is explicit, and the repeated_reason budget accounts for the
  // invalid-rows issue unshifted in front of them.
  const manyReasons = [];
  for (let index = 0; index < 20; index += 1) {
    for (const turn of [1, 2, 3]) {
      manyReasons.push({ turn_id: `t${index}_${turn}`, status: 'failed', reason_code: `reason_${index}` });
    }
  }
  const truncated = diagnoseDreamEvidence(manyReasons);
  assert.equal(truncated.issues.length, 16);
  assert.equal(truncated.issues_total, 21);
  assert.equal(truncated.issues_truncated, true);
});
