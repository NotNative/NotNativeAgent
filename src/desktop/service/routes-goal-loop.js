// SPDX-License-Identifier: Apache-2.0
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';
import { setGoalLoop } from './session-goals.js';

const GOAL_LOOP_ROUTE = /^\/api\/sessions\/([^/]+)\/goal-loop$/u;
const BODY_LIMIT = 4_096;

export async function dispatchGoalLoopRequest(context, request, response, url) {
  const match = GOAL_LOOP_ROUTE.exec(url.pathname);
  if (!match) return false;
  const sessionId = decodeId(match[1]);
  if (request.method === 'GET') {
    const session = context.sessions.get(sessionId);
    return sendJson(response, 200, { goalLoop: session.goalLoop });
  }
  if (request.method !== 'PUT') throw methodNotAllowed(['GET', 'PUT']);
  const session = await setGoalLoop(context.host, sessionId, await readJsonBody(request, BODY_LIMIT));
  return sendJson(response, 200, { session, goalLoop: session.goalLoop });
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
