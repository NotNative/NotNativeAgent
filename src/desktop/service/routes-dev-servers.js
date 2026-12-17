// SPDX-License-Identifier: Apache-2.0
import { sendJson, HttpError, methodNotAllowed } from './http-util.js';

export async function dispatchDevServerRequest(context, request, response, url) {
  if (url.pathname !== '/api/dev-servers') return false;
  if (request.method !== 'GET') throw methodNotAllowed(['GET']);
  const result = await context.devServers.list();
  if (!result.ok) {
    throw new HttpError(503, 'desktop_dev_servers_unavailable', 'loopback port discovery is unavailable');
  }
  return sendJson(response, 200, {
    servers: result.servers ?? [],
    truncated: result.truncated === true,
  });
}
