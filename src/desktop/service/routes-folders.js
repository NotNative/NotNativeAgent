// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';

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
  const body = await readFolderBody(request);
  const folder = await context.folders.create(body.name);
  const folders = context.folders.list();
  context.eventBus.publish('folders.changed', { folders });
  return sendJson(response, 201, { folder, folders });
}

async function dispatchFolder(context, request, response, id) {
  if (request.method === 'PATCH') {
    const body = await readFolderBody(request);
    const folder = await context.folders.rename(id, body.name);
    const folders = context.folders.list();
    context.eventBus.publish('folders.changed', { folders });
    return sendJson(response, 200, { folder, folders });
  }
  if (request.method === 'DELETE') {
    const removed = await context.folders.remove(id);
    await context.host.clearFolder(id);
    const folders = context.folders.list();
    context.eventBus.publish('folders.changed', { folders });
    return sendJson(response, 200, { removed, folders });
  }
  throw methodNotAllowed(['PATCH', 'DELETE']);
}

async function dispatchFolderAction(context, request, response, id, action) {
  if (action !== 'move') {
    throw new HttpError(404, 'desktop_endpoint_missing', 'folder endpoint was not found');
  }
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

async function dispatchSessionFolder(context, request, response, sessionId) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'folderId') {
    throw new ContractError('desktop_folder_invalid', 'folder update requires only folderId');
  }
  context.sessions.get(sessionId);
  const folderId = validatedFolderId(body.folderId);
  if (folderId !== null && !context.folders.has(folderId)) {
    throw new ContractError('desktop_folder_missing', 'folder was not found');
  }
  const session = await context.host.setFolder(sessionId, folderId);
  return sendJson(response, 200, { session });
}

async function readFolderBody(request) {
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

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
