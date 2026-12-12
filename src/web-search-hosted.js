// SPDX-License-Identifier: Apache-2.0
// Keyless-capable hosted web search providers. Endpoint and protocol per provider follow
// the vendor's public search surface; an API key is always optional and is read from an
// operator-named environment variable at call time, never persisted in configuration.
// Why: zero-configuration search needs hosted endpoints, but credential authority must
// stay with the operator: keyless calls identify as NNA and carry no secret.
import { ContractError } from './ids.js';
import { CredentialResolver } from './credential-bindings.js';
import { VERSION } from './product.js';
import { normalizeWebResult } from './searxng-client.js';

const MAX_RESPONSE_BYTES = 262_144;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESULTS = 20;

export const HOSTED_SEARCH_PROVIDERS = Object.freeze({
  exa: Object.freeze({
    name: 'Exa', endpoint: 'https://mcp.exa.ai/mcp', env: 'EXA_API_KEY', keyPlacement: 'query',
  }),
  firecrawl: Object.freeze({
    name: 'Firecrawl', endpoint: 'https://mcp.firecrawl.dev/v2/mcp', env: 'FIRECRAWL_API_KEY', keyPlacement: 'bearer',
  }),
  parallel: Object.freeze({
    name: 'Parallel', endpoint: 'https://search.parallel.ai/mcp', env: 'PARALLEL_API_KEY', keyPlacement: 'bearer',
  }),
  tavily: Object.freeze({
    name: 'Tavily', endpoint: 'https://api.tavily.com/search', env: 'TAVILY_API_KEY', keyPlacement: 'bearer',
  }),
  tinyfish: Object.freeze({
    name: 'TinyFish', endpoint: 'https://agent.tinyfish.ai/mcp', env: 'TINYFISH_API_KEY', keyPlacement: 'header',
  }),
});

export function hostedSearchProvider(provider) {
  return HOSTED_SEARCH_PROVIDERS[provider] ?? null;
}

export class HostedSearchClient {
  constructor(options = {}) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    // Why: credential resolution goes through the shared resolver so vault-backed keys
    // stay inside the Secret Broker's redaction scope and audit path; environment keys
    // resolve from the injected bag in tests.
    this.resolver = options.credentialResolver
      ?? new CredentialResolver({ environment: options.environment ?? process.env });
  }

  async test(provider, binding, signal, context) {
    const result = await this.search(provider, binding, { query: 'OpenChamber', limit: 1 }, signal, context);
    return Object.freeze({
      ok: result.results.length > 0, provider, endpoint: hostedSearchProvider(provider).endpoint,
      results: result.results.length, search_state: result.search_state,
      upstream_failures: result.upstream_failures,
      ...(result.results.length > 0 ? {} : { error: 'web_search_upstream_degraded' }),
    });
  }

  async search(provider, binding, input, signal, context = {}) {
    const spec = hostedSearchProvider(provider);
    if (!spec) throw new ContractError('web_search_provider_invalid', `Unknown hosted search provider: ${provider}`);
    const limit = boundedLimit(input?.limit);
    return this.resolver.withCredential(binding ?? null, {
      consumer: 'web_search', destination: new URL(spec.endpoint).origin,
      purpose: 'Hosted web search authentication',
      authorityRef: context.authorityRef ?? 'operator-configuration',
      sessionId: context.sessionId ?? null,
    }, (key) => HANDLERS[provider](this, spec, key, input, limit, signal).then((results) => Object.freeze({
      query: input.query, endpoint: spec.endpoint,
      search_state: results.length > 0 ? 'results_returned' : 'no_results',
      results: Object.freeze(results), suggestions: Object.freeze([]), upstream_failures: Object.freeze([]),
    })));
  }
}

const HANDLERS = {
  async exa(client, spec, key, input, limit, signal) {
    const url = new URL(spec.endpoint);
    if (key) url.searchParams.set('exaApiKey', key);
    const result = await callMcp(client, url.href, 'web_search_exa', { query: input.query, numResults: limit }, {}, signal);
    return parseExaText(mcpText(result));
  },
  async firecrawl(client, spec, key, input, limit, signal) {
    const result = await callMcp(client, spec.endpoint, 'firecrawl_search',
      { query: input.query, limit }, bearerHeaders(key), signal);
    const payload = parseBoundedJson(mcpText(result));
    return (payload?.data?.web ?? []).map((item) => normalizeWebResult({
      url: item.url, title: item.title ?? '', content: item.description ?? '',
    })).filter(Boolean);
  },
  async parallel(client, spec, key, input, _limit, signal) {
    const result = await callMcp(client, spec.endpoint, 'web_search',
      { objective: input.query, search_queries: [input.query] }, bearerHeaders(key), signal);
    return (result?.structuredContent?.results ?? []).map((item) => normalizeWebResult({
      url: item.url, title: item.title ?? '', content: (item.excerpts ?? []).join('\n\n'),
    })).filter(Boolean);
  },
  async tavily(client, spec, key, input, limit, signal) {
    const body = JSON.stringify({ query: input.query, search_depth: 'basic', chunks_per_source: 3, max_results: limit });
    const response = await postJson(client, spec.endpoint, body, {
      ...bearerHeaders(key),
      ...(key ? {} : { 'x-tavily-access-mode': 'keyless' }),
    }, signal);
    const value = await boundedBody(response);
    return (value?.results ?? []).map((item) => normalizeWebResult({
      url: item.url, title: item.title, content: item.content ?? '',
    })).filter(Boolean);
  },
  async tinyfish(client, spec, key, input, _limit, signal) {
    const headers = key
      ? { 'x-api-key': key }
      : { 'x-tinyfish-access-mode': 'keyless' };
    // Why: keyed TinyFish requests are rejected without the Mcp-Session-Id issued by
    // initialize; keyless requests skip the handshake entirely.
    const session = key ? await initializeTinyfish(client, spec.endpoint, headers, signal) : undefined;
    const result = await callMcp(client, spec.endpoint, 'search', { query: input.query },
      { ...headers, ...(session ? { 'mcp-session-id': session } : {}) }, signal);
    const payload = parseBoundedJson(mcpText(result));
    return (payload?.results ?? []).map((item) => normalizeWebResult({
      url: item.url, title: item.title, content: item.snippet ?? '',
    })).filter(Boolean);
  },
};

function bearerHeaders(key) {
  return key ? { authorization: `Bearer ${key}` } : {};
}

function boundedLimit(value) {
  const limit = value === undefined ? MAX_RESULTS : value;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RESULTS) {
    throw new ContractError('web_search_limit_invalid', `Hosted search result limit must be an integer from 1 to ${MAX_RESULTS}`);
  }
  return limit;
}

async function initializeTinyfish(client, endpoint, headers, signal) {
  const response = await postJson(client, endpoint, JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'NotNativeAgent', version: VERSION } },
  }), { ...headers, accept: 'application/json, text/event-stream' }, signal);
  const session = response.headers.get('mcp-session-id');
  void response.body?.cancel?.().catch(() => undefined);
  if (!session) throw new ContractError('web_search_response_invalid', 'TinyFish initialize did not return a session id');
  await postJson(client, endpoint, JSON.stringify({
    jsonrpc: '2.0', method: 'notifications/initialized',
  }), { ...headers, accept: 'application/json, text/event-stream', 'mcp-session-id': session }, signal)
    .then((notice) => { void notice.body?.cancel?.().catch(() => undefined); });
  return session;
}

async function callMcp(client, url, tool, args, headers, signal) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args },
  });
  const response = await postJson(client, url, body, {
    ...headers, accept: 'application/json, text/event-stream',
  }, signal);
  const text = await boundedText(response);
  const value = parseMcpEnvelope(text, tool);
  if (value?.error) {
    throw new ContractError('web_search_http_error', `Hosted search provider rejected the ${tool} call`, {
      cause: typeof value.error.message === 'string' ? value.error.message : undefined,
    });
  }
  return value?.result ?? null;
}

function parseMcpEnvelope(text, tool) {
  const direct = parseBoundedJson(text);
  if (direct) return direct;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const parsed = parseBoundedJson(line.slice(6));
    if (parsed?.result || parsed?.error) return parsed;
  }
  throw new ContractError('web_search_response_invalid', `Hosted search provider returned no ${tool} result`);
}

function mcpText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const item = content.find((entry) => entry?.type === 'text' && typeof entry.text === 'string');
  if (!item) throw new ContractError('web_search_response_invalid', 'Hosted search provider returned no text content');
  return item.text;
}

function parseExaText(text) {
  return text.split(/\n\n---\n\n/u).flatMap((block) => {
    const url = block.match(/^URL:\s*(.+)$/mu)?.[1]?.trim();
    if (!url) return [];
    const title = block.match(/^Title:\s*(.+)$/mu)?.[1]?.trim();
    const content = block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/mu)?.[1]?.trim();
    return [normalizeWebResult({
      url, title: title && title !== 'N/A' ? title : '',
      content: content && content !== 'N/A' ? content : '',
    })].filter(Boolean);
  });
}

async function postJson(client, url, body, headers, signal) {
  const timeout = AbortSignal.timeout(client.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await client.fetch(url, {
      method: 'POST', headers: {
        'content-type': 'application/json', 'user-agent': `NotNativeAgent/${VERSION}`, ...headers,
      }, body, signal: combined, redirect: 'error',
    });
    if (!response.ok) {
      void response.body?.cancel?.().catch(() => undefined);
      throw httpError(response);
    }
    return response;
  } catch (error) {
    if (signal?.aborted) throw new ContractError('web_search_cancelled', 'WebSearch was cancelled');
    if (timeout.aborted) throw new ContractError('web_search_timeout', 'Hosted search request timed out', true);
    if (error instanceof ContractError) throw error;
    throw new ContractError('web_search_request_failed', 'Hosted search request failed', { cause: error });
  }
}

function httpError(response) {
  const error = new ContractError('web_search_http_error', `Hosted search provider returned HTTP ${response.status}`);
  error.status = response.status;
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const delayMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(delayMs) && delayMs >= 0) error.retryAfterMs = Math.min(delayMs, 600_000);
  }
  return error;
}

async function boundedBody(response) {
  const text = await boundedText(response);
  const value = parseBoundedJson(text);
  if (!value) throw new ContractError('web_search_response_invalid', 'Hosted search provider returned invalid JSON');
  return value;
}

async function boundedText(response) {
  const reader = response.body?.getReader;
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw tooLarge();
    return text;
  }
  const stream = response.body.getReader();
  const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      length += value.length;
      if (length > MAX_RESPONSE_BYTES) throw tooLarge();
      bytes.set(value, length - value.length);
    }
  } catch (error) { void stream.cancel().catch(() => undefined); throw error; }
  finally { stream.releaseLock(); }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)); }
  catch { throw new ContractError('web_search_response_invalid', 'Hosted search provider response was not valid UTF-8'); }
}

function tooLarge() {
  return new ContractError('web_search_response_too_large',
    `Hosted search provider response exceeded ${MAX_RESPONSE_BYTES} bytes`);
}

function parseBoundedJson(text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}
