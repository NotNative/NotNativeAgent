// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';

const MAX_ENTRIES = 256;

/** The verdict for a route that has not been probed yet. Callers must compare it
 *  strictly: `false` means the route is known not to support the operation, while
 *  this sentinel means no verdict exists. Truthiness checks conflate the two. */
export const CAPABILITY_UNKNOWN = 'unknown';

export class CapabilityCache {
  #entries = new Map();

  get(resolution, operation, configVersion) {
    // Why: a get with an unusable route identity has no verdict to lend, so it answers
    // unknown instead of crashing the observation path that asked; record() fails fast
    // because a write with an unusable key is a caller bug worth naming.
    let key;
    try {
      key = keyFor(resolution, operation, configVersion);
    }
    catch (error) {
      if (error.code === 'capability_cache_invalid') return CAPABILITY_UNKNOWN;
      throw error;
    }
    const entry = this.#entries.get(key);
    if (!entry) return CAPABILITY_UNKNOWN;
    return this.#touch(entry.key, entry).supported;
  }

  record(resolution, operation, configVersion, supported) {
    // Why: the documented verdict space is boolean; anything else cached here would
    // later be handed back to callers that compare strictly and misinterpret it.
    if (typeof supported !== 'boolean') {
      throw new ContractError('capability_cache_invalid', 'capability verdict must be a boolean');
    }
    const key = keyFor(resolution, operation, configVersion);
    this.#touch(key, Object.freeze({ key, supported }));
    if (this.#entries.size > MAX_ENTRIES) this.#entries.delete(this.#entries.keys().next().value);
  }

  invalidate() {
    this.#entries.clear();
  }

  // Why: one place owns the recency contract (delete then re-insert), so a future
  // eviction change cannot be applied to one path and forgotten in the other.
  #touch(key, entry) {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry;
  }
}

function keyFor(resolution, operation, configVersion) {
  const profile = resolution?.profile;
  if (!profile || typeof profile.id !== 'string' || profile.id.length === 0
    || typeof operation !== 'string' || operation.length === 0) {
    throw new ContractError('capability_cache_invalid', 'capability key requires a resolved route identity');
  }
  return JSON.stringify([
    profile.id,
    // Why: JSON.stringify coerces undefined to null, so an endpoint that was never set
    // and one explicitly set to null would collide onto one key and lend this route a
    // verdict learned for another; absence is marked distinctly from null.
    profile.endpoint === undefined ? { absent: true } : profile.endpoint,
    resolution.model === undefined ? { absent: true } : resolution.model,
    operation, configVersion,
  ]);
}
