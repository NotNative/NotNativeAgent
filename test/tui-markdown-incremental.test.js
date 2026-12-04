// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdownRows, renderMarkdownRowsIncremental } from '../src/tui/terminal-markdown.js';
import { TuiProjection } from '../src/experience/projection.js';
import { TuiRenderer } from '../src/tui/renderer.js';

function stream(cache, text, width) {
  const result = renderMarkdownRowsIncremental(cache, text, width, '* ', '  ');
  return result;
}

test('incremental rendering across a growth sequence matches one full render', () => {
  const steps = [
    'Hello there,',
    'Hello there, general operator.',
    'Hello there, general operator.\n\n## Status',
    'Hello there, general operator.\n\n## Status\n\n- first item\n- second item is quite long and wraps across the boundary of the terminal row width for sure',
    'Hello there, general operator.\n\n## Status\n\n- first item\n- second item is quite long and wraps across the boundary of the terminal row width for sure\n\n```\nplain code line\n```',
    'Hello there, general operator.\n\n## Status\n\n- first item\n- second item is quite long and wraps across the boundary of the terminal row width for sure\n\n```\nplain code line\n```\n\nDone.',
  ];
  let cache;
  let rows;
  for (const text of steps) ({ rows, cache } = stream(cache, text, 80));
  const full = renderMarkdownRows(steps.at(-1), 80, '* ', '  ');
  assert.deepEqual(rows.map((row) => [row.text, row.kind]), full.map((row) => [row.text, row.kind]));
});

test('complete-line rows are reused, not rebuilt, while the tail line streams', () => {
  let { rows, cache } = stream(undefined, 'first line\n', 60);
  const firstPass = rows;
  const second = stream(cache, 'first line\nsecond partial', 60);
  assert.equal(second.rows[0], firstPass[0]);
  assert.match(second.rows.at(-1).text, /second partial/u);
  const third = stream(second.cache, 'first line\nsecond partial tail', 60);
  assert.equal(third.rows[0], firstPass[0]);
});

test('a width change and a text shrink both fall back to a full render', () => {
  const first = stream(undefined, 'line one\nline two', 60);
  const widened = stream(first.cache, 'line one\nline two', 100);
  assert.deepEqual(widened.rows.map((row) => row.text), renderMarkdownRows('line one\nline two', 100, '* ', '  ').map((row) => row.text));
  const shrunk = stream(first.cache, 'line one', 60);
  assert.deepEqual(shrunk.rows.map((row) => row.text), renderMarkdownRows('line one', 60, '* ', '  ').map((row) => row.text));
});

test('a partial fence marker is withheld until its newline arrives', () => {
  const first = stream(undefined, 'text before\n', 60);
  const partial = stream(first.cache, 'text before\n``', 60);
  assert.equal(partial.rows.length, first.rows.length);
  const opened = stream(partial.cache, 'text before\n```\ncode', 60);
  assert.match(opened.rows.at(-1).text, /code/u);
  assert.equal(opened.rows.at(-1).kind, 'code');
  const labeled = stream(undefined, '```js\nvalue\n', 60);
  assert.match(labeled.rows[0].text, /\[js\]/u);
});

test('a streamed message renders its frame identically to one delivered whole', () => {
  const whole = 'Answer part one.\n\n- point A\n- point B\n\nFinal part.\n';
  const wholeFrame = (() => {
    const projection = new TuiProjection();
    projection.addSession('main', 'Main', { model: 'm', provider: 'p' });
    projection.apply('main', { type: 'user_input', text: 'question' });
    projection.apply('main', { type: 'stream_delta', turn_id: 'turn-1', text: whole });
    return new TuiRenderer().frame(projection, { width: 90, height: 40, color: false });
  })();
  const streamedFrame = (() => {
    const projection = new TuiProjection();
    projection.addSession('main', 'Main', { model: 'm', provider: 'p' });
    projection.apply('main', { type: 'user_input', text: 'question' });
    for (const piece of ['Answer part one.', '\n\n- point A', '\n- point B\n', '\nFinal part.\n']) {
      projection.apply('main', { type: 'stream_delta', turn_id: 'turn-1', text: piece });
    }
    return new TuiRenderer().frame(projection, { width: 90, height: 40, color: false });
  })();
  assert.equal(streamedFrame, wholeFrame);
});

test('over-long wrapped record blocks end in an explicit truncation marker', () => {
  const projection = new TuiProjection();
  projection.addSession('main', 'Main', { model: 'm', provider: 'p' });
  projection.apply('main', { type: 'error', code: 'boom_code', message: Array.from({ length: 90 }, (_v, index) => `line ${index}`).join('\n') });
  const frame = new TuiRenderer().frame(projection, { width: 100, height: 60, color: false });
  assert.match(frame, /\.\.\. truncated \(\d+ more lines\)/u);
});
