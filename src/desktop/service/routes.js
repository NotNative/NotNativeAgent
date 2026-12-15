// SPDX-License-Identifier: Apache-2.0
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { newId, ContractError } from '../../ids.js';
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';

const SESSION_ROUTE = /^\/api\/sessions\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/u;
const PROJECT_ROUTE = /^\/api\/projects\/([^/]+)(?:\/([^/]+))?$/u;
const PROVIDER_ROUTE = /^\/api\/providers\/([^/]+)(?:\/([^/]+))?$/u;
const TRASH_ROUTE = /^\/api\/trash\/([^/]+)\/restore$/u;
const TASK_ROUTE = /^\/api\/sessions\/([^/]+)\/work\/tasks\/([^/]+)$/u;
const GOAL_ACTION_ROUTE = /^\/api\/sessions\/([^/]+)\/work\/goal\/(complete|block|reopen)$/u;
const WAITING_ROUTE = /^\/api\/sessions\/([^/]+)\/waiting\/([^/]+)\/(decision|question|decline)$/u;

export async function dispatchCoreRequest(context, request, response, url) {
  if (url.pathname === '/api/info' && request.method === 'GET') {
    return sendJson(response, 200, context.info());
  }
  if (url.pathname === '/api/auth/session' && request.method === 'GET') {
    return sendJson(response, 200, { principal: context.authSession.principal, csrfToken: context.authSession.csrfToken });
  }
  if (url.pathname === '/api/preferences') return dispatchPreferences(context, request, response);
  if (url.pathname === '/api/projects') return dispatchProjects(context, request, response);
  const projectMatch = PROJECT_ROUTE.exec(url.pathname);
  if (projectMatch) return dispatchProject(context, request, response, projectMatch);
  if (url.pathname === '/api/sessions') return dispatchSessions(context, request, response);
  if (url.pathname === '/api/trash' && request.method === 'GET') {
    return sendJson(response, 200, { trash: await context.host.listTrash() });
  }
  const trashMatch = TRASH_ROUTE.exec(url.pathname);
  if (trashMatch) {
    if (request.method !== 'POST') throw methodNotAllowed(['POST']);
    const decoded = decodeId(trashMatch[1]);
    const session = await context.host.restoreTrash(decoded);
    return sendJson(response, 200, { session });
  }
  const waitingMatch = WAITING_ROUTE.exec(url.pathname);
  if (waitingMatch) return dispatchWaiting(context, request, response, waitingMatch);
  if (/^\/api\/sessions\/[^/]+\/(?:files|file|changes|git|recorded|terminals)(?:\/|$)/u.test(url.pathname)) {
    return false;
  }
  const taskMatch = TASK_ROUTE.exec(url.pathname);
  if (taskMatch) return dispatchTask(context, request, response, taskMatch);
  const goalActionMatch = GOAL_ACTION_ROUTE.exec(url.pathname);
  if (goalActionMatch) {
    if (request.method !== 'POST') throw methodNotAllowed(['POST']);
    const work = await context.host.goalAction(decodeId(goalActionMatch[1]), goalActionMatch[2], await readJsonBody(request));
    return sendJson(response, 200, { work });
  }
  const sessionMatch = SESSION_ROUTE.exec(url.pathname);
  if (sessionMatch) return dispatchSession(context, request, response, sessionMatch, url);
  if (url.pathname === '/api/settings') return dispatchSettings(context, request, response);
  if (url.pathname === '/api/providers') return dispatchProviders(context, request, response);
  if (url.pathname === '/api/providers/primary') return dispatchPrimaryRoute(context, request, response);
  const providerMatch = PROVIDER_ROUTE.exec(url.pathname);
  if (providerMatch) return dispatchProvider(context, request, response, providerMatch);
  return false;
}

async function dispatchPreferences(context, request, response) {
  if (request.method === 'GET') return sendJson(response, 200, { preferences: context.preferences.get() });
  if (request.method === 'PATCH') {
    const preferences = await context.preferences.update(await readJsonBody(request, 32_768));
    context.eventBus.publish('preferences.changed', { preferences });
    return sendJson(response, 200, { preferences });
  }
  throw methodNotAllowed(['GET', 'PATCH']);
}

async function dispatchProjects(context, request, response) {
  if (request.method === 'GET') return sendJson(response, 200, { projects: context.projects.list() });
  if (request.method === 'POST') {
    const project = await context.projects.add(await readJsonBody(request));
    context.eventBus.publish('projects.changed', { projects: context.projects.list() });
    return sendJson(response, 201, { project });
  }
  throw methodNotAllowed(['GET', 'POST']);
}

async function dispatchProject(context, request, response, match) {
  const id = decodeId(match[1]);
  const action = match[2] ?? null;
  if (action === 'trust') {
    if (request.method !== 'POST') throw methodNotAllowed(['POST']);
    const project = await context.projects.trust(id);
    context.eventBus.publish('projects.changed', { projects: context.projects.list() });
    return sendJson(response, 200, { project });
  }
  if (action !== null) throw new HttpError(404, 'desktop_endpoint_missing', 'project endpoint was not found');
  if (request.method === 'GET') return sendJson(response, 200, { project: context.projects.get(id) });
  if (request.method === 'PATCH') {
    const body = await readJsonBody(request);
    const project = await context.projects.rename(id, body.name);
    context.eventBus.publish('projects.changed', { projects: context.projects.list() });
    return sendJson(response, 200, { project });
  }
  if (request.method === 'DELETE') {
    const project = await context.projects.remove(id);
    context.eventBus.publish('projects.changed', { projects: context.projects.list() });
    return sendJson(response, 200, { removed: project });
  }
  throw methodNotAllowed(['GET', 'PATCH', 'DELETE']);
}

async function dispatchSessions(context, request, response) {
  if (request.method === 'GET') {
    return sendJson(response, 200, { sessions: context.host.list() });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['GET', 'POST']);
  const body = await readJsonBody(request);
  const session = await createSession(context, body);
  return sendJson(response, 201, { session });
}

async function createSession(context, body) {
  const destination = body.destination ?? { kind: 'chats' };
  if (!destination || typeof destination !== 'object' || Array.isArray(destination)) {
    throw new ContractError('desktop_destination_invalid', 'session destination is invalid');
  }
  const normalizedDestination = destination.kind === 'chats'
    ? { kind: 'chats' }
    : { kind: 'project', projectId: requireText(destination.projectId, 'project destination requires a project id') };
  let directory;
  let id = newId('ses');
  if (normalizedDestination.kind === 'chats') {
    directory = join(context.paths.desktopChats, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } else {
    const project = context.projects.get(normalizedDestination.projectId);
    directory = project.directory;
  }
  let model = body.model === undefined ? await defaultModel(context) : normalizeModel(body.model);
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

async function defaultModel(context) {
  const listed = await context.providers.list();
  if (listed.primary.providerId === null) return null;
  return { providerId: listed.primary.providerId, model: listed.primary.model };
}

function normalizeModel(value) {
  if (value === null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.providerId === 'string' && value.providerId
      && typeof value.model === 'string' && value.model) {
      return { providerId: value.providerId, model: value.model };
    }
  }
  throw new ContractError('desktop_model_invalid', 'model selection is invalid');
}

async function dispatchSession(context, request, response, match, url) {
  const id = decodeId(match[1]);
  const action = match[2] ?? null;
  const subaction = match[3] ?? null;
  if (action === null) {
    if (request.method === 'GET') return sendJson(response, 200, { session: context.host.detail(id) });
    if (request.method === 'PATCH') return patchSession(context, request, response, id);
    if (request.method === 'DELETE') {
      const trashed = await context.host.deleteSession(id);
      context.terminals.clearSession(id);
      return sendJson(response, 200, { trashed });
    }
    throw methodNotAllowed(['GET', 'PATCH', 'DELETE']);
  }
  if (['messages', 'context', 'trajectory', 'mcp', 'skills', 'work'].includes(action)
    && request.method === 'GET' && subaction === null) {
    return sendJson(response, 200, await sessionRead(context, id, action));
  }
  if (action === 'active') {
    if (request.method !== 'POST') throw methodNotAllowed(['POST']);
    return sendJson(response, 200, { session: await context.host.markActive(id) });
  }
  if (action === 'prompt' || action === 'steer' || action === 'interrupt' || action === 'attachments') {
    return dispatchConversation(context, request, response, id, action);
  }
  if (action === 'model' || action === 'posture') return dispatchSessionSetting(context, request, response, id, action);
  if (action === 'waiting' && subaction === null && request.method === 'GET') {
    return sendJson(response, 200, { waiting: context.host.detail(id).waiting });
  }
  return dispatchSessionAction(context, request, response, id, action, subaction);
}

async function sessionRead(context, id, action) {
  if (action === 'messages') return context.host.messages(id);
  if (action === 'context') return context.host.contextInfo(id);
  if (action === 'trajectory') return context.host.trajectory(id);
  if (action === 'mcp') return context.host.mcpStatus(id);
  if (action === 'skills') return { skills: await context.host.skills(id) };
  return { work: await context.host.work(id) };
}

async function patchSession(context, request, response, id) {
  const body = await readJsonBody(request);
  const allowed = new Set(['title', 'destination', 'reviewPosture']);
  if (Object.keys(body).length === 0 || Object.keys(body).some((key) => !allowed.has(key))) {
    throw new ContractError('desktop_session_patch_invalid', 'session patch contains an unknown field');
  }
  if (Object.hasOwn(body, 'title')) await context.host.rename(id, body.title);
  if (Object.hasOwn(body, 'destination')) await context.host.setDestination(id, body.destination);
  if (Object.hasOwn(body, 'reviewPosture')) await context.host.setReviewPosture(id, body.reviewPosture);
  return sendJson(response, 200, { session: context.host.detail(id) });
}

async function dispatchConversation(context, request, response, id, action) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, action === 'attachments' ? 1_500_000 : 1_000_000);
  if (action === 'prompt') {
    const result = await context.host.submitPrompt(id, body);
    return sendJson(response, 202, result);
  }
  if (action === 'steer') {
    const result = await context.host.steer(id, body.content);
    return sendJson(response, 200, { result });
  }
  if (action === 'interrupt') {
    const result = await context.host.interrupt(id);
    return sendJson(response, 200, { result });
  }
  const upload = await context.host.uploadAttachment(id, body);
  return sendJson(response, 201, upload);
}

async function dispatchSessionSetting(context, request, response, id, action) {
  if (action === 'model') {
    if (request.method === 'GET') return sendJson(response, 200, { model: context.sessions.get(id).model });
    if (request.method !== 'PUT' && request.method !== 'PATCH') throw methodNotAllowed(['GET', 'PUT']);
    const body = await readJsonBody(request);
    let selected;
    if (body.model === null) selected = null;
    else if (body.model && typeof body.model === 'object') selected = normalizeModel(body.model);
    else selected = normalizeModel({ providerId: body.providerId, model: body.modelName ?? body.model });
    return sendJson(response, 200, { session: await context.host.setModel(id, selected) });
  }
  if (request.method !== 'PUT' && request.method !== 'PATCH') throw methodNotAllowed(['PUT']);
  const body = await readJsonBody(request);
  return sendJson(response, 200, { session: await context.host.setReviewPosture(id, body.posture) });
}

async function dispatchSessionAction(context, request, response, id, action, subaction) {
  if (action === 'work') {
    if (subaction === 'goal') return dispatchGoal(context, request, response, id);
    if (subaction === 'tasks') {
      if (request.method !== 'POST') throw methodNotAllowed(['POST']);
      const body = await readJsonBody(request);
      return sendJson(response, 201, { work: await context.host.addTask(id, body.title) });
    }
    if (request.method === 'DELETE') {
      return sendJson(response, 200, { work: await context.host.goalAction(id, 'clear') });
    }
    throw new HttpError(404, 'desktop_endpoint_missing', 'work endpoint was not found');
  }
  if (subaction !== null) throw new HttpError(404, 'desktop_endpoint_missing', 'session endpoint was not found');
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = ['compact', 'unrevert'].includes(action) ? {} : await readJsonBody(request);
  if (action === 'rename') return sendJson(response, 200, { session: await context.host.rename(id, body.title) });
  if (action === 'archive') return sendJson(response, 200, { session: await context.host.archive(id, body.archived !== false) });
  if (action === 'unarchive') return sendJson(response, 200, { session: await context.host.archive(id, false) });
  if (action === 'done') return sendJson(response, 200, { session: await context.host.setDone(id, true) });
  if (action === 'reopen') return sendJson(response, 200, { session: await context.host.setDone(id, false) });
  if (action === 'track') return sendJson(response, 200, { session: await context.host.track(id) });
  if (action === 'compact') return sendJson(response, 200, await context.host.compact(id));
  if (action === 'fork') return sendJson(response, 201, { session: await context.host.fork(id, body) });
  if (action === 'revert') return sendJson(response, 200, await context.host.revert(id, body));
  if (action === 'unrevert') return sendJson(response, 200, await context.host.unrevert(id));
  throw new HttpError(404, 'desktop_endpoint_missing', 'session action was not found');
}

async function dispatchGoal(context, request, response, id) {
  if (request.method === 'PUT' || request.method === 'POST') {
    const body = await readJsonBody(request);
    return sendJson(response, 200, { work: await context.host.setGoal(id, body.objective ?? null) });
  }
  if (request.method === 'DELETE') {
    return sendJson(response, 200, { work: await context.host.goalAction(id, 'clear') });
  }
  throw methodNotAllowed(['PUT', 'DELETE']);
}

async function dispatchTask(context, request, response, match) {
  if (request.method !== 'PATCH') throw methodNotAllowed(['PATCH']);
  const id = decodeId(match[1]);
  const taskId = decodeId(match[2]);
  const body = await readJsonBody(request);
  return sendJson(response, 200, { work: await context.host.updateTask(id, taskId, body.status, body.detail) });
}

async function dispatchWaiting(context, request, response, match) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const id = decodeId(match[1]);
  const waitingId = decodeId(match[2]);
  const action = match[3];
  const body = await readJsonBody(request);
  if (action === 'decision') {
    const result = await context.host.decidePermission(id, waitingId, body);
    return sendJson(response, 200, { result });
  }
  if (action === 'question') {
    const result = await context.host.answerQuestion(id, waitingId, body.answers);
    return sendJson(response, 200, { result });
  }
  const result = await context.host.declineQuestion(id, waitingId, body.reason);
  return sendJson(response, 200, { result });
}

async function dispatchSettings(context, request, response) {
  if (request.method === 'GET') return sendJson(response, 200, { settings: await context.providers.settings() });
  if (request.method === 'PATCH') {
    const settings = await context.providers.updateSettings(await readJsonBody(request));
    context.configChanged();
    context.eventBus.publish('config.changed', { settings });
    return sendJson(response, 200, { settings });
  }
  throw methodNotAllowed(['GET', 'PATCH']);
}

async function dispatchProviders(context, request, response) {
  if (request.method === 'GET') return sendJson(response, 200, await context.providers.list());
  if (request.method === 'POST') {
    const created = await context.providers.create(await readJsonBody(request));
    context.configChanged();
    context.eventBus.publish('config.changed', { providers: await context.providers.list() });
    return sendJson(response, 201, created);
  }
  throw methodNotAllowed(['GET', 'POST']);
}

async function dispatchPrimaryRoute(context, request, response) {
  if (request.method !== 'PUT' && request.method !== 'PATCH' && request.method !== 'POST') {
    throw methodNotAllowed(['PUT']);
  }
  const body = await readJsonBody(request);
  const result = await context.providers.setPrimary(body.providerId, body.model);
  context.configChanged();
  context.eventBus.publish('config.changed', { providers: await context.providers.list() });
  return sendJson(response, 200, result);
}

async function dispatchProvider(context, request, response, match) {
  const id = decodeId(match[1]);
  const action = match[2] ?? null;
  if (action === 'discover' || action === 'test') {
    if (request.method !== 'POST') throw methodNotAllowed(['POST']);
    return sendJson(response, 200, await context.providers[action](id));
  }
  if (action !== null) throw new HttpError(404, 'desktop_endpoint_missing', 'provider endpoint was not found');
  if (request.method === 'PATCH') {
    const result = await context.providers.update(id, await readJsonBody(request));
    context.configChanged();
    context.eventBus.publish('config.changed', { providers: await context.providers.list() });
    return sendJson(response, 200, result);
  }
  if (request.method === 'DELETE') {
    const result = await context.providers.remove(id);
    context.configChanged();
    context.eventBus.publish('config.changed', { providers: await context.providers.list() });
    return sendJson(response, 200, result);
  }
  throw methodNotAllowed(['PATCH', 'DELETE']);
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}

function requireText(value, message) {
  if (typeof value !== 'string' || !value) throw new ContractError('desktop_destination_invalid', message);
  return value;
}
