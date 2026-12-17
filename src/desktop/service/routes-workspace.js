// SPDX-License-Identifier: Apache-2.0
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';
import { WorkspaceFiles } from './workspace-files.js';
import { gitCommit, gitDiff, gitLog, gitStage, gitStatus, gitUnstage } from './workspace-git.js';

const WORKSPACE_ROUTE = /^\/api\/sessions\/([^/]+)\/(files|file|references|changes|source-control|git|recorded|terminals|worktree)(?:\/([^/]+))?(?:\/([^/]+))?$/u;

export async function dispatchWorkspaceRequest(context, request, response, url) {
  const match = WORKSPACE_ROUTE.exec(url.pathname);
  if (!match) return false;
  const sessionId = decodeId(match[1]);
  const resource = match[2];
  const first = match[3] ?? null;
  const second = match[4] ?? null;
  const session = context.sessions.get(sessionId);
  const files = context.workspaceFiles ?? (context.workspaceFiles = new WorkspaceFiles());
  if (resource === 'references' && first === null) {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    const paths = url.searchParams.getAll('path');
    return sendJson(response, 200, await files.readReferences(session.directory, paths));
  }
  if (resource === 'files' && first === 'references') {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    const paths = url.searchParams.getAll('path');
    return sendJson(response, 200, await files.readReferences(session.directory, paths));
  }
  if (resource === 'files' && first === null) return dispatchFiles(context, files, request, response, url, session);
  if (resource === 'file' && first === null) return dispatchFile(files, request, response, url, session);
  if (resource === 'changes' && first === null && request.method === 'GET') {
    return sendJson(response, 200, await changesSnapshot(context, session, sessionId));
  }
  if (resource === 'source-control' && first === null) {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    return sendJson(response, 200, await context.sourceControl.statusForSession(session));
  }
  if (resource === 'git' && ['stage', 'unstage', 'commit'].includes(first)) {
    return dispatchGitWrite(context, request, response, session, sessionId, first);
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
  if (resource === 'worktree' && first === null) return dispatchWorktree(context, request, response, sessionId);
  if (resource === 'terminals') return dispatchTerminals(context, request, response, sessionId, session, first, second, url);
  throw new HttpError(404, 'desktop_endpoint_missing', 'workspace endpoint was not found');
}

async function changesSnapshot(context, session, sessionId) {
  const [git, recorded] = await Promise.all([
    gitStatus(session.directory),
    context.host.recordedChanges(sessionId).catch(() => []),
  ]);
  return { ...git, worktree: session.worktree ?? null, recorded };
}

async function dispatchWorktree(context, request, response, sessionId) {
  if (request.method === 'GET') {
    return sendJson(response, 200, await context.host.worktreeInfo(sessionId));
  }
  if (request.method === 'POST') {
    const body = await readJsonBody(request, 8_192);
    const session = await context.host.createWorktree(sessionId, body);
    context.eventBus.publish('workspace.changed', { sessionId, resource: 'worktree', action: 'create' });
    return sendJson(response, 201, { session });
  }
  if (request.method === 'DELETE') {
    const body = await readJsonBody(request, 8_192);
    const options = normalizeWorktreeRemovalOptions(body);
    const result = await context.host.removeWorktree(sessionId, options);
    context.eventBus.publish('workspace.changed', { sessionId, resource: 'worktree', action: 'remove' });
    return sendJson(response, 200, result);
  }
  throw methodNotAllowed(['GET', 'POST', 'DELETE']);
}

function normalizeWorktreeRemovalOptions(body) {
  const keys = Object.keys(body);
  if (keys.some((key) => !['force', 'deleteBranch'].includes(key))) {
    throw new HttpError(400, 'desktop_worktree_invalid', 'worktree removal request contains an unknown field');
  }
  for (const key of ['force', 'deleteBranch']) {
    if (Object.hasOwn(body, key) && typeof body[key] !== 'boolean') {
      throw new HttpError(400, 'desktop_worktree_invalid', `${key} must be a boolean`);
    }
  }
  return { force: body.force === true, deleteBranch: body.deleteBranch === true };
}

async function dispatchGitWrite(context, request, response, session, sessionId, action) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  assertWorkspaceTrusted(context, session);
  const body = await readJsonBody(request, 65_536);
  let payload;
  if (action === 'commit') {
    const commit = await gitCommit(session.directory, body.message);
    payload = { commit };
  } else {
    const paths = action === 'stage'
      ? await gitStage(session.directory, body.paths)
      : await gitUnstage(session.directory, body.paths);
    payload = { paths };
  }
  const changes = await changesSnapshot(context, session, sessionId);
  context.eventBus.publish('workspace.changed', { sessionId, resource: 'changes', action });
  return sendJson(response, 200, { ...payload, changes });
}

function assertWorkspaceTrusted(context, session) {
  if (session.destination?.kind !== 'project') return;
  const project = context.projects.get(session.destination.projectId);
  if (project.trusted === false) {
    throw new HttpError(403, 'desktop_workspace_untrusted', 'project workspace is not trusted');
  }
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
  if (terminalId === null) return dispatchTerminalCollection(context, request, response, sessionId, session);
  if (terminalId === 'shells' && subaction === null) {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    return sendJson(response, 200, { shells: context.terminals.listShells() });
  }
  if (subaction === null) return dispatchTerminalResource(context, request, response, sessionId, terminalId);
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, subaction === 'input' ? 200_000 : 8_192);
  if (subaction === 'input') return sendJson(response, 200, context.terminals.input(sessionId, terminalId, body.data));
  if (subaction === 'stop') return sendJson(response, 200, { terminal: context.terminals.stop(sessionId, terminalId) });
  if (subaction === 'clear') return sendJson(response, 200, { terminal: context.terminals.clear(sessionId, terminalId) });
  if (subaction === 'rename') return sendJson(response, 200, { terminal: context.terminals.rename(sessionId, terminalId, body.title) });
  if (subaction === 'resize') {
    return sendJson(response, 200, { terminal: context.terminals.resize(sessionId, terminalId, body.cols, body.rows) });
  }
  throw new HttpError(404, 'desktop_endpoint_missing', 'terminal endpoint was not found');
}

async function dispatchTerminalCollection(context, request, response, sessionId, session) {
  if (request.method === 'GET') return sendJson(response, 200, { terminals: context.terminals.list(sessionId) });
  if (request.method === 'POST') {
    const body = await readJsonBody(request, 8_192);
    assertTerminalCreateBody(body);
    const terminal = context.terminals.create(sessionId, session.directory, {
      shell: body.shell,
      title: body.title,
    });
    return sendJson(response, 201, { terminal });
  }
  throw methodNotAllowed(['GET', 'POST']);
}

function dispatchTerminalResource(context, request, response, sessionId, terminalId) {
  if (request.method === 'GET') {
    return sendJson(response, 200, { terminal: context.terminals.transcript(sessionId, terminalId) });
  }
  if (request.method === 'DELETE') {
    const terminal = context.terminals.close(sessionId, terminalId);
    return sendJson(response, 200, { closed: true, terminalId, terminal });
  }
  throw methodNotAllowed(['GET', 'DELETE']);
}

function assertTerminalCreateBody(body) {
  const keys = Object.keys(body);
  if (keys.some((key) => !['shell', 'title'].includes(key))) {
    throw new HttpError(400, 'desktop_terminal_request_invalid', 'terminal create request contains an unknown field');
  }
  if (Object.hasOwn(body, 'shell') && typeof body.shell !== 'string') {
    throw new HttpError(400, 'desktop_terminal_shell_invalid', 'terminal shell preference must be text');
  }
  if (Object.hasOwn(body, 'title') && typeof body.title !== 'string') {
    throw new HttpError(400, 'desktop_terminal_title_invalid', 'terminal title must be text');
  }
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
