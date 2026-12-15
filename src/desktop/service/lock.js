// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { SessionLock } from '../../persistence/session-lock.js';

export class DesktopServiceLock {
  constructor(root) {
    this.lock = new SessionLock(root, 'desktop-service');
    this.path = this.lock.path;
  }

  async acquire() {
    try {
      await this.lock.acquire();
    } catch (error) {
      if (error?.code === 'session_locked') {
        throw new ContractError('desktop_service_running', 'an NNA Desktop service already owns this data root');
      }
      throw error;
    }
  }

  async release() {
    await this.lock.release();
  }
}
