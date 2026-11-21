// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson } from '../src/canonical-json.js';

test('canonical JSON sorts object keys at every depth', () => {
  const value = { z: 1, a: { y: [3, { b: 2, a: 1 }], x: true }, n: null };
  assert.equal(canonicalJson(value),
    '{"a":{"x":true,"y":[3,{"a":1,"b":2}]},"n":null,"z":1}');
});

test('canonical JSON preserves array order and escapes keys', () => {
  assert.equal(canonicalJson([3, 1, { 'a"b': 2 }]), '[3,1,{"a\\"b":2}]');
});

test('a cycle is reported to the caller policy', () => {
  const value = { name: 'root' };
  value.self = value;
  assert.throws(() => canonicalJson(value), { code: 'canonical_json_invalid' });
  assert.equal(canonicalJson(value, {
    onInvalid: (reason, current) => reason === 'cycle' ? '"[cycle]"' : JSON.stringify(current),
  }), '{"name":"root","self":"[cycle]"}');
});

test('non-finite numbers and unsupported values follow the caller policy', () => {
  assert.throws(() => canonicalJson({ value: Number.NaN }), { code: 'canonical_json_invalid' });
  assert.equal(canonicalJson({ value: Number.NaN }, {
    onInvalid: (reason, current) => reason === 'non_finite' ? JSON.stringify(current) : 'null',
  }), '{"value":null}');
  assert.equal(canonicalJson({ missing: undefined }, {
    onInvalid: (reason, current) => reason === 'unsupported' ? JSON.stringify(current) ?? 'null' : 'null',
  }), '{"missing":null}');
});

test('the depth bound is explicit and reportable', () => {
  const deep = { a: { b: { c: { d: 1 } } } };
  assert.throws(() => canonicalJson(deep, { maxDepth: 2 }), { code: 'canonical_json_invalid' });
  assert.equal(canonicalJson(deep, { maxDepth: 2, onInvalid: () => '"[bound]"' }),
    '{"a":{"b":{"c":"[bound]"}}}');
});

test('sparse arrays serialize their holes as null instead of empty elements', () => {
  const sparse = [1, , 3];
  sparse[5] = 'x';
  assert.equal(canonicalJson(sparse), '[1,null,3,null,null,"x"]');
  const text = canonicalJson({ list: sparse });
  assert.deepEqual(JSON.parse(text), { list: [1, null, 3, null, null, 'x'] });
});

test('non-plain objects reach the caller policy instead of encoding as an empty object', () => {
  const stamp = new Date(0);
  assert.throws(() => canonicalJson({ at: stamp }), { code: 'canonical_json_invalid' });
  assert.equal(canonicalJson({ at: stamp }, {
    onInvalid: (reason, current) => reason === 'unsupported' ? JSON.stringify(current) : 'null',
  }), `{"at":"${stamp.toISOString()}"}`);
  assert.throws(() => canonicalJson({ set: new Set([1]) }), { code: 'canonical_json_invalid' });
  // A null-prototype object is still plain JSON shape and encodes with sorted keys.
  const bare = Object.create(null);
  bare.z = 1; bare.a = 2;
  assert.equal(canonicalJson(bare), '{"a":2,"z":1}');
});

test('a rejection handler that returns no text is a contract error, not emitted text', () => {
  assert.throws(() => canonicalJson({ value: Number.NaN }, { onInvalid: () => undefined }),
    { code: 'canonical_json_invalid' });
  assert.throws(() => canonicalJson({ value: Number.NaN }, { onInvalid: () => 42 }),
    { code: 'canonical_json_invalid' });
});

test('the depth bound must be a positive integer or explicit infinity', () => {
  for (const bad of [Number.NaN, 0, -1, 1.5, '5']) {
    assert.throws(() => canonicalJson({ a: 1 }, { maxDepth: bad }), { code: 'canonical_json_invalid' }, String(bad));
  }
  assert.equal(canonicalJson('plain', null), '"plain"');
  const deep = { a: { b: { c: { d: 1 } } } };
  assert.equal(canonicalJson(deep, { maxDepth: Number.POSITIVE_INFINITY }), '{"a":{"b":{"c":{"d":1}}}}');
});
