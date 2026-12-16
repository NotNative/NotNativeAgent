// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId, requireExternalId } from '../../ids.js';
import { validAttachmentFilename } from '../../attachment-descriptor.js';
import { isRecord } from '../../values.js';

const MAX_CONTENT_BYTES = 131_072;
const MAX_ITEMS_PER_SESSION = 20;
const MAX_ATTACHMENTS = 16;
const MAX_SESSIONS = 50;
const MAX_TOTAL_ITEMS = 200;
const MAX_FILE_BYTES = 4_194_304;
const MAX_ERROR_LENGTH = 1_000;
const MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_MS = 500;
const MAX_RETRY_MS = 5_000;
const MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain']);
const UPLOAD_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const BODY_KEYS = new Set(['content', 'attachments']);
const ATTACHMENT_KEYS = ['upload_id', 'mime_type', 'filename'];

export class DesktopMessageQueue {
  #tail = Promise.resolve();
  #queues = new Map();
  #inFlight = new Set();
  #inFlightItems = new Map();
  #pending = new Set();
  #timers = new Map();
  #closed = false;

  constructor(options) {
    this.path = options.path;
    this.host = options.host;
    this.sessions = options.sessions;
    this.eventBus = options.eventBus;
    this.retryMs = Number.isSafeInteger(options.retryMs) && options.retryMs > 0
      ? options.retryMs : DEFAULT_RETRY_MS;
  }

  async initialize() {
    await this.#load();
    return this;
  }

  start() {
    for (const [sessionId, items] of this.#queues) {
      if (items.length > 0) this.notifyIdle(sessionId);
    }
  }

  stop() {
    this.#closed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  hasItems(sessionId) {
    return (this.#queues.get(sessionId)?.length ?? 0) > 0;
  }

  snapshot(sessionId) {
    this.sessions.get(sessionId);
    return this.#snapshotOf(sessionId);
  }

  async enqueue(sessionId, body) {
    this.sessions.get(sessionId);
    const input = validateEnqueueBody(body);
    const item = await this.#mutate(async () => {
      const existing = this.#queues.get(sessionId) ?? [];
      if (existing.length >= MAX_ITEMS_PER_SESSION) {
        throw queueCapacity('session message queue is full');
      }
      if (existing.length === 0 && this.#queues.size >= MAX_SESSIONS) {
        throw queueCapacity('message queue session limit reached');
      }
      if (this.#totalItems() >= MAX_TOTAL_ITEMS) {
        throw queueCapacity('message queue limit reached');
      }
      const created = Object.freeze({
        id: newId('desktop_queue'),
        requestId: newId('desktop_queue_prompt'),
        content: input.content,
        attachments: input.attachments,
        createdAt: Date.now(),
        attempts: 0,
        lastError: null,
        status: 'queued',
      });
      existing.push(created);
      this.#queues.set(sessionId, existing);
      await this.#save();
      return created;
    });
    this.#publish(sessionId);
    this.notifyIdle(sessionId);
    return { item: copyItem(item), queue: this.#snapshotOf(sessionId) };
  }

  async remove(sessionId, itemId) {
    this.sessions.get(sessionId);
    const removed = await this.#mutate(async () => {
      const items = this.#queues.get(sessionId) ?? [];
      const index = items.findIndex((item) => item.id === itemId);
      if (index < 0) {
        throw new ContractError('desktop_queue_item_missing', 'queued message was not found');
      }
      if (this.#inFlightItems.get(sessionId) === itemId) {
        throw new ContractError('desktop_queue_busy', 'queued message is being sent', false, { httpStatus: 409 });
      }
      const [item] = items.splice(index, 1);
      if (items.length === 0) this.#queues.delete(sessionId);
      await this.#save();
      return item;
    });
    this.#clearTimer(sessionId);
    this.#publish(sessionId);
    if (this.hasItems(sessionId)) this.notifyIdle(sessionId);
    return { item: copyItem(removed), queue: this.#snapshotOf(sessionId) };
  }

  async clearSession(sessionId) {
    this.sessions.get(sessionId);
    const removed = await this.#mutate(async () => {
      const items = this.#queues.get(sessionId) ?? [];
      const inFlightId = this.#inFlightItems.get(sessionId);
      const kept = items.filter((item) => item.id === inFlightId);
      const gone = items.filter((item) => item.id !== inFlightId);
      if (kept.length === 0) this.#queues.delete(sessionId);
      else this.#queues.set(sessionId, kept);
      if (gone.length > 0) await this.#save();
      return gone;
    });
    this.#clearTimer(sessionId);
    if (removed.length > 0) this.#publish(sessionId);
    return { removed: removed.map(copyItem), queue: this.#snapshotOf(sessionId) };
  }

  notifyIdle(sessionId) {
    if (this.#closed || !this.hasItems(sessionId)) return;
    if (this.#inFlight.has(sessionId)) {
      this.#pending.add(sessionId);
      return;
    }
    void this.#dispatch(sessionId).catch((error) => {
      this.eventBus?.publish('session.error', {
        sessionId,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'desktop_queue_dispatch_failed',
          message: typeof error?.message === 'string' ? error.message.slice(0, MAX_ERROR_LENGTH) : 'queue dispatch failed',
        },
      });
    });
  }

  async #dispatch(sessionId) {
    if (this.#closed || this.#inFlight.has(sessionId)) return;
    const head = this.#queues.get(sessionId)?.[0];
    if (!head || head.status === 'failed') return;
    this.#inFlight.add(sessionId);
    this.#inFlightItems.set(sessionId, head.id);
    let accepted = false;
    let failure = null;
    try {
      const result = await this.host.submitPrompt(sessionId, {
        content: head.content,
        requestId: head.requestId,
        ...(head.attachments.length > 0 ? { attachments: head.attachments } : {}),
      });
      if (result?.accepted === false && result?.duplicate !== true) {
        failure = new ContractError('desktop_queue_rejected', 'queued message was not accepted');
      } else {
        accepted = true;
      }
    } catch (error) {
      if (error?.code !== 'desktop_session_busy') failure = error;
    }
    let retry = false;
    try {
      if (accepted) await this.#removeAccepted(sessionId, head.id);
      else if (failure) retry = await this.#recordFailure(sessionId, head.id, failure);
    } finally {
      this.#inFlight.delete(sessionId);
      this.#inFlightItems.delete(sessionId);
    }
    if (this.#closed) return;
    if (accepted) {
      if (this.#pending.delete(sessionId)) this.notifyIdle(sessionId);
      return;
    }
    this.#pending.delete(sessionId);
    if (retry) this.#scheduleRetry(sessionId);
  }

  async #removeAccepted(sessionId, itemId) {
    await this.#mutate(async () => {
      const items = this.#queues.get(sessionId) ?? [];
      const index = items.findIndex((item) => item.id === itemId);
      if (index < 0) return;
      items.splice(index, 1);
      if (items.length === 0) this.#queues.delete(sessionId);
      await this.#save();
    });
    this.#publish(sessionId);
  }

  async #recordFailure(sessionId, itemId, error) {
    let found = false;
    let status = 'queued';
    await this.#mutate(async () => {
      const items = this.#queues.get(sessionId) ?? [];
      const index = items.findIndex((item) => item.id === itemId);
      if (index < 0) return;
      found = true;
      const prior = items[index];
      const attempts = prior.attempts + 1;
      status = attempts >= MAX_ATTEMPTS ? 'failed' : 'queued';
      const next = Object.freeze({
        ...prior,
        attempts,
        status,
        lastError: boundedError(error),
      });
      items[index] = next;
      await this.#save();
    });
    if (found) this.#publish(sessionId);
    return found && status === 'queued';
  }

  #scheduleRetry(sessionId) {
    if (this.#closed) return;
    this.#clearTimer(sessionId);
    const head = this.#queues.get(sessionId)?.[0];
    if (!head || head.status === 'failed') return;
    const delay = Math.min(this.retryMs * Math.max(1, head.attempts), MAX_RETRY_MS);
    const timer = setTimeout(() => {
      this.#timers.delete(sessionId);
      this.notifyIdle(sessionId);
    }, delay);
    timer.unref?.();
    this.#timers.set(sessionId, timer);
  }

  #clearTimer(sessionId) {
    const timer = this.#timers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.#timers.delete(sessionId);
  }

  #snapshotOf(sessionId) {
    const items = (this.#queues.get(sessionId) ?? []).map(publicItem);
    return { sessionId, items };
  }

  #publish(sessionId) {
    this.eventBus?.publish('queue.changed', { sessionId, queue: this.#snapshotOf(sessionId) });
  }

  #totalItems() {
    let total = 0;
    for (const items of this.#queues.values()) total += items.length;
    return total;
  }

  #mutate(operation) {
    const task = this.#tail.then(operation);
    this.#tail = task.catch(() => undefined);
    return task;
  }

  async #load() {
    let bytes;
    try {
      bytes = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (Buffer.byteLength(bytes, 'utf8') > MAX_FILE_BYTES) {
      throw storeInvalid('message queue store exceeds its bound');
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw storeInvalid('message queue store is not valid JSON');
    }
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.sessions)
      || value.sessions.length > MAX_SESSIONS) {
      throw storeInvalid('message queue store has an invalid shape');
    }
    const queues = new Map();
    const seen = new Set();
    let total = 0;
    let dropped = false;
    for (const entry of value.sessions) {
      const queue = validateStoredSession(entry, seen);
      total += queue.items.length;
      if (total > MAX_TOTAL_ITEMS) throw storeInvalid('message queue store exceeds its item bound');
      if (!this.sessions.has(queue.sessionId)) {
        dropped = true;
        continue;
      }
      if (queue.items.length > 0) queues.set(queue.sessionId, queue.items);
    }
    this.#queues = queues;
    if (dropped) await this.#save();
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    const sessions = [...this.#queues].map(([sessionId, items]) => ({ sessionId, items }));
    await writeFile(temporary, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

function validateEnqueueBody(body) {
  if (!isRecord(body)) throw queueInvalid('message queue body must be an object');
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !BODY_KEYS.has(key))) {
    throw queueInvalid('message queue body requires content and optional attachments');
  }
  const content = validateContent(body.content);
  const attachments = Object.freeze(validateAttachments(body.attachments));
  return Object.freeze({ content, attachments });
}

function validateContent(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw queueInvalid('queued message content is required');
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_CONTENT_BYTES) {
    throw queueInvalid('queued message content exceeds 131072 bytes');
  }
  return value;
}

function validateAttachments(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) {
    throw queueInvalid('queued attachments must be an array of at most sixteen items');
  }
  const seen = new Set();
  return value.map((item) => {
    if (!isRecord(item)) throw queueInvalid('queued attachment must be an object');
    const keys = Object.keys(item);
    if (keys.length !== ATTACHMENT_KEYS.length || keys.some((key) => !ATTACHMENT_KEYS.includes(key))) {
      throw queueInvalid('queued attachment has an invalid field');
    }
    if (typeof item.upload_id !== 'string' || !UPLOAD_ID.test(item.upload_id) || seen.has(item.upload_id)) {
      throw queueInvalid('queued attachment upload_id is invalid');
    }
    if (!MIME_TYPES.has(item.mime_type)) throw queueInvalid('queued attachment mime_type is invalid');
    if (!validAttachmentFilename(item.filename)) throw queueInvalid('queued attachment filename is invalid');
    seen.add(item.upload_id);
    return Object.freeze({
      upload_id: item.upload_id,
      mime_type: item.mime_type,
      filename: item.filename,
    });
  });
}

function validateStoredSession(entry, seen) {
  if (!isRecord(entry) || typeof entry.sessionId !== 'string' || !entry.sessionId
    || seen.has(entry.sessionId) || !Array.isArray(entry.items) || entry.items.length > MAX_ITEMS_PER_SESSION) {
    throw storeInvalid('stored message queue session is invalid');
  }
  seen.add(entry.sessionId);
  const items = entry.items.map((item) => Object.freeze(validateStoredItem(item)));
  return { sessionId: entry.sessionId, items };
}

function validateStoredItem(value) {
  if (!isRecord(value)) throw storeInvalid('stored queued message is invalid');
  try {
    const content = validateContent(value.content);
    const attachments = Object.freeze(validateAttachments(value.attachments));
    requireExternalId(value.id, 'queued message id');
    requireExternalId(value.requestId, 'queued message requestId');
    if (!Number.isSafeInteger(value.createdAt) || value.createdAt <= 0) {
      throw storeInvalid('stored queued message timestamp is invalid');
    }
    if (!Number.isSafeInteger(value.attempts) || value.attempts < 0 || value.attempts > MAX_ATTEMPTS) {
      throw storeInvalid('stored queued message attempts are invalid');
    }
    if (value.lastError !== null && (typeof value.lastError !== 'string'
      || value.lastError.length > MAX_ERROR_LENGTH)) {
      throw storeInvalid('stored queued message error is invalid');
    }
    if (!['queued', 'failed'].includes(value.status)) {
      throw storeInvalid('stored queued message status is invalid');
    }
    return {
      id: value.id,
      requestId: value.requestId,
      content,
      attachments,
      createdAt: value.createdAt,
      attempts: value.attempts,
      lastError: value.lastError,
      status: value.status,
    };
  } catch (error) {
    if (error?.code === 'desktop_queue_store_invalid') throw error;
    throw storeInvalid('stored queued message is invalid');
  }
}

function publicItem(item) {
  return {
    id: item.id,
    content: item.content,
    attachments: item.attachments.map((attachment) => ({ ...attachment })),
    createdAt: item.createdAt,
    attempts: item.attempts,
    lastError: item.lastError,
    status: item.status,
  };
}

function copyItem(item) {
  return structuredClone(item);
}

function queueInvalid(message) {
  return new ContractError('desktop_queue_invalid', message);
}

function queueCapacity(message) {
  return new ContractError('desktop_queue_capacity', message, true, { httpStatus: 429 });
}

function storeInvalid(message) {
  return new ContractError('desktop_queue_store_invalid', message);
}

function boundedError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : null;
  const message = typeof error?.message === 'string' && error.message
    ? error.message : String(error ?? 'dispatch failed');
  const text = (code ? `${code}: ${message}` : message).replace(/\s+/gu, ' ').trim();
  return text.slice(0, MAX_ERROR_LENGTH) || 'queued message dispatch failed';
}
