// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';

export const PINNED_CONTEXT_LIMITS = Object.freeze({
  maxEntries: 16,
  maxContentChars: 4_000,
  maxTotalChars: 16_000,
});

const PIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const MESSAGE_ROLES = new Set(['user', 'assistant']);

export function normalizePinnedContext(entries, limits = PINNED_CONTEXT_LIMITS) {
  if (!Array.isArray(entries)) {
    throw new ContractError('context_pin_invalid', 'pinned context must be an array');
  }
  if (entries.length > limits.maxEntries) {
    throw new ContractError('context_pin_invalid', 'pinned context exceeds its entry bound');
  }
  const seen = new Set();
  const pins = [];
  let totalChars = 0;
  for (const entry of entries) {
    const pin = normalizePinnedEntry(entry, limits);
    if (seen.has(pin.id)) {
      throw new ContractError('context_pin_invalid', 'pinned context identifiers must be unique');
    }
    seen.add(pin.id);
    totalChars += pin.content.length;
    if (totalChars > limits.maxTotalChars) {
      throw new ContractError('context_pin_invalid', 'pinned context exceeds its text bound');
    }
    pins.push(Object.freeze(pin));
  }
  return Object.freeze(pins);
}

function normalizePinnedEntry(entry, limits) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw invalidPin('pinned context entry must be an object');
  }
  if (typeof entry.id !== 'string' || !PIN_ID.test(entry.id)) {
    throw invalidPin('pinned context identifier is invalid');
  }
  if (entry.kind !== 'note' && entry.kind !== 'message') {
    throw invalidPin('pinned context kind is invalid');
  }
  const role = entry.kind === 'message' ? entry.role : null;
  if (entry.kind === 'message' && !MESSAGE_ROLES.has(role)) {
    throw invalidPin('pinned message role is invalid');
  }
  if (entry.kind === 'note' && entry.role !== null && entry.role !== undefined) {
    throw invalidPin('pinned note role is invalid');
  }
  if (entry.createdAt !== undefined && (!Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0)) {
    throw invalidPin('pinned context timestamp is invalid');
  }
  const content = validatedContent(entry.content, limits.maxContentChars);
  return {
    id: entry.id,
    kind: entry.kind,
    role,
    content,
    createdAt: entry.createdAt ?? 0,
  };
}

function validatedContent(value, maxChars) {
  if (typeof value !== 'string') {
    throw invalidPin('pinned context content must be text');
  }
  const content = value.trim();
  if (!content || content.length > maxChars || CONTROL_CHARACTERS.test(content)) {
    throw invalidPin('pinned context content must be bounded printable text');
  }
  return content;
}

function invalidPin(message) {
  return new ContractError('context_pin_invalid', message);
}
