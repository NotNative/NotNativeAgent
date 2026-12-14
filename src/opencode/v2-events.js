// SPDX-License-Identifier: Apache-2.0
import { newId } from '../ids.js';
import { createV2Consumers } from './v2-consumers.js';

// Compatibility: v2 uses native event data, not the v1 payload/sync envelopes.
// The published client defines this stream as live-only and does not replay it.
export function createV2Events(options = {}) {
  const consumers = createV2Consumers(options);
  return {
    subscribe(res) {
      return consumers.add(res);
    },
    emit(state, type, data, durable = true, version = 1) {
      const event = { id: newId('evt'), created: Date.now(), type, location: state.info.location, data };
      // Compatibility: the durable envelope carries the schema version the client
      // declares per type. Two tool events were raised to version 2; the rest of
      // the vocabulary is version 1, which is what a plain `durable` publishes.
      if (durable) event.durable = { aggregateID: state.info.id, seq: ++state.sequence, version };
      consumers.publish(event);
      return event;
    },
    close() {
      consumers.close();
    },
    subscriberCount() {
      return consumers.size();
    },
  };
}
