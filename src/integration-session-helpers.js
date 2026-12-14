// SPDX-License-Identifier: Apache-2.0
import { ContractError, newId, requireExternalId } from './ids.js';
import { validatedIntegrationGoal } from './integration-goal.js';
import { validIntegrationContextObservation } from './integration-context-observation.js';
import { modelRouteFromBody } from './integration-session-model-route.js';
import { directoryFor } from './integration-session-description.js';

export function catalogRecord(context) {
  return {
    sessionId: context.sessionId, subjectId: context.subjectId, workspaceIds: [...context.workspaceIds],
    ...(context.workspaceBinding ? { workspaceBinding: context.workspaceBinding } : {}),
    title: context.title, directory: directoryFor(context), createdAt: context.createdAt,
    updatedAt: context.updatedAt, archivedAt: context.archivedAt, goalRevision: context.goalRevision,
    ...(context.creationFingerprint ? { creationFingerprint: context.creationFingerprint } : {}),
    ...(context.modelRoute ? { modelRoute: context.modelRoute } : {}),
    reviewMode: context.reviewMode, reviewRevision: context.reviewRevision,
    ...(context.contextUsage ? { contextUsage: context.contextUsage } : {}),
    ...(context.goal ? { goal: context.goal } : {}),
  };
}

export async function restoreIntegrationContexts(records, createContext) {
  for (const record of records) {
    if (!validCatalogRecord(record)) throw new ContractError('desktop_catalog_invalid', 'integration session catalog is invalid');
    await createContext(record.sessionId, { subjectId: record.subjectId, workspaceIds: record.workspaceIds }, {
      title: record.title, directory: record.directory, createdAt: record.createdAt,
      ...(record.workspaceBinding ? { workspaceBinding: record.workspaceBinding } : {}),
      updatedAt: record.updatedAt ?? record.createdAt, archivedAt: record.archivedAt ?? 0,
      goal: record.goal ?? null, goalRevision: record.goalRevision ?? 0, contextUsage: record.contextUsage ?? null,
      creationFingerprint: record.creationFingerprint, modelRoute: record.modelRoute,
      reviewMode: record.reviewMode ?? 'default', reviewRevision: record.reviewRevision ?? 0,
    });
  }
}

export function requirePrincipal(principal) {
  if (!principal || typeof principal.subjectId !== 'string' || !principal.subjectId.trim()
    || !Array.isArray(principal.workspaceIds) || principal.workspaceIds.length === 0
    || principal.workspaceIds.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new ContractError('desktop_principal_invalid', 'integration engine context requires an authenticated principal');
  }
}

export function samePrincipal(context, principal) {
  return context.subjectId === principal.subjectId && [...context.workspaceIds].every((id) => principal.workspaceIds.includes(id));
}

export function scopedPrincipal(context, principal) {
  return { ...principal, workspaceIds: [...context.workspaceIds] };
}

export function tombstoneCatalogContexts(contexts, quarantined) {
  // Invariant: quarantined records still exist in the durable catalog even
  // though no live engine was restored for them.
  return new Map([...quarantined.map((record) => [record.sessionId, record]), ...contexts]);
}

export function validCatalogRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  try {
    requireExternalId(record.sessionId, 'session_id');
    requirePrincipal(record);
  }
  catch {
    return false;
  }
  if (record.creationFingerprint !== undefined && !/^[a-f0-9]{64}$/u.test(record.creationFingerprint)) return false;
  if (record.modelRoute !== undefined) {
    try {
      if (!modelRouteFromBody({ providerID: record.modelRoute?.providerId, model: record.modelRoute?.model })) return false;
    } catch {
      return false;
    }
  }
  if (record.goal !== undefined) {
    try {
      validatedIntegrationGoal(record.goal);
    } catch {
      return false;
    }
  }
  if (record.goalRevision !== undefined && (!Number.isSafeInteger(record.goalRevision) || record.goalRevision < 0)) return false;
  if (record.contextUsage !== undefined && !validIntegrationContextObservation(record.contextUsage)) return false;
  if (record.reviewMode !== undefined && !['default', 'auto-review', 'unattended'].includes(record.reviewMode)) return false;
  if (record.reviewRevision !== undefined && (!Number.isSafeInteger(record.reviewRevision) || record.reviewRevision < 0)) return false;
  return typeof record.title === 'string' && record.title.length <= 256 && typeof record.directory === 'string'
    && record.directory.length <= 4096 && Number.isSafeInteger(record.createdAt) && record.createdAt > 0
    && (record.updatedAt === undefined || Number.isSafeInteger(record.updatedAt) && record.updatedAt >= record.createdAt)
    && (record.archivedAt === undefined || Number.isSafeInteger(record.archivedAt) && record.archivedAt >= 0);
}

export async function shutdownAfterFailedCreate(engine, initializationFailure) {
  if (!engine || typeof engine.shutdown !== 'function') return;
  try {
    await engine.shutdown({ version: '1.0', type: 'shutdown', request_id: newId('desktop_initialize_failed') });
  }
  catch (cleanupFailure) {
    const cause = new AggregateError([initializationFailure, cleanupFailure], 'integration engine initialization and cleanup failed.');
    throw new ContractError('desktop_setup_cleanup_failed', 'integration engine cleanup failed. Restart the native process before retrying.', { cause });
  }
}

export { replayConversation } from './integration-conversation-start.js';
