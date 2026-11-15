// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionStats } from '../src/tui/session-stats.js';

test('conversation statistics summarize terminal outcomes without counting running tools', () => {
  const stats = sessionStats({
    state: 'idle', historyRecords: [], usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 },
    tokenAccounting: {
      attempts: 2, accounted_total_tokens: 39, estimated_unreported_tokens: 12, measurement: 'mixed',
      by_role: { primary: { attempts: 2, measured_total_tokens: 27, estimated_unreported_tokens: 12, accounted_total_tokens: 39 } },
    },
    contextTokens: 4096, contextLimitTokens: 32768, contextMeasurement: 'provider', contextSource: 'catalog',
    records: [
      { type: 'turn_result', outcome: 'completed', elapsed_ms: 1200 },
      { type: 'turn_result', outcome: 'needs_input', elapsed_ms: 300, recovery: [
        { category: 'malformed_tool_arguments', action: 'nudge' },
      ] },
      { type: 'tool_status', status: 'running' },
      { type: 'tool_status', status: 'review_pending' },
      { type: 'tool_status', status: 'approved' },
      { type: 'tool_status', status: 'succeeded' },
      { type: 'tool_status', status: 'failed' },
      { type: 'review_status', outcome: 'approve' },
      { type: 'review_status', outcome: 'deny_with_guidance' },
    ],
  });
  assert.deepEqual(stats.turns, { total: 2, completed: 1, blocked: 0, needs_input: 1, failed: 0, elapsed_ms: 1500 });
  assert.deepEqual(stats.tools, { total: 2, succeeded: 1, failed: 1 });
  assert.deepEqual(stats.reviews, { total: 2, denied: 1 });
  assert.deepEqual(stats.repair, {
    first_pass_turns: 1, first_pass_rate: '50%',
    affected_turns: 1, attempts: 1, recovered_turns: 1, exhausted_turns: 0, rescue_rate: '100%',
    by_kind: { malformed_tool_arguments: { attempts: 1, recovered_turns: 1, exhausted_turns: 0 } },
  });
  assert.deepEqual(stats.tokens, {
    input: 20, output: 7, total: 27, accounted_total: 39,
    estimated_unreported: 12, measurement: 'mixed', attempts: 2,
    // Why unavailable: this fixture reported no cache fields, which is different
    // from a measured total miss and must not render as a zero rate.
    cache: { read: 'unavailable', write: 'unavailable', observed_attempts: 'unavailable', hit_rate: 'unavailable' },
    by_role: { primary: { attempts: 2, measured_total_tokens: 27, estimated_unreported_tokens: 12, accounted_total_tokens: 39 } },
  });
  assert.equal(stats.context.percent, '12.5%');
});

test('conversation statistics report prefix reuse when the provider measured it', () => {
  const stats = sessionStats({
    state: 'idle', usage: {}, records: [],
    tokenAccounting: {
      attempts: 4, measured_total_tokens: 100, accounted_input_tokens: 400, accounted_total_tokens: 100,
      measurement: 'provider', cache_read_tokens: 80_000, cache_write_tokens: 2_500,
      cache_observed_attempts: 4, cache_hit_rate: 0.965,
    },
  });
  assert.deepEqual(stats.tokens.cache, {
    read: 80_000, write: 2_500, observed_attempts: 4, hit_rate: '96.5%',
  });
});

test('conversation repair statistics distinguish recovered and exhausted turns by kind', () => {
  const stats = sessionStats({ records: [
    { type: 'turn_result', outcome: 'completed', recovery: [{ category: 'empty_model_output' }] },
    { type: 'turn_result', outcome: 'failed', recovery: [{ category: 'empty_model_output' }, { action: 'compact' }] },
    { type: 'turn_result', outcome: 'completed' },
  ] });
  assert.equal(stats.repair.affected_turns, 2);
  assert.equal(stats.repair.first_pass_turns, 1);
  assert.equal(stats.repair.first_pass_rate, '33.3%');
  assert.equal(stats.repair.attempts, 3);
  assert.equal(stats.repair.recovered_turns, 1);
  assert.equal(stats.repair.exhausted_turns, 1);
  assert.equal(stats.repair.rescue_rate, '50%');
  assert.deepEqual(stats.repair.by_kind.compact, { attempts: 1, recovered_turns: 0, exhausted_turns: 1 });
});

test('conversation statistics count blocked turns separately from failures', () => {
  const stats = sessionStats({ records: [
    { type: 'turn_result', outcome: 'blocked', elapsed_ms: 250 },
    { type: 'turn_result', outcome: 'failed', elapsed_ms: 100 },
  ] });
  assert.deepEqual(stats.turns, {
    total: 2, completed: 0, blocked: 1, needs_input: 0, failed: 1, elapsed_ms: 350,
  });
});
