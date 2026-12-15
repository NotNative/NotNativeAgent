// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { resolveForkBoundary } from '../../persistence/fork-records.js';
import { restoreSessionRecords } from '../../persistence/session-history.js';

export async function applyTimelineRevert(host, sessionId, body) {
  const ctx = await idleContext(host, sessionId);
  if (!ctx.engine.store) throw new ContractError('desktop_revert_unavailable', 'session journal is unavailable');
  const records = await ctx.engine.store.readRecords().then((value) => value.records);
  const boundary = typeof body?.messageID === 'string' && body.messageID
    ? body.messageID : defaultForkBoundary(ctx.engine.transcript, sessionId);
  const { turnId, messageId } = resolveForkBoundary(ctx.engine.transcript, sessionId, boundary);
  const reverted = revertedTurns(records, turnId);
  const payload = { turn_id: turnId, boundary_message_id: messageId, reverted_turn_ids: reverted };
  const projection = restoreSessionRecords([...records, { type: 'revert_point', payload }]);
  await ctx.engine.store.append('revert_point', payload);
  applyProjection(ctx.engine, projection);
  return { reverted_turn_ids: reverted, boundary_message_id: messageId };
}

export async function applyTimelineUnrevert(host, sessionId) {
  const ctx = await idleContext(host, sessionId);
  if (!ctx.engine.store) throw new ContractError('desktop_revert_unavailable', 'session journal is unavailable');
  const records = await ctx.engine.store.readRecords().then((value) => value.records);
  const open = [];
  for (const record of records) {
    if (record?.type === 'revert_point') open.push(record);
    else if (record?.type === 'revert_cleared') open.pop();
  }
  const point = open.at(-1);
  if (!point) throw new ContractError('desktop_revert_none', 'session has no revert point to restore');
  const projection = restoreSessionRecords([...records, { type: 'revert_cleared', payload: {} }]);
  await ctx.engine.store.append('revert_cleared', {});
  applyProjection(ctx.engine, projection);
  return { restored_turn_ids: point.payload.reverted_turn_ids };
}

async function idleContext(host, sessionId) {
  const ctx = await host.ensureContext(sessionId);
  const idle = ctx.engine.state.state === 'idle'
    && (!ctx.engine.active || ctx.engine.active.finalized === true);
  if (!idle) throw new ContractError('desktop_revert_busy', 'session timeline can change only while idle');
  return ctx;
}

export function defaultForkBoundary(transcript, sessionId) {
  const index = transcript.findLastIndex((item) => item?.type === 'message'
    && ['user', 'assistant'].includes(item.role) && item.turnId);
  if (index < 0) throw new ContractError('desktop_fork_boundary_unknown', 'session has no message to use as a boundary');
  if (transcript[index].role === 'user') return `${sessionId}:message:${index}`;
  let prior = index;
  while (prior >= 0 && !(transcript[prior]?.type === 'message' && transcript[prior].role === 'user')) {
    prior -= 1;
  }
  if (prior < 0) throw new ContractError('desktop_fork_boundary_unknown', 'session has no user message boundary');
  return `${sessionId}:message:${prior}`;
}

function revertedTurns(records, boundaryTurnId) {
  const liveTypes = new Set(['message', 'tool_request', 'tool_result', 'compaction', 'attachment_fact']);
  let started = false;
  const turns = new Set([boundaryTurnId]);
  for (const record of records) {
    const turnId = record?.payload?.turnId ?? record?.payload?.turn_id;
    if (!started && turnId === boundaryTurnId
      && (record.type === 'turn_accepted' || liveTypes.has(record.type))) started = true;
    if (started && typeof turnId === 'string' && turnId) turns.add(turnId);
  }
  return [...turns];
}

function applyProjection(engine, projection) {
  engine.transcript = projection.transcript.filter((item) => item.type !== 'turn_outcome');
  engine.latestTurnOutcome = projection.latestTurnOutcome;
}
