// SPDX-License-Identifier: Apache-2.0
import { ContractError, newId } from '../../ids.js';
import { PINNED_CONTEXT_LIMITS } from '../../pinned-context.js';

const PIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const CONTROL_CHARACTERS_GLOBAL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;
const MESSAGE_ROLES = new Set(['user', 'assistant']);
const CREATE_FIELDS = new Set(['kind', 'content', 'itemIndex']);

export function validateStoredContextPins(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > PINNED_CONTEXT_LIMITS.maxEntries) {
    throw sessionsInvalid();
  }
  const seen = new Set();
  let totalChars = 0;
  const pins = value.map((entry) => {
    const pin = validateStoredPin(entry);
    if (seen.has(pin.id)) throw sessionsInvalid();
    seen.add(pin.id);
    totalChars += pin.content.length;
    if (totalChars > PINNED_CONTEXT_LIMITS.maxTotalChars) throw sessionsInvalid();
    return pin;
  });
  return pins;
}

export function buildContextPin(body, transcript, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidPin('pinned context body must be an object');
  }
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !CREATE_FIELDS.has(key))) {
    throw invalidPin('pinned context body contains an unknown field');
  }
  if (body.kind === 'note') {
    if (keys.some((key) => key !== 'kind' && key !== 'content')) {
      throw invalidPin('pinned note requires kind and content');
    }
    return {
      id: newId('pin'),
      kind: 'note',
      role: null,
      content: validatedRequestContent(body.content),
      createdAt: now,
      source: null,
      truncated: false,
    };
  }
  if (body.kind === 'message') {
    if (keys.some((key) => key !== 'kind' && key !== 'itemIndex')) {
      throw invalidPin('pinned message requires kind and itemIndex');
    }
    return buildMessagePin(body.itemIndex, transcript, now);
  }
  throw invalidPin('pinned context kind must be note or message');
}

export function assertContextPinCapacity(pins, pin) {
  const totalChars = pins.reduce((total, item) => total + item.content.length, 0);
  if (pins.length >= PINNED_CONTEXT_LIMITS.maxEntries
    || totalChars + pin.content.length > PINNED_CONTEXT_LIMITS.maxTotalChars) {
    throw new ContractError('desktop_context_pin_capacity', 'pinned context limit is reached', { httpStatus: 429 });
  }
}

export function removePinnedFromList(pins, pinId) {
  const index = pins.findIndex((pin) => pin.id === pinId);
  if (index < 0) {
    throw new ContractError('desktop_context_pin_missing', 'pinned context entry was not found');
  }
  const removed = pins[index];
  const remaining = [...pins.slice(0, index), ...pins.slice(index + 1)];
  return { removed, pins: remaining };
}

function buildMessagePin(itemIndex, transcript, now) {
  if (!Number.isSafeInteger(itemIndex) || itemIndex < 0 || !Array.isArray(transcript) || itemIndex >= transcript.length) {
    throw invalidPin('pinned message index is outside the transcript');
  }
  const item = transcript[itemIndex];
  if (!item || item.type !== 'message' || !MESSAGE_ROLES.has(item.role) || typeof item.content !== 'string') {
    throw invalidPin('selected transcript item is not a pinnable message');
  }
  let content = item.content.replace(CONTROL_CHARACTERS_GLOBAL, ' ').trim();
  if (!content) {
    throw invalidPin('selected transcript message is empty');
  }
  const truncated = content.length > PINNED_CONTEXT_LIMITS.maxContentChars;
  if (truncated) {
    content = `${content.slice(0, PINNED_CONTEXT_LIMITS.maxContentChars - 1)}…`;
  }
  return {
    id: newId('pin'),
    kind: 'message',
    role: item.role,
    content,
    createdAt: now,
    source: {
      itemIndex,
      turnId: boundedReference(item.turnId),
      stepId: boundedReference(item.stepId),
    },
    truncated,
  };
}

function validateStoredPin(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw sessionsInvalid();
  if (typeof entry.id !== 'string' || !PIN_ID.test(entry.id)) throw sessionsInvalid();
  if (entry.kind !== 'note' && entry.kind !== 'message') throw sessionsInvalid();
  const role = entry.kind === 'message' ? entry.role : null;
  if (entry.kind === 'message' && !MESSAGE_ROLES.has(role)) throw sessionsInvalid();
  if (entry.kind === 'note' && entry.role !== null && entry.role !== undefined) throw sessionsInvalid();
  const content = validatedStoredContent(entry.content);
  if (!Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0) throw sessionsInvalid();
  const source = validateStoredSource(entry.kind, entry.source);
  return {
    id: entry.id,
    kind: entry.kind,
    role,
    content,
    createdAt: entry.createdAt,
    source,
    truncated: entry.truncated === true,
  };
}

function validateStoredSource(kind, source) {
  if (source === null || source === undefined) {
    if (kind === 'message') throw sessionsInvalid();
    return null;
  }
  if (typeof source !== 'object' || Array.isArray(source)
    || !Number.isSafeInteger(source.itemIndex) || source.itemIndex < 0) {
    throw sessionsInvalid();
  }
  return {
    itemIndex: source.itemIndex,
    turnId: source.turnId === null || source.turnId === undefined ? null : validatedReference(source.turnId),
    stepId: source.stepId === null || source.stepId === undefined ? null : validatedReference(source.stepId),
  };
}

function validatedStoredContent(value) {
  if (typeof value !== 'string') throw sessionsInvalid();
  const content = value.trim();
  if (!content || content.length > PINNED_CONTEXT_LIMITS.maxContentChars || CONTROL_CHARACTERS.test(content)) {
    throw sessionsInvalid();
  }
  return content;
}

function validatedRequestContent(value) {
  if (typeof value !== 'string' || value.length > PINNED_CONTEXT_LIMITS.maxContentChars * 4) {
    throw invalidPin('pinned note content must be bounded printable text');
  }
  const content = value.trim();
  if (!content || content.length > PINNED_CONTEXT_LIMITS.maxContentChars || CONTROL_CHARACTERS.test(content)) {
    throw invalidPin('pinned note content must be bounded printable text');
  }
  return content;
}

function boundedReference(value) {
  if (typeof value !== 'string' || !value) return null;
  return value.slice(0, 128);
}

function validatedReference(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || CONTROL_CHARACTERS.test(value)) {
    throw sessionsInvalid();
  }
  return value;
}

function invalidPin(message) {
  return new ContractError('desktop_context_pin_invalid', message);
}

function sessionsInvalid() {
  return new ContractError('desktop_sessions_invalid', 'session index context pins are invalid');
}
