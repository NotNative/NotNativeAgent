// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';

const SNIPPET_ROUTE = /^\/api\/snippets(?:\/([^/]+))?$/u;
const BODY_LIMIT = 65_536;
const CREATE_FIELDS = new Set(['name', 'description', 'content']);
const UPDATE_FIELDS = new Set(['name', 'description', 'content']);

export async function dispatchSnippetRequest(context, request, response, url) {
  const match = SNIPPET_ROUTE.exec(url.pathname);
  if (!match) return false;
  if (match[1] === undefined) {
    return dispatchSnippets(context, request, response);
  }
  return dispatchSnippet(context, request, response, decodeId(match[1]));
}

async function dispatchSnippets(context, request, response) {
  if (request.method === 'GET') {
    return sendJson(response, 200, { snippets: context.snippets.list() });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['GET', 'POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  assertKnownFields(body, CREATE_FIELDS, ['name', 'content']);
  const snippet = await context.snippets.create(body);
  const snippets = context.snippets.list();
  context.eventBus.publish('snippets.changed', { snippets });
  return sendJson(response, 201, { snippet, snippets });
}

async function dispatchSnippet(context, request, response, id) {
  if (request.method === 'PATCH') {
    const body = await readJsonBody(request, BODY_LIMIT);
    assertKnownFields(body, UPDATE_FIELDS, null);
    const snippet = await context.snippets.update(id, body);
    const snippets = context.snippets.list();
    context.eventBus.publish('snippets.changed', { snippets });
    return sendJson(response, 200, { snippet, snippets });
  }
  if (request.method === 'DELETE') {
    const removed = await context.snippets.remove(id);
    const snippets = context.snippets.list();
    context.eventBus.publish('snippets.changed', { snippets });
    return sendJson(response, 200, { removed, snippets });
  }
  throw methodNotAllowed(['PATCH', 'DELETE']);
}

function assertKnownFields(body, allowed, required) {
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !allowed.has(key))) {
    throw new ContractError('desktop_snippet_invalid', 'snippet body contains an unknown field');
  }
  if (required && required.some((key) => !Object.hasOwn(body, key))) {
    throw new ContractError('desktop_snippet_invalid', 'snippet requires name and content');
  }
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
