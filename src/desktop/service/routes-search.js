// SPDX-License-Identifier: Apache-2.0
import { queryInteger, sendJson, methodNotAllowed } from './http-util.js';
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT, searchDesktop } from './session-search.js';

export async function dispatchSearchRequest(context, request, response, url) {
  if (url.pathname !== '/api/search') return false;
  if (request.method !== 'GET') throw methodNotAllowed(['GET']);
  const query = url.searchParams.get('q');
  const limit = queryInteger(url, 'limit', DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
  const result = await searchDesktop({
    query,
    limit,
    sessions: context.sessions.list(),
    projects: context.projects.list(),
    paths: context.paths,
  });
  sendJson(response, 200, result);
  return true;
}
