// SPDX-License-Identifier: Apache-2.0
import { readStorage, saveStorage } from './state.js';

export const MAX_BROWSER_URL_CHARS = 2048;
export const BROWSER_STORAGE_PREFIX = 'nna.desktop.browserUrl';

// Why: http is accepted only on loopback hosts; public addresses need https.
export function normalizeBrowserUrl(input, options = {}) {
  const maxChars = Number.isInteger(options.maxChars) ? options.maxChars : MAX_BROWSER_URL_CHARS;
  const raw = String(input ?? '').trim();
  if (!raw) return { ok: false, error: 'Enter an address such as http://localhost:3000.' };
  if (raw.length > maxChars) {
    return { ok: false, error: `Address must be ${maxChars} characters or fewer.` };
  }
  const candidate = raw.startsWith('//') ? `http:${raw}` : raw.includes('://') ? raw : `http://${raw}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: 'Enter a valid http or https address.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'Only http and https addresses are supported.' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Address must not include a username or password.' };
  }
  if (url.protocol === 'http:' && !isLoopbackPreviewHost(url.hostname)) {
    return {
      ok: false,
      error: 'HTTP previews must use a loopback host: localhost, 127.0.0.1, or [::1].',
    };
  }
  if (!url.hostname) {
    return { ok: false, error: 'Enter a valid http or https address.' };
  }
  return { ok: true, url: url.href };
}

export function isLoopbackPreviewHost(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true;
  if (host.endsWith('.localhost') && host.length > '.localhost'.length) return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (!match) return false;
  return match.slice(1).every((part) => Number.parseInt(part, 10) <= 255);
}

export function browserStorageKey(sessionId) {
  return `${BROWSER_STORAGE_PREFIX}:${encodeURIComponent(String(sessionId ?? ''))}`;
}

export function readBrowserUrl(sessionId) {
  if (!sessionId) return '';
  const stored = readStorage(browserStorageKey(sessionId), '');
  if (typeof stored !== 'string' || !stored.trim()) return '';
  const result = normalizeBrowserUrl(stored);
  return result.ok ? result.url : '';
}

export function saveBrowserUrl(sessionId, url) {
  if (!sessionId) return;
  const value = typeof url === 'string' ? url.slice(0, MAX_BROWSER_URL_CHARS) : '';
  saveStorage(browserStorageKey(sessionId), value);
}
