// SPDX-License-Identifier: Apache-2.0
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';

const TASK_ROUTE = /^\/api\/scheduled-tasks\/([^/]+)(?:\/(run))?$/u;
const BODY_LIMIT = 131_072;

export async function dispatchScheduledTaskRequest(context, request, response, url) {
  if (url.pathname === '/api/scheduled-tasks') {
    if (request.method === 'GET') return sendJson(response, 200, { tasks: await context.scheduledTasks.refresh() });
    if (request.method === 'POST') {
      const task = await context.scheduledTasks.create(await readJsonBody(request, BODY_LIMIT));
      return sendJson(response, 201, { task });
    }
    throw methodNotAllowed(['GET', 'POST']);
  }
  const match = TASK_ROUTE.exec(url.pathname);
  if (!match) return false;
  const id = decodeId(match[1]);
  const action = match[2] ?? null;
  if (action === 'run') {
    if (request.method !== 'POST') throw methodNotAllowed(['POST']);
    const task = await context.scheduledTasks.runNow(id);
    return sendJson(response, 200, { task });
  }
  if (request.method === 'GET') {
    await context.scheduledTasks.refresh();
    return sendJson(response, 200, { task: context.scheduledTasks.get(id) });
  }
  if (request.method === 'PATCH') {
    const task = await context.scheduledTasks.update(id, await readJsonBody(request, BODY_LIMIT));
    return sendJson(response, 200, { task });
  }
  if (request.method === 'DELETE') {
    const removed = await context.scheduledTasks.remove(id);
    return sendJson(response, 200, { removed });
  }
  throw methodNotAllowed(['GET', 'PATCH', 'DELETE']);
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
