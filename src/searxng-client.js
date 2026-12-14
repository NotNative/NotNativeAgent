// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';
import { normalizeSearxngEndpoint } from './web-search-config.js';
import { VERSION } from './product.js';

const MAX_RESPONSE_BYTES = 2_097_152;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RESULT_LIMIT = 8;
export const MAX_RESULT_LIMIT = 20;
const MAX_SUGGESTIONS = 8;
const MAX_TITLE_CHARACTERS = 512;
const MAX_URL_CHARACTERS = 4096;
const MAX_CONTENT_CHARACTERS = 4096;
const MAX_ENGINE_CHARACTERS = 128;
const MAX_ENGINE_FAILURES = 16;
const MAX_FAILURE_REASON_CHARACTERS = 256;
const MAX_SOURCE_STRING_CHARACTERS = 32_768;

export function requireSearxngValidation(checked) {
  if (checked?.ok !== true) {
    throw new ContractError('web_search_upstream_degraded',
      'SearXNG validation did not return a usable search result');
  }
  return checked;
}

export class SearxngClient {
  constructor(options = {}) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async test(endpoint, signal) {
    const result = await this.search(endpoint, { query: 'SearXNG', limit: 1 }, signal);
    const ok = result.search_state !== 'upstream_degraded';
    return Object.freeze({
      ok, endpoint: normalizeSearxngEndpoint(endpoint), results: result.results.length,
      search_state: result.search_state, upstream_failures: result.upstream_failures,
      ...(ok ? {} : { error: 'web_search_upstream_degraded' }),
    });
  }

  async search(endpoint, input, signal) {
    const limit = resultLimit(input);
    const url = searchUrl(endpoint, input);
    const value = await requestJson(this.fetch, url, signal, this.timeoutMs);
    if (!Array.isArray(value?.results)) {
      throw new ContractError('web_search_response_invalid', 'SearXNG did not return a JSON search result list');
    }
    // Why: unsafe hits must not use the result allowance before valid sources are considered.
    const results = [];
    for (const candidate of value.results) {
      const normalized = normalizeResult(candidate);
      if (normalized) results.push(normalized);
      if (results.length >= limit) break;
    }
    Object.freeze(results);
    const upstreamFailures = normalizeUpstreamFailures(value.unresponsive_engines);
    // Why: an empty result is valid evidence, but engine failures make that evidence inconclusive.
    return Object.freeze({
      query: input.query, endpoint: normalizeSearxngEndpoint(endpoint),
      search_state: results.length > 0 ? 'results_returned' : upstreamFailures.length > 0 ? 'upstream_degraded' : 'no_results',
      results,
      suggestions: Object.freeze(Array.isArray(value.suggestions) ? value.suggestions.filter(shortString).slice(0, MAX_SUGGESTIONS) : []),
      upstream_failures: upstreamFailures,
    });
  }
}

async function requestJson(fetch, url, outerSignal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
  try {
    const response = await fetch(url, {
      method: 'GET', headers: { accept: 'application/json', 'user-agent': `NotNativeAgent/${VERSION}` },
      signal, redirect: 'error',
    });
    if (!response.ok) {
      void response.body?.cancel?.().catch(() => undefined);
      throw new ContractError('web_search_http_error', `SearXNG returned HTTP ${response.status}`);
    }
    return await boundedJson(response, MAX_RESPONSE_BYTES, signal);
  } catch (error) {
    if (outerSignal?.aborted) throw new ContractError('web_search_cancelled', 'WebSearch was cancelled');
    if (timeout.aborted) throw new ContractError('web_search_timeout', 'SearXNG request timed out', true);
    if (error instanceof ContractError) throw error;
    throw new ContractError('web_search_request_failed', 'SearXNG request failed', { cause: error });
  }
}

function searchUrl(endpoint, input) {
  if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 2048) {
    throw new ContractError('web_search_request_invalid', 'SearXNG query must be bounded nonempty text');
  }
  const url = new URL(`${normalizeSearxngEndpoint(endpoint)}/search`);
  url.searchParams.set('q', input.query);
  url.searchParams.set('format', 'json');
  if (input.categories) url.searchParams.set('categories', input.categories);
  if (input.language) url.searchParams.set('language', input.language);
  if (input.page !== undefined) {
    if (!Number.isSafeInteger(input.page) || input.page < 1) throw new ContractError('web_search_page_invalid', 'SearXNG page must be a positive integer');
    url.searchParams.set('pageno', String(input.page));
  }
  if (input.time_range) url.searchParams.set('time_range', input.time_range);
  if (input.safe_search !== undefined) url.searchParams.set('safesearch', String(input.safe_search));
  return url;
}

function resultLimit(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ContractError('web_search_request_invalid', 'SearXNG search requires an input object');
  }
  const limit = input.limit === undefined ? DEFAULT_RESULT_LIMIT : input.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RESULT_LIMIT) {
    throw new ContractError('web_search_limit_invalid', `SearXNG result limit must be an integer from 1 to ${MAX_RESULT_LIMIT}`);
  }
  return limit;
}

export function normalizeWebResult(value) {
  return normalizeResult(value);
}

function normalizeResult(value) {
  if (!value || !shortString(value.url) || !shortString(value.title)) return null;
  let url;
  try {
    url = new URL(value.url);
  }
  catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.href.length > MAX_URL_CHARACTERS) return null;
  return Object.freeze({
    title: truncateCharacters(value.title, MAX_TITLE_CHARACTERS),
    url: url.href,
    content: shortString(value.content) ? truncateCharacters(value.content, MAX_CONTENT_CHARACTERS) : '',
    engine: shortString(value.engine) ? truncateCharacters(value.engine, MAX_ENGINE_CHARACTERS) : undefined,
    score: Number.isFinite(value.score) ? value.score : undefined,
  });
}

function normalizeUpstreamFailures(value) {
  if (!Array.isArray(value)) return Object.freeze([]);
  const failures = [];
  for (const item of value.slice(0, MAX_ENGINE_FAILURES)) {
    if (!Array.isArray(item) || !shortString(item[0]) || !shortString(item[1])) continue;
    failures.push(Object.freeze({
      engine: truncateCharacters(item[0], MAX_ENGINE_CHARACTERS),
      reason: truncateCharacters(item[1], MAX_FAILURE_REASON_CHARACTERS),
    }));
  }
  return Object.freeze(failures);
}

async function boundedJson(response, maximum, signal) {
  if (!response.body?.getReader) {
    const text = await readWithSignal(() => response.text(), signal, () => response.body?.cancel?.());
    if (Buffer.byteLength(text, 'utf8') > maximum) throw new ContractError('web_search_response_too_large', 'SearXNG response exceeded the size bound');
    return parseJson(text);
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maximum);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await readWithSignal(() => reader.read(), signal, () => reader.cancel());
      if (done) break;
      length += value.length;
      if (length > maximum) throw new ContractError('web_search_response_too_large', 'SearXNG response exceeded the size bound');
      bytes.set(value, length - value.length);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
  finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } catch {
    throw new ContractError('web_search_response_invalid', 'SearXNG response was not valid UTF-8 JSON');
  }
}

async function readWithSignal(operation, signal, cancel) {
  if (signal.aborted) throw signal.reason;
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => {
      void Promise.resolve().then(cancel).catch(() => undefined);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([operation(), cancelled]);
  }
  finally {
    signal.removeEventListener('abort', abort);
  }
}

function shortString(value) {
  return typeof value === 'string' && value.length > 0 && Array.from(value).length <= MAX_SOURCE_STRING_CHARACTERS;
}

function truncateCharacters(value, maximum) {
  return Array.from(value).slice(0, maximum).join('');
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  }
  catch {
    throw new ContractError('web_search_response_invalid', 'SearXNG response was not valid UTF-8 JSON');
  }
}
