// SPDX-License-Identifier: Apache-2.0
import { dirname, resolve } from 'node:path';
import { SessionLock } from '../persistence/session-lock.js';

const CONSOLE_AUTHORITY_LOCK_ID = 'console-authority';
// Why: both codes mean "another owner holds the console pool" — a raced acquisition
// is the same contended outcome for the caller, not a hard failure.
const CONTENTION_CODES = new Set(['session_locked', 'session_lock_race']);

/** Serializes ownership of the durable Console tab pool across processes and concurrent local callers. */
export class ConsoleAuthority {
  #operation = Promise.resolve();
  #lock;
  #owned = false;

  constructor(path, lock) {
    // Injected locks let callers test the same ownership transitions without filesystem setup.
    // Why: resolved here — SessionLock anchors a relative root against process.cwd(),
    // so the pool identity must not depend on the host's working directory.
    this.#lock = lock ?? (path ? new SessionLock(resolve(dirname(path)), CONSOLE_AUTHORITY_LOCK_ID) : null);
    Object.defineProperty(this, 'owned', {
      get: () => this.#owned, enumerable: true, configurable: false,
    });
  }

  async acquire() {
    return this.#enqueue(() => this.#acquire());
  }

  async release() {
    return this.#enqueue(() => this.#release());
  }

  async #acquire() {
    if (this.#owned) return true;
    if (!this.#lock) {
      this.#owned = true;
      return true;
    }
    try {
      await this.#lock.acquire();
      this.#owned = true;
      return true;
    }
    catch (error) {
      if (!CONTENTION_CODES.has(error?.code)) throw error;
      this.#owned = false;
      return false;
    }
  }

  async #release() {
    if (!this.#owned) return undefined;
    try {
      return await this.#lock?.release();
    }
    finally {
      this.#owned = false;
    }
  }

  #enqueue(operation) {
    const pending = this.#operation.then(operation, operation);
    this.#operation = pending.catch(() => undefined);
    return pending;
  }
}
