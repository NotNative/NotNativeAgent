// SPDX-License-Identifier: Apache-2.0
import { ContractError, newId } from './ids.js';
import { JournalStore, recoverJournal } from './store.js';
import { evidenceCheckpoint, evidenceEntry } from './governance/checkpoint.js';
import { retentionCompactionTarget, validateRetentionLimit } from './persistence/retention.js';
import {
  assertEvidenceTransition, governanceFingerprint, normalizeGovernanceDecision,
  normalizeGovernanceEvidence, normalizeGovernanceTerminal,
} from './governance/contracts.js';

const DEFAULT_RETENTION_ENTRIES = 20_000;
const MINIMUM_RESUME_RECORDS = 10_000;
const MAX_AUDIT_ENTRIES = 1_000;
const DEFAULT_AUDIT_ENTRIES = 100;
const MAX_GOVERNANCE_ATTRIBUTES = 32;
const POLICY_TRANSITION_REASON = 'policy_transition';
const ACTION_AUTHORIZATION_DOMAIN = 'action_authorization';
const GUIDANCE_PROMOTION_DOMAIN = 'guidance_promotion';
const LEARNING_PROMOTION_DOMAIN = 'learning_promotion';
const QUARANTINED_STATE = 'quarantined';
const CONFLICTING_STATE = 'conflicting';
const APPROVED_OUTCOMES = Object.freeze(['approve', 'admit', 'promote']);
const DENIED_OUTCOMES = Object.freeze(['deny_with_guidance', 'hard_deny', 'reject', 'quarantine']);

export class GovernanceEngine {
  #evidence = new Map();
  #decisions = new Map();
  #authorizationPins = new Map();
  #store = null;
  #journalRecords = 0;

  constructor(options) {
    this.telemetry = options.telemetry ?? null;
    this.sessionId = options.sessionId;
    this.retentionEntries = validateRetentionLimit(options.retentionEntries ?? DEFAULT_RETENTION_ENTRIES, 25_000);
    if (options.durable) this.#store = new JournalStore(options.root, `${this.sessionId}.governance`, {
      persistenceDeadlineMs: options.persistenceDeadlineMs,
      resumeRecordLimit: Math.max(this.retentionEntries * 4, MINIMUM_RESUME_RECORDS),
    });
  }

  async initialize() {
    if (!this.#store) return this.health();
    let recovered = await this.#store.open();
    // Compatibility: legacy transition-heavy journals need a bounded genesis scan,
    // not replay of a tail whose registrations and decisions may have been omitted.
    if (recovered.truncated) recovered = await recoverJournal(this.#store.path);
    if (recovered.corruptTail) {
      throw new ContractError('governance_journal_corrupt', 'governance journal has a corrupt tail');
    }
    for (const record of recovered.records) this.#apply(record.type, record.payload);
    this.#journalRecords = recovered.records.length;
    await this.#enforceRetention();
    return this.health();
  }

  async registerEvidence(input) {
    return this.#registerEvidence(input);
  }

  async #registerEvidence(input, deferRetention = false) {
    const evidence = normalizeGovernanceEvidence({ ...input, id: input.id ?? newId('evidence') });
    const existing = this.#evidence.get(evidence.id);
    if (existing) {
      if (governanceFingerprint(existing.registration) !== governanceFingerprint(evidence)) {
        return this.#recoverEvidenceDrift(evidence);
      }
      return existing.record;
    }
    this.#assertEvidenceCapacity(evidence.id);
    await this.#record('evidence_registered', { evidence });
    this.#evidence.set(evidence.id, evidenceEntry(evidence));
    this.#telemetry('governance.evidence', 'succeeded', evidence, { evidence_id: evidence.id });
    if (!deferRetention) await this.#enforceRetention(evidence.id);
    return evidence;
  }

  async transitionEvidence(id, state, detail = {}) {
    const entry = this.#requireEvidence(id);
    assertEvidenceTransition(entry.record.state, state);
    const transition = Object.freeze({
      id, from: entry.record.state, to: state, at: Date.now(),
      reasonCode: detail.reasonCode ?? POLICY_TRANSITION_REASON,
      evidenceRefs: Object.freeze([...(detail.evidenceRefs ?? [])]),
    });
    await this.#record('evidence_transitioned', { transition });
    this.#apply('evidence_transitioned', { transition });
    this.#telemetry('governance.evidence', 'succeeded', transition, { evidence_id: id, reason_code: transition.reasonCode });
    await this.#enforceRetention(id);
    return this.#evidence.get(id).record;
  }

  async decide(input) {
    const decision = normalizeGovernanceDecision({ ...input, id: input.id ?? newId('governance_decision') });
    const existing = this.#decisions.get(decision.id);
    if (existing) {
      if (governanceFingerprint(existing.record) !== governanceFingerprint(decision)) {
        return this.#recoverDecisionDrift(decision);
      }
      return existing.record;
    }
    for (const evidenceId of decision.evidenceRefs) this.#requireEvidence(evidenceId);
    this.#assertPendingCapacity(decision);
    await this.#record('decision_committed', { decision });
    this.#decisions.set(decision.id, { record: decision, terminal: null });
    this.#telemetry('governance.decision', decisionStatus(decision.outcome), decision, {
      governance_decision_id: decision.id, reason_code: decision.reasonCode,
    });
    await this.#enforceRetention();
    return decision;
  }

  async settleDecision(id, input) {
    const entry = this.#requireDecision(id);
    if (entry.terminal) return entry.terminal;
    const terminal = normalizeGovernanceTerminal(input);
    await this.#record('decision_settled', { id, terminal });
    entry.terminal = terminal;
    this.#telemetry('governance.effect', terminalStatus(terminal.status), terminal, {
      governance_decision_id: id, reason_code: terminal.reasonCode,
    });
    await this.#enforceRetention();
    return terminal;
  }

  async recordAuthorization(request, decision, context = {}) {
    const scope = { kind: 'workspace', fingerprint: governanceFingerprint(request.workspaceRoot) };
    const requestEvidenceInput = {
      id: `evidence:request:${request.id}`, kind: 'tool_request', origin: 'runtime', trust: 'observed',
      state: 'active', freshness: 'current', conflict: 'none', sourceRef: request.id,
      sourceFingerprint: decision.requestDigest, contentFingerprint: decision.requestDigest,
      scope, observedAt: request.createdAt,
      attributes: { tool_name: request.toolName, side_effect: context.definition?.sideEffect ?? 'unknown' },
    };
    const authorityMaterial = governanceFingerprint(JSON.stringify({
      id: decision.authorityId,
      version: decision.authorityVersion,
      restrictionVersion: decision.authorityRestrictionVersion,
      intent: context.authority?.intent ?? [],
      mission: context.authority?.mission ?? null,
      complete: context.authority?.complete ?? null,
    }));
    const authorityEvidenceInput = {
      id: `evidence:authority:${governanceFingerprint(`${request.id}:${decision.authorityId}:${decision.authorityVersion}:${decision.authorityRestrictionVersion}:${authorityMaterial}`)}`,
      kind: 'authenticated_intent', origin: 'operator', trust: 'authority',
      state: 'active', freshness: 'current', conflict: 'none',
      sourceRef: decision.authorityId, sourceFingerprint: authorityMaterial,
      contentFingerprint: authorityMaterial, scope, observedAt: request.createdAt,
      attributes: {
        authority_version: decision.authorityVersion,
        restriction_version: decision.authorityRestrictionVersion,
        complete: context.authority?.complete ?? null,
      },
    };
    return this.#commitAuthorizationEvidence(request, decision, requestEvidenceInput, authorityEvidenceInput);
  }

  async #commitAuthorizationEvidence(request, decision, requestEvidenceInput, authorityEvidenceInput) {
    // Invariant: both evidence records remain available until their decision is
    // committed, even if retention runs during another asynchronous operation.
    this.#pinAuthorizationEvidence(requestEvidenceInput.id);
    this.#pinAuthorizationEvidence(authorityEvidenceInput.id);
    const actualPins = new Set();
    try {
      const requestEvidence = await this.#registerEvidence(requestEvidenceInput, true);
      this.#pinAuthorizationEvidence(requestEvidence.id);
      actualPins.add(requestEvidence.id);
      const authorityEvidence = await this.#registerEvidence(authorityEvidenceInput, true);
      this.#pinAuthorizationEvidence(authorityEvidence.id);
      actualPins.add(authorityEvidence.id);
      return await this.decide({
        id: decision.id,
        domain: ACTION_AUTHORIZATION_DOMAIN,
        subjectRef: request.id,
        subjectFingerprint: decision.requestDigest,
        outcome: decision.outcome,
        reasonCode: decision.reasonCode,
        policyVersion: String(decision.policyVersion),
        evidenceRefs: [requestEvidence.id, authorityEvidence.id],
        authorityRefs: [authorityEvidence.id],
        decidedAt: decision.committedAt,
        expiresAt: decision.expiresAt,
        attributes: {
          tool_name: request.toolName,
          authority_version: decision.authorityVersion,
          restriction_version: decision.authorityRestrictionVersion,
        },
      });
    } finally {
      this.#unpinAuthorizationEvidence(requestEvidenceInput.id);
      this.#unpinAuthorizationEvidence(authorityEvidenceInput.id);
      for (const id of actualPins) this.#unpinAuthorizationEvidence(id);
      await this.#enforceRetention();
    }
  }

  #pinAuthorizationEvidence(id) {
    this.#authorizationPins.set(id, (this.#authorizationPins.get(id) ?? 0) + 1);
  }

  #unpinAuthorizationEvidence(id) {
    const remaining = this.#authorizationPins.get(id) - 1;
    if (remaining > 0) this.#authorizationPins.set(id, remaining);
    else this.#authorizationPins.delete(id);
  }

  evidence(id) {
    return this.#evidence.get(id)?.record ?? null;
  }
  evidenceBySource(sourceRef) {
    return Object.freeze([...this.#evidence.values()]
      .map((entry) => entry.record).filter((record) => record.sourceRef === sourceRef));
  }
  decision(id) {
    return this.#decisions.get(id)?.record ?? null;
  }

  audit(limit = DEFAULT_AUDIT_ENTRIES) {
    const bounded = Number.isSafeInteger(limit)
      ? Math.max(1, Math.min(MAX_AUDIT_ENTRIES, limit))
      : DEFAULT_AUDIT_ENTRIES;
    return Object.freeze([...this.#decisions.values()].slice(-bounded).map((entry) => Object.freeze({
      ...entry.record, terminal: entry.terminal,
    })));
  }

  health() {
    const states = {};
    const kinds = {};
    const domains = {};
    const outcomes = {};
    let unsettled = 0;
    let uncertainEffects = 0;
    for (const entry of this.#evidence.values()) states[entry.record.state] = (states[entry.record.state] ?? 0) + 1;
    for (const entry of this.#evidence.values()) kinds[entry.record.kind] = (kinds[entry.record.kind] ?? 0) + 1;
    for (const entry of this.#decisions.values()) {
      domains[entry.record.domain] = (domains[entry.record.domain] ?? 0) + 1;
      outcomes[entry.record.outcome] = (outcomes[entry.record.outcome] ?? 0) + 1;
      if (!entry.terminal) {
        if (settlementRequired(entry.record)) unsettled += 1;
      } else if (entry.terminal.effectCertainty === 'unknown' || entry.terminal.status === 'unknown_effect') {
        uncertainEffects += 1;
      }
    }
    const pendingEvidence = [...this.#evidence.values()].filter((entry) =>
      entry.record.state === QUARANTINED_STATE && entry.record.kind === 'improvement_candidate').length;
    const attentionEvidence = (states[QUARANTINED_STATE] ?? 0) - pendingEvidence
      + (states[CONFLICTING_STATE] ?? 0);
    return Object.freeze({
      status: attentionEvidence > 0 || uncertainEffects > 0 || unsettled > 0 ? 'attention' : 'ready',
      durable: this.#store !== null, evidence: this.#evidence.size,
      decisions: this.#decisions.size, evidence_states: Object.freeze(states),
      evidence_kinds: Object.freeze(kinds), decisions_by_domain: Object.freeze(domains),
      decision_outcomes: Object.freeze(outcomes), unsettled_decisions: unsettled,
      uncertain_effects: uncertainEffects, attention_evidence: attentionEvidence,
      pending_evidence: pendingEvidence,
      retention_entries: this.retentionEntries,
    });
  }

  async close() {
    await this.#store?.close();
  }

  // Identity reuse with different content is a drift, but throwing here left the
  // session permanently unrecoverable: the durable journal replays the original
  // record forever, so every later turn that recomputes the same deterministic id
  // failed again. Instead, rebase the drifted record onto a replacement id derived
  // from (original id, content) — deterministic, so a retried turn converges on the
  // same record — and keep the collision auditable via supersedes, the suspected
  // conflict marker, and a recovered telemetry event. The original record is never
  // mutated.
  async #recoverEvidenceDrift(evidence) {
    const driftId = `evidence:drift:${governanceFingerprint(`${evidence.id}:${governanceFingerprint(evidence)}`)}`;
    this.#telemetry('governance.evidence', 'recovered', evidence, {
      evidence_id: driftId, reason_code: 'governance_evidence_drift',
    });
    return this.registerEvidence({
      ...evidence,
      id: driftId,
      conflict: evidence.conflict === 'none' ? 'suspected' : evidence.conflict,
      supersedes: [...evidence.supersedes.slice(-63), evidence.id],
    });
  }

  async #recoverDecisionDrift(decision) {
    const driftId = `governance_decision:drift:${governanceFingerprint(`${decision.id}:${governanceFingerprint(decision)}`)}`;
    this.#telemetry('governance.decision', 'recovered', decision, {
      governance_decision_id: driftId, reason_code: 'governance_decision_drift',
    });
    const retainedAttributes = Object.entries(decision.attributes)
      .filter(([key]) => key !== 'drift_of')
      .slice(0, MAX_GOVERNANCE_ATTRIBUTES - 1);
    const attributes = { ...Object.fromEntries(retainedAttributes), drift_of: decision.id };
    return this.decide({ ...decision, id: driftId, attributes });
  }

  #requireEvidence(id) {
    const entry = this.#evidence.get(id);
    if (!entry) throw new ContractError('governance_evidence_missing', 'referenced evidence does not exist');
    return entry;
  }

  #requireDecision(id) {
    const entry = this.#decisions.get(id);
    if (!entry) throw new ContractError('governance_decision_missing', 'governance decision does not exist');
    return entry;
  }

  #retentionRecordCap() {
    // Security: reserve journal headroom for the terminal record of each pending
    // decision and for registrations in progress before their next checkpoint.
    const resumeLimit = this.#store?.resumeRecordLimit ?? Math.max(this.retentionEntries * 4, MINIMUM_RESUME_RECORDS);
    return Math.min(this.retentionEntries * 2 + 256, resumeLimit - 256);
  }

  #pendingFootprint() {
    const pending = [...this.#decisions.values()]
      .filter((entry) => !entry.terminal && settlementRequired(entry.record))
      .map((entry) => entry.record);
    const refs = new Set(pending.flatMap((entry) => entry.evidenceRefs));
    return { pending, refs };
  }

  #assertEvidenceCapacity(id) {
    const { pending, refs } = this.#pendingFootprint();
    for (const pin of this.#authorizationPins.keys()) refs.add(pin);
    const newest = [...this.#decisions.values()].at(-1);
    const newestProtected = newest && !pending.some((entry) => entry.id === newest.record.id);
    if (newestProtected) {
      for (const ref of newest.record.evidenceRefs) refs.add(ref);
    }
    refs.add(id);
    if (refs.size + pending.length * 2
      + (newestProtected ? 1 + Number(Boolean(newest.terminal)) : 0) > this.#retentionRecordCap()) {
      throw new ContractError('governance_pending_capacity', 'unsettled governance decisions have reached the durable retention capacity');
    }
  }

  #assertPendingCapacity(decision) {
    const { pending, refs } = this.#pendingFootprint();
    for (const pin of this.#authorizationPins.keys()) refs.add(pin);
    for (const id of decision.evidenceRefs) refs.add(id);
    const decisionRecords = settlementRequired(decision) ? 2 : 1;
    if (refs.size + pending.length * 2 + decisionRecords > this.#retentionRecordCap()) {
      throw new ContractError('governance_pending_capacity', 'unsettled governance decisions have reached the durable retention capacity');
    }
  }

  async #record(type, payload) {
    if (this.#store) await this.#store.append(type, payload);
    this.#journalRecords += 1;
  }

  #apply(type, payload) {
    switch (type) {
      case 'evidence_registered':
        this.#evidence.set(payload.evidence.id, evidenceEntry(payload.evidence));
        break;
      case 'evidence_checkpoint':
        this.#evidence.set(payload.evidence.id, evidenceEntry(payload.evidence, payload.lifecycle ?? {}));
        break;
      case 'evidence_transitioned': {
        const entry = this.#requireEvidence(payload.transition.id);
        if (payload.transition.from !== entry.record.state) {
          throw new ContractError('governance_evidence_transition_invalid', 'transition source differs from evidence state');
        }
        assertEvidenceTransition(entry.record.state, payload.transition.to);
        entry.transitionCount += 1;
        entry.transitionFingerprint = governanceFingerprint([entry.transitionFingerprint, payload.transition]);
        entry.record = Object.freeze({ ...entry.record, state: payload.transition.to });
        break;
      }
      case 'decision_committed':
        this.#decisions.set(payload.decision.id, { record: payload.decision, terminal: null });
        break;
      case 'decision_settled':
        this.#requireDecision(payload.id).terminal = payload.terminal;
        break;
      default:
        throw new ContractError('governance_record_unknown', `unknown governance record type: ${type}`);
    }
  }

  async #enforceRetention(pinnedEvidenceId = null) {
    const total = this.#evidence.size + this.#decisions.size;
    const checkpointLimit = Math.max(this.retentionEntries * 3, MINIMUM_RESUME_RECORDS - 1_000);
    if (total <= this.retentionEntries) {
      if (this.#journalRecords >= checkpointLimit) {
        await this.#checkpoint([...this.#evidence.values()], [...this.#decisions.values()]);
      }
      return;
    }
    const retentionTarget = retentionCompactionTarget(this.retentionEntries);
    const allDecisions = [...this.#decisions.values()];
    const requiredEvidence = new Set([
      ...(pinnedEvidenceId ? [pinnedEvidenceId] : []), ...this.#authorizationPins.keys(),
    ]);
    // Invariant: an approval that can still acquire an effect cannot lose its
    // decision or causal evidence merely because newer history arrived.
    const pending = allDecisions.filter((entry) => !entry.terminal && settlementRequired(entry.record));
    const newest = allDecisions.at(-1);
    const retained = new Set([...pending, ...(newest ? [newest] : [])]);
    for (const entry of pending) {
      for (const id of entry.record.evidenceRefs) requiredEvidence.add(id);
    }
    if (newest) {
      for (const id of newest.record.evidenceRefs) requiredEvidence.add(id);
    }
    let selectedRecordCount = [...retained].reduce((count, entry) => count + 1 + Number(Boolean(entry.terminal)), 0);
    if (requiredEvidence.size + pending.length * 2
      + (newest && !pending.includes(newest) ? 1 + Number(Boolean(newest.terminal)) : 0) > this.#retentionRecordCap()) {
      throw new ContractError('governance_pending_capacity', 'unsettled governance decisions exceed durable retention capacity');
    }
    for (let index = allDecisions.length - 1; index >= 0; index -= 1) {
      const candidate = allDecisions[index];
      if (retained.has(candidate)) continue;
      const additions = candidate.record.evidenceRefs
        .filter((id) => !requiredEvidence.has(id));
      // Invariant: a just-committed decision remains settleable with its evidence,
      // even when that one chain exceeds the configured history target.
      const candidateRecords = selectedRecordCount + requiredEvidence.size + additions.length
        + 1 + Number(Boolean(candidate.terminal));
      if (candidateRecords > this.#retentionRecordCap()
        || (retained.size > 0 && candidateRecords > retentionTarget)) continue;
      retained.add(candidate);
      selectedRecordCount += 1 + Number(Boolean(candidate.terminal));
      for (const id of additions) requiredEvidence.add(id);
    }
    const retainedDecisions = allDecisions.filter((entry) => retained.has(entry));
    const evidenceBudget = retentionTarget - selectedRecordCount;
    const allEvidence = [...this.#evidence.values()];
    const optional = allEvidence.filter((entry) => !requiredEvidence.has(entry.record.id));
    const optionalBudget = Math.max(0, evidenceBudget - requiredEvidence.size);
    const retainedIds = new Set([
      ...requiredEvidence,
      ...(optionalBudget > 0 ? optional.slice(-optionalBudget) : []).map((entry) => entry.record.id),
    ]);
    const evidence = allEvidence.filter((entry) => retainedIds.has(entry.record.id));
    await this.#checkpoint(evidence, retainedDecisions);
    this.#evidence = new Map(evidence.map((entry) => [entry.record.id, entry]));
    this.#decisions = new Map(retainedDecisions.map((entry) => [entry.record.id, entry]));
  }

  async #checkpoint(evidence, decisions) {
    const records = [...evidence.map(evidenceCheckpoint), ...decisions.flatMap(decisionRecords)];
    if (this.#store) await this.#store.replace(records);
    this.#journalRecords = records.length;
    this.#telemetry('governance.checkpoint', 'succeeded', {
      retained_evidence: evidence.length, retained_decisions: decisions.length,
      records: records.length, transition_history: 'fingerprinted_checkpoint',
    }, {});
  }

  #telemetry(event, status, payload, correlation) {
    this.telemetry?.record(event, status, payload, correlation);
  }
}

function decisionRecords(entry) {
  const records = [{ type: 'decision_committed', payload: { decision: entry.record } }];
  if (entry.terminal) records.push({ type: 'decision_settled', payload: { id: entry.record.id, terminal: entry.terminal } });
  return records;
}

function decisionStatus(outcome) {
  return APPROVED_OUTCOMES.includes(outcome) ? 'succeeded'
    : DENIED_OUTCOMES.includes(outcome) ? 'denied' : 'skipped';
}

function terminalStatus(status) {
  if (status === 'applied') return 'succeeded';
  if (status === 'not_applied') return 'skipped';
  return status;
}

function settlementRequired(decision) {
  // Invariant: a denial or escalation is a final authorization classification;
  // only an approval may proceed to execution and acquire a terminal effect.
  if (decision.domain === ACTION_AUTHORIZATION_DOMAIN) return decision.outcome === 'approve';
  return [GUIDANCE_PROMOTION_DOMAIN, LEARNING_PROMOTION_DOMAIN].includes(decision.domain)
    && decision.outcome === 'promote';
}
