// SPDX-License-Identifier: Apache-2.0
// Why: the durable dream payload grammar (schema DDL, parsing, and bounding) is one cohesive
// unit; keeping it out of dream-store.js lets each file stay under the 500-line gate.
import { ContractError, newId } from './ids.js';
import { sha256Hex } from './digests.js';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS dream_watermarks (
  runtime_key TEXT PRIMARY KEY, session_id TEXT, turn_sequence INTEGER NOT NULL DEFAULT 0,
  stage INTEGER NOT NULL DEFAULT 0, config_generation TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dream_runs (
  id TEXT PRIMARY KEY, runtime_key TEXT NOT NULL, stage INTEGER NOT NULL, trigger TEXT NOT NULL,
  evidence_start INTEGER, evidence_end INTEGER, state TEXT NOT NULL, started_at TEXT NOT NULL,
  finished_at TEXT, provider_fingerprint TEXT, input_fingerprint TEXT, output_fingerprint TEXT,
  result_code TEXT, duration_ms REAL, input_tokens INTEGER, output_tokens INTEGER,
  CHECK(state IN ('queued','running','cancelled','completed','failed','skipped'))
);
CREATE INDEX IF NOT EXISTS idx_dream_runs_runtime ON dream_runs(runtime_key, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_dream_runs_state ON dream_runs(state, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dream_runs_active ON dream_runs(runtime_key) WHERE state = 'running';
CREATE TABLE IF NOT EXISTS dream_packets (
  id TEXT PRIMARY KEY, runtime_key TEXT NOT NULL, stage INTEGER NOT NULL,
  state TEXT NOT NULL, evidence_start INTEGER, evidence_end INTEGER,
  governance_evidence_id TEXT NOT NULL, payload TEXT NOT NULL,
  payload_fingerprint TEXT NOT NULL, result_code TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK(state IN ('pending','completed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dream_packets_pending ON dream_packets(runtime_key) WHERE state = 'pending';
CREATE TABLE IF NOT EXISTS improvement_candidates (
  id TEXT PRIMARY KEY, runtime_key TEXT NOT NULL, kind TEXT NOT NULL,
  scope_kind TEXT NOT NULL, scope_fingerprint TEXT NOT NULL, state TEXT NOT NULL,
  confidence REAL NOT NULL, recurrence_count INTEGER NOT NULL,
  evidence_refs TEXT NOT NULL, expected_benefit TEXT NOT NULL,
  success_criteria TEXT NOT NULL, risk_class TEXT NOT NULL, expires_at TEXT,
  superseded_by TEXT, rejection_reason TEXT, payload TEXT NOT NULL,
  payload_fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK(state IN ('observed','gathering','ready','validating','proposed','active','rejected','expired','regressed','rolled_back'))
);
CREATE INDEX IF NOT EXISTS idx_improvement_candidates_runtime ON improvement_candidates(runtime_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_improvement_candidates_state ON improvement_candidates(state, updated_at DESC);
`;

export function normalizeCandidate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ContractError('dream_candidate_invalid', 'candidate must be an object');
  const payload = boundedPayload(input.payload ?? {});
  return {
    id: boundedId(input.id ?? newId('improvement'), 'candidate id'),
    runtimeKey: boundedId(input.runtimeKey, 'runtime key'),
    kind: boundedId(input.kind, 'candidate kind'),
    scopeKind: boundedId(input.scope?.kind, 'scope kind'),
    scopeFingerprint: boundedDigest(input.scope?.fingerprint),
    confidence: boundedNumber(input.confidence ?? 0),
    recurrenceCount: boundedInteger(input.recurrenceCount ?? 1),
    evidenceRefs: boundedRefs(input.evidenceRefs ?? []),
    expectedBenefit: boundedText(input.expectedBenefit, 1024, 'expected benefit'),
    successCriteria: boundedList(input.successCriteria, 16, 512, 'success criteria'),
    riskClass: boundedId(input.riskClass ?? 'low', 'risk class'),
    expiresAt: input.expiresAt === undefined || input.expiresAt === null ? null : validDate(input.expiresAt),
    payload,
    payloadFingerprint: sha256Hex(JSON.stringify(payload)),
  };
}

export function parseCandidate(row) {
  const evidenceRefs = storedArray(row.evidence_refs, 64);
  const successCriteria = storedArray(row.success_criteria, 16);
  const payload = storedObject(row.payload, 16_384);
  if (!evidenceRefs || !successCriteria || !payload || sha256Hex(JSON.stringify(payload)) !== row.payload_fingerprint) return null;
  return Object.freeze({
    ...row, confidence: Number(row.confidence), recurrence_count: Number(row.recurrence_count),
    evidence_refs: Object.freeze(evidenceRefs), success_criteria: Object.freeze(successCriteria),
    payload: Object.freeze(payload),
  });
}

export function parsePacket(row) {
  const payload = storedObject(row.payload, 32_768);
  if (!payload || sha256Hex(JSON.stringify(payload)) !== row.payload_fingerprint) return null;
  return Object.freeze({ ...row, stage: Number(row.stage), payload: Object.freeze(payload) });
}

function storedArray(text, maximum) {
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) && value.length <= maximum && value.every((item) => typeof item === 'string') ? value : null;
  } catch {
    return null;
  }
}

function storedObject(text, maximumBytes) {
  // Stored JSON is size-bounded and shape-checked.
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maximumBytes) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function boundedPacket(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ContractError('dream_packet_invalid', 'dream packet must be an object');
  // Why: one serialization — the size bound and the fingerprint must be computed over
  // exactly the encoded form that is persisted.
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, 'utf8') > 32_768) throw new ContractError('dream_packet_invalid', 'dream packet exceeds 32 KiB');
  // Why: screened like candidate payloads — packets embed session and governance
  // evidence and are the more likely carrier of tokens into durable storage.
  if (hasSecretField(value)) throw new ContractError('dream_packet_secret_forbidden', 'dream packet may not contain secret-bearing fields');
  if (/-----BEGIN [A-Z ]+PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/-]+=*/u.test(encoded)) {
    throw new ContractError('dream_packet_secret_forbidden', 'dream packet appears to contain secret material');
  }
  return structuredClone(value);
}

function boundedPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ContractError('dream_candidate_payload_invalid', 'candidate payload must be an object');
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, 'utf8') > 16_384) throw new ContractError('dream_candidate_payload_invalid', 'candidate payload exceeds 16 KiB');
  if (hasSecretField(value)) throw new ContractError('dream_candidate_secret_forbidden', 'candidate payload may not contain secret-bearing fields');
  if (/-----BEGIN [A-Z ]+PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/-]+=*/u.test(encoded)) {
    throw new ContractError('dream_candidate_secret_forbidden', 'candidate payload appears to contain secret material');
  }
  return structuredClone(value);
}

function hasSecretField(value) {
  const forbidden = /(?:secret|password|passwd|token|credential|api[_-]?key|authorization)/iu;
  if (Array.isArray(value)) return value.some(hasSecretField);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => forbidden.test(key) || hasSecretField(child));
}

function boundedRefs(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) throw new ContractError('dream_candidate_evidence_invalid', 'candidate requires 1 to 64 evidence references');
  return [...new Set(value.map((item) => boundedId(item, 'evidence reference')))];
}
function boundedList(value, maxItems, maxBytes, label) {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) throw new ContractError('dream_candidate_invalid', `${label} is invalid`);
  return value.map((item) => boundedText(item, maxBytes, label));
}
export function boundedText(value, maximum, label) {
  if (typeof value !== 'string' || value.trim().length === 0 || Buffer.byteLength(value, 'utf8') > maximum) throw new ContractError('dream_candidate_invalid', `${label} must be bounded text`);
  return value.trim();
}
export function boundedId(value, label) {
  const text = boundedText(value, 160, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]*$/u.test(text)) throw new ContractError('dream_candidate_invalid', `${label} has an invalid format`);
  return text;
}
function boundedDigest(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new ContractError('dream_candidate_invalid', 'scope fingerprint must be sha256');
  return value;
}
export function boundedCounter(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new ContractError('dream_state_invalid', `${label} must be a non-negative integer`);
  return value;
}
function boundedNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new ContractError('dream_candidate_invalid', 'confidence must be between 0 and 1');
  return value;
}
function boundedInteger(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000_000) throw new ContractError('dream_candidate_invalid', 'recurrence count is invalid');
  return value;
}
function validDate(value) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new ContractError('dream_candidate_invalid', 'candidate expiry is invalid');
  return new Date(value).toISOString();
}
