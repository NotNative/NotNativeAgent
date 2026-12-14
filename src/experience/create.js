// SPDX-License-Identifier: Apache-2.0
import { CanonicalIngress } from '../ingress.js';
import { ContractError, newId } from '../ids.js';
import { isGeneratedConversationName } from './conversation-title.js';
import { routePresentation } from './provider-catalog.js';
import { restoreDurablePresentation } from './transcript.js';
import { restorePresentation } from './presentation.js';

export async function attachCreatedSession(workspace, name, sessionId, options, sessionConfig, engine) {
  const ingress = new CanonicalIngress(engine, { interactive: true });
  const role = options.role ?? (workspace.sessions.size === 0 ? 'primary' : 'standard');
  const meaningful = options.meaningful ?? engine.transcript.some((item) => item.type === 'message' && item.role === 'user');
  workspace.sessions.set(sessionId, { id: sessionId, sessionId, name, engine, ingress, meaningful,
    main: options.main === true, nameLocked: options.nameLocked ?? !isGeneratedConversationName(name),
    autoNamed: options.autoNamed === true });
  const primary = sessionConfig.routes.primary;
  workspace.projection.addSession(sessionId, name, routePresentation(sessionConfig, primary, {
    workspace: sessionConfig.workspaceRoot,
  }), role);
  // Why: one guarded lookup — a projection that fails to register must fail the
  // attach with a contract error, not a TypeError three dereferences later.
  const projected = workspace.projection.sessions.get(sessionId);
  if (!projected) throw new ContractError('session_missing', 'the projection did not register the created session');
  projected.commandCapabilities = { memoryAvailable: engine.memory.enabled,
    mcpReady: engine.mcp.status().some((item) => item.state === 'ready') };
  restoreDurablePresentation(workspace.projection, sessionId, engine.restoredJournalRecords, engine.transcript, {
    truncated: engine.resumeBoundary?.hasMore === true,
  });
  projected.work = engine.workStatus();
  Object.assign(projected, engine.resumeBoundary ?? { beforeSequence: null, hasMore: false });
  restorePresentation(projected, engine, options.presentation);
  workspace.projection.activate(sessionId);
  if (options.persist !== false) await workspace._savePoolRecoverable();
  workspace.onChange();
  return sessionId;
}

export async function rollbackCreatedSession(workspace, sessionId, engine, previousActiveId, persist) {
  try {
    await engine.shutdown({ request_id: newId('tui_create_rollback'), type: 'shutdown' });
  } catch (error) {
    try { workspace.options.logger?.record({ type: 'session_create_cleanup_failed',
      code: error.code ?? 'session_shutdown_failed' }, { sessionId }); }
    catch { /* Cleanup diagnostics cannot replace the original create failure. */ }
  }
  workspace.sessions.delete(sessionId);
  // Why: sampled after the shutdown await but guarded by remove/activate — the
  // projection still owns the failed tab if it was never torn down meanwhile.
  const failedTabWasActive = workspace.projection.activeId === sessionId;
  if (workspace.projection.sessions.has(sessionId)) workspace.projection.remove(sessionId);
  if (failedTabWasActive && previousActiveId && workspace.projection.sessions.has(previousActiveId)) {
    workspace.projection.activate(previousActiveId);
  }
  if (persist) {
    try {
      await workspace._savePoolRecoverable();
    }
    catch { /* The original create failure remains primary. */ }
  }
  // Why: the rollback rewrote visible state — notify like the success path, or the
  // host renders a stale session list after a failed create.
  workspace.onChange();
}
