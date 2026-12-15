// SPDX-License-Identifier: Apache-2.0
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';
import { WorkspaceFiles } from './workspace-files.js';
import { gitDiff, gitLog, gitStatus } from './workspace-git.js';

const WORKSPACE_ROUTE = /^\/api\/sessions\/([^/]+)\/(files|file|changes|git|recorded|terminals)(?:\/([^/]+))?(?:\/([^/]+))?$/u;

export async function dispatchWorkspaceRequest(context, request, response, url) {
  const match = WORKSPACE_ROUTE.exec(url.pathname);
  if (!match) return false;
  const sessionId = decodeId(match[1]);
  const resource = match[2];
  const first = match[3] ?? null;
  const second = match[4] ?? null;
  const session = context.sessions.get(sessionId);
  const files = context.workspaceFiles ?? (context.workspaceFiles = new WorkspaceFiles());
  if (resource === 'files' && first === null) return dispatchFiles(context, files, request, response, url, session);
  if (resource === 'file' && first === null) return dispatchFile(files, request, response, url, session);
  if (resource === 'changes' && first === null && request.method === 'GET') {
    const [git, recorded] = await Promise.all([
      gitStatus(session.directory),
      context.host.recordedChanges(sessionId).catch(() => []),
    ]);
    return sendJson(response, 200, { ...git, recorded });
  }
  if (resource === 'git' && first === 'diff' && request.method === 'GET') {
    const filePath = url.searchParams.get('path') ?? '';
    return sendJson(response, 200, await gitDiff(session.directory, filePath));
  }
  if (resource === 'git' && first === 'log' && request.method === 'GET') {
    return sendJson(response, 200, await gitLog(session.directory));
  }
  if (resource === 'recorded' && first === 'diff' && request.method === 'GET') {
    try {
      const diff = await context.host.recordedDiff(sessionId, url.searchParams.get('path') || null);
      return sendJson(response, 200, { path: url.searchParams.get('path') || null, diff });
    } catch (error) {
      if (error?.code === 'diff_target_missing') {
        return sendJson(response, 200, { path: url.searchParams.get('path') || null, diff: '' });
      }
      throw error;
    }
  }
  if (resource === 'terminals') return dispatchTerminals(context, request, response, sessionId, session, first, second, url);
  throw new HttpError(404, 'desktop_endpoint_missing', 'workspace endpoint was not found');
}

async function dispatchFiles(context, files, request, response, url, session) {
  if (request.method !== 'GET') throw methodNotAllowed(['GET']);
  if (url.searchParams.get('search') !== null) {
    const query = url.searchParams.get('search') ?? '';
    return sendJson(response, 200, await files.search(session.directory, query));
  }
  const path = url.searchParams.get('path') ?? '';
  return sendJson(response, 200, await files.list(session.directory, path));
}

async function dispatchFile(files, request, response, url, session) {
  if (request.method === 'GET') {
    const path = url.searchParams.get('path') ?? '';
    return sendJson(response, 200, await files.read(session.directory, path));
  }
  if (request.method === 'PUT') {
    const body = await readJsonBody(request, 2_200_000);
    const result = await files.write(session.directory, body.path, body.content);
    return sendJson(response, 200, result);
  }
  throw methodNotAllowed(['GET', 'PUT']);
}

async function dispatchTerminals(context, request, response, sessionId, session, terminalId, subaction, url) {
  if (terminalId === null) {
    if (request.method === 'GET') return sendJson(response, 200, { terminals: context.terminals.list(sessionId) });
    if (request.method === 'POST') {
      const terminal = context.terminals.create(sessionId, session.directory);
      return sendJson(response, 201, { terminal });
    }
    throw methodNotAllowed(['GET', 'POST']);
  }
  if (subaction === null) {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    return sendJson(response, 200, { terminal: context.terminals.transcript(sessionId, terminalId) });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, 200_000);
  if (subaction === 'input') return sendJson(response, 200, context.terminals.input(sessionId, terminalId, body.data));
  if (subaction === 'stop') return sendJson(response, 200, { terminal: context.terminals.stop(sessionId, terminalId) });
  throw new HttpError(404, 'desktop_endpoint_missing', 'terminal endpoint was not found');
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
