// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { cliErrorCode } from '../src/cli-error-code.js';

test('CLI keeps a shared nested code without exposing aggregate details', () => {
  const failure = new AggregateError([
    { code: 'desktop_activation_health_invalid', message: 'private detail' },
    new AggregateError([{ code: 'desktop_activation_health_invalid' }], 'nested detail'),
  ], 'aggregate detail');
  assert.equal(cliErrorCode(failure), 'desktop_activation_health_invalid');
  assert.equal(cliErrorCode(new AggregateError([{ code: 'one' }, { code: 'two' }])), 'internal_failure');
  assert.equal(cliErrorCode({ code: 'secret\nvalue' }), 'internal_failure');
});

test('a malformed or self-referencing aggregate cannot crash the CLI reporter', () => {
  // instanceof AggregateError does not guarantee `errors` exists: a subclass may skip
  // super(), and a cross-realm instance carries a foreign prototype.
  const broken = Object.create(AggregateError.prototype);
  assert.equal(cliErrorCode(broken), 'internal_failure');
  assert.equal(cliErrorCode(Object.assign(new Error('x'), { name: 'AggregateError', errors: undefined })),
    'internal_failure');
  // A writable `errors` array can reference itself; collapse must stop, not overflow.
  const cycle = new AggregateError([], 'self');
  cycle.errors.push({ code: 'provider_unavailable' }, cycle);
  assert.equal(cliErrorCode(cycle), 'internal_failure');
  // A legitimately deep chain past the budget collapses to the fallback, not a RangeError.
  let deep = { code: 'provider_unavailable' };
  for (let level = 0; level < 40; level += 1) deep = new AggregateError([deep], 'level');
  assert.equal(cliErrorCode(deep), 'internal_failure');
  let shallow = { code: 'provider_unavailable' };
  for (let level = 0; level < 4; level += 1) shallow = new AggregateError([shallow], 'level');
  assert.equal(cliErrorCode(shallow), 'provider_unavailable');
});
