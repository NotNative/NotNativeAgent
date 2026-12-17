// SPDX-License-Identifier: Apache-2.0
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { HttpError } from './http-util.js';

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-src 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:* http://*.localhost:*; base-uri 'none'; frame-ancestors 'none'",
});

export async function serveStaticAsset(request, response, url, clientRoot) {
  if (!['GET', 'HEAD'].includes(request.method)) {
    throw new HttpError(405, 'method_not_allowed', 'static assets support GET or HEAD');
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, 'static_path_invalid', 'static asset path is invalid');
  }
  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/u, '');
  if (!relativePath || relativePath.includes('\0') || relativePath.split('/').some((part) => part === '..')) {
    throw new HttpError(400, 'static_path_invalid', 'static asset path is invalid');
  }
  const root = resolve(clientRoot);
  const target = resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new HttpError(400, 'static_path_invalid', 'static asset path escapes the client root');
  }
  let info;
  try {
    info = await stat(target);
  } catch {
    throw new HttpError(404, 'static_asset_missing', 'static asset was not found');
  }
  if (!info.isFile()) throw new HttpError(404, 'static_asset_missing', 'static asset was not found');
  const body = await readFile(target);
  const contentType = CONTENT_TYPES.get(extname(target).toLowerCase()) ?? 'application/octet-stream';
  response.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': body.length,
    'cache-control': 'no-cache',
  });
  if (request.method === 'HEAD') response.end();
  else response.end(body);
}
