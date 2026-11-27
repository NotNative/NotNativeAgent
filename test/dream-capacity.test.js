// SPDX-License-Identifier: Apache-2.0
// The capacity evidence extractor: pins what telemetry rows earn a route an
// operating point and what does not, because the dream candidate built on
// these derivations must cite only evidence that actually shows sustained
// queued traffic at a working concurrency.
import assert from 'node:assert/strict';
import test from 'node:test';
import { routeCapacityEvidence } from '../src/dream-capacity.js';

function row(overrides = {}) {
  return { event_name: 'provider.request', status: 'succeeded',
    route: 'local-endpoint', admitted_concurrency: 2, queue_wait_ms: 10, ...overrides };
}

test('sustained queued-and-succeeded traffic earns a route an operating point', () => {
  const rows = Array.from({ length: 8 }, (_, index) => row({ queue_wait_ms: 80 + index }));
  const points = routeCapacityEvidence(rows);
  assert.equal(points.length, 1);
  assert.equal(points[0].route, 'local-endpoint');
  assert.equal(points[0].concurrency, 2);
  assert.equal(points[0].samples, 8);
  // The even-count median averages the two central elements (80..87 → 83.5), not the
  // biased upper middle element the previous implementation published.
  assert.equal(points[0].medianQueueWaitMs, 83.5);
  assert.ok(points[0].p95QueueWaitMs >= points[0].medianQueueWaitMs);
});

test('immediate admission without queueing earns no point', () => {
  const rows = Array.from({ length: 8 }, () => row({ queue_wait_ms: 0 }));
  assert.deepEqual(routeCapacityEvidence(rows), []);
});

test('too few samples at a concurrency level earn no point', () => {
  const rows = Array.from({ length: 4 }, () => row({ queue_wait_ms: 100 }));
  assert.deepEqual(routeCapacityEvidence(rows), []);
});

test('failed attempts and non-provider rows are never evidence', () => {
  const rows = [
    ...Array.from({ length: 6 }, () => row({ queue_wait_ms: 100 })),
    ...Array.from({ length: 6 }, () => row({ status: 'failed', queue_wait_ms: 100 })),
    ...Array.from({ length: 6 }, () => row({ event_name: 'tool.execution', queue_wait_ms: 100 })),
    ...Array.from({ length: 6 }, () => row({ admitted_concurrency: null, queue_wait_ms: 100 })),
  ];
  const points = routeCapacityEvidence(rows);
  assert.equal(points.length, 1, 'only the succeeded, concurrency-stamped rows count');
  assert.equal(points[0].samples, 6);
});

test('distinct routes and concurrency levels earn separate points', () => {
  const rows = [
    ...Array.from({ length: 5 }, () => row({ route: 'a', admitted_concurrency: 1, queue_wait_ms: 60 })),
    ...Array.from({ length: 5 }, () => row({ route: 'a', admitted_concurrency: 2, queue_wait_ms: 90 })),
    ...Array.from({ length: 5 }, () => row({ route: 'b', admitted_concurrency: 1, queue_wait_ms: 70 })),
  ];
  const points = routeCapacityEvidence(rows);
  assert.equal(points.length, 3);
  const keys = points.map((point) => `${point.route}@${point.concurrency}`).sort();
  assert.deepEqual(keys, ['a@1', 'a@2', 'b@1']);
});

test('the row field the runner records is the profile the rows carry', () => {
  // Why: the runner stamps provider_profile, not route; the extractor must
  // accept the recorded field name.
  const rows = Array.from({ length: 5 }, () => row({ route: undefined, provider_profile: 'worker', queue_wait_ms: 100 }));
  const points = routeCapacityEvidence(rows);
  assert.equal(points.length, 1);
  assert.equal(points[0].route, 'worker');
});

test('capacity evidence gates: identity-less rows are skipped, bogus concurrency refused, conjunction required', async () => {
  const { routeCapacityEvidence, observeCapacityCandidates } = await import('../src/dream-capacity.js');
  const base = { event_name: 'provider.request', status: 'succeeded' };
  const row = (over = {}) => ({ ...base, route: 'main', admitted_concurrency: 2, queue_wait_ms: 100, ...over });
  // Rows with neither route nor provider identity are skipped, not pooled into a
  // synthetic 'unknown' operating point.
  const identityless = Array.from({ length: 8 }, () => row({ route: undefined, queue_wait_ms: 100 }));
  assert.equal(routeCapacityEvidence([...identityless]).length, 0);
  // Concurrency 0 or fractional cannot be a sustained operating point.
  for (const bad of [0, -1, 2.5]) {
    assert.equal(routeCapacityEvidence(Array.from({ length: 8 }, () => row({ admitted_concurrency: bad }))).length, 0, String(bad));
  }
  // Acceptance requires the median AND p95 to hold: one outlier out of five does not
  // propose a ceiling.
  const outlier = [0, 0, 0, 0, 500].map((queue_wait_ms) => row({ queue_wait_ms }));
  assert.equal(routeCapacityEvidence(outlier).length, 0);
  const sustained = Array.from({ length: 6 }, () => row({ queue_wait_ms: 120 }));
  assert.equal(routeCapacityEvidence(sustained).length, 1);
  // Attempts count even when a row lacks a wait measurement.
  const mixed = [...sustained.slice(0, 4), ...Array.from({ length: 2 }, () => row({ queue_wait_ms: undefined }))];
  const mixedPoints = routeCapacityEvidence(mixed);
  assert.equal(mixedPoints.length, 1);
  assert.equal(mixedPoints[0].samples, 6);
  // A non-array query result degrades into the advisory failure instead of a TypeError.
  let recorded = null;
  const engine = { telemetry: {
    query: async () => undefined,
    record: (event, outcome, attrs) => { recorded = attrs; },
  } };
  assert.deepEqual(await observeCapacityCandidates({ engine, registry: { observe: async () => undefined }, evidenceId: 'ev' }), []);
  assert.equal(recorded.code, 'capacity_evidence_failed');
  assert.ok(typeof recorded.message === 'string');
});
