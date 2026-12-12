// SPDX-License-Identifier: Apache-2.0
// Why: editor text-boundary scanning is one cohesive Unicode unit; keeping it out of
// projection.js lets each file stay under the 500-line gate.

export function previousCodePoint(value, index) {
  if (index <= 0) return 0;
  const prior = value.charCodeAt(index - 1);
  return prior >= 0xdc00 && prior <= 0xdfff ? index - 2 : index - 1;
}

export function nextCodePoint(value, index) {
  if (index >= value.length) return value.length;
  const current = value.charCodeAt(index);
  return current >= 0xd800 && current <= 0xdbff ? index + 2 : index + 1;
}

export function wordBoundaryLeft(value, index) {
  let cursor = index;
  while (cursor > 0 && characterClass(value.slice(previousCodePoint(value, cursor), cursor)) === 'space') {
    cursor = previousCodePoint(value, cursor);
  }
  if (cursor === 0) return 0;
  const kind = characterClass(value.slice(previousCodePoint(value, cursor), cursor));
  while (cursor > 0) {
    const prior = previousCodePoint(value, cursor);
    if (characterClass(value.slice(prior, cursor)) !== kind) break;
    cursor = prior;
  }
  return cursor;
}

export function wordBoundaryRight(value, index) {
  let cursor = index;
  while (cursor < value.length && characterClass(value.slice(cursor, nextCodePoint(value, cursor))) === 'space') {
    cursor = nextCodePoint(value, cursor);
  }
  if (cursor === value.length) return cursor;
  const kind = characterClass(value.slice(cursor, nextCodePoint(value, cursor)));
  while (cursor < value.length) {
    const next = nextCodePoint(value, cursor);
    if (characterClass(value.slice(cursor, next)) !== kind) break;
    cursor = next;
  }
  return cursor;
}

function characterClass(value) {
  if (/^\s$/u.test(value)) return 'space';
  return /^[\p{L}\p{N}_]$/u.test(value) ? 'word' : 'symbol';
}
