// SPDX-License-Identifier: Apache-2.0
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';
import { assertContextPinCapacity, buildContextPin, removePinnedFromList } from './context-pins.js';

const CONTEXT_PINS_ROUTE = /^\/api\/sessions\/([^/]+)\/context-pins(?:\/([^/]+))?$/u;
const BODY_LIMIT = 65_536;

export async function dispatchContextPinRequest(context, request, response, url) {
  const match = CONTEXT_PINS_ROUTE.exec(url.pathname);
  if (!match) return false;
  const sessionId = decodeId(match[1]);
  if (match[2] === undefined) {
    return dispatchContextPins(context, request, response, sessionId);
  }
  return dispatchContextPin(context, request, response, sessionId, decodeId(match[2]));
}

async function dispatchContextPins(context, request, response, sessionId) {
  if (request.method === 'GET') {
    const session = context.sessions.get(sessionId);
    return sendJson(response, 200, { pins: session.contextPins ?? [] });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['GET', 'POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  const ctx = await context.host.ensureContext(sessionId);
  const session = context.sessions.get(sessionId);
  const prior = session.contextPins ?? [];
  const pin = buildContextPin(body, ctx.engine.transcript);
  assertContextPinCapacity(prior, pin);
  const pins = [...prior, pin];
  await updateContextPins(context, sessionId, pins);
  context.eventBus.publish('context.pins.changed', { sessionId, pins });
  return sendJson(response, 201, { pin, pins });
}

async function dispatchContextPin(context, request, response, sessionId, pinId) {
  if (request.method !== 'DELETE') throw methodNotAllowed(['DELETE']);
  const ctx = await context.host.ensureContext(sessionId);
  const session = context.sessions.get(sessionId);
  const result = removePinnedFromList(session.contextPins ?? [], pinId);
  await updateContextPins(context, sessionId, result.pins);
  context.eventBus.publish('context.pins.changed', { sessionId, pins: result.pins });
  return sendJson(response, 200, { removed: result.removed, pins: result.pins });
}

async function updateContextPins(context, sessionId, pins) {
  await context.sessions.patch(sessionId, { contextPins: pins });
  const ctx = await context.host.ensureContext(sessionId);
  ctx.engine.setPinnedContext(pins);
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
