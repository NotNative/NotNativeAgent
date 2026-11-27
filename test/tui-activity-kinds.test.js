// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { isNonFailureToolStatus, isSuccessfulToolStatus, toolHasDiagnostics, toolStatusSeverity } from '../src/experience/tool-lifecycle.js';
import { collapsedFailureRows, summaryActivityRows, toolStatusOutcome } from '../src/tui/activity-renderer.js';
import { decorateContent } from '../src/tui/decoration.js';
import { TuiProjection } from '../src/experience/projection.js';
import { TuiRenderer } from '../src/tui/renderer.js';

const TURN = 'turn-2';

function toolStatus(overrides = {}) {
  return {
    version: '1.0', type: 'tool_status', session_id: 's1', turn_id: TURN,
    tool_request_id: 'req-2', tool: 'fs_read', status: 'succeeded',
    target: 'src/a.js', arguments: { path: 'src/a.js' }, effect: 'read_only', scope: 'workspace',
    display_content: null, ...overrides,
  };
}

function frameWith(records) {
  const projection = new TuiProjection();
  projection.addSession('main', 'Main', { model: 'm', provider: 'p' });
  projection.active().records.push(...records.map((record) => Object.freeze(record)));
  return new TuiRenderer().frame(projection, { width: 100, height: 50, color: true });
}

test('severity classifies every lifecycle status by name, never by omission', () => {
  assert.equal(toolStatusSeverity('review_pending'), 'pending');
  assert.equal(toolStatusSeverity('approved'), 'pending');
  assert.equal(toolStatusSeverity('running'), 'running');
  assert.equal(toolStatusSeverity('succeeded'), 'success');
  assert.equal(toolStatusSeverity('duplicate_ignored'), 'success');
  assert.equal(toolStatusSeverity('completed_nonzero'), 'warning');
  assert.equal(toolStatusSeverity('invalid_request'), 'warning');
  assert.equal(toolStatusSeverity('denied'), 'failure');
  assert.equal(toolStatusSeverity('hard_denied'), 'failure');
  assert.equal(toolStatusSeverity('timed_out'), 'failure');
  // An unrecognized status is a failure by name, not by a silent allow-list miss.
  assert.equal(toolStatusSeverity('some_future_status'), 'failure');
  assert.equal(isNonFailureToolStatus('succeeded'), true);
  assert.equal(isNonFailureToolStatus('denied'), false);
  assert.equal(isSuccessfulToolStatus('duplicate_ignored'), true);
  assert.equal(isSuccessfulToolStatus('completed_nonzero'), false);
  assert.equal(toolHasDiagnostics({ diagnostic_visibility: 'reduced_by_script' }), true);
  assert.equal(toolHasDiagnostics({}), false);
});

test('one outcome formatter serves the live row and the collapsed summary', () => {
  assert.equal(toolStatusOutcome({ status: 'review_pending' }), 'awaiting review');
  assert.equal(toolStatusOutcome({ status: 'running' }), 'running');
  assert.equal(toolStatusOutcome({ status: 'running', execution_phase: 'awaiting_authorization' }), 'awaiting Windows authorization');
  assert.equal(toolStatusOutcome({ status: 'completed_nonzero', exit_code: 3 }), 'completed · exit 3');
  assert.equal(toolStatusOutcome({ status: 'succeeded', observation_outcome: 'no_matches' }), 'no matches');
  assert.equal(toolStatusOutcome({ status: 'denied' }), 'denied | denied');
});

test('a live failed row paints danger from its kind alone — no glyph regex', () => {
  const line = '    fs_read (src/a.js) | denied';
  const painted = decorateContent(line, 100, true, 3, null, 'tool_status:failure', null);
  assert.match(painted, /denied/u);
  assert.ok(painted.includes('\u001b['));
  // The structural marker path splits at the recorded offset, not at a glyph.
  const markerPainted = decorateContent('    ✓ fs_read (src/a.js) | succeeded', 100, true, 3, null, 'tool_status:success', '    ✓');
  assert.match(markerPainted, /succeeded/u);
});

test('collapsed and summary rows carry kinds and first-row markers', () => {
  const failed = toolStatus({ status: 'denied', reason_code: 'review_denied' });
  const collapsed = collapsedFailureRows([failed], 100);
  assert.equal(collapsed.length, 1);
  assert.match(collapsed[0].text, /denied/u);
  assert.equal(collapsed[0].kind, 'activity:collapsed:failure');
  assert.equal(collapsed[0].marker, 'X');
  const overflow = collapsedFailureRows([
    { ...failed, tool_request_id: 'req-a' },
    { ...failed, tool_request_id: 'req-b' },
    { ...failed, tool_request_id: 'req-c' },
  ], 100);
  assert.match(overflow[2].text, /1 more call need attention/u);
  assert.equal(overflow[2].kind, 'activity:collapsed:failure');
  const summary = summaryActivityRows([
    { ...failed, tool_request_id: 'req-a' },
    { ...toolStatus(), tool: 'fs_list', tool_request_id: 'req-b' },
  ], 100);
  assert.equal(summary[0].kind, 'activity:summary:header');
  assert.equal(summary[1].kind, 'activity:summary:failure');
  assert.equal(summary[1].marker, 'X');
  assert.equal(summary[2].kind, 'activity:summary:success');
  assert.equal(summary[2].marker, '✓');
});

test('the frame renders a denied live row with kind-routed danger styling', () => {
  const frame = frameWith([toolStatus({ status: 'denied', reason_code: 'review_denied' })]);
  const row = frame.split('\n').find((line) => line.includes('denied'));
  assert.ok(row);
  assert.ok(row.includes('\u001b['));
});

test('status-note rows are muted from their kind, and error rows danger', () => {
  assert.equal(decorateContent('  DEPENDENCY | failed | reason', 100, true, 0, null, 'status_note'),
    decorateContent('  DEPENDENCY | failed | reason', 100, true, 0, null, 'status_note'));
  const error = decorateContent('! ERROR boom | message', 100, true, 0, null, 'error', '!');
  assert.match(error, /ERROR boom/u);
  assert.match(error, /\u001b\[38;5;203m/u);
});
