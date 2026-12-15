// SPDX-License-Identifier: Apache-2.0
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http-util.js';

export const SESSION_COOKIE = 'nna_desktop_session';
export const CSRF_HEADER = 'x-nna-csrf';
const MAX_CREDENTIALS = 64;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
export const LOCAL_PRINCIPAL = Object.freeze({
  id: 'local-operator',
  kind: 'operator',
  source: 'loopback-launch-token',
  workspaceIds: [],
});

export class DesktopAuth {
  #credentials = new Map();

  constructor(options = {}) {
    this.launchToken = options.launchToken ?? randomToken();
    if (typeof this.launchToken !== 'string' || this.launchToken.length < 24 || this.launchToken.length > 256) {
      throw new HttpError(500, 'desktop_token_invalid', 'launch token must have at least 24 characters');
    }
    this.port = options.port ?? 0;
  }

  setPort(port) {
    this.port = port;
  }

  exchange(presented) {
    if (typeof presented !== 'string' || !safeEqual(presented, this.launchToken)) {
      throw new HttpError(401, 'desktop_token_invalid', 'launch token is invalid');
    }
    while (this.#credentials.size >= MAX_CREDENTIALS) {
      const oldest = this.#credentials.keys().next().value;
      this.#credentials.delete(oldest);
    }
    const credential = randomToken();
    const csrfToken = randomToken();
    this.#credentials.set(credential, { csrfToken, createdAt: Date.now(), principal: LOCAL_PRINCIPAL });
    return { credential, csrfToken, principal: LOCAL_PRINCIPAL };
  }

  authenticate(request) {
    const bearer = bearerCredential(request);
    const session = bearer ? this.#credentials.get(bearer) : this.#credentials.get(cookieValue(request, SESSION_COOKIE));
    if (!session) throw new HttpError(401, 'desktop_unauthenticated', 'a valid desktop credential is required');
    return { credential: bearer ?? cookieValue(request, SESSION_COOKIE), ...session };
  }

  assertHost(request) {
    const host = request.headers.host;
    if (typeof host !== 'string') throw new HttpError(403, 'desktop_host_invalid', 'Host header is required');
    let url;
    try {
      url = new URL(`http://${host}`);
    } catch {
      throw new HttpError(403, 'desktop_host_invalid', 'Host header is invalid');
    }
    if (!LOOPBACK_HOSTS.has(url.hostname) || Number(url.port || '80') !== this.port) {
      throw new HttpError(403, 'desktop_host_invalid', 'Host header must name the loopback service');
    }
  }

  assertOrigin(request) {
    const origin = request.headers.origin;
    if (origin === undefined) return;
    if (!allowedOrigins(this.port).has(origin)) {
      throw new HttpError(403, 'desktop_origin_invalid', 'Origin header must name the loopback service');
    }
  }

  assertMutation(request, session) {
    this.assertOrigin(request);
    const contentType = request.headers['content-type'];
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
      throw new HttpError(415, 'desktop_content_type_invalid', 'mutating requests require application/json');
    }
    const csrf = request.headers[CSRF_HEADER];
    if (typeof csrf !== 'string' || !safeEqual(csrf, session.csrfToken)) {
      throw new HttpError(403, 'desktop_csrf_invalid', 'CSRF header is missing or invalid');
    }
  }

  cookieHeader(credential) {
    return `${SESSION_COOKIE}=${credential}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`;
  }
}

export function allowedOrigins(port) {
  return new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);
}

export function randomToken() {
  return randomBytes(32).toString('base64url');
}

function bearerCredential(request) {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const value = header.slice(7).trim();
  return value || null;
}

function cookieValue(request, name) {
  const header = request.headers.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8');
  const b = Buffer.from(String(right), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
