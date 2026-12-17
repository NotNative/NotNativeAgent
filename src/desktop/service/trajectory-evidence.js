// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { tokenSummary } from './context-sources.js';

export const TRAJECTORY_LIMITS = Object.freeze({
  maxScanRecords: 2_000,
  maxAudits: 200,
  maxLimit: 200,
  defaultLimit: 50,
  maxQuery: 200,
  maxCursor: 10_000_000,
});

export const TRAJECTORY_FAMILIES = Object.freeze([
  'all', 'turn', 'tool', 'review', 'recovery', 'compaction', 'other',
]);

const TURN_TYPES = new Set([
  'session_created', 'turn_accepted', 'turn_outcome', 'turn_interrupted', 'message',
  'response_candidate', 'steering_accepted', 'steering_abandoned', 'steering_consumed',
  'authority_intent', 'mission_turn_authorized', 'work_status', 'work_state',
  'lifecycle_event', 'provider_request_manifest', 'provider_token_receipt', 'attachment_fact',
]);

const TOOL_TYPES = new Set([
  'tool_request', 'tool_result', 'tool_status', 'tool_call_deduplicated',
  'permission_prompt', 'question_prompt', 'question_settled',
]);

const REVIEW_TYPES = new Set([
  'review_status', 'reviewer_audit', 'governance_audit',
]);

const RECOVERY_TYPES = new Set([
  'recovery_decision', 'revert_point', 'revert_cleared', 'conversation_cleared',
  'forked_from', 'context_checkpoint', 'attention_required', 'attention_resumed',
  'attention_unavailable',
]);

const COMPACTION_TYPES = new Set(['compaction', 'compaction_snapshot']);

export function classifyTrajectoryType(type) {
  if (TURN_TYPES.has(type)) return 'turn';
  if (TOOL_TYPES.has(type)) return 'tool';
  if (REVIEW_TYPES.has(type)) return 'review';
  if (RECOVERY_TYPES.has(type)) return 'recovery';
  if (COMPACTION_TYPES.has(type)) return 'compaction';
  return 'other';
}

export function normalizeTrajectoryQuery(input = {}) {
  const family = input.family ?? 'all';
  if (typeof family !== 'string' || !TRAJECTORY_FAMILIES.includes(family)) {
    throw new ContractError('desktop_trajectory_invalid', 'trajectory family filter is invalid');
  }
  const rawQuery = input.query ?? input.q ?? '';
  if (typeof rawQuery !== 'string' || rawQuery.length > TRAJECTORY_LIMITS.maxQuery
    || /[\u0000-\u001f\u007f]/u.test(rawQuery)) {
    throw new ContractError('desktop_trajectory_invalid', 'trajectory search must be printable text up to 200 characters');
  }
  const limit = input.limit ?? TRAJECTORY_LIMITS.defaultLimit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > TRAJECTORY_LIMITS.maxLimit) {
    throw new ContractError('desktop_trajectory_invalid', 'trajectory page limit is outside its supported range');
  }
  const cursor = parseCursor(input.cursor);
  return { family, query: rawQuery.trim(), limit, cursor };
}

function parseCursor(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'string') {
    if (!/^\d+$/u.test(value)) {
      throw new ContractError('desktop_trajectory_invalid', 'trajectory cursor must be a non-negative integer');
    }
    value = Number(value);
  }
  if (!Number.isSafeInteger(value) || value < 0 || value > TRAJECTORY_LIMITS.maxCursor) {
    throw new ContractError('desktop_trajectory_invalid', 'trajectory cursor is outside its supported range');
  }
  return value;
}

export function buildTrajectoryEvidence(input = {}) {
  const records = Array.isArray(input.records) ? input.records : [];
  const reviewerAudit = Array.isArray(input.reviewerAudit) ? input.reviewerAudit : [];
  const governanceAudit = Array.isArray(input.governanceAudit) ? input.governanceAudit : [];
  const query = normalizeTrajectoryQuery(input.query ?? {});
  const scannedRecords = records.slice(-TRAJECTORY_LIMITS.maxScanRecords);
  const scannedReviewer = reviewerAudit.slice(-TRAJECTORY_LIMITS.maxAudits);
  const scannedGovernance = governanceAudit.slice(-TRAJECTORY_LIMITS.maxAudits);
  const entries = collectEvidenceEntries(scannedRecords, scannedReviewer, scannedGovernance);
  const families = countFamilies(entries);
  const matched = filterEvidence(entries, query);
  const items = matched.slice(query.cursor, query.cursor + query.limit);
  const nextOffset = query.cursor + items.length;
  const nextCursor = nextOffset < matched.length ? String(nextOffset) : null;
  return {
    items,
    families,
    total: entries.length,
    matched: matched.length,
    limit: query.limit,
    offset: query.cursor,
    nextCursor,
    family: query.family,
    query: query.query,
    tokens: summarizeTokenTotals(scannedRecords),
    latency: summarizeLatency(scannedRecords, scannedReviewer),
    bounds: {
      scanLimit: TRAJECTORY_LIMITS.maxScanRecords,
      recordsTotal: records.length,
      recordsScanned: scannedRecords.length,
      recordsTruncated: records.length > scannedRecords.length,
      auditLimit: TRAJECTORY_LIMITS.maxAudits,
      reviewerScanned: scannedReviewer.length,
      governanceScanned: scannedGovernance.length,
      reviewerAuditTruncated: reviewerAudit.length > scannedReviewer.length,
      governanceAuditTruncated: governanceAudit.length > scannedGovernance.length,
    },
  };
}

function collectEvidenceEntries(records, reviewerAudit, governanceAudit) {
  const entries = [];
  const ids = new Set();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!record || typeof record !== 'object') continue;
    const entry = journalEvidenceEntry(record, index);
    entries.push(uniqueEvidenceEntry(entry, ids));
  }
  for (let index = reviewerAudit.length - 1; index >= 0; index -= 1) {
    const audit = reviewerAudit[index];
    if (!audit || typeof audit !== 'object') continue;
    const entry = reviewerEvidenceEntry(audit, index);
    entries.push(uniqueEvidenceEntry(entry, ids));
  }
  for (let index = governanceAudit.length - 1; index >= 0; index -= 1) {
    const audit = governanceAudit[index];
    if (!audit || typeof audit !== 'object') continue;
    const entry = governanceEvidenceEntry(audit, index);
    entries.push(uniqueEvidenceEntry(entry, ids));
  }
  return entries;
}

function uniqueEvidenceEntry(entry, ids) {
  let id = entry.id;
  let suffix = 1;
  while (ids.has(id)) {
    suffix += 1;
    id = `${entry.id}:${suffix}`;
  }
  ids.add(id);
  return id === entry.id ? entry : { ...entry, id };
}

function journalEvidenceEntry(record, index) {
  const type = typeof record.type === 'string' && record.type ? record.type : 'unknown';
  const payload = record.payload ?? null;
  const sequence = Number.isSafeInteger(record.sequence) ? record.sequence : null;
  return {
    id: sequence === null ? `journal:index:${index}` : `journal:${sequence}`,
    source: 'journal',
    family: classifyTrajectoryType(type),
    sequence,
    type,
    summary: journalEntrySummary(type, payload),
    payload,
    entry: null,
    turnId: extractTurnId(payload),
    toolName: extractToolName(type, payload),
    decision: journalDecision(type, payload),
    decisionReason: journalDecisionReason(type, payload),
    elapsedMs: nonNegativeInteger(payload?.elapsedMs ?? payload?.elapsed_ms),
    tokens: type === 'turn_outcome' ? tokenSummary(payload?.usage) : null,
  };
}

function reviewerEvidenceEntry(entry, index) {
  const requestId = typeof entry.request_id === 'string' && entry.request_id ? entry.request_id : null;
  return {
    id: `reviewer:${requestId ?? `index:${index}`}`,
    source: 'reviewer',
    family: 'review',
    sequence: null,
    type: 'reviewer_audit',
    summary: reviewerSummary(entry),
    payload: null,
    entry,
    turnId: null,
    toolName: typeof entry.tool === 'string' ? entry.tool : null,
    decision: typeof entry.decision === 'string' ? entry.decision : null,
    decisionReason: typeof entry.reason === 'string' ? entry.reason : null,
    elapsedMs: nonNegativeInteger(entry.elapsed_ms),
    tokens: null,
  };
}

function governanceEvidenceEntry(entry, index) {
  const id = typeof entry.id === 'string' && entry.id ? entry.id : `index:${index}`;
  return {
    id: `governance:${id}`,
    source: 'governance',
    family: 'review',
    sequence: null,
    type: 'governance_audit',
    summary: governanceSummary(entry),
    payload: null,
    entry,
    turnId: null,
    toolName: typeof entry.tool_name === 'string' ? entry.tool_name : null,
    decision: typeof entry.outcome === 'string' ? entry.outcome : null,
    decisionReason: firstString([entry.reasonCode, entry.terminal?.reasonCode]),
    elapsedMs: nonNegativeInteger(entry.elapsed_ms ?? entry.terminal?.elapsed_ms),
    tokens: null,
  };
}

function journalEntrySummary(type, payload) {
  if (type === 'message' || type === 'response_candidate') {
    const role = typeof payload?.role === 'string' ? `${payload.role}: ` : '';
    return boundedBrief(`${role}${typeof payload?.content === 'string' ? payload.content : ''}`, 160);
  }
  if (type === 'tool_request' || type === 'tool_result') {
    const tool = firstString([payload?.toolName, payload?.tool_name]) ?? 'tool';
    const requestId = firstString([payload?.requestId, payload?.request_id]);
    return boundedBrief([tool, requestId].filter(Boolean).join(' · '), 160);
  }
  if (type === 'tool_status') {
    return boundedBrief([payload?.tool, payload?.status].filter(Boolean).join(' · '), 160);
  }
  if (type === 'turn_outcome') {
    const outcome = firstString([payload?.outcome]) ?? 'unknown';
    const failure = firstString([payload?.failure?.code, payload?.failure?.message]);
    return boundedBrief([outcome, failure].filter(Boolean).join(' · '), 160);
  }
  if (type === 'review_status') {
    return boundedBrief([payload?.outcome, payload?.reason_code].filter(Boolean).join(' · '), 160);
  }
  const candidate = firstString([
    payload?.reason_code, payload?.reason, payload?.outcome, payload?.summary,
    payload?.type, payload?.kind,
  ]);
  if (candidate) return boundedBrief(candidate, 160);
  return boundedBrief(JSON.stringify(payload ?? null), 160);
}

function reviewerSummary(entry) {
  const parts = [
    typeof entry.tool === 'string' ? entry.tool : null,
    typeof entry.decision === 'string' ? entry.decision : 'no decision',
    typeof entry.reason === 'string' ? entry.reason : null,
    typeof entry.result === 'string' ? entry.result : null,
  ].filter(Boolean);
  return boundedBrief(parts.join(' · '), 160);
}

function governanceSummary(entry) {
  const parts = [
    typeof entry.domain === 'string' ? entry.domain : null,
    typeof entry.outcome === 'string' ? entry.outcome : 'no decision',
    firstString([entry.reasonCode, entry.terminal?.reasonCode]),
  ].filter(Boolean);
  return boundedBrief(parts.join(' · '), 160);
}

function extractTurnId(payload) {
  return firstString([payload?.turnId, payload?.turn_id]);
}

function extractToolName(type, payload) {
  if (type === 'tool_request' || type === 'tool_result') return firstString([payload?.toolName, payload?.tool_name]);
  if (type === 'tool_status') return firstString([payload?.tool, payload?.tool_name]);
  return null;
}

function journalDecision(type, payload) {
  if (type === 'review_status' && typeof payload?.outcome === 'string') return payload.outcome;
  return null;
}

function journalDecisionReason(type, payload) {
  if (type === 'review_status') return firstString([payload?.reason_code, payload?.reasonCode]);
  return null;
}

function filterEvidence(entries, query) {
  const tokens = query.query.toLowerCase().split(/\s+/u).filter(Boolean);
  return entries.filter((entry) => {
    if (query.family !== 'all' && entry.family !== query.family) return false;
    if (tokens.length === 0) return true;
    const haystack = evidenceSearchText(entry).toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

function evidenceSearchText(entry) {
  return JSON.stringify({
    source: entry.source,
    family: entry.family,
    type: entry.type,
    summary: entry.summary,
    decision: entry.decision,
    decisionReason: entry.decisionReason,
    toolName: entry.toolName,
    turnId: entry.turnId,
    payload: entry.payload,
    entry: entry.entry,
  }) ?? '';
}

function countFamilies(entries) {
  const counts = {};
  for (const family of TRAJECTORY_FAMILIES) counts[family] = family === 'all' ? entries.length : 0;
  for (const entry of entries) counts[entry.family] = (counts[entry.family] ?? 0) + 1;
  return counts;
}

function summarizeTokenTotals(records) {
  let turnsReported = 0;
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let total = 0;
  for (const record of records) {
    if (record?.type !== 'turn_outcome') continue;
    const usage = tokenSummary(record.payload?.usage);
    if (!usage) continue;
    turnsReported += 1;
    input += usage.input;
    output += usage.output;
    reasoning += usage.reasoning;
    cacheRead += usage.cacheRead;
    cacheWrite += usage.cacheWrite;
    total += usage.total;
  }
  const promptInput = input + cacheRead + cacheWrite;
  const cacheHitPercent = promptInput > 0 ? Math.round((cacheRead / promptInput) * 1000) / 10 : null;
  return {
    turnsReported, input, output, reasoning, cacheRead, cacheWrite, total, cacheHitPercent,
  };
}

function summarizeLatency(records, reviewerAudit) {
  const tool = latencyBucket();
  for (const record of records) {
    if (record?.type !== 'tool_result') continue;
    const elapsed = nonNegativeInteger(record.payload?.elapsedMs ?? record.payload?.elapsed_ms);
    if (elapsed !== null) addLatencySample(tool, elapsed);
  }
  const reviewer = latencyBucket();
  for (const entry of reviewerAudit) {
    const elapsed = nonNegativeInteger(entry?.elapsed_ms);
    if (elapsed !== null) addLatencySample(reviewer, elapsed);
  }
  return {
    toolCallsMeasured: tool.count,
    toolMsTotal: tool.total,
    toolMsMax: tool.max,
    toolMsAverage: tool.count > 0 ? Math.round(tool.total / tool.count) : null,
    reviewerDecisionsMeasured: reviewer.count,
    reviewerMsTotal: reviewer.total,
    reviewerMsMax: reviewer.max,
    reviewerMsAverage: reviewer.count > 0 ? Math.round(reviewer.total / reviewer.count) : null,
  };
}

function latencyBucket() {
  return { count: 0, total: 0, max: 0 };
}

function addLatencySample(bucket, elapsed) {
  bucket.count += 1;
  bucket.total += elapsed;
  if (elapsed > bucket.max) bucket.max = elapsed;
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function firstString(values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function boundedBrief(value, max) {
  if (typeof value !== 'string' || value.length === 0) return '';
  const text = value.replace(/\s+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
