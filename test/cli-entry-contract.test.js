// SPDX-License-Identifier: Apache-2.0
// The CLI entry script runs on import, so its wiring contracts are pinned at the
// source level (the same technique the configuration scalar tests use for
// literal-bound provenance).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const entry = await readFile(new URL('../src/cli.js', import.meta.url), 'utf8');

test('the operator configuration memo is a promise, not a racing value', () => {
  assert.match(entry, /operatorConfigPromise \?\?= \(async/u);
  assert.doesNotMatch(entry, /\?\?= resolveManifest\(await/u);
});

test('fatal boundary disposal cannot mask the primary failure', () => {
  assert.match(entry, /try \{\s*fatalBoundary\.dispose\(\);\s*\}/u);
  assert.match(entry, /catch \(cleanup\)/u);
});

test('the session audit log flushes again after the interactive session ends', () => {
  const flushes = entry.match(/await startupLog\.flush\(\);/gu) ?? [];
  assert.ok(flushes.length >= 3, 'tui, text, and post-tui flushes expected');
  const tuiIndex = entry.indexOf('await runTui(');
  const postTuiFlush = entry.indexOf('await startupLog.flush();', tuiIndex);
  assert.ok(postTuiFlush > tuiIndex, 'a flush must follow runTui');
});
