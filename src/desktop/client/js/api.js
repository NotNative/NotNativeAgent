// SPDX-License-Identifier: Apache-2.0
const CSRF_STORAGE_KEY = 'nna.desktop.csrf';

export class ApiError extends Error {
  constructor(code, message, status, retryable) {
    super(message || code);
    this.name = 'ApiError';
    this.code = code || 'desktop_request_failed';
    this.status = status || 0;
    this.retryable = retryable === true;
  }
}

export class DesktopApi {
  constructor() {
    this.csrfToken = sessionStorage.getItem(CSRF_STORAGE_KEY) || '';
  }

  async bootstrap() {
    const url = new URL(window.location.href);
    const launchToken = url.searchParams.get('token');
    if (launchToken) {
      const exchanged = await this.request('POST', '/api/auth/exchange', { token: launchToken }, true);
      this.#setCsrf(exchanged.csrfToken);
      url.searchParams.delete('token');
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
      return exchanged;
    }
    try {
      const session = await this.request('GET', '/api/auth/session');
      this.#setCsrf(session.csrfToken);
    } catch (error) {
      if (error.code === 'desktop_unauthenticated' || error.code === 'desktop_csrf_invalid') {
        throw new ApiError('desktop_browser_launch_required', 'Open the NNA Desktop URL printed by nna ui to sign in.', 401);
      }
      throw error;
    }
    return null;
  }

  get(path) {
    return this.request('GET', path);
  }

  post(path, body = {}) {
    return this.request('POST', path, body);
  }

  put(path, body = {}) {
    return this.request('PUT', path, body);
  }

  patch(path, body = {}) {
    return this.request('PATCH', path, body);
  }

  delete(path, body = {}) {
    return this.request('DELETE', path, body);
  }

  async request(method, path, body = null, allowUnauthenticated = false) {
    const headers = { accept: 'application/json' };
    const upper = method.toUpperCase();
    if (!['GET', 'HEAD'].includes(upper)) {
      headers['content-type'] = 'application/json';
      if (this.csrfToken) headers['x-nna-csrf'] = this.csrfToken;
    }
    let response;
    try {
      response = await fetch(path, {
        method: upper,
        headers,
        body: upper === 'GET' || upper === 'HEAD' ? undefined : JSON.stringify(body ?? {}),
        credentials: 'same-origin',
      });
    } catch {
      throw new ApiError('desktop_offline', 'NNA Desktop service is not reachable.', 0, true);
    }
    let payload = null;
    const text = await response.text();
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      const failure = payload?.error ?? {};
      const error = new ApiError(failure.code, failure.message, response.status, failure.retryable);
      if (response.status === 401 && allowUnauthenticated) {
        error.code = failure.code || 'desktop_token_invalid';
      }
      throw error;
    }
    return payload;
  }

  #setCsrf(token) {
    this.csrfToken = typeof token === 'string' ? token : '';
    if (this.csrfToken) sessionStorage.setItem(CSRF_STORAGE_KEY, this.csrfToken);
  }
}
