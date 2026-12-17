// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { normalizeSessionRole } from '../../session-roles.js';

export const MAX_LEAD_CHILDREN = 24;
const MAX_LISTED_CHILDREN = 32;

export function leadControlFor(host, leadSessionId) {
  return Object.freeze({
    create: (input, signal) => createLeadChild(host, leadSessionId, input, signal),
    list: () => listLeadChildren(host, leadSessionId),
    archive: (sessionId) => archiveLeadChild(host, leadSessionId, sessionId),
  });
}

export async function setSessionRole(host, sessionId, role) {
  const value = normalizeSessionRole(role);
  const session = host.sessions.get(sessionId);
  if (session.role === value) return host.describe(session);
  await host.evictIdleContext(sessionId, 'desktop_session_busy', 'session role can change only while the session is idle');
  return host.patchSessionMetadata(sessionId, { role: value });
}

export async function createLeadChild(host, leadSessionId, input, signal = null) {
  if (signal?.aborted) throw new ContractError('tool_cancelled', 'lead delegation was cancelled');
  const lead = host.sessions.get(leadSessionId);
  if (lead.role !== 'lead') {
    throw new ContractError('desktop_session_invalid', 'session is not a lead session');
  }
  const activeChildren = childrenOf(host, leadSessionId)
    .filter((session) => !Number.isSafeInteger(session.archivedAt));
  if (activeChildren.length >= MAX_LEAD_CHILDREN) {
    throw new ContractError('desktop_lead_capacity', 'lead child session capacity is full');
  }
  if (typeof host.sessionCreator !== 'function') {
    throw new ContractError('desktop_session_unavailable', 'desktop session creation is unavailable');
  }
  const child = await host.sessionCreator({
    destination: lead.destination,
    title: input.title ?? 'New chat',
    role: 'session',
    parentSessionId: leadSessionId,
    model: lead.model ?? null,
    reviewPosture: lead.reviewPosture,
  });
  try {
    if (signal?.aborted) throw new ContractError('tool_cancelled', 'lead delegation was cancelled');
    const started = await host.submitPrompt(child.id, { content: input.prompt });
    return {
      session_id: child.id,
      title: child.title,
      parent_session_id: leadSessionId,
      prompt_accepted: started.accepted !== false,
    };
  } catch (error) {
    await host.deleteSession(child.id).catch(() => undefined);
    throw error;
  }
}

export function listLeadChildren(host, leadSessionId) {
  host.sessions.get(leadSessionId);
  const all = childrenOf(host, leadSessionId)
    .sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0)
      || String(left.id).localeCompare(String(right.id)));
  const listed = all.slice(0, MAX_LISTED_CHILDREN).map((session) => childRow(host, session));
  return {
    children: listed,
    total: all.length,
    truncated: all.length > listed.length,
  };
}

export async function archiveLeadChild(host, leadSessionId, childSessionId) {
  const lead = host.sessions.get(leadSessionId);
  if (lead.role !== 'lead') {
    throw new ContractError('desktop_session_invalid', 'session is not a lead session');
  }
  const child = childrenOf(host, leadSessionId).find((session) => session.id === childSessionId);
  if (!child) throw new ContractError('desktop_lead_child_missing', 'lead child session was not found');
  const archived = Number.isSafeInteger(child.archivedAt)
    ? child : await host.archive(childSessionId, true);
  return {
    session_id: archived.id,
    title: archived.title,
    archived: true,
    archived_at: archived.archivedAt,
  };
}

function childrenOf(host, leadSessionId) {
  return host.sessions.list().filter((session) => (
    session.parentSessionId === leadSessionId && session.id !== leadSessionId
  ));
}

function childRow(host, session) {
  const described = host.describe(session);
  return {
    session_id: session.id,
    title: session.title,
    role: session.role,
    status: described.status,
    work_state: session.workState,
    archived: Number.isSafeInteger(session.archivedAt),
    waiting_count: Array.isArray(described.waiting) ? described.waiting.length : 0,
    attention: session.attention?.kind ?? null,
    created_at: session.createdAt,
    last_activity_at: session.lastActivityAt,
  };
}
