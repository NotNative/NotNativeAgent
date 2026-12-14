// SPDX-License-Identifier: Apache-2.0
// The v2 event stream's consumer registry: who is subscribed, how a frame is
// written to them, and when a consumer is released. Split from `v2-events.js`
// so that module reads as the event vocabulary it publishes; connection
// lifecycle is a separate concern with its own failure modes.
import { sseOpen, sseFrame } from './protocol.js';
import { newId } from '../ids.js';

// Why a capacity bound rather than the write result: `res.write()` answers
// false when the socket buffer passes its high-water mark, which is normal
// backpressure during a long turn — the bytes are queued and will flush.
// Dropping such a consumer stranded the client's view of a turn that was still
// running. Only a queue that never drains is wedged.
const MAX_QUEUED_BYTES = 32 * 1024 * 1024;
const MAX_SUBSCRIBERS = 64;
const HEARTBEAT_INTERVAL_MS = 10_000;

/** Whether a consumer's socket has stopped draining. This is the only condition
 *  that justifies releasing it; a false write result is not. */
function wedged(res) {
  return (res.writableLength ?? 0) > MAX_QUEUED_BYTES;
}

/** The connected-v2 consumers, with the one rule that decides their lifetime.
 *
 *  Invariant: a wedged consumer is closed, not merely forgotten. Dropping it from
 *  the set alone leaves its response and socket alive, which understates the
 *  connections this stream owns. */
export function createV2Consumers({ heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS } = {}) {
  const subscribers = new Set();
  const drop = (res) => {
    subscribers.delete(res);
    try {
      res.destroy();
    } catch { /* the socket is already gone */ }
  };
  const write = (res, event) => {
    if (res.destroyed || res.writableEnded) {
      subscribers.delete(res);
      return;
    }
    try {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    catch {
      drop(res);
      return;
    }
    if (wedged(res)) drop(res);
  };
  const timer = setInterval(() => {
    for (const res of [...subscribers]) {
      if (res.destroyed || res.writableEnded) {
        subscribers.delete(res);
        continue;
      }
      try {
        res.write(': heartbeat\n\n');
      }
      catch {
        drop(res);
        continue;
      }
      if (wedged(res)) drop(res);
    }
  }, heartbeatIntervalMs);
  timer.unref();
  return {
    /** Admit one consumer and send it the opener frame.
     *
     *  Why created: every other event carries one, and the client reads a missing
     *  value as "now". Sending the real time keeps one envelope shape instead of
     *  a special case for the opener frame.
     *
     *  Why the write result is not checked: a false write on a brand-new socket is
     *  backpressure on an empty queue, not a dead peer. Only a socket that is gone
     *  or whose backlog is wedged is refused. */
    add(res) {
      if (subscribers.size >= MAX_SUBSCRIBERS) return false;
      sseOpen(res);
      sseFrame(res, { event: 'server.connected', data: JSON.stringify({
        id: newId('evt'), created: Date.now(), type: 'server.connected', data: {},
      }) });
      if (res.destroyed || res.writableEnded || wedged(res)) {
        drop(res);
        return true;
      }
      subscribers.add(res);
      res.on('close', () => subscribers.delete(res));
      return true;
    },
    publish(event) {
      for (const res of subscribers) write(res, event);
    },
    close() {
      clearInterval(timer);
      for (const res of subscribers) res.end();
      subscribers.clear();
    },
    size() {
      return subscribers.size;
    },
  };
}
