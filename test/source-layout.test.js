// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { functionSpans, layoutViolations } from '../scripts/source-layout.js';

const rules = (source) => layoutViolations(source).map((violation) => `${violation.line}:${violation.rule}`);

test('layout gate accepts one statement per line and ignores for-loop header separators', () => {
  const source = [
    'export function sum(values) {',
    '  let total = 0;',
    '  for (let index = 0; index < values.length; index += 1) {',
    '    total += values[index];',
    '  }',
    '  return total;',
    '}',
  ].join('\n');
  assert.deepEqual(rules(source), []);
});

test('layout gate rejects multiple statements and compressed blocks on one line', () => {
  const source = [
    'function dense(value) {',
    "  let count = 0; value = value.trim();",
    '  if (value) { count += 1; }',
    '  try { return count; } catch { return 0; }',
    '}',
  ].join('\n');
  assert.deepEqual(rules(source), [
    '2:multiple_statements',
    '3:inline_block',
    '4:multiple_statements',
    '4:inline_block',
  ]);
});

test('layout gate rejects adjacent members and declarations on one line', () => {
  const source = [
    'class Example {',
    '  get first() { return 1; } get second() { return 2; }',
    '} async function later() {',
    '  return true;',
    '} export const value = 1;',
  ].join('\n');
  assert.deepEqual(rules(source), [
    '2:multiple_statements',
    '2:inline_block',
    '2:adjacent_members',
    '3:adjacent_members',
    '5:adjacent_members',
  ]);
});

test('layout gate ignores semicolons and braces inside comments, strings, templates, and regex literals', () => {
  const source = [
    'const text = "a; b; { c; }";',
    "const single = 'first; second;';",
    'const pattern = /[|&;<>()`\\r\\n]/u;',
    '// comment; with; semicolons; and } braces',
    '/* block; comment; { */',
    'const nested = `outer ${value ? `inner; ${value}` : "none;"}`;',
    'const multiline = `',
    '  script; text with } and {;',
    '`;',
  ].join('\n');
  assert.deepEqual(rules(source), []);
});

test('layout gate keeps the previous token context when a regex follows a keyword', () => {
  const source = [
    'function match(value) {',
    '  if (value) return /a;b/u.test(value);',
    '  throw /c;d/u;',
    '}',
  ].join('\n');
  assert.deepEqual(rules(source), []);
});
