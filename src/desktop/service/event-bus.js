// SPDX-License-Identifier: Apache-2.0

const DEFAULT_RING = 2_000;
const HEARTBEAT_MS = 15_000;

export class DesktopEventBus {
  #subscribers = new Map();
  #tail = Promise.resolve();
  #nextSequence = 1;
  #nextSubscriber = 1;

  constructor(options = {}) {
    this.ringLimit = options.ringLimit ?? DEFAULT_RING;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.events = [];
  }

  get latestSequence() {
    return this.#nextSequence - 1;
  }

  publish(type, payload = {}) {
    const event = Object.freeze({
      sequence: this.#nextSequence,
      type,
      timestamp: Date.now(),
      ...payload,
    });
    this.#nextSequence += 1;
    this.events.push(event);
    while (this.events.length > this.ringLimit) this.events.shift();
    for (const subscriber of this.#subscribers.values()) {
      this.#deliver(subscriber, event);
    }
    return event;
  }

  subscribe(request, response, options = {}) {
    const cursor = parseCursor(options.cursor);
    const sessionId = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null;
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const subscriber = { response, sessionId, heartbeat: null };
    const id = this.#nextSubscriber;
    this.#nextSubscriber += 1;
    this.#subscribers.set(id, subscriber);
    if (cursor !== null) this.#replay(subscriber, cursor);
    response.write(': connected\n\n');
    subscriber.heartbeat = setInterval(() => {
      if (!response.writableEnded) response.write(': keepalive\n\n');
    }, this.heartbeatMs);
    const cleanup = () => {
      const current = this.#subscribers.get(id);
      if (!current) return;
      if (current.heartbeat !== null) clearInterval(current.heartbeat);
      this.#subscribers.delete(id);
    };
    request.on('close', cleanup);
    response.on('close', cleanup);
    response.on('error', cleanup);
    return cleanup;
  }

  closeAll() {
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.heartbeat !== null) clearInterval(subscriber.heartbeat);
      if (!subscriber.response.writableEnded) subscriber.response.end();
    }
    this.#subscribers.clear();
  }

  #replay(subscriber, cursor) {
    if (cursor < 0 || cursor > this.latestSequence) {
      this.#send(subscriber, 'resync', { sequence: this.latestSequence, reason: 'cursor_out_of_range' });
      return;
    }
    if (cursor === this.latestSequence) return;
    const oldest = this.events.length > 0 ? this.events[0].sequence : this.latestSequence + 1;
    if (cursor < oldest - 1) {
      this.#send(subscriber, 'resync', { sequence: this.latestSequence, reason: 'cursor_expired' });
      return;
    }
    for (const event of this.events) {
      if (event.sequence > cursor) this.#deliver(subscriber, event);
    }
  }

  #deliver(subscriber, event) {
    if (subscriber.sessionId && event.sessionId && event.sessionId !== subscriber.sessionId) return;
    this.#send(subscriber, event.type, event);
  }

  #send(subscriber, eventName, data) {
    if (subscriber.response.writableEnded) return;
    subscriber.response.write(`id: ${data.sequence ?? this.latestSequence}\n`);
    subscriber.response.write(`event: ${eventName}\n`);
    subscriber.response.write(`data: ${JSON.stringify(data)}\n\n`);
  }
}

function parseCursor(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value);
  if (!/^\d{1,15}$/u.test(text)) return -1;
  return Number(text);
}
