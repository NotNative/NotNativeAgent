// SPDX-License-Identifier: Apache-2.0
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { newId, ContractError } from '../../ids.js';
import { normalizeSessionRole } from '../../session-roles.js';
import { HttpError } from './http-util.js';
import { createManagedWorktree, normalizeWorktreeRequest, removeManagedWorktree } from './workspace-worktree.js';

export async function createDesktopSession(context, body) {
  const role = normalizeSessionRole(body.role ?? 'session');
  const parentSessionId = body.parentSessionId === undefined || body.parentSessionId === null
    ? null : requireParentSession(context, body.parentSessionId);
  const destination = body.destination ?? { kind: 'chats' };
  if (!destination || typeof destination !== 'object' || Array.isArray(destination)) {
    throw new ContractError('desktop_destination_invalid', 'session destination is invalid');
  }
  const normalizedDestination = destination.kind === 'chats'
    ? { kind: 'chats' }
    : { kind: 'project', projectId: requireText(destination.projectId, 'project destination requires a project id') };
  let directory;
  const id = newId('ses');
  if (normalizedDestination.kind === 'chats') {
    directory = join(context.paths.desktopChats, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } else {
    directory = context.projects.get(normalizedDestination.projectId).directory;
  }
  if (normalizedDestination.kind === 'chats' && body.worktree !== undefined
    && body.worktree !== null && body.worktree !== false) {
    throw new HttpError(400, 'desktop_worktree_invalid', 'Worktrees are available only for project sessions.');
  }
  const request = body.worktree === undefined || body.worktree === null || body.worktree === false
    ? null : normalizeWorktreeRequest(body.worktree);
  const project = normalizedDestination.kind === 'project'
    ? context.projects.get(normalizedDestination.projectId) : null;
  if (request && project?.trusted === false) {
    throw new HttpError(403, 'desktop_workspace_untrusted', 'project workspace is not trusted');
  }
  const model = body.model === undefined ? await defaultModel(context) : normalizeModel(body.model);
  if (body.goal !== undefined && body.goal !== null
    && (typeof body.goal !== 'string' || body.goal.length > 2048)) {
    throw new ContractError('work_goal_invalid', 'goal must be bounded text');
  }
  let worktree = null;
  if (request && project) {
    worktree = await createManagedWorktree({
      repository: project.directory,
      path: join(context.paths.desktopWorktrees, id),
      sessionId: id,
      branch: request.branch,
    });
    directory = worktree.path;
  }
  let session;
  try {
    session = await context.sessions.create({
      id,
      title: typeof body.title === 'string' && body.title.trim() ? body.title : 'New chat',
      destination: normalizedDestination,
      directory,
      worktree,
      model,
      reviewPosture: body.reviewPosture ?? 'auto-review',
      role,
      parentSessionId,
    });
  } catch (error) {
    if (worktree) await removeManagedWorktree(worktree, { force: true, deleteBranch: true }).catch(() => undefined);
    throw error;
  }
  if (typeof body.goal === 'string' && body.goal.trim()) {
    await context.host.setGoal(session.id, body.goal);
  }
  const described = context.host.detail(session.id);
  context.eventBus.publish('session.created', { sessionId: session.id, session: described });
  return described;
}

export async function defaultModel(context) {
  const listed = await context.providers.list();
  if (listed.primary.providerId === null) return null;
  return { providerId: listed.primary.providerId, model: listed.primary.model };
}

export function normalizeModel(value) {
  if (value === null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.providerId === 'string' && value.providerId
      && typeof value.model === 'string' && value.model) {
      return { providerId: value.providerId, model: value.model };
    }
  }
  throw new ContractError('desktop_model_invalid', 'model selection is invalid');
}

function requireText(value, message) {
  if (typeof value !== 'string' || !value) throw new ContractError('desktop_destination_invalid', message);
  return value;
}

function requireParentSession(context, value) {
  if (typeof value !== 'string' || !context.sessions.has(value)) {
    throw new ContractError('desktop_session_invalid', 'parent session was not found');
  }
  return value;
}
