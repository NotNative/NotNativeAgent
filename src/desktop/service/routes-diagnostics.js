// SPDX-License-Identifier: Apache-2.0
import { createReadStream } from 'node:fs';
import { readJsonBody, sendJson, methodNotAllowed } from './http-util.js';
import {
  buildDesktopDiagnostics,
  createDesktopDiagnosticBundle,
  resolveDiagnosticBundleFile,
  validateDiagnosticBundleRequest,
} from './diagnostics.js';

export async function dispatchDiagnosticsRequest(context, request, response, url) {
  if (url.pathname === '/api/diagnostics') {
    if (request.method !== 'GET') throw methodNotAllowed(['GET']);
    return sendJson(response, 200, await buildDesktopDiagnostics(context));
  }
  if (url.pathname !== '/api/diagnostics/bundle') return false;
  if (request.method === 'GET') {
    const resolved = await resolveDiagnosticBundleFile(context, url.searchParams.get('name'));
    return sendBundleFile(response, resolved);
  }
  if (request.method !== 'POST') throw methodNotAllowed(['GET', 'POST']);
  const body = validateDiagnosticBundleRequest(await readJsonBody(request, 8_192));
  return sendJson(response, 201, await createDesktopDiagnosticBundle(context, body));
}

function sendBundleFile(response, bundle) {
  response.writeHead(200, {
    'content-type': 'application/zip',
    'content-length': bundle.bytes,
    'content-disposition': `attachment; filename="${bundle.name}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  const stream = createReadStream(bundle.path);
  stream.on('error', () => {
    if (!response.writableEnded) response.destroy();
  });
  stream.pipe(response);
}
