// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { readJsonBody, sendJson, methodNotAllowed } from './http-util.js';
import { folderMatchesSession } from './folders.js';

const BULK_ROUTE = '/api/sessions/bulk';
const BODY_LIMIT = 16_384;
const MAX_SESSIONS = 100;
const MAX_ERROR_MESSAGE = 200;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const FOLDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const ACTIONS = new Set(['folder', 'done', 'archive', 'delete']);

export async function dispatchSessionBulkRequest(context, request, response, url) {
  if (url.pathname !== BULK_ROUTE) return false;
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  const parsed = validateBulkBody(body);
  if (parsed.action === 'folder' && parsed.folderId !== null && !context.folders.has(parsed.folderId)) {
    throw new ContractError('desktop_folder_missing', 'folder was not found');
  }
  const results = await runBulkActions(context, parsed);
  sendJson(response, 200, { action: parsed.action, results });
  return true;
}

function validateBulkBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError('desktop_session_bulk_invalid', 'bulk request must be a JSON object');
  }
  const action = body.action;
  if (typeof action !== 'string' || !ACTIONS.has(action)) {
    throw new ContractError('desktop_session_bulk_invalid', 'bulk action must be folder, done, archive, or delete');
  }
  const keys = Object.keys(body);
  const allowed = new Set(['action', 'sessionIds']);
  if (action === 'folder') allowed.add('folderId');
  if (keys.some((key) => !allowed.has(key))) {
    throw new ContractError('desktop_session_bulk_invalid', 'bulk request contains an unknown field');
  }
  const sessionIds = validatedSessionIds(body.sessionIds);
  let folderId = null;
  if (action === 'folder') {
    if (!Object.hasOwn(body, 'folderId')) {
      throw new ContractError('desktop_session_bulk_invalid', 'bulk folder action requires folderId');
    }
    folderId = validatedFolderId(body.folderId);
  }
  return { action, sessionIds, folderId };
}

function validatedSessionIds(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SESSIONS) {
    throw new ContractError('desktop_session_bulk_invalid', 'bulk request requires 1 to 100 session identifiers');
  }
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || !SESSION_ID.test(id) || seen.has(id)) {
      throw new ContractError('desktop_session_bulk_invalid', 'bulk session identifiers must be unique bounded text');
    }
    seen.add(id);
  }
  return [...value];
}

function validatedFolderId(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !FOLDER_ID.test(value)) {
    throw new ContractError('desktop_session_bulk_invalid', 'bulk folderId must be a folder identifier or null');
  }
  return value;
}

async function runBulkActions(context, parsed) {
  const results = [];
  for (const sessionId of parsed.sessionIds) {
    try {
      results.push(await applyBulkAction(context, parsed, sessionId));
    } catch (error) {
      results.push({ sessionId, ok: false, error: bulkError(error) });
    }
  }
  return results;
}

async function applyBulkAction(context, parsed, sessionId) {
  if (parsed.action === 'folder') {
    const existing = context.sessions.get(sessionId);
    if (parsed.folderId !== null) {
      const folder = context.folders.get(parsed.folderId);
      if (!folderMatchesSession(folder, existing)) {
        throw new ContractError('desktop_folder_scope', 'folder belongs to a different project scope');
      }
    }
    const session = await context.host.setFolder(sessionId, parsed.folderId);
    return { sessionId, ok: true, session };
  }
  if (parsed.action === 'done') {
    const session = await context.host.setDone(sessionId, true);
    return { sessionId, ok: true, session };
  }
  if (parsed.action === 'archive') {
    const session = await context.host.archive(sessionId, true);
    return { sessionId, ok: true, session };
  }
  await context.host.deleteSession(sessionId);
  context.terminals?.clearSession?.(sessionId);
  return { sessionId, ok: true, deleted: true };
}

function bulkError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'desktop_session_bulk_failed';
  const raw = typeof error?.message === 'string' && error.message ? error.message : 'session action failed';
  const message = raw.length > MAX_ERROR_MESSAGE ? raw.slice(0, MAX_ERROR_MESSAGE) : raw;
  return { code, message };
}
