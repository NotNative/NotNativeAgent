// SPDX-License-Identifier: Apache-2.0
import { readJsonBody, sendJson, methodNotAllowed } from './http-util.js';

const PRESENCE_ROUTE = '/api/attention/presence';
const BODY_LIMIT = 4_096;

export async function dispatchAttentionRequest(context, request, response, url) {
  if (url.pathname !== PRESENCE_ROUTE) return false;
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const result = await context.attention.reportPresence(await readJsonBody(request, BODY_LIMIT));
  return sendJson(response, 200, result);
}
