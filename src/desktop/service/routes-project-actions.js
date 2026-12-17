// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';

const PROJECT_ACTION_ROUTE = /^\/api\/projects\/([^/]+)\/actions(?:\/([^/]+))?(?:\/(run|stop|logs))?$/u;
const BODY_LIMIT = 8_192;

export async function dispatchProjectActionRequest(context, request, response, url) {
  const match = PROJECT_ACTION_ROUTE.exec(url.pathname);
  if (!match) return false;
  const projectId = decodeId(match[1]);
  const actionId = match[2] === undefined ? null : decodeId(match[2]);
  const action = match[3] ?? null;
  if (actionId === null) return dispatchProjectActions(context, request, response, projectId);
  if (action === null) return dispatchProjectAction(context, request, response, projectId, actionId);
  return dispatchProjectActionRun(context, request, response, projectId, actionId, action);
}

async function dispatchProjectActions(context, request, response, projectId) {
  const project = context.projects.get(projectId);
  if (request.method === 'GET') {
    return sendJson(response, 200, { projectId, actions: listWithState(context, projectId) });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['GET', 'POST']);
  assertTrusted(project);
  const body = await readJsonBody(request, BODY_LIMIT);
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes('name') || !keys.includes('command')) {
    throw new ContractError('desktop_project_action_invalid', 'action request requires name and command');
  }
  const created = await context.projectActions.create(projectId, { name: body.name, command: body.command });
  const actions = listWithState(context, projectId);
  context.eventBus.publish('project.actions.changed', { projectId, actions });
  return sendJson(response, 201, { action: created, actions });
}

async function dispatchProjectAction(context, request, response, projectId, actionId) {
  const project = context.projects.get(projectId);
  if (request.method === 'PATCH') {
    assertTrusted(project);
    const body = await readJsonBody(request, BODY_LIMIT);
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((key) => !['name', 'command'].includes(key))) {
      throw new ContractError('desktop_project_action_invalid', 'action update requires name or command');
    }
    const changes = {};
    if (Object.hasOwn(body, 'name')) changes.name = body.name;
    if (Object.hasOwn(body, 'command')) changes.command = body.command;
    const action = await context.projectActions.update(projectId, actionId, changes);
    const actions = listWithState(context, projectId);
    context.eventBus.publish('project.actions.changed', { projectId, actions });
    return sendJson(response, 200, { action, actions });
  }
  if (request.method === 'DELETE') {
    assertTrusted(project);
    const existing = context.projectActions.get(projectId, actionId);
    context.actionRunner.remove(projectId, actionId);
    await context.projectActions.remove(projectId, actionId);
    const actions = listWithState(context, projectId);
    context.eventBus.publish('project.actions.changed', { projectId, actions });
    return sendJson(response, 200, { removed: existing, actions });
  }
  throw methodNotAllowed(['PATCH', 'DELETE']);
}

async function dispatchProjectActionRun(context, request, response, projectId, actionId, action) {
  if (action === 'logs') {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    const definition = context.projectActions.get(projectId, actionId);
    return sendJson(response, 200, { log: context.actionRunner.logs(projectId, actionId), action: definition });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const project = context.projects.get(projectId);
  assertTrusted(project);
  const definition = context.projectActions.get(projectId, actionId);
  if (action === 'run') {
    const state = context.actionRunner.run(project, definition);
    const actions = listWithState(context, projectId);
    context.eventBus.publish('project.actions.changed', { projectId, actions });
    return sendJson(response, 202, { action: definition, state, actions });
  }
  const state = context.actionRunner.stop(projectId, actionId);
  const actions = listWithState(context, projectId);
  context.eventBus.publish('project.actions.changed', { projectId, actions });
  return sendJson(response, 200, { action: definition, state, actions });
}

function listWithState(context, projectId) {
  return context.projectActions.list(projectId).map((action) => ({
    ...action,
    state: context.actionRunner.state(projectId, action.id),
  }));
}

function assertTrusted(project) {
  if (project.trusted === false) {
    throw new HttpError(403, 'desktop_workspace_untrusted', 'project workspace is not trusted');
  }
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
