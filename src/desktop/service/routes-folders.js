// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';
import { folderMatchesSession } from './folders.js';

const FOLDER_ROUTE = /^\/api\/folders(?:\/([^/]+))?(?:\/([^/]+))?$/u;
const SESSION_FOLDER_ROUTE = /^\/api\/sessions\/([^/]+)\/folder$/u;
const FOLDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const BODY_LIMIT = 4_096;

export async function dispatchFolderRequest(context, request, response, url) {
  const sessionMatch = SESSION_FOLDER_ROUTE.exec(url.pathname);
  if (sessionMatch) return dispatchSessionFolder(context, request, response, decodeId(sessionMatch[1]));
  const match = FOLDER_ROUTE.exec(url.pathname);
  if (!match) return false;
  if (match[1] === undefined) return dispatchFolders(context, request, response);
  if (match[2] !== undefined) return dispatchFolderAction(context, request, response, decodeId(match[1]), match[2]);
  return dispatchFolder(context, request, response, decodeId(match[1]));
}

async function dispatchFolders(context, request, response) {
  if (request.method === 'GET') {
    return sendJson(response, 200, { folders: context.folders.list() });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['GET', 'POST']);
  const body = await readCreateFolderBody(request);
  if (body.projectId !== null) {
    context.projects.get(body.projectId);
  }
  const folder = await context.folders.create(body.name, body.parentId, body.projectId);
  const folders = context.folders.list();
  context.eventBus.publish('folders.changed', { folders });
  return sendJson(response, 201, { folder, folders });
}

async function dispatchFolder(context, request, response, id) {
  if (request.method === 'PATCH') {
    const body = await readFolderNameBody(request);
    const folder = await context.folders.rename(id, body.name);
    const folders = context.folders.list();
    context.eventBus.publish('folders.changed', { folders });
    return sendJson(response, 200, { folder, folders });
  }
  if (request.method === 'DELETE') {
    const removed = await context.folders.remove(id);
    for (const removedId of removed.removedIds) {
      await context.host.clearFolder(removedId);
    }
    const folders = context.folders.list();
    context.eventBus.publish('folders.changed', { folders });
    return sendJson(response, 200, { removed: removed.removed, removedIds: removed.removedIds, folders });
  }
  throw methodNotAllowed(['PATCH', 'DELETE']);
}

async function dispatchFolderAction(context, request, response, id, action) {
  if (action === 'move') return dispatchFolderMove(context, request, response, id);
  if (action === 'parent') return dispatchFolderParent(context, request, response, id);
  if (action === 'place') return dispatchFolderPlace(context, request, response, id);
  throw new HttpError(404, 'desktop_endpoint_missing', 'folder endpoint was not found');
}

async function dispatchFolderPlace(context, request, response, id) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  const keys = Object.keys(body);
  const allowed = keys.length === 2
    && keys.includes('parentId')
    && keys.includes('beforeId');
  if (!allowed) {
    throw new ContractError('desktop_folder_invalid', 'folder place requires only parentId and beforeId');
  }
  const placement = {
    parentId: validatedFolderId(body.parentId),
    beforeId: validatedFolderReferenceId(body.beforeId),
  };
  const result = await context.folders.place(id, placement);
  if (result.moved) context.eventBus.publish('folders.changed', { folders: result.folders });
  return sendJson(response, 200, result);
}

async function dispatchFolderMove(context, request, response, id) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'direction') {
    throw new ContractError('desktop_folder_invalid', 'folder move requires only a direction');
  }
  const result = await context.folders.move(id, body.direction);
  if (result.moved) context.eventBus.publish('folders.changed', { folders: result.folders });
  return sendJson(response, 200, result);
}

async function dispatchFolderParent(context, request, response, id) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'parentId') {
    throw new ContractError('desktop_folder_invalid', 'folder parent update requires only parentId');
  }
  const result = await context.folders.setParent(id, validatedFolderId(body.parentId));
  if (result.moved) context.eventBus.publish('folders.changed', { folders: result.folders });
  return sendJson(response, 200, result);
}

async function dispatchSessionFolder(context, request, response, sessionId) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'folderId') {
    throw new ContractError('desktop_folder_invalid', 'folder update requires only folderId');
  }
  const existing = context.sessions.get(sessionId);
  const folderId = validatedFolderId(body.folderId);
  if (folderId !== null) {
    const folder = context.folders.get(folderId);
    if (!folderMatchesSession(folder, existing)) {
      throw new ContractError('desktop_folder_scope', 'folder belongs to a different project scope');
    }
  }
  const session = await context.host.setFolder(sessionId, folderId);
  return sendJson(response, 200, { session });
}

async function readCreateFolderBody(request) {
  const body = await readJsonBody(request, BODY_LIMIT);
  const keys = Object.keys(body);
  const allowed = keys.every((key) => key === 'name' || key === 'parentId' || key === 'projectId');
  if (!allowed || !Object.hasOwn(body, 'name')) {
    throw new ContractError('desktop_folder_invalid', 'folder request requires a name and optional parentId');
  }
  const parentId = Object.hasOwn(body, 'parentId') ? validatedFolderId(body.parentId) : null;
  const projectId = Object.hasOwn(body, 'projectId') ? validatedProjectId(body.projectId) : null;
  return { name: body.name, parentId, projectId };
}

async function readFolderNameBody(request) {
  const body = await readJsonBody(request, BODY_LIMIT);
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'name') {
    throw new ContractError('desktop_folder_invalid', 'folder request requires only a name');
  }
  return body;
}

function validatedFolderId(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !FOLDER_ID.test(value)) {
    throw new ContractError('desktop_folder_invalid', 'folderId must be a folder identifier or null');
  }
  return value;
}

function validatedFolderReferenceId(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !FOLDER_ID.test(value)) {
    throw new ContractError('desktop_folder_invalid', 'beforeId must be a folder identifier or null');
  }
  return value;
}

function validatedProjectId(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !FOLDER_ID.test(value)) {
    throw new ContractError('desktop_folder_invalid', 'projectId must be a project identifier or null');
  }
  return value;
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
