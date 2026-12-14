// SPDX-License-Identifier: Apache-2.0
import { boundedTokenText as boundedHeadTail } from './context-token-measurement.js';
import { createHash } from 'node:crypto';
import { toolLifecycleStatus } from '../tools/tool-result-contract.js';
import { projectDuplicateToolResults } from './duplicate-results.js';
import { createToolContextReceipt } from '../tools/context-receipt.js';
import { toolExchanges } from './tool-exchanges.js';

export const CONTEXT_PRESSURE = Object.freeze({
  receipts: 0.40,
  checkpoint: 0.55,
  aggressive: 0.70,
  compact: 0.75,
});
// Why: the authoritative read-tool surface is shared with completion evidence — one
// exhaustive enumeration so new granular readers cannot be under-counted silently.
export const READ_TOOLS = new Set(['fs_read', 'fs_read_lines', 'fs_read_text']);

export function contextPressurePolicy(
  compression = CONTEXT_PRESSURE.receipts,
  checkpoint = CONTEXT_PRESSURE.checkpoint,
  aggressive = CONTEXT_PRESSURE.aggressive,
  compact = CONTEXT_PRESSURE.compact,
) {
  return Object.freeze({
    receipts: compression,
    checkpoint,
    aggressive,
    compact,
  });
}

export function pressureTier(estimatedTokens, effectiveInputTokens, policy = CONTEXT_PRESSURE) {
  if (!positive(estimatedTokens) || !positive(effectiveInputTokens)) return 'none';
  const ratio = estimatedTokens / effectiveInputTokens;
  if (ratio >= policy.compact) return 'compact';
  if (ratio >= policy.aggressive) return 'aggressive';
  if (ratio >= policy.checkpoint) return 'checkpoint';
  if (ratio >= policy.receipts) return 'receipts';
  return 'none';
}

export function projectActiveTurn(records, options) {
  const tier = options.tier ?? 'none';
  if (tier === 'none' || !options.turnId) return unchanged(records, tier, options.turnId);
  const active = records.map((item, index) => ({ item, index }))
    .filter((entry) => recordTurnId(entry.item) === options.turnId);
  if (active.length === 0) return unchanged(records, tier, options.turnId);
  const steps = orderedSteps(active);
  const keepCount = ({ receipts: 3, checkpoint: 2, aggressive: 1 }[tier] ?? 1);
  const hotSteps = new Set(steps.slice(-keepCount));
  const completed = completedTurnIndexes(records, options.turnId);
  // Invariant: the hot window protects only the newest active-turn steps. Completed
  // turns carry no step from this turn, so they demote first and the projection
  // measures the whole conversation rather than one turn's tail. Duplicate detection
  // keeps its original hot-step contract; completed turns are never protected.
  const cold = new Set(records.map((item, index) => ({ item, index }))
    .filter((entry) => completed.has(entry.index) || isCold(entry.item, hotSteps)).map((entry) => entry.index));
  if (cold.size === 0) return unchanged(records, tier, options.turnId);
  const checkpoint = createActiveCheckpoint(records, cold, options, tier);
  const protectedIndexes = new Set(records.map((_item, index) => index).filter((index) => !cold.has(index)));
  // Invariant: the ladder reduces monotonically. Each tier keeps a strictly smaller
  // view than the one below it, so a higher measured tier can never leave more context.
  const duplicates = tier === 'receipts' || tier === 'aggressive'
    ? projectDuplicateToolResults(records, protectedIndexes)
    : { records, duplicateRecords: 0, bytesSaved: 0 };
  // The checkpoint projection carries only operator intent and the hot steps; the
  // checkpoint body replaces every cold record. Aggressive keeps the same cold
  // handling and additionally bounds the hot-window assistant prose, which receipts
  // would otherwise have left exact.
  const projected = tier === 'receipts'
    ? receiptProjection(duplicates.records, cold)
    : tier === 'aggressive'
      ? suppressHotAssistantProse(boundOperatorDirectives(checkpointProjection(duplicates.records, cold, checkpoint), options.turnId), hotSteps, cold)
      : checkpointProjection(duplicates.records, cold, checkpoint);
  const evidenceRetention = measureEvidenceRetention(records, projected, options.turnId);
  return Object.freeze({
    records: Object.freeze(projected), checkpoint, tier,
    coldRecords: cold.size, retainedActiveSteps: hotSteps.size,
    duplicateResultRecords: duplicates.duplicateRecords,
    duplicateResultBytesSaved: duplicates.bytesSaved,
    sourceFingerprint: checkpoint.sourceFingerprint, evidenceRetention,
  });
}

// Why: the checkpoint tier keeps the hot window verbatim. Aggressive is the same
// projection with that window's assistant prose bounded in place, so the tier above
// checkpoint is strictly smaller while the newest tool exchange stays exact.
function suppressHotAssistantProse(records, hotSteps, cold) {
  return records.map((item, index) => {
    if (cold.has(index) || item.type !== 'message' || item.role !== 'assistant') return item;
    if (item.metadata?.compacted === true || item.pressureCompacted === true) return item;
    return { ...item, content: `${boundedHeadTail(item.content ?? '', 512)}\n[Assistant narration reduced at the current pressure tier; the complete text remains in the session ledger.]`, pressureCompacted: true };
  });
}

// Why: the hot window protects only the newest active-turn steps. Completed turns
// carry no step from this turn, so they demote first and the projection measures the
// whole conversation rather than one turn's tail. Duplicate detection keeps its
// original hot-step contract; completed turns are never protected from demotion.
function completedTurnIndexes(records, activeTurnId) {
  const completed = new Set();
  for (let index = 0; index < records.length; index += 1) {
    const turnId = recordTurnId(records[index]);
    if (turnId && turnId !== activeTurnId) completed.add(index);
  }
  return completed;
}

function receiptProjection(records, cold) {
  const { requests } = toolExchanges(records);
  return records.map((item, index) => {
    if (!cold.has(index)) return item;
    if (item.type === 'tool_result') {
      // Invariant: failures and their repair evidence are not replaceable success receipts.
      return item.metadata?.reason === 'duplicate_result' || toolLifecycleStatus(item) !== 'succeeded' || !requests.has(item)
        ? item : createToolContextReceipt(item, requests.get(item));
    }
    // Invariant: a retained native tool exchange must replay the exact arguments that were
    // originally accepted. Receipt metadata belongs on the result; rewriting request args
    // teaches the provider a shape that the tool schema will correctly reject on reuse.
    if (item.type === 'tool_request') return item;
    if (item.type === 'message' && item.role === 'assistant') {
      return { ...item, content: `${boundedHeadTail(item.content ?? '', 1024)}\n[Assistant narration reduced at the current pressure tier; the complete text remains in the session ledger.]`, pressureCompacted: true };
    }
    return item;
  });
}

function checkpointProjection(records, cold, checkpoint) {
  const projected = [];
  let inserted = false;
  for (let index = 0; index < records.length; index += 1) {
    if (!cold.has(index)) {
      projected.push(records[index]);
      continue;
    }
    if (!inserted) {
      projected.push(checkpoint);
      inserted = true;
    }
  }
  return projected;
}

// Why: a bounded operator directive is the last exact record above the checkpoint tier.
// Aggressive replaces it with the same statement the checkpoint already carries, so the
// ladder keeps reducing after every other record has been projected.
function boundOperatorDirectives(records, turnId) {
  return records.map((item) => {
    if (recordTurnId(item) !== turnId || item.type !== 'message' || item.role !== 'user') return item;
    if (item.metadata?.compacted === true || item.pressureCompacted === true) return item;
    return { ...item, content: `${boundedHeadTail(item.content ?? '', 512)}\n[Operator message reduced at the current pressure tier; the complete text remains in the session ledger.]`, pressureCompacted: true };
  });
}

function createActiveCheckpoint(records, cold, options, tier) {
  const selected = [...cold].sort((a, b) => a - b).map((index) => records[index]);
  const { requests } = toolExchanges(records);
  const operator = records.filter((item) => recordTurnId(item) === options.turnId
    && item.type === 'message' && item.role === 'user').at(0);
  // Invariant: the aggressive checkpoint carries fewer retained lines than the
  // checkpoint tier, so the ladder continues to reduce after every record is projected.
  const aggressive = tier === 'aggressive';
  const progressLimit = aggressive ? 3 : 6;
  const toolsLimit = aggressive ? 8 : 20;
  const excerptLimit = aggressive ? 96 : 192;
  const progress = selected.filter((item) => item.type === 'message' && item.role === 'assistant')
    .map((item) => boundedHeadTail(item.content ?? '', aggressive ? 160 : 256)).filter(Boolean).slice(-progressLimit);
  const tools = selected.filter((item) => item.type === 'tool_result').slice(-toolsLimit).map((item) => {
    const request = requests.get(item);
    const target = requestTarget(request);
    const excerpt = boundedHeadTail(item.content ?? '', excerptLimit).replace(/\s+/gu, ' ').trim();
    return Object.freeze({
      tool: item.toolName ?? request?.toolName ?? 'unknown', toolLifecycleStatus: toolLifecycleStatus(item) ?? 'unknown',
      requestId: item.requestId ?? item.providerCallId ?? null, target,
      excerpt: excerpt || null,
    });
  });
  const sourceFingerprint = fingerprint(selected);
  const summary = renderCheckpoint({ tier, operator: operator?.content ?? '', progress, tools });
  return Object.freeze({
    type: 'context_checkpoint', version: 1, turnId: options.turnId,
    stepId: options.stepId ?? null, tier, sourceFingerprint,
    omittedRecords: selected.length, summary,
    progress: Object.freeze(progress), tools: Object.freeze(tools),
    createdAt: new Date().toISOString(),
  });
}

function renderCheckpoint(checkpointData) {
  const lines = [
    'NNA active-turn checkpoint. This is a deterministic working-context projection; full attributed records remain in the durable session journal.',
    `Authenticated objective: ${boundedHeadTail(checkpointData.operator, 512) || '(not recorded)'}`,
  ];
  if (checkpointData.progress.length > 0) lines.push(`Recent model-reported progress:\n- ${checkpointData.progress.join('\n- ')}`);
  if (checkpointData.tools.length > 0) {
    lines.push(`Settled tool receipts:\n${checkpointData.tools.map((entry) => {
      const target = entry.target ? ` ${entry.target}` : '';
      const excerpt = entry.excerpt ? `: ${entry.excerpt}` : '';
      return `- ${entry.toolLifecycleStatus} ${entry.tool}${target} [${entry.requestId ?? 'no-id'}]${excerpt}`;
    }).join('\n')}`);
  }
  lines.push('Use session_search_history and session_read_history when complete omitted evidence is needed.');
  return boundedHeadTail(lines.join('\n\n'), checkpointData.tier === 'aggressive' ? 4096 : 6144);
}

function measureEvidenceRetention(source, projected, turnId) {
  const sourceResults = source.filter((item) => isTurnRecord(item, turnId) && item.type === 'tool_result');
  const projectedResults = projected.filter((item) => isTurnRecord(item, turnId) && item.type === 'tool_result');
  const checkpoints = projected.filter((item) => isTurnRecord(item, turnId) && item.type === 'context_checkpoint');
  return Object.freeze({
    sourceToolResultBytes: contentBytes(sourceResults),
    projectedToolResultBytes: contentBytes(projectedResults),
    checkpointBytes: contentBytes(checkpoints),
    repeatedReadRequests: repeatedReadRequests(source, turnId),
  });
}

function contentBytes(records) {
  return records.reduce((total, item) => {
    return total + Buffer.byteLength(String(item.content ?? item.summary ?? ''), 'utf8');
  }, 0);
}

function repeatedReadRequests(records, turnId) {
  const seen = new Set();
  let repeated = 0;
  for (const item of records) {
    if (!isTurnRecord(item, turnId) || item.type !== 'tool_request' || !READ_TOOLS.has(item.toolName)) continue;
    const identity = JSON.stringify({ tool: item.toolName, args: item.args ?? {} });
    if (seen.has(identity)) repeated += 1;
    else seen.add(identity);
  }
  return repeated;
}

function isCold(item, hotSteps) {
  if (item.type === 'message' && item.role === 'user') return false;
  if (item.type === 'context_checkpoint' || item.type === 'compaction') return false;
  const step = recordStepId(item);
  return !step || !hotSteps.has(step);
}

function orderedSteps(entries) {
  const steps = [];
  for (const { item } of entries) {
    const step = recordStepId(item);
    if (step && !steps.includes(step)) steps.push(step);
  }
  return steps;
}

function requestTarget(item) {
  const args = item?.args;
  if (!args || typeof args !== 'object') return null;
  const key = ['path', 'target', 'source', 'destination', 'url', 'query', 'executable', 'script']
    .find((candidate) => typeof args[candidate] === 'string' && args[candidate]);
  return key ? boundedHeadTail(`${key}=${args[key]}`, 128) : null;
}

function recordTurnId(item) {
  return item.turnId ?? item.turn_id ?? null;
}
function recordStepId(item) {
  return item.stepId ?? item.step_id ?? null;
}
function positive(value) {
  return Number.isFinite(value) && value > 0;
}

function fingerprint(records) {
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

function unchanged(records, tier, turnId) {
  return Object.freeze({
    records, checkpoint: null, tier, coldRecords: 0, retainedActiveSteps: 0,
    duplicateResultRecords: 0, duplicateResultBytesSaved: 0, sourceFingerprint: null,
    evidenceRetention: measureEvidenceRetention(records, records, turnId),
  });
}

function isTurnRecord(item, turnId) {
  return !turnId || recordTurnId(item) === turnId;
}
