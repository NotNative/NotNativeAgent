// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';
import { compactionTokenMeasurements, restoreTranscript } from './transcript.js';

const CONTEXT_NOTICE = 'context';

export async function compactActiveConversation(workspace) {
  return compactWorkspaceConversation(workspace, workspace.projection.activeId, { notice: true });
}

export async function handoffActiveConversation(workspace) {
  return handoffWorkspaceConversation(workspace, workspace.projection.activeId, { notice: true });
}

export async function handoffWorkspaceConversation(workspace, sessionId, options = {}) {
  const projected = requireProjectedSession(workspace, sessionId);
  const session = requireEngineSession(workspace, sessionId);
  const result = await session.engine.handoffConversation();
  refreshProjectedContext(workspace, projected, session, result);
  if (options.notice) workspace.projection.showNotice(
    CONTEXT_NOTICE, `Terse self-handoff created from ${result.omitted} records; future context starts from the handoff.`,
  );
  persistWorkspaceContext(workspace);
  return result;
}

export async function compactWorkspaceConversation(workspace, sessionId, options = {}) {
  const projected = requireProjectedSession(workspace, sessionId);
  const session = requireEngineSession(workspace, sessionId);
  const result = await session.engine.compactConversation();
  refreshProjectedContext(workspace, projected, session, result);
  const reduced = result.reduced ? ` and reduced ${result.reduced} retained payloads` : '';
  if (options.notice) workspace.projection.showNotice(
    CONTEXT_NOTICE, `Compaction omitted ${result.omitted} settled records${reduced}; retained ${result.retained}.`,
  );
  persistWorkspaceContext(workspace);
  return result;
}

function refreshProjectedContext(workspace, projected, session, result) {
  // Why: an engine result without a fact carries no compaction measurement — guard
  // both fields symmetrically so a null token reading cannot wipe the projection.
  const tokens = compactionTokenMeasurements(result?.fact ?? null);
  if (result?.fact) workspace.projection.apply(session.id, historicalCompactionEvent(result, tokens));
  if (Number.isFinite(result?.afterBytes)) projected.contextBytes = result.afterBytes;
  if (tokens.after !== null) projected.contextTokens = tokens.after;
}

function historicalCompactionEvent(result, tokens = compactionTokenMeasurements(result.fact)) {
  return {
    type: 'context_compaction_status', status: 'completed', historical: true,
    before_estimated_tokens: tokens.before,
    after_estimated_tokens: tokens.after,
    retained_records: result.retained, payload_compacted_records: result.reduced,
  };
}

function resetProjectedTranscript(workspace, projected, session) {
  // Why: restore validates the engine transcript first and rebuilds the records —
  // a transcript-shaped failure must leave the projection untouched, not emptied.
  restoreTranscript(workspace.projection, session.id, session.engine.transcript);
  projected.expandedTurns.clear();
  projected.detailedTurns.clear();
}

function persistWorkspaceContext(workspace) {
  workspace.tabPersistence?.observe(workspace._savePoolForBroker(), workspace._tasksForBroker());
  workspace.onChange();
}

export function requestConversationClear(workspace) {
  const session = workspace.projection.active();
  if (!session) throw new ContractError('session_missing', 'conversation is no longer available');
  session.confirmClear = true;
  workspace.projection.showNotice(CONTEXT_NOTICE, 'This removes the active conversation context. Confirm with /confirm clear conversation.');
  workspace.onChange();
}

export async function confirmConversationClear(workspace) {
  const projected = workspace.projection.active();
  if (!projected?.confirmClear) throw new ContractError('clear_confirmation_missing', 'request /clear conversation before confirming');
  try {
    return await clearWorkspaceConversation(workspace, projected.id, { notice: true });
  } finally {
    // Why: the confirmation disarms on every outcome — a failed clear must not leave
    // the session armed for a later /confirm that destroys without fresh consent.
    projected.confirmClear = false;
    workspace.onChange();
  }
}

export async function clearWorkspaceConversation(workspace, sessionId, options = {}) {
  const projected = requireProjectedSession(workspace, sessionId);
  const session = requireEngineSession(workspace, sessionId);
  const result = await session.engine.clearConversation();
  resetProjectedTranscript(workspace, projected, session);
  projected.contextBytes = 0;
  projected.contextTokens = 0;
  projected.confirmClear = false;
  if (options.notice) workspace.projection.showNotice(CONTEXT_NOTICE, `Cleared ${result.removed} context records from this conversation.`);
  persistWorkspaceContext(workspace);
  return result;
}

function requireProjectedSession(workspace, sessionId) {
  const projected = workspace.projection.sessions.get(sessionId);
  if (!projected) throw new ContractError('session_missing', 'conversation is no longer available');
  return projected;
}

function requireEngineSession(workspace, sessionId) {
  const session = workspace.sessions.get(sessionId);
  if (!session) throw new ContractError('session_missing', 'conversation is no longer available');
  return session;
}
