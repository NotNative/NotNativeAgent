// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { TuiProjection } from '../src/experience/projection.js';
import { TuiRenderer } from '../src/tui/renderer.js';
import { displayContentExcerpt } from '../src/engine/records.js';
import { journalEvents } from '../src/experience/transcript.js';
import { decorateContent } from '../src/tui/decoration.js';

const TURN = 'turn-1';

function toolStatus(overrides = {}) {
  return {
    version: '1.0', type: 'tool_status', session_id: 's1', turn_id: TURN,
    tool_request_id: 'req-1', tool: 'shell_run', status: 'succeeded',
    target: 'auto: echo done', arguments: { script: 'echo done' },
    effect: 'read_only', scope: 'process', elapsed_ms: 12, display_content: 'command output text',
    ...overrides,
  };
}

function turnResult() {
  return { version: '1.0', type: 'turn_result', session_id: 's1', turn_id: TURN, outcome: 'completed', text: 'done' };
}

function detailsFrame(records) {
  const projection = new TuiProjection();
  projection.addSession('main', 'Main', { model: 'm', provider: 'p' });
  projection.active().records.push(...records.map((record) => Object.freeze(record)));
  projection.toggleLatestActivity();
  return new TuiRenderer().frame(projection, { width: 100, height: 50, color: false });
}

test('expanded details render the redacted result excerpt', () => {
  const frame = detailsFrame([toolStatus(), turnResult()]);
  assert.match(frame, /Output: command output text/u);
});

test('details omit the excerpt block when the result carries no display content', () => {
  const frame = detailsFrame([toolStatus({ display_content: null }), turnResult()]);
  assert.doesNotMatch(frame, /Output:/u);
});

test('long excerpts wrap and end in an explicit truncation marker, never silent loss', () => {
  const frame = detailsFrame([toolStatus({ display_content: 'x'.repeat(4_096) }), turnResult()]);
  assert.match(frame, /output excerpt truncated \(\d+ more lines\)/u);
});

test('detail rows carry semantic kinds through decoration, including the excerpt body', () => {
  const frame = detailsFrame([toolStatus(), turnResult()]);
  const outputRow = frame.split('\n').find((line) => line.includes('Output: command output text'));
  assert.ok(outputRow);
  const painted = decorateContent('      Output: command output text', 100, true, 3, null, 'turn_detail:output');
  assert.equal(painted, '      Output: command output text');
  assert.match(decorateContent('    v Activity detail', 100, true, 3, null, 'turn_detail:header'), /Activity detail/u);
});

test('display excerpt is redacted and capped', () => {
  const excerpt = displayContentExcerpt('api_key = sk-abc12345678901234567890 followed by regular output');
  assert.ok(!excerpt.includes('sk-abc12345678901234567890'));
  assert.ok(displayContentExcerpt('x'.repeat(5_000)).length <= 4_096);
  assert.equal(displayContentExcerpt('   '), null);
  assert.equal(displayContentExcerpt(42), null);
});

test('journal replay builds the same display_content field as live tool status events', () => {
  const events = journalEvents([
    { type: 'tool_request', payload: { turnId: TURN, requestId: 'req-1', toolName: 'shell_run', args: { script: 'echo done' } } },
    { type: 'tool_result', payload: { turnId: TURN, requestId: 'req-1', toolName: 'shell_run', status: 'succeeded',
      content: 'replayed output text', elapsedMs: 5 } },
  ]);
  const status = events.find((event) => event.type === 'tool_status');
  assert.equal(status.display_content, 'replayed output text');
  const frame = detailsFrame([{ ...status, arguments: null, display_content: status.display_content }, turnResult()]);
  assert.match(frame, /Output: replayed output text/u);
});
