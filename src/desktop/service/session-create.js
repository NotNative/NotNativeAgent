// SPDX-License-Identifier: Apache-2.0
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { newId, ContractError } from '../../ids.js';

export async function createDesktopSession(context, body) {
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
    const project = context.projects.get(normalizedDestination.projectId);
    directory = project.directory;
  }
  const model = body.model === undefined ? await defaultModel(context) : normalizeModel(body.model);
  if (body.goal !== undefined && body.goal !== null
    && (typeof body.goal !== 'string' || body.goal.length > 2048)) {
    throw new ContractError('work_goal_invalid', 'goal must be bounded text');
  }
  const session = await context.sessions.create({
    id,
    title: typeof body.title === 'string' && body.title.trim() ? body.title : 'New chat',
    destination: normalizedDestination,
    directory,
    model,
    reviewPosture: body.reviewPosture ?? 'auto-review',
  });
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
