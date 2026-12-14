// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { ContractError } from '../ids.js';
import { canonicalJson } from '../canonical-json.js';
import { JournalStore, recoverJournal } from '../store.js';
import { retentionCompactionTarget, validateRetentionLimit } from './retention.js';
import { validReviewOutcome } from '../tools/tool-result-contract.js';

const DEFAULT_RETENTION_ENTRIES = 10_000;
const MAX_REPLAY_RECORDS = 1_000_000;
const MAX_REPLACEMENT_RECORDS = 100_000;
const MAX_COMPLETION_REQUESTS = 64;
export const REVIEW_DELIVERY_FAILED_FINGERPRINT = 'review_delivery_failed';

export class ReviewerLedger {
  #entries = new Map();
  #signatureCounts = new Map();
  #store = null;
  #tail = Promise.resolve();

  constructor(options) {
    this.retentionEntries = validateRetentionLimit(options.retentionEntries ?? DEFAULT_RETENTION_ENTRIES);
    if (options.durable) this.#store = new JournalStore(options.root, `${options.sessionId}.review`, {
      persistenceDeadlineMs: options.persistenceDeadlineMs,
      resumeRecordLimit: MAX_REPLACEMENT_RECORDS,
    });
  }

  async initialize() {
    return this.#serialize(async () => {
      if (!this.#store) return;
      try {
        const recovered = await this.#store.open();
        const replay = recovered.truncated ? await recoverJournal(this.#store.path) : recovered;
        if (replay.corruptTail || replay.records.length > MAX_REPLAY_RECORDS
          || replay.lastHash !== recovered.lastHash) {
          throw new ContractError('reviewer_ledger_corrupt', 'reviewer ledger has a corrupt tail');
        }
        for (const record of replay.records) this.#apply(record.type, record.payload);
        await this.#enforceRetention();
      } catch (error) {
        // Why: failed replay must release the journal handle before another recovery attempt.
        try {
          await this.#store.close();
        }
        catch (closeError) {
          error.cause ??= closeError;
        }
        throw error;
      }
    });
  }

  async propose(request, classification, causal = {}) {
    return this.#serialize(async () => {
      const existing = this.#entries.get(request.id);
      if (existing) return existing;
      const entry = {
        requestId: request.id, signature: operationSignature(request), toolName: request.toolName,
        targetFingerprint: fingerprint(targetIdentity(request)), classification,
        operationFingerprint: completionOperationFingerprint(request),
        turnId: boundedIdentity(causal.turnId), operatorRequestId: boundedIdentity(causal.operatorRequestId),
        decision: null, execution: null, repetition: this.#repetitionCount(request),
      };
      await this.#record('proposal', entry);
      this.#addEntry(entry);
      return entry;
    });
  }

  async commitDecision(requestId, decision) {
    return this.#serialize(async () => {
      const entry = this.#require(requestId);
      assertReviewerDecision(decision, 'reviewer_decision_invalid');
      if (entry.decision) return entry.decision;
      await this.#record('decision', { requestId, decision });
      entry.decision = decision;
      if (retentionSettled(entry)) {
        this.#markRecentlySettled(entry);
        await this.#enforceRetention();
      }
      return decision;
    });
  }

  async reconcileReviewFailure(requestId, denial) {
    return this.#serialize(async () => {
      assertReviewerDecision(denial, 'reviewer_decision_invalid');
      if (denial.outcome !== 'deny_with_guidance') {
        throw new ContractError('reviewer_decision_invalid', 'Review failure must deny execution');
      }
      const entry = this.#entries.get(requestId);
      // A failure before proposal has no ledger obligation to settle.
      if (!entry) return;
      if (!entry.decision) {
        await this.#record('decision', { requestId, decision: denial });
        entry.decision = denial;
      } else if (entry.decision.outcome === 'approve' && !entry.execution) {
        // The reviewer may finish after the event deadline. Its approval was never
        // delivered to the governor, so record that no execution was admitted.
        const execution = { decisionId: entry.decision.id, status: 'running', terminal: null };
        await this.#record('execution_started', { requestId, execution });
        entry.execution = execution;
        const terminal = { status: 'cancelled', effect_certainty: 'none',
          result_fingerprint: REVIEW_DELIVERY_FAILED_FINGERPRINT, elapsed_ms: 0, reason_code: denial.reasonCode };
        await this.#record('execution_terminal', { requestId, terminal });
        entry.execution.status = terminal.status;
        entry.execution.terminal = terminal;
      }
      if (retentionSettled(entry)) {
        this.#markRecentlySettled(entry);
        await this.#enforceRetention();
      }
    });
  }

  async commitOperatorDecision(requestId, decision) {
    return this.#serialize(async () => {
      const entry = this.#require(requestId);
      assertReviewerDecision(decision, 'reviewer_decision_invalid', true);
      if (entry.decision?.outcome !== 'escalate_to_operator') {
        throw new ContractError('operator_decision_unexpected', 'operator decision requires a committed escalation');
      }
      await this.#record('operator_decision', { requestId, decision });
      entry.decision = decision;
      if (retentionSettled(entry)) {
        this.#markRecentlySettled(entry);
        await this.#enforceRetention();
      }
      return decision;
    });
  }

  async executionStarted(requestId, decisionId) {
    return this.#serialize(async () => {
      const entry = this.#require(requestId);
      if (entry.execution) throw new ContractError('ledger_execution_duplicate', 'execution was already accounted');
      const execution = { decisionId, status: 'running', terminal: null };
      await this.#record('execution_started', { requestId, execution });
      entry.execution = execution;
    });
  }

  async settle(requestId, terminal) {
    return this.#serialize(async () => {
      const entry = this.#require(requestId);
      if (!entry.execution) throw new ContractError('ledger_start_missing', 'execution start is missing');
      if (entry.execution.terminal) return entry.execution.terminal;
      await this.#record('execution_terminal', { requestId, terminal });
      entry.execution.status = terminal.status;
      entry.execution.terminal = terminal;
      this.#markRecentlySettled(entry);
      await this.#enforceRetention();
      return terminal;
    });
  }

  execution(requestId) {
    const execution = this.#entries.get(requestId)?.execution;
    return execution ? Object.freeze({
      decisionId: execution.decisionId,
      status: execution.status,
      terminal: execution.terminal ? Object.freeze({ ...execution.terminal }) : null,
    }) : null;
  }

  summary(request, limit = 16) {
    const signature = operationSignature(request);
    return [...this.#entries.values()].filter((entry) => entry.signature === signature)
      .slice(-limit).map((entry) => ({
        classification: entry.classification.risk, decision: entry.decision?.outcome ?? null,
        reasonCode: entry.decision?.reasonCode ?? null,
        result: entry.execution?.terminal?.status ?? null, repetition: entry.repetition,
      }));
  }

  audit(limit = 100) {
    return [...this.#entries.values()].slice(-limit).map((entry) => ({
      request_id: entry.requestId, tool: entry.toolName,
      risk: entry.classification.risk, scope: entry.classification.scope,
      decision: entry.decision?.outcome ?? null, reason: entry.decision?.reasonCode ?? null,
      result: entry.execution?.terminal?.status ?? null,
      effect: entry.classification.effect, complexity: entry.classification.complexity,
      decision_provenance: entry.decision?.provenance ?? 'mandatory_reviewer',
      boundary_revalidation: entry.execution
        && entry.execution.terminal?.result_fingerprint !== REVIEW_DELIVERY_FAILED_FINGERPRINT
        ? 'passed' : 'not_executed',
      elapsed_ms: entry.execution?.terminal?.elapsed_ms ?? null,
      effect_certainty: entry.execution?.terminal?.effect_certainty ?? 'none',
      target_fingerprint: entry.targetFingerprint, repetition: entry.repetition,
    }));
  }

  completionState(options = {}) {
    const turnIds = boundedIdentitySet(options.turnIds, MAX_COMPLETION_REQUESTS + 1);
    const carriedTurnIds = boundedIdentitySet(options.carriedTurnIds);
    const requestIds = boundedIdentitySet(options.requestIds);
    const entries = [...this.#entries.values()];
    const latestSuccess = new Map();
    for (let index = 0; index < entries.length; index += 1) {
      if (confirmedExecution(entries[index])) latestSuccess.set(entries[index].operationFingerprint, index);
    }
    const selected = [];
    const unresolvedTurnIds = new Set();
    let unresolvedTurnIdsTruncated = false;
    let unresolvedCount = 0;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry.toolName === 'turn_finish' || (!turnIds.has(entry.turnId)
        && !requestIds.has(entry.requestId)
        && !(carriedTurnIds.has(entry.turnId) && carriableEntry(entry)))) continue;
      if (settledOutcome(entry) || (exactRetryReconciles(entry)
        && (latestSuccess.get(entry.operationFingerprint) ?? -1) > index)) continue;
      unresolvedCount += 1;
      const summary = completionEntry(entry);
      // Invariant: carry origin IDs must select the same obligations as carried
      // request IDs; a pending review cannot become a new turn's completion gate.
      if (carriableEntry(entry) && entry.turnId && !unresolvedTurnIds.has(entry.turnId)) {
        if (unresolvedTurnIds.size < MAX_COMPLETION_REQUESTS) unresolvedTurnIds.add(entry.turnId);
        else unresolvedTurnIdsTruncated = true;
      }
      if (selected.length < MAX_COMPLETION_REQUESTS) selected.push(summary);
    }
    return Object.freeze({
      schema: 'nna.reviewer-completion.v1', inspected_entries: entries.length,
      unresolved_count: unresolvedCount, unresolved_truncated: unresolvedCount > selected.length,
      unresolved_turn_ids: Object.freeze([...unresolvedTurnIds]),
      unresolved_turn_ids_truncated: unresolvedTurnIdsTruncated,
      unresolved: Object.freeze(selected),
    });
  }

  health() {
    return Object.freeze({
      status: 'ready', entries: this.#entries.size, durable: this.#store !== null,
      retention_entries: this.retentionEntries,
    });
  }

  async close() {
    return this.#serialize(() => this.#store?.close());
  }

  #serialize(operation) {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  #markRecentlySettled(entry) {
    this.#entries.delete(entry.requestId);
    this.#entries.set(entry.requestId, entry);
  }

  #repetitionCount(request) {
    const signature = operationSignature(request);
    return this.#signatureCounts.get(signature) ?? 0;
  }

  #addEntry(entry) {
    const replaced = this.#entries.get(entry.requestId);
    if (replaced) {
      const priorCount = this.#signatureCounts.get(replaced.signature) ?? 1;
      if (priorCount <= 1) this.#signatureCounts.delete(replaced.signature);
      else this.#signatureCounts.set(replaced.signature, priorCount - 1);
    }
    this.#entries.set(entry.requestId, entry);
    this.#signatureCounts.set(entry.signature, (this.#signatureCounts.get(entry.signature) ?? 0) + 1);
  }

  #require(requestId) {
    const entry = this.#entries.get(requestId);
    if (!entry) throw new ContractError('ledger_proposal_missing', 'reviewer proposal is missing');
    return entry;
  }

  async #record(type, payload) {
    if (this.#store) await this.#store.append(type, payload);
  }

  async #enforceRetention() {
    const entries = [...this.#entries.values()];
    const settled = entries.filter(retentionSettled);
    if (settled.length <= this.retentionEntries) return;
    const pendingRecordCount = entries.filter(entry => !retentionSettled(entry))
      .reduce((count, entry) => count + entryRecords(entry).length, 0);
    if (pendingRecordCount > MAX_REPLACEMENT_RECORDS) {
      throw new ContractError('reviewer_ledger_capacity', 'pending reviewer evidence exceeds the safe compaction bound');
    }
    const historical = new Set();
    let recordCount = pendingRecordCount;
    for (const entry of settled.toReversed()) {
      if (historical.size >= retentionCompactionTarget(this.retentionEntries)) break;
      const required = entryRecords(entry).length;
      if (recordCount + required > MAX_REPLACEMENT_RECORDS) break;
      historical.add(entry);
      recordCount += required;
    }
    const retained = entries.filter(entry => !retentionSettled(entry) || historical.has(entry));
    if (this.#store) await this.#store.replace(retained.flatMap(entryRecords));
    const retainedEntries = new Map(retained.map((entry) => [entry.requestId, entry]));
    const retainedSignatureCounts = new Map();
    for (const entry of retained) {
      retainedSignatureCounts.set(entry.signature, (retainedSignatureCounts.get(entry.signature) ?? 0) + 1);
    }
    this.#entries = retainedEntries;
    this.#signatureCounts = retainedSignatureCounts;
  }

  #apply(type, payload) {
    switch (type) {
      case 'proposal':
        payload.operationFingerprint ??= legacyCompletionFingerprint(payload);
        payload.turnId ??= null;
        payload.operatorRequestId ??= null;
        this.#addEntry(payload);
        break;
      case 'decision':
      case 'operator_decision': {
        const entry = this.#require(payload.requestId);
        assertReviewerDecision(payload.decision, 'reviewer_ledger_corrupt', type === 'operator_decision');
        entry.decision = payload.decision;
        if (retentionSettled(entry)) this.#markRecentlySettled(entry);
        break;
      }
      case 'execution_started':
        this.#require(payload.requestId).execution = payload.execution;
        break;
      case 'execution_terminal': {
        const execution = this.#require(payload.requestId).execution;
        if (!execution) {
          throw new ContractError('ledger_start_missing', 'execution terminal has no preceding execution start');
        }
        execution.status = payload.terminal.status;
        execution.terminal = payload.terminal;
        this.#markRecentlySettled(this.#require(payload.requestId));
        break;
      }
      default:
        throw new ContractError('reviewer_record_unknown', `unknown reviewer ledger record type: ${type}`);
    }
  }
}

function entryRecords(entry) {
  const records = [{ type: 'proposal', payload: {
    requestId: entry.requestId,
    signature: entry.signature,
    toolName: entry.toolName,
    targetFingerprint: entry.targetFingerprint,
    operationFingerprint: entry.operationFingerprint,
    turnId: entry.turnId,
    operatorRequestId: entry.operatorRequestId,
    classification: entry.classification,
    repetition: entry.repetition,
    decision: null,
    execution: null,
  } }];
  if (entry.decision) records.push({ type: 'decision', payload: { requestId: entry.requestId, decision: entry.decision } });
  if (entry.execution) {
    records.push({ type: 'execution_started', payload: {
      requestId: entry.requestId,
      execution: { decisionId: entry.execution.decisionId, status: 'running', terminal: null },
    } });
    if (entry.execution.terminal) records.push({
      type: 'execution_terminal', payload: { requestId: entry.requestId, terminal: entry.execution.terminal },
    });
  }
  return records;
}

export function requestDigest(request) {
  const value = {
    id: request.id, toolName: request.toolName, args: request.args,
    resolved: request.resolved, authorityId: request.authorityId,
    policyVersion: request.policyVersion, definitionVersion: request.definitionVersion,
  };
  return createHash('sha256').update(ledgerJson(value)).digest('hex');
}

export function operationSignature(request) {
  const value = {
    toolName: request.toolName, args: request.args, resolved: request.resolved,
    authorityId: request.authorityId, authorityVersion: request.authorityVersion,
    authorityRestrictionVersion: request.authorityRestrictionVersion ?? 0,
    stateRevision: request.stateRevision ?? 0,
    policyVersion: request.policyVersion,
    definitionVersion: request.definitionVersion,
  };
  return createHash('sha256').update(ledgerJson(value)).digest('hex');
}

function completionOperationFingerprint(request) {
  return fingerprint(ledgerJson({ toolName: request.toolName, args: request.args, target: targetIdentity(request) }));
}

function legacyCompletionFingerprint(entry) {
  // Compatibility: older durable entries have no causal completion identity. Keep them
  // auditable, but do not let incomplete historical data become a completion gate.
  return `legacy:${entry.requestId}`;
}

function boundedIdentity(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
}

function boundedIdentitySet(values, limit = MAX_COMPLETION_REQUESTS) {
  if (!Array.isArray(values)) return new Set();
  return new Set(values.slice(0, limit).map(boundedIdentity).filter(Boolean));
}

const DECISION_TERMINAL_OUTCOMES = new Set(['deny_with_guidance', 'hard_deny', 'escalate_to_operator']);
const RETENTION_TERMINAL_DECISIONS = new Set(['deny_with_guidance', 'hard_deny']);

function retentionSettled(entry) {
  // Invariant: a terminal result with a possible external effect still holds
  // completion open. Compaction must not erase that obligation.
  return confirmedExecution(entry)
    || entry.execution?.terminal?.effect_certainty === 'none'
    || !entry.execution && RETENTION_TERMINAL_DECISIONS.has(entry.decision?.outcome);
}

function confirmedExecution(entry) {
  const terminal = entry.execution?.terminal;
  return terminal?.status === 'succeeded' && ['completed', 'none'].includes(terminal.effect_certainty);
}

function exactRetryReconciles(entry) {
  // Why: repeating an unknown-effect command can apply its effect twice. A later
  // identical whole-file write establishes the requested final bytes; a later
  // shell, process, browser, or extension success does not establish what the
  // first invocation already changed.
  return entry.toolName === 'fs_write_text';
}

function carriableEntry(entry) {
  return entry.decision?.outcome === 'approve';
}

function settledOutcome(entry) {
  if (confirmedExecution(entry)) return true;
  // Why: a rejection or deferral is a final classification (ADR 0007). It remains audited
  // in this ledger, but it creates no continuation obligation the model could lawfully
  // settle — retrying a denied request is forbidden, so counting it as unresolved traps
  // the turn in retry-or-declare loops.
  if (!entry.execution && DECISION_TERMINAL_OUTCOMES.has(entry.decision?.outcome)) return true;
  const terminal = entry.execution?.terminal;
  // Why: any settled terminal with no possible effect is repair feedback, not unfinished
  // execution. Only a possible external effect may hold completion open.
  return terminal?.effect_certainty === 'none';
}

function completionEntry(entry) {
  const terminal = entry.execution?.terminal;
  const decision = entry.decision?.outcome ?? null;
  const state = !decision ? 'review_pending'
    : decision !== 'approve' ? 'not_approved'
      : !entry.execution ? 'not_executed'
        : !terminal ? 'running' : terminal.status;
  return Object.freeze({
    request_id: entry.requestId, origin_turn_id: entry.turnId, tool: entry.toolName,
    operation_fingerprint: entry.operationFingerprint, state,
    reason_code: terminal?.reason_code ?? entry.decision?.reasonCode ?? null,
    effect_certainty: terminal?.effect_certainty ?? 'none',
  });
}

function assertReviewerDecision(decision, code, operator = false) {
  // Invariant: an operator reply must settle the pending escalation, not defer it again.
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)
    || !validReviewOutcome(decision.outcome)
    || (operator && !['approve', 'deny_with_guidance'].includes(decision.outcome))) {
    throw new ContractError(code, 'Reviewer decision has an invalid outcome');
  }
}

function ledgerJson(value) {
  // Compatibility: the ledger's historical serializer accepted any primitive and
  // let JSON.stringify decide the text; keep that policy while sharing the
  // sorted-key walk. A cycle remains the only rejected shape.
  return canonicalJson(value, {
    maxDepth: Number.POSITIVE_INFINITY,
    onInvalid: (reason, current) => {
      if (reason === 'cycle') {
        throw new ContractError('reviewer_request_circular', 'reviewer request contains a circular reference');
      }
      // Why: JSON.stringify answers undefined (an array hole or a sparse slot) with the
      // value undefined, not text; in an array position JSON itself emits null, and the
      // serializer now refuses a textless rejection instead of splicing "undefined" in.
      return JSON.stringify(current) ?? 'null';
    },
  });
}

function fingerprint(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

function targetIdentity(request) {
  if (typeof request.resolved?.path === 'string') return request.resolved.path;
  return ledgerJson(request.resolved ?? request.args ?? { tool: request.toolName });
}
