// SPDX-License-Identifier: Apache-2.0
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ContractError } from './ids.js';
import { TURN_OUTCOMES as PROTOCOL_TURN_OUTCOMES } from './contracts.js';
import { persistAtomicJson } from './persistence/atomic-json.js';
import { redactText } from './redaction.js';

export const ACTIVITY_LIMIT = 500;
// Targets for these tools are file paths, not command lines, search expressions,
// delegated task text, URLs, or other arbitrary argument-derived content.
const PATH_TARGET_TOOLS = new Set([
  'fs_read', 'fs_read_lines', 'fs_read_text', 'fs_write_text', 'fs_edit_text', 'fs_edit_lines',
  'fs_metadata', 'fs_create_directory', 'fs_delete_file', 'fs_list_directory',
]);
const ACTIVITY_ID_LIMIT = 264; // 128-char session + ':turn:' + 128-char request.
// 500 records can contain multibyte printable identifiers and summaries.
const FILE_LIMIT_BYTES = 2_097_152;
const KINDS = new Set(['turn', 'tool', 'notice', 'state', 'subagent']);
const STATUSES = new Set(['started', 'completed', 'attention', 'failed', 'redacted']);
// Invariant: activity accepts every protocol turn outcome plus 'unknown', the
// recovery projection for a turn whose terminal outcome was never recorded.
const TURN_OUTCOMES = new Set([...PROTOCOL_TURN_OUTCOMES, 'unknown']);

export function activityPath(catalogPath, sessionId) {
  return join(`${catalogPath}.activity`, `${Buffer.from(sessionId, 'utf8').toString('hex')}.json`);
}

export async function loadActivity(catalogPath, sessionId, createdAt) {
  return (await readActivitySnapshot(catalogPath, sessionId, createdAt)).records;
}

/** The disk snapshot is the only source for durable history; pending live rows are separate. */
export async function readActivitySnapshot(catalogPath, sessionId, createdAt) {
  if (!catalogPath) return { present: false, records: [] };
  const path = activityPath(catalogPath, sessionId);
  let content;
  try {
    const handle = await open(path, 'r');
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size > FILE_LIMIT_BYTES) throw new Error('activity size bound');
      // Invariant: one handle and a capped read prevent a replacement or append race from
      // turning a bounded display snapshot into an unbounded allocation.
      const bytes = Buffer.alloc(metadata.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size === bytes.length) throw new Error('activity changed during read');
      content = bytes.subarray(0, size).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false, records: [] };
    throw new ContractError('desktop_activity_unavailable', 'integration activity snapshot is unavailable', { cause: error });
  }
  let snapshot;
  try {
    snapshot = JSON.parse(content);
  } catch {
    throw new ContractError('desktop_activity_invalid', 'integration activity snapshot is invalid');
  }
  if (!snapshot || snapshot.version !== 1 || snapshot.sessionId !== sessionId
    || !Number.isSafeInteger(snapshot.createdAt) || !Array.isArray(snapshot.records)
    || snapshot.records.length > ACTIVITY_LIMIT || snapshot.records.some((record) => !validActivityRecord(record, sessionId))) {
    throw new ContractError('desktop_activity_invalid', 'integration activity snapshot is invalid');
  }
  // A deleted session can be recreated with its old ID. Its prior activity is not part of the new session.
  // Security: the file is not an authority to add new API fields.
  if (snapshot.createdAt !== createdAt) return { present: false, records: [] };
  return { present: true, records: snapshot.records.map((record) => ({
    id: record.id, sessionID: record.sessionID, time: record.time, kind: record.kind,
    status: record.status, summary: record.summary,
    ...(record.evidenceMessageID ? { evidenceMessageID: record.evidenceMessageID } : {}),
    ...(record.toolEvidence ? { toolEvidence: record.toolEvidence } : {}),
    ...(record.childSessionID ? { childSessionID: record.childSessionID } : {}),
    ...(record.turnOutcome ? { turnOutcome: record.turnOutcome } : {}),
  })) };
}

export function appendActivity(records, candidate) {
  const record = sanitizeRecord(candidate);
  if (!record) return null;
  const index = records.findIndex((entry) => entry.id === record.id);
  if (index >= 0) {
    record.time = Math.max(record.time, records[index].time + 1);
    records.splice(index, 1);
  }
  records.push(record);
  if (records.length > ACTIVITY_LIMIT) records.splice(0, records.length - ACTIVITY_LIMIT);
  return record;
}

export function persistActivity(catalogPath, sessionId, createdAt, records, writer = persistAtomicJson) {
  if (!catalogPath) return Promise.resolve();
  return writer(activityPath(catalogPath, sessionId), { version: 1, sessionId, createdAt, records });
}

export async function removeActivity(catalogPath, sessionId) {
  if (!catalogPath) return;
  await unlink(activityPath(catalogPath, sessionId)).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

/** Observational persistence: coalesce new evidence while one atomic write is pending. */
export function scheduleActivityWrite(context, catalogPath, writer) {
  if (!catalogPath || context.activityWrite) return;
  const revision = context.activityRevision;
  const snapshot = [...context.activity];
  const write = Promise.resolve().then(() => persistActivity(catalogPath, context.sessionId,
    context.createdAt, snapshot, writer));
  context.activityWrite = write;
  void write.catch((error) => reportActivityFailure(context, error)).finally(() => {
    if (context.activityWrite !== write) return;
    context.activityWrite = null;
    if (context.activityRevision > revision) scheduleActivityWrite(context, catalogPath, writer);
  });
}

export async function drainActivityWrites(context) {
  while (context.activityWrite) {
    const write = context.activityWrite;
    await write.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function reportActivityFailure(context, error) {
  try { context.engine.telemetry?.record('desktop.activity_snapshot', 'failed', {
    code: error?.code ?? 'activity_snapshot_failed',
  }); } catch { /* Display persistence cannot change a governed outcome. */ }
}

function sanitizeRecord(value) {
  if (!value || typeof value !== 'object' || !KINDS.has(value.kind) || !STATUSES.has(value.status)
    || typeof value.id !== 'string' || value.id.length < 1 || value.id.length > ACTIVITY_ID_LIMIT
    || /[\u0000-\u001f\u007f]/u.test(value.id)
    || typeof value.sessionID !== 'string' || value.sessionID.length < 1 || value.sessionID.length > 128) return null;
  const summary = typeof value.summary === 'string' ? value.summary.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 256) : '';
  const evidenceMessageID = (value.kind === 'turn' || value.kind === 'state' || value.kind === 'subagent') && validEvidenceMessageID(value.evidenceMessageID)
    ? value.evidenceMessageID : undefined;
  const toolEvidence = value.kind === 'tool' ? sanitizeToolEvidence(value.toolEvidence) : null;
  const childSessionID = value.kind === 'subagent' && validChildSessionID(value.childSessionID) ? value.childSessionID : undefined;
  const turnOutcome = value.kind === 'turn' && TURN_OUTCOMES.has(value.turnOutcome) ? value.turnOutcome : undefined;
  return { id: value.id, sessionID: value.sessionID, time: Date.now(), kind: value.kind,
    status: value.status, summary, ...(evidenceMessageID ? { evidenceMessageID } : {}),
    ...(toolEvidence ? { toolEvidence } : {}), ...(childSessionID ? { childSessionID } : {}), ...(turnOutcome ? { turnOutcome } : {}) };
}

/** Only NNA-authored, display-classified fields survive; never persist args or output. */
function sanitizeToolEvidence(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const bounded = (value, limit) => typeof value === 'string'
    ? redactText(value).replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, limit) : '';
  const target = PATH_TARGET_TOOLS.has(source.tool) ? bounded(source.target, 180) : '';
  const reviewPath = source.status === 'succeeded'
    && ['fs_write_text', 'fs_edit_text', 'fs_edit_lines', 'fs_delete_file'].includes(source.tool)
    && validReviewPath(source.review_path) && validReviewDirectory(source.review_workspace) ? source.review_path : '';
  const effect = bounded(source.effect, 48);
  const reasonCode = bounded(source.reason_code ?? source.reasonCode, 80);
  const elapsed = source.elapsed_ms ?? source.elapsedMs;
  const exit = source.exit_code ?? source.exitCode;
  const turnRequestID = validEvidenceMessageID(source.turnRequestID) ? source.turnRequestID : '';
  const evidence = {
    ...(target ? { target } : {}), ...(reviewPath ? { reviewPath, reviewDirectory: source.review_workspace } : {}),
    ...(effect ? { effect } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(Number.isSafeInteger(elapsed) && elapsed >= 0 && elapsed <= 604_800_000 ? { elapsedMs: elapsed } : {}),
    ...(Number.isSafeInteger(exit) && Math.abs(exit) <= 2_147_483_647 ? { exitCode: exit } : {}),
    ...(turnRequestID ? { turnRequestID } : {}),
  };
  return Object.keys(evidence).length ? evidence : null;
}

function validToolEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !['target', 'reviewPath', 'reviewDirectory', 'effect', 'reasonCode', 'elapsedMs', 'exitCode', 'turnRequestID'].includes(key))) return false;
  const validText = (text, max) => text === undefined || typeof text === 'string' && text.length > 0
    && text.length <= max && !/[\u0000-\u001f\u007f]/u.test(text);
  return validText(value.target, 180)
    && (value.reviewPath === undefined && value.reviewDirectory === undefined
      || validReviewPath(value.reviewPath) && validReviewDirectory(value.reviewDirectory))
    && validText(value.effect, 48) && validText(value.reasonCode, 80)
    && (value.turnRequestID === undefined || validEvidenceMessageID(value.turnRequestID))
    && (value.elapsedMs === undefined || Number.isSafeInteger(value.elapsedMs) && value.elapsedMs >= 0 && value.elapsedMs <= 604_800_000)
    && (value.exitCode === undefined || Number.isSafeInteger(value.exitCode) && Math.abs(value.exitCode) <= 2_147_483_647);
}

function validReviewPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300
    && !/^[a-z]:|^\/|\\|[\u0000-\u001f\u007f]/iu.test(value)
    && value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
    && redactText(value) === value;
}

function validReviewDirectory(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000
    && !/[\u0000-\u001f\u007f]/u.test(value) && redactText(value) === value;
}

function validEvidenceMessageID(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validChildSessionID(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function validActivityRecord(value, sessionId) {
  return value && typeof value === 'object' && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= ACTIVITY_ID_LIMIT
    && !/[\u0000-\u001f\u007f]/u.test(value.id) && value.sessionID === sessionId
    && Number.isSafeInteger(value.time) && value.time > 0 && KINDS.has(value.kind) && STATUSES.has(value.status)
    && typeof value.summary === 'string' && value.summary.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(value.summary)
    && (value.evidenceMessageID === undefined || (value.kind === 'turn' || value.kind === 'state' || value.kind === 'subagent') && validEvidenceMessageID(value.evidenceMessageID))
    && (value.toolEvidence === undefined || value.kind === 'tool' && validToolEvidence(value.toolEvidence))
    && (value.childSessionID === undefined || value.kind === 'subagent' && validChildSessionID(value.childSessionID))
    && (value.turnOutcome === undefined || value.kind === 'turn' && TURN_OUTCOMES.has(value.turnOutcome));
}
