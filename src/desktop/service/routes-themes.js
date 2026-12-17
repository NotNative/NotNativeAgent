// SPDX-License-Identifier: Apache-2.0
import { readJsonBody, sendJson, HttpError, methodNotAllowed } from './http-util.js';
import { authoringInputFromImport, themeExportDocument } from './themes.js';

const THEME_ROUTE = /^\/api\/themes(?:\/(import|[^/]+)(?:\/(export))?)?$/u;
const BODY_LIMIT = 65_536;

export async function dispatchThemeRequest(context, request, response, url) {
  const match = THEME_ROUTE.exec(url.pathname);
  if (!match) return false;
  if (match[1] === undefined) {
    return dispatchThemes(context, request, response);
  }
  if (match[1] === 'import' && match[2] === undefined) {
    return dispatchThemeImport(context, request, response);
  }
  return dispatchTheme(context, request, response, decodeId(match[1]), match[2] ?? null);
}

async function dispatchThemes(context, request, response) {
  if (request.method === 'GET') {
    return sendJson(response, 200, { themes: context.themes.list() });
  }
  if (request.method !== 'POST') throw methodNotAllowed(['GET', 'POST']);
  const body = await readJsonBody(request, BODY_LIMIT);
  const theme = await context.themes.create(body);
  const themes = context.themes.list();
  context.eventBus.publish('themes.changed', { themes });
  return sendJson(response, 201, { theme, themes });
}

async function dispatchThemeImport(context, request, response) {
  if (request.method !== 'POST') throw methodNotAllowed(['POST']);
  const document = await readJsonBody(request, BODY_LIMIT);
  const theme = await context.themes.create(authoringInputFromImport(document));
  const themes = context.themes.list();
  context.eventBus.publish('themes.changed', { themes });
  return sendJson(response, 201, { theme, themes });
}

async function dispatchTheme(context, request, response, id, action) {
  if (action === 'export') {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    return sendJson(response, 200, { document: themeExportDocument(context.themes.get(id)) });
  }
  if (action !== null) throw new HttpError(404, 'desktop_endpoint_missing', 'theme endpoint was not found');
  if (request.method === 'PATCH') {
    const body = await readJsonBody(request, BODY_LIMIT);
    const theme = await context.themes.update(id, body);
    const themes = context.themes.list();
    context.eventBus.publish('themes.changed', { themes });
    return sendJson(response, 200, { theme, themes });
  }
  if (request.method === 'DELETE') {
    const removed = await context.themes.remove(id);
    const themes = context.themes.list();
    context.eventBus.publish('themes.changed', { themes });
    if (context.preferences.get().customThemeId === id) {
      const preferences = await context.preferences.update({ customThemeId: null });
      context.eventBus.publish('preferences.changed', { preferences });
    }
    return sendJson(response, 200, { removed, themes });
  }
  throw methodNotAllowed(['PATCH', 'DELETE']);
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'desktop_id_invalid', 'identifier encoding is invalid');
  }
}
