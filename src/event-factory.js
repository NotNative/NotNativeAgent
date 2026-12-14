// SPDX-License-Identifier: Apache-2.0
import { ContractError, newId } from './ids.js';
import { deepFreeze } from './values.js';

const EVENT_SCHEMA_VERSION = '1.0';
const SENSITIVE_CONTENT_CLASSIFICATION = 'sensitive_content';
const ENGINE_ORIGIN = 'engine';

export class EventFactory {
  #sequence = 0;

  constructor(runtimeId, sessionId) {
    this.runtimeId = runtimeId;
    this.sessionId = sessionId;
  }

  create(name, category, phase, correlation = {}, payload = {}, outcome = null) {
    correlation ??= {};
    payload ??= {};
    // Why: the identity triple is validated like the correlation — a misspelled name
    // or phase would otherwise persist into the hash-chained lifecycle journal.
    if (typeof name !== 'string' || !name || typeof category !== 'string' || !category
      || typeof phase !== 'string' || !phase
      || !correlation || typeof correlation !== 'object' || Array.isArray(correlation)
      || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ContractError('event_contract_invalid', 'event identity, correlation, and payload must be valid');
    }
    // Why: a non-cloneable payload must fail as the contract error, not as a raw
    // DataCloneError from structuredClone.
    let cloned;
    try {
      cloned = structuredClone(payload);
    } catch {
      throw new ContractError('event_contract_invalid', 'event payload must be structured-cloneable');
    }
    const immutablePayload = deepFreeze(cloned);
    this.#sequence += 1;
    return Object.freeze({
      schema_version: EVENT_SCHEMA_VERSION, event_id: newId('event'), event_name: name,
      timestamp: new Date().toISOString(), sequence: this.#sequence,
      runtime_id: this.runtimeId, session_id: this.sessionId,
      turn_id: correlation.turnId ?? null, step_id: correlation.stepId ?? null,
      attempt_id: correlation.attemptId ?? null,
      logical_request_id: correlation.logicalRequestId ?? null,
      tool_request_id: correlation.toolRequestId ?? null,
      category, phase, outcome, origin: correlation.origin ?? ENGINE_ORIGIN,
      privacy: Object.freeze({ payload: SENSITIVE_CONTENT_CLASSIFICATION }), payload: immutablePayload,
    });
  }
}

