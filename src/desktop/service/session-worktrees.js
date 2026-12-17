// SPDX-License-Identifier: Apache-2.0
import { join } from 'node:path';
import { HttpError } from './http-util.js';
import { createManagedWorktree, listManagedWorktrees, normalizeWorktreeRequest, removeManagedWorktree } from './workspace-worktree.js';

const DEFAULT_WORKTREES_DIRECTORY = 'worktrees';

export async function createSessionWorktree(host, sessionId, input) {
  const request = normalizeWorktreeRequest(input ?? {});
  const session = host.sessions.get(sessionId);
  const project = requireProjectSession(host, session);
  if (session.worktree) {
    throw new HttpError(409, 'desktop_worktree_exists', 'Session already has a worktree.');
  }
  if (project.trusted === false) {
    throw new HttpError(403, 'desktop_workspace_untrusted', 'project workspace is not trusted');
  }
  await host.evictIdleContext(sessionId, 'desktop_session_busy', 'session is busy');
  const metadata = await createManagedWorktree({
    repository: project.directory,
    path: join(worktreesRoot(host), sessionId),
    sessionId,
    branch: request?.branch ?? null,
  });
  try {
    return await host.patchSessionMetadata(sessionId, { directory: metadata.path, worktree: metadata });
  } catch (error) {
    await removeManagedWorktree(metadata, { force: true, deleteBranch: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeSessionWorktree(host, sessionId, options = {}) {
  const session = host.sessions.get(sessionId);
  if (!session.worktree) {
    throw new HttpError(409, 'desktop_worktree_missing', 'Session has no worktree.');
  }
  await host.evictIdleContext(sessionId, 'desktop_session_busy', 'session is busy');
  const removal = await removeManagedWorktree(session.worktree, {
    force: options.force === true,
    deleteBranch: options.deleteBranch === true,
  });
  const project = projectForSession(host, session);
  const directory = project?.directory ?? session.worktree.repository;
  const described = await host.patchSessionMetadata(sessionId, { directory, worktree: null });
  return { session: described, removal };
}

export async function sessionWorktreeInfo(host, sessionId) {
  const session = host.sessions.get(sessionId);
  const project = projectForSession(host, session);
  const repository = session.worktree?.repository ?? project?.directory ?? null;
  if (!repository) return { worktree: session.worktree ?? null, repository: false, worktrees: [] };
  const listed = await listManagedWorktrees(repository);
  return { worktree: session.worktree ?? null, repository: listed.repository, worktrees: listed.worktrees };
}

function requireProjectSession(host, session) {
  if (session.destination?.kind !== 'project') {
    throw new HttpError(400, 'desktop_worktree_invalid', 'Worktrees are available only for project sessions.');
  }
  const project = host.projects.get(session.destination.projectId);
  if (!project) throw new HttpError(404, 'desktop_project_missing', 'project was not found');
  return project;
}

function projectForSession(host, session) {
  if (session.destination?.kind !== 'project') return null;
  try {
    return host.projects.get(session.destination.projectId);
  } catch {
    return null;
  }
}

function worktreesRoot(host) {
  return host.paths.desktopWorktrees ?? join(host.paths.desktop, DEFAULT_WORKTREES_DIRECTORY);
}
