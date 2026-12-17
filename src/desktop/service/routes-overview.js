// SPDX-License-Identifier: Apache-2.0
import { sendJson, methodNotAllowed } from './http-util.js';
import { buildDesktopOverview } from './overview.js';

export async function dispatchOverviewRequest(context, request, response, url) {
  if (url.pathname !== '/api/overview') return false;
  if (request.method !== 'GET') throw methodNotAllowed(['GET']);
  const overview = await buildDesktopOverview(context);
  return sendJson(response, 200, overview);
}
