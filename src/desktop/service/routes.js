// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { readJsonBody, sendJson, HttpError, methodNotAllowed, queryInteger } from './http-util.js';
import { TRAJECTORY_LIMITS } from './trajectory-evidence.js';
import { createDesktopSession, normalizeModel } from './session-create.js';
import { dispatchScheduledTaskRequest } from './routes-scheduled.js';
import { dispatchMessageQueueRequest } from './routes-queue.js';
import { dispatchSearchRequest } from './routes-search.js';
import { dispatchFolderRequest } from './routes-folders.js';
import { dispatchSnippetRequest } from './routes-snippets.js';
import { dispatchThemeRequest } from './routes-themes.js';
import { dispatchContextPinRequest } from './routes-context-pins.js';
import { dispatchGoalLoopRequest } from './routes-goal-loop.js';
import { dispatchSessionBulkRequest } from './routes-session-bulk.js';
import { setSessionRole } from './lead-delegation.js';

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
  if (await dispatchSearchRequest(context, request, response, url)) return;
  const scheduled = await dispatchScheduledTaskRequest(context, request, response, url);
  if (scheduled !== false) return;
  if (url.pathname === '/api/projects') return dispatchProjects(context, request, response);
  const projectMatch = PROJECT_ROUTE.exec(url.pathname);
  if (projectMatch) return dispatchProject(context, request, response, projectMatch);
  if (url.pathname === '/api/sessions') return dispatchSessions(context, request, response);
  const bulk = await dispatchSessionBulkRequest(context, request, response, url);
  if (bulk !== false) return;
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
  const queue = await dispatchMessageQueueRequest(context, request, response, url);
  if (queue !== false) return;
  const folders = await dispatchFolderRequest(context, request, response, url);
  if (folders !== false) return;
  const snippets = await dispatchSnippetRequest(context, request, response, url);
  if (snippets !== false) return;
  const themes = await dispatchThemeRequest(context, request, response, url);
  if (themes !== false) return;
  const contextPins = await dispatchContextPinRequest(context, request, response, url);
  if (contextPins !== false) return;
  const goalLoop = await dispatchGoalLoopRequest(context, request, response, url);
  if (goalLoop !== false) return;
  if (/^\/api\/sessions\/[^/]+\/(?:files|file|references|changes|source-control|git|recorded|terminals|worktree)(?:\/|$)/u.test(url.pathname)) {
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
    const body = await readProjectUpdateBody(request);
    const project = await context.projects.update(id, body);
    context.eventBus.publish('projects.changed', { projects: context.projects.list() });
    return sendJson(response, 200, { project });
  }
  if (request.method === 'DELETE') {
    const project = await context.projects.remove(id);
    context.actionRunner?.clearProject?.(id);
    await context.projectActions?.removeProject?.(id);
    const removedFolders = await context.folders.removeProject(id);
    for (const removedId of removedFolders.removedIds) {
      await context.host.clearFolder(removedId);
    }
    if (removedFolders.removedIds.length > 0) {
      context.eventBus.publish('folders.changed', { folders: context.folders.list() });
    }
    context.eventBus.publish('projects.changed', { projects: context.projects.list() });
    return sendJson(response, 200, { removed: project });
  }
  throw methodNotAllowed(['GET', 'PATCH', 'DELETE']);
}

async function readProjectUpdateBody(request) {
  const body = await readJsonBody(request, 8_192);
  const keys = Object.keys(body);
  const allowed = keys.length > 0 && keys.every((key) => ['name', 'icon', 'color'].includes(key));
  if (!allowed) {
    throw new ContractError('desktop_project_invalid', 'project update requires name, icon, or color');
  }
  return body;
}

async function dispatchSessions(context, request, response) {
  if (request.method === 'GET') {
    return sendJson(response, 200, { sessions: context.host.list() });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['GET', 'POST']);
  const body = await readJsonBody(request);
  const session = await createDesktopSession(context, body);
  return sendJson(response, 201, { session });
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
  if (action === 'context-sources' && subaction === null) {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    return sendJson(response, 200, await context.host.contextSources(id));
  }
  if (action === 'trajectory' && subaction === null) {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    return sendJson(response, 200, await context.host.trajectory(id, trajectoryQuery(url)));
  }
  if (['messages', 'context', 'mcp', 'skills', 'work'].includes(action)
    && request.method === 'GET' && subaction === null) {
    return sendJson(response, 200, await sessionRead(context, id, action));
  }
  if (action === 'active') {
    if (request.method !== 'POST') throw methodNotAllowed(['POST']);
    return sendJson(response, 200, { session: await context.host.markActive(id) });
  }
  if (action === 'prompt' || action === 'steer' || action === 'interrupt' || action === 'attachments') {
    return dispatchConversation(context, request, response, id, action, subaction);
  }
  if (action === 'model' || action === 'posture') return dispatchSessionSetting(context, request, response, id, action);
  if (action === 'waiting' && subaction === null && request.method === 'GET') {
    return sendJson(response, 200, { waiting: context.host.detail(id).waiting });
  }
  return dispatchSessionAction(context, request, response, id, action, subaction);
}

function trajectoryQuery(url) {
  return {
    family: url.searchParams.get('family') ?? 'all',
    query: url.searchParams.get('q') ?? '',
    limit: queryInteger(url, 'limit', TRAJECTORY_LIMITS.defaultLimit, 1, TRAJECTORY_LIMITS.maxLimit),
    cursor: queryInteger(url, 'cursor', 0, 0, TRAJECTORY_LIMITS.maxCursor),
  };
}

async function sessionRead(context, id, action) {
  if (action === 'messages') return context.host.messages(id);
  if (action === 'context') return context.host.contextInfo(id);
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

async function dispatchConversation(context, request, response, id, action, subaction) {
  if (action === 'attachments' && subaction !== null) {
    if (request.method !== 'DELETE') throw methodNotAllowed(['DELETE']);
    const uploadId = decodeId(subaction);
    return sendJson(response, 200, { removed: context.host.discardAttachment(id, uploadId) });
  }
  if (subaction !== null) throw new HttpError(404, 'desktop_endpoint_missing', 'session endpoint was not found');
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
  const body = ['compact', 'unrevert', 'pin', 'unpin', 'read'].includes(action) ? {} : await readJsonBody(request);
  if (action === 'read') return sendJson(response, 200, { session: await context.attention.markRead(id) });
  if (action === 'pin') return sendJson(response, 200, { session: await context.host.pin(id) });
  if (action === 'unpin') return sendJson(response, 200, { session: await context.host.unpin(id) });
  if (action === 'rename') return sendJson(response, 200, { session: await context.host.rename(id, body.title) });
  if (action === 'role') return sendJson(response, 200, { session: await setSessionRole(context.host, id, body.role) });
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


