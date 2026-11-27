// SPDX-License-Identifier: Apache-2.0
import { governanceFingerprint } from './governance/contracts.js';
import { ContractError } from './ids.js';

const MEMORY_ELIGIBILITY_DOMAIN = 'memory_eligibility';
const NNM_RECONCILIATION_POLICY = 'nnm-reconciliation/1';
const NNM_HYGIENE_POLICY = 'nnm-hygiene/1';
// Why: named — the status vocabulary is re-encoded in the allow-list, the outcome
// mapping and the reason-code interpolation; adding a status must be one edit.
const NNM_RECEIPT_STATUSES = Object.freeze(['completed', 'partial', 'skipped', 'failed']);
const NNM_COUNT_FIELDS = Object.freeze(['stored', 'facts_stored', 'relationships_stored', 'candidates']);
const MAX_TURN_ID_CHARS = 504;
// Why: pinned ISO-8601 with an explicit zone and a sane range — Date.parse accepted
// loose and locale forms (the same logical event hashing differently per producer),
// rejected epoch numbers, and passed pre-1970 or far-future values that only failed
// later with the wrong contract code.
// Why: fraction digits 1-6 and an explicit zone (Z or offset) — the receipt producer's
// own format is e.g. 2026-10-22T10:11:12.123456+00:00 (pinned by
// nnm-governance-receipts.test.js); a Z-only pattern would reject valid receipts while
// Date.parse alone accepted loose and locale forms.
const RECEIPT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;
const MAX_CATEGORIES = 64;

/** Admit one validated NNM turn-analysis receipt into durable governance evidence. */
export async function admitNnmReceipt(engine, receipt, workspaceRoot) {
  const completedAt = validateReceipt(receipt, workspaceRoot, 'nnm_receipt_invalid');
  if (typeof receipt.turn_id !== 'string' || receipt.turn_id.length === 0 || receipt.turn_id.length > MAX_TURN_ID_CHARS
    || !NNM_RECEIPT_STATUSES.includes(receipt.status)
    || NNM_COUNT_FIELDS.some((key) => !Number.isSafeInteger(receipt[key]) || receipt[key] < 0)
    || typeof receipt.summary_stored !== 'boolean') {
    throw new ContractError('nnm_receipt_invalid', 'NNM turn-analysis receipt fields are invalid');
  }
  const completed = receipt.status === 'completed';
  const skipped = receipt.status === 'skipped';
  return commitAdmission(engine, {
    evidence: hookEvidence(`evidence:nnm-receipt:${receipt.receipt_id}`, 'nnm_turn_analysis_receipt',
      `nnm:${receipt.receipt_id}`, receipt, workspaceRoot, completedAt, {
        stored: receipt.stored, facts_stored: receipt.facts_stored,
        relationships_stored: receipt.relationships_stored, candidates: receipt.candidates,
        summary_stored: receipt.summary_stored, analysis_status: receipt.status,
      }),
    decision: {
      id: `governance:nnm-receipt:${receipt.receipt_id}`, domain: MEMORY_ELIGIBILITY_DOMAIN,
      // Why: bounded — subjectRef embeds the turn id and must stay under the
      // governance reference-byte ceiling; an over-long id otherwise escapes as a
      // governance_* code the coordinator cannot classify.
      subjectRef: `turn:${receipt.turn_id}`, subjectFingerprint: receipt.receipt_id,
      outcome: completed ? 'admit' : 'defer',
      reasonCode: completed ? 'nnm_effect_receipt_verified' : `nnm_receipt_${receipt.status}`,
      policyVersion: NNM_RECONCILIATION_POLICY,
      authorityRefs: [], decidedAt: completedAt, expiresAt: null,
      attributes: { stored: receipt.stored, candidates: receipt.candidates, analysis_status: receipt.status },
    },
    terminal: {
      status: completed ? 'applied' : (skipped ? 'not_applied' : 'unknown_effect'),
      effectCertainty: completed ? 'completed' : (skipped ? 'none' : 'unknown'),
      resultFingerprint: receipt.receipt_id,
      reasonCode: completed ? 'nnm_effects_attributed' : `nnm_receipt_${receipt.status}`,
    },
  });
}

/** Admit one validated NNM hygiene receipt and return its governance evidence. */
export async function admitHygieneReceipt(engine, receipt, workspaceRoot) {
  const completedAt = validateReceipt(receipt, workspaceRoot, 'nnm_hygiene_receipt_invalid');
  if (!Number.isSafeInteger(receipt.candidates) || receipt.candidates < 0) {
    throw new ContractError('nnm_hygiene_receipt_invalid', 'NNM hygiene receipt candidate count is invalid');
  }
  if (!isRecord(receipt.categories) || Object.keys(receipt.categories).length > MAX_CATEGORIES
    || Object.values(receipt.categories).some((count) => !Number.isSafeInteger(count) || count < 0)) {
    // Why: validate here — governanceFingerprint on an unvalidated categories payload
    // (cycles, non-finite numbers, oversize) fails with governance_fingerprint_invalid,
    // a code the coordinator cannot classify as a terminal optional-receipt defect.
    throw new ContractError('nnm_hygiene_receipt_invalid', 'NNM hygiene receipt categories are invalid');
  }
  return commitAdmission(engine, {
    evidence: hookEvidence(`evidence:nnm-hygiene:${receipt.receipt_id}`, 'nnm_hygiene_receipt',
      `nnm-hygiene:${receipt.receipt_id}`, receipt, workspaceRoot, completedAt, {
        candidates: receipt.candidates,
        categories_fingerprint: governanceFingerprint(receipt.categories),
      }),
    decision: {
      id: `governance:nnm-hygiene:${receipt.receipt_id}`, domain: MEMORY_ELIGIBILITY_DOMAIN,
      subjectRef: `nnm-hygiene:${receipt.receipt_id}`, subjectFingerprint: receipt.receipt_id,
      outcome: receipt.candidates > 0 ? 'defer' : 'admit',
      reasonCode: receipt.candidates > 0 ? 'hygiene_review_required' : 'hygiene_no_candidates',
      policyVersion: NNM_HYGIENE_POLICY, authorityRefs: [], decidedAt: completedAt, expiresAt: null,
      attributes: { candidates: receipt.candidates },
    },
    terminal: {
      status: 'applied', effectCertainty: 'completed', resultFingerprint: receipt.receipt_id,
      reasonCode: 'hygiene_scan_attributed',
    },
  });
}

// Why: one scaffold — both admission paths share the identical hook-sourced evidence
// preamble and workspace scope, so a change to trust or scope semantics is one edit.
// The scope fingerprint hashes the raw workspaceRoot on purpose: callers pass
// config.workspaceRoot un-normalised, and two textual spellings of one directory
// deliberately stay two scopes until the runtime normalizes the root itself.
function hookEvidence(id, kind, sourceRef, receipt, workspaceRoot, observedAt, attributes) {
  return {
    id, kind, origin: 'hook', trust: 'observed',
    state: 'active', freshness: 'current', conflict: 'none', sourceRef,
    sourceFingerprint: receipt.receipt_id, contentFingerprint: governanceFingerprint(receipt),
    scope: { kind: 'workspace', fingerprint: governanceFingerprint(workspaceRoot) },
    observedAt, attributes,
  };
}

async function commitAdmission(engine, input) {
  // Why: guarded — a partially-initialised engine must fail with a contract error, and
  // the three transitions are replay-safe: both evidence and decision ids derive from
  // the receipt id, so a retried admission dedupes instead of duplicating evidence.
  if (!engine?.governance || typeof engine.governance.registerEvidence !== 'function') {
    throw new ContractError('nnm_receipt_invalid', 'governance engine is unavailable for receipt admission');
  }
  const evidence = await engine.governance.registerEvidence(input.evidence);
  const decision = await engine.governance.decide({ ...input.decision, evidenceRefs: [evidence.id] });
  await engine.governance.settleDecision(decision.id, input.terminal);
  return evidence;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateReceipt(receipt, workspaceRoot, code) {
  const timestamp = typeof receipt?.completed_at === 'string' && RECEIPT_TIMESTAMP.test(receipt.completed_at)
    ? Date.parse(receipt.completed_at) : Number.NaN;
  if (!isRecord(receipt) || !/^[a-f0-9]{64}$/u.test(receipt.receipt_id)
    || !Number.isFinite(timestamp) || timestamp < 0
    || timestamp > Date.now() + 3_600_000
    || typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
    throw new ContractError(code, 'NNM receipt attribution is invalid');
  }
  return timestamp;
}
