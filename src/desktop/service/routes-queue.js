// SPDX-License-Identifier: Apache-2.0
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';

const QUEUE_ROUTE = /^\/api\/sessions\/([^/]+)\/queue(?:\/([^/]+))?$/u;
const BODY_LIMIT = 262_144;

export async function dispatchMessageQueueRequest(context, request, response, url) {
  const match = QUEUE_ROUTE.exec(url.pathname);
  if (!match) return false;
  const sessionId = decodeId(match[1]);
  const itemId = match[2] === undefined ? null : decodeId(match[2]);
  if (itemId === null) return dispatchQueue(context, request, response, sessionId);
  if (request.method !== 'DELETE') throw methodNotAllowed(['DELETE']);
  const result = await context.messageQueue.remove(sessionId, itemId);
  return sendJson(response, 200, { removed: result.item, queue: result.queue });
}

async function dispatchQueue(context, request, response, sessionId) {
  if (request.method === 'GET') {
    return sendJson(response, 200, { queue: context.messageQueue.snapshot(sessionId) });
  }
  if (request.method === 'POST') {
    const body = await readJsonBody(request, BODY_LIMIT);
    const result = await context.messageQueue.enqueue(sessionId, body);
    return sendJson(response, 201, { item: result.item, queue: result.queue });
  }
  if (request.method === 'DELETE') {
    const result = await context.messageQueue.clearSession(sessionId);
    return sendJson(response, 200, { removed: result.removed, queue: result.queue });
  }
  throw methodNotAllowed(['GET', 'POST', 'DELETE']);
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
