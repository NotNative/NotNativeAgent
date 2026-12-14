// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';
import { validateCommand } from './contracts.js';

export class CanonicalIngress {
  #seen = new Map();

  constructor(engine, options = {}) {
    this.engine = engine;
    this.maxIdentities = options.maxIdentities ?? 4096;
    if (!Number.isSafeInteger(this.maxIdentities) || this.maxIdentities < 1) {
      throw new ContractError('ingress_capacity_invalid', 'idempotency capacity must be a positive integer');
    }
    this.interactive = options.interactive === true;
    this.questions = options.questions === true;
  }

  async submit(rawCommand, principal = 'stdio-host') {
    const started = this.start(rawCommand, principal);
    if (started.duplicate) return started.result;
    return started.operation;
  }

  // Starts a canonical command without making a transport wait for the whole
  // agent turn.  The integration compatibility API is deliberately asynchronous, but
  // it must still share this ingress's validation and idempotency window.
  start(rawCommand, principal = 'stdio-host') {
    const command = validateCommand(rawCommand, { interactive: this.interactive, questions: this.questions,
      contextWindowTokens: this.engine.lastContextMeasurement?.windowTokens ?? this.engine.active?.contextBudget?.windowTokens
        ?? this.engine.ingressContextWindowTokens ?? 65536 });
    const prior = this.#seen.get(command.request_id);
    if (prior) {
      return {
        duplicate: true,
        result: { accepted: false, duplicate: true, pending: !prior.settled },
      };
    }
    if (this.#seen.size >= this.maxIdentities) {
      // Invariant: pending commands cannot lose their identity. Settled outcomes,
      // including uncertain failures, remain duplicates while inside this bounded window.
      let evicted = false;
      for (const [requestId, entry] of this.#seen) {
        if (!entry.settled) continue;
        this.#seen.delete(requestId);
        evicted = true;
        break;
      }
      if (!evicted) throw new ContractError('ingress_capacity', 'idempotency window is full');
    }
    const operation = this.#route(command, principal);
    const entry = { operation, type: command.type, settled: false };
    this.#seen.set(command.request_id, entry);
    operation.then(() => {
      entry.settled = true;
    }, () => {
      entry.settled = true;
    });
    return { duplicate: false, operation };
  }

  async #route(command, principal) {
    if (command.type === 'submit') return this.engine.submit(command, principal);
    if (command.type === 'steer') {
      const manifest = this.engine.config.executionManifest;
      if (manifest !== null && (!Array.isArray(manifest?.allowedCapabilities)
        || !manifest.allowedCapabilities.includes('steering'))) {
        throw new ContractError('capability_not_allowed', 'the host execution manifest does not allow steering');
      }
      return this.engine.steer(command, principal);
    }
    if (command.type === 'cancel') return this.engine.cancel(command, principal);
    if (command.type === 'attachment_retry') return this.engine.retryAttachment(command, principal);
    if (command.type === 'attachment_remove') return this.engine.removeAttachment(command, principal);
    if (command.type === 'permission_decision') return this.engine.decidePermission(command, principal);
    if (command.type === 'question_response') return this.engine.decideQuestion(command, principal);
    if (command.type === 'question_decline') return this.engine.declineQuestion(command, principal);
    if (command.type === 'configuration_update') return this.engine.updateConfiguration(command, principal);
    if (command.type === 'shutdown') return this.engine.shutdown(command, principal);
    throw new ContractError('unsupported_control', `${command.type} is not accepted by canonical ingress`);
  }
}
