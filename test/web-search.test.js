// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test from 'node:test';
import { SearxngClient } from '../src/searxng-client.js';
import { HostedSearchClient } from '../src/web-search-hosted.js';
import { CredentialResolver } from '../src/credential-bindings.js';
import { SearxngDeployment, MANAGED_SEARXNG_ENDPOINT } from '../src/searxng-deployment.js';
import { ToolRegistry } from '../src/tool-registry.js';
import { ContractError } from '../src/ids.js';
import {
  appendWebSearchProfile, loadWebSearchConfig, promoteWebSearchProfile, removeWebSearchProfile, saveWebSearchConfig,
} from '../src/web-search-config.js';
import { runWebSearchCommand } from '../src/web-search-cli.js';
import { addWebSearchProfile } from '../src/experience/websearch.js';
import { commandDefinition } from '../src/tui/commands.js';
import { webSearchOverlay } from '../src/tui/websearch-overlay.js';
import { webSearchStatus, bindWebSearchProviderKey, deleteWebSearchProfile, enableWebSearch, setWebSearchProviderState } from '../src/experience/websearch.js';
import { disableWebSearchConfig } from '../src/web-search-config.js';

test('global WebSearch configuration is absent-safe, normalized, and durable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-config-'));
  const path = join(root, 'config', 'web-search.json');
  try {
    // Absent configuration serves the standing keyless default chain: all five hosted
    // providers, enabled, with no removals recorded.
    const fresh = await loadWebSearchConfig(path);
    assert.equal(fresh.enabled, true);
    assert.deepEqual(fresh.removed_defaults, []);
    assert.deepEqual(fresh.profiles.map((item) => item.id),
      ['default-exa', 'default-firecrawl', 'default-parallel', 'default-tavily', 'default-tinyfish']);
    assert.ok(fresh.profiles.every((item) => item.default === true && !item.key));
    const saved = await saveWebSearchConfig(path, {
      enabled: true, provider: 'searxng', endpoint: 'http://192.168.1.8:8080/search/', managed: false,
    });
    assert.equal(saved.version, 2);
    assert.equal(saved.profiles[0].endpoint, 'http://192.168.1.8:8080');
    const loaded = await loadWebSearchConfig(path);
    assert.deepEqual(loaded.profiles[0], saved.profiles[0]);
    // The saved operator profile persists and the defaults ride along after it.
    assert.equal(loaded.profiles.length, saved.profiles.length + 5);
    assert.match(await readFile(path, 'utf8'), /"provider": "searxng"/u);
    // A legacy document that merely lost its last profile was never explicitly
    // disabled — it migrates to the enabled default chain.
    await writeFile(path, JSON.stringify({ version: 2, enabled: false, profiles: [] }));
    const migrated = await loadWebSearchConfig(path);
    assert.equal(migrated.enabled, true);
    assert.deepEqual(migrated.profiles.map((item) => item.id),
      ['default-exa', 'default-firecrawl', 'default-parallel', 'default-tavily', 'default-tinyfish']);
    // A document with recorded removals is an explicit disable and stays off.
    await writeFile(path, JSON.stringify({
      version: 2, enabled: false, profiles: [], removed_defaults: ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'],
    }));
    assert.equal((await loadWebSearchConfig(path)).enabled, false);
    // An operator chain that was switched off stays off, defaults ride along disabled.
    await writeFile(path, JSON.stringify({ version: 2, enabled: false, profiles: [
      { id: 'primary', display_name: 'Primary', provider: 'searxng', endpoint: 'https://search.example' },
    ] }));
    const off = await loadWebSearchConfig(path);
    assert.equal(off.enabled, false);
    assert.equal(off.profiles.length, 6);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the version-1 document keys load into the served version-2 shape as an alias', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-alias-'));
  const path = join(root, 'web-search.json');
  try {
    // The census rows web_search_alias:{provider,endpoint,managed,profiles[*].displayName}
    // state that NNA accepts the legacy v1 keys at load and serves only the canonical v2
    // spelling. That load path had never been exercised: the provider test after this one
    // proves the refusal half and the save test proves the durable round, but raw v1 bytes
    // through loadWebSearchConfig left the alias claim resting on reading legacyProfiles.
    await writeFile(path, JSON.stringify({
      enabled: true, provider: 'searxng', endpoint: 'http://192.168.1.8:8080/search/', managed: false,
    }));
    const searxngOnly = (config) => config.profiles.filter((item) => item.provider === 'searxng');
    assert.deepEqual(searxngOnly(await loadWebSearchConfig(path)), [{
      id: 'primary', display_name: 'Primary SearXNG', provider: 'searxng',
      endpoint: 'http://192.168.1.8:8080', managed: false,
    }]);
    assert.deepEqual((await loadWebSearchConfig(path)).removed_defaults, []);
    await writeFile(path, JSON.stringify({
      enabled: true, provider: 'searxng', endpoint: 'http://192.168.1.8:8080/search/', managed: true,
    }));
    const local = await loadWebSearchConfig(path);
    assert.equal(local.profiles[0].display_name, 'Local SearXNG');
    assert.equal(local.profiles[0].managed, true);
    // Legacy bytes with no root endpoint carry no profile, and enabling then refuses.
    await writeFile(path, JSON.stringify({ enabled: true, provider: 'searxng' }));
    await assert.rejects(loadWebSearchConfig(path), { code: 'web_search_endpoint_required' });
    // The camelCase display-name alias promotes on load, never over the canonical key.
    await writeFile(path, JSON.stringify({ version: 2, enabled: true, profiles: [
      { id: 'docs', displayName: 'Docs Search', endpoint: 'https://a.example' }] }));
    const docs = await loadWebSearchConfig(path);
    assert.equal(docs.profiles[0].display_name, 'Docs Search');
    assert.equal(Object.hasOwn(docs.profiles[0], 'displayName'), false);
    await writeFile(path, JSON.stringify({ version: 2, enabled: true, profiles: [
      { id: 'docs', display_name: 'Canonical', displayName: 'Dropped', endpoint: 'https://a.example' }] }));
    assert.equal((await loadWebSearchConfig(path)).profiles[0].display_name, 'Canonical');
    // A profiles array wins shape dispatch, so a leftover root endpoint is not an input.
    await writeFile(path, JSON.stringify({
      version: 2, enabled: true, endpoint: 'https://ignored.example', profiles: [
        { id: 'docs', display_name: 'Docs', endpoint: 'https://a.example' }],
    }));
    const ignored = await loadWebSearchConfig(path);
    assert.deepEqual(ignored.profiles.filter((item) => item.provider === 'searxng').map((item) => item.endpoint),
      ['https://a.example']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unknown WebSearch providers are refused at either document shape', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-provider-'));
  const path = join(root, 'web-search.json');
  try {
    // The census row for web_search:profiles[*].provider states that a control is pointless
    // because NNA refuses every other provider. Nothing had ever exercised that refusal, at
    // either the version-1 root key or the version-2 profile entry, so the claim rested on
    // reading the throw.
    await writeFile(path, JSON.stringify({ enabled: true, provider: 'brave', endpoint: 'https://search.example' }));
    await assert.rejects(loadWebSearchConfig(path), { code: 'web_search_provider_invalid' });
    await writeFile(path, JSON.stringify({ version: 2, enabled: true, profiles: [
      { id: 'primary', display_name: 'Primary', provider: 'SearXNG', endpoint: 'https://search.example', managed: false }] }));
    await assert.rejects(loadWebSearchConfig(path), { code: 'web_search_provider_invalid' });
    // An omitted provider is not a refusal. It is the default, spelled out on the way out.
    await writeFile(path, JSON.stringify({ version: 2, enabled: true, profiles: [
      { id: 'primary', display_name: 'Primary', endpoint: 'https://search.example/search', managed: false }] }));
    const loaded = await loadWebSearchConfig(path);
    assert.equal(loaded.profiles[0].provider, 'searxng');
    assert.equal(loaded.profiles[0].endpoint, 'https://search.example');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('SearXNG client requests JSON and returns bounded normalized results', async () => {
  let requested;
  const client = new SearxngClient({ fetch: async (url) => {
    requested = new URL(url);
    return new Response(JSON.stringify({
      results: [
        { title: 'One', url: 'https://example.test/1', content: 'first', engine: 'test' },
        { title: 'Two', url: 'https://example.test/2', content: 'second' },
      ], suggestions: ['next'], unresponsive_engines: [['duckduckgo', 'CAPTCHA']],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await client.search('https://search.example.test/', { query: 'nna search', limit: 1, safe_search: 2 });
  assert.equal(requested.pathname, '/search');
  assert.equal(requested.searchParams.get('format'), 'json');
  assert.equal(requested.searchParams.get('safesearch'), '2');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].title, 'One');
  assert.equal(result.search_state, 'results_returned');
  assert.deepEqual(result.upstream_failures, [{ engine: 'duckduckgo', reason: 'CAPTCHA' }]);
});

test('SearXNG client distinguishes an empty search from upstream engine degradation', async () => {
  const degraded = new SearxngClient({ fetch: async () => new Response(JSON.stringify({
    results: [], suggestions: [], unresponsive_engines: [
      ['brave', 'Too many requests'], ['duckduckgo', 'CAPTCHA'], ['invalid'], null,
    ],
  }), { status: 200 }) });
  const empty = new SearxngClient({ fetch: async () => new Response(JSON.stringify({
    results: [], suggestions: [], unresponsive_engines: [],
  }), { status: 200 }) });

  assert.deepEqual(await degraded.search('https://search.example.test', { query: 'norse mythology' }), {
    query: 'norse mythology', endpoint: 'https://search.example.test', search_state: 'upstream_degraded',
    results: [], suggestions: [], upstream_failures: [
      { engine: 'brave', reason: 'Too many requests' }, { engine: 'duckduckgo', reason: 'CAPTCHA' },
    ],
  });
  assert.equal((await empty.search('https://search.example.test', { query: 'missing' })).search_state, 'no_results');
  assert.deepEqual(await degraded.test('https://search.example.test'), {
    ok: false, endpoint: 'https://search.example.test', results: 0,
    search_state: 'upstream_degraded', upstream_failures: [
      { engine: 'brave', reason: 'Too many requests' }, { engine: 'duckduckgo', reason: 'CAPTCHA' },
    ], error: 'web_search_upstream_degraded',
  });
  assert.equal((await empty.test('https://search.example.test')).ok, true);
});

test('SearXNG client rejects invalid result limits before fetching', async () => {
  let requests = 0;
  const client = new SearxngClient({ fetch: async () => { requests += 1; return new Response('{}'); } });
  for (const limit of [null, 0, -1, 1.5, 21, Number.POSITIVE_INFINITY]) {
    await assert.rejects(client.search('https://search.example.test', { query: 'test', limit }),
      { code: 'web_search_limit_invalid' });
  }
  await assert.rejects(client.search('https://search.example.test', null),
    { code: 'web_search_request_invalid' });
  await assert.rejects(client.search('https://search.example.test', { query: '' }),
    { code: 'web_search_request_invalid' });
  assert.equal(requests, 0);
});

test('SearXNG client omits unsafe result URLs', async () => {
  const client = new SearxngClient({ fetch: async () => new Response(JSON.stringify({ results: [
    { title: 'Safe', url: 'https://example.test/page' },
    { title: 'Script', url: 'javascript:alert(1)' },
    { title: 'Local', url: 'file:///C:/private' },
    { title: 'Credential', url: 'https://user:secret@example.test/' },
    { title: 'Truncated', url: `https://example.test/${'a'.repeat(4100)}` },
  ] }), { status: 200 }) });
  const result = await client.search('https://search.example.test', { query: 'test' });
  assert.deepEqual(result.results.map((item) => item.url), ['https://example.test/page']);
});

test('invalid hits do not hide later valid results within the requested limit', async () => {
  const client = new SearxngClient({ fetch: async () => new Response(JSON.stringify({ results: [
    { title: 'Unsafe', url: 'javascript:alert(1)' },
    { title: 'Safe', url: 'https://example.test/page' },
  ] }), { status: 200 }) });
  const result = await client.search('https://search.example.test', { query: 'test', limit: 1 });
  assert.deepEqual(result.results.map((item) => item.url), ['https://example.test/page']);
  assert.equal(result.search_state, 'results_returned');
});

test('web_search is globally configured and unavailable when disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-tool-'));
  const workspace = join(root, 'workspace');
  const configPath = join(root, 'config.json');
  const client = { search: async (endpoint, args) => ({
    endpoint, query: args.query, search_state: 'upstream_degraded', results: [], suggestions: [],
    upstream_failures: [{ engine: 'brave', reason: 'Too many requests' }],
  }) };
  // Why: the standing keyless defaults are part of the chain, so a test that pins the
  // SearXNG behavior injects a failing hosted client rather than touching the network.
  const hosted = { search: async () => ({ search_state: 'upstream_degraded', results: [], suggestions: [], upstream_failures: [] }) };
  const registry = new ToolRegistry(workspace, { webSearchConfigPath: configPath, webSearchClient: client, hostedWebSearchClient: hosted });
  try {
    await mkdir(workspace);
    await registry.initialize();
    assert.equal(registry.definition('web_search').purpose,
      'Search the web through ordered search profiles (SearXNG endpoints and hosted providers) and return bounded source summaries.');
    // An explicit disable persists removed defaults, so the tool stays unavailable.
    await saveWebSearchConfig(configPath, disableWebSearchConfig());
    await assert.rejects(
      registry.seal({ providerCallId: 'disabled', name: 'web_search', args: { query: 'hello' } }, sealContext()),
      { code: 'web_search_disabled', message: /\/websearch[^]*https:\/\/searx\.space\//u },
    );
    await saveWebSearchConfig(configPath, { enabled: true, provider: 'searxng', endpoint: 'http://10.0.0.5:8080' });
    const request = await registry.seal({
      providerCallId: 'enabled', name: 'web_search',
      args: { q: 'hello', recency: 'week', maxResults: '6' },
    }, sealContext());
    assert.equal(request.resolved.profiles[0].endpoint, 'http://10.0.0.5:8080');
    assert.equal(request.resolved.profiles.length, 6);
    assert.deepEqual(request.publicArgs, { query: 'hello', time_range: 'week', limit: 6 });
    const result = await registry.definition('web_search').executor(request, new AbortController().signal);
    const content = JSON.parse(result.content);
    assert.equal(content.query, 'hello');
    assert.equal(content.search_state, 'upstream_degraded');
    assert.equal(content.recovery_hint,
      'Every configured search profile was tried. Ask the user to add a backup profile in /websearch. Public SearXNG instances are listed at https://searx.space/; hosted providers work without a key.');
    assert.equal(content.profile_attempts.length, 6);
    assert.equal(result.metadata.upstream_failure_count, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('managed deployment preflights Docker, stages pinned resources, and validates search', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-searxng-deploy-'));
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    if (args[0] === 'info') return { stdout: 'linux\n', stderr: '' };
    return { stdout: 'ok\n', stderr: '' };
  };
  let healthChecks = 0;
  const client = { test: async () => {
    healthChecks += 1;
    return { ok: healthChecks > 1, endpoint: MANAGED_SEARXNG_ENDPOINT, results: healthChecks > 1 ? 1 : 0 };
  } };
  try {
    await mkdir(join(root, 'config'), { recursive: true });
    await writeFile(join(root, 'config', 'settings.yml'), 'stale: true\n');
    const deployment = new SearxngDeployment({ root, run, client, portAvailable: async () => true });
    const result = await deployment.deploy();
    assert.equal(result.endpoint, MANAGED_SEARXNG_ENDPOINT);
    assert.equal(healthChecks, 2);
    assert.ok(calls.some((call) => call.includes('compose') && call.includes('up')));
    assert.ok(calls.some((call) => call.includes('compose') && call.includes('--force-recreate')));
    assert.match(await readFile(join(root, 'compose.yaml'), 'utf8'), /127\.0\.0\.1:8888:8080/u);
    assert.match(await readFile(join(root, 'compose.yaml'), 'utf8'), /searxng@sha256:d0aaeb14880e6e92bde1518fcc7261e995783367d63d95203383607bef9c6516/u);
    assert.match(await readFile(join(root, 'compose.yaml'), 'utf8'), /SEARXNG_LIMITER: "false"/u);
    const settings = await readFile(join(root, 'config', 'settings.yml'), 'utf8');
    assert.doesNotMatch(settings, /stale: true/u);
    assert.match(settings, /- ahmia/u);
    assert.match(settings, /- torch/u);
    assert.match(settings, /- wikidata/u);
    assert.match(settings, /public_instance: false/u);
    assert.match(await readFile(join(root, 'config', 'limiter.toml'), 'utf8'), /trusted_proxies = \[\]/u);
    const callCount = calls.length;
    assert.equal((await deployment.refreshIfNeeded()).refreshed, false);
    assert.equal(calls.length, callCount);
    await writeFile(join(root, 'config', 'settings.yml'), 'stale: true\n');
    assert.equal((await deployment.refreshIfNeeded()).refreshed, true);
    assert.doesNotMatch(await readFile(join(root, 'config', 'settings.yml'), 'utf8'), /stale: true/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('managed deployment preserves a responsive service when upstream engines remain degraded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-searxng-degraded-'));
  const calls = [];
  let checks = 0;
  const run = async (file, args) => {
    calls.push([file, ...args]);
    return { stdout: args[0] === 'info' ? 'linux\n' : 'ok\n', stderr: '' };
  };
  const client = { test: async () => {
    checks += 1;
    return { ok: false, search_state: 'upstream_degraded', error: 'web_search_upstream_degraded' };
  } };
  try {
    const deployment = new SearxngDeployment({
      root, run, client, portAvailable: async () => true, wait: async () => {},
    });
    await assert.rejects(deployment.deploy(), { code: 'web_search_upstream_degraded' });
    assert.equal(checks, 30);
    assert.equal(calls.some((call) => call.includes('down')), false);
    assert.equal(calls.some((call) => call.includes('--force-recreate')), true);
    assert.equal((await deployment.status()).search.ok, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('managed deployment still stops a service that never responds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-searxng-offline-'));
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    return { stdout: args[0] === 'info' ? 'linux\n' : 'ok\n', stderr: '' };
  };
  try {
    const deployment = new SearxngDeployment({
      root, run, client: { test: async () => { throw new ContractError('web_search_request_failed', 'offline'); } },
      portAvailable: async () => true, wait: async () => {},
    });
    await assert.rejects(deployment.deploy(), { code: 'web_search_health_timeout' });
    assert.equal(calls.some((call) => call.includes('down') && call.includes('--remove-orphans')), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('managed WebSearch refresh is bounded to managed configurations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-refresh-'));
  const paths = { webSearchConfig: join(root, 'config.json'), managedSearxng: join(root, 'managed') };
  let refreshes = 0;
  const deployment = { refreshIfNeeded: async () => { refreshes += 1; return { refreshed: true }; } };
  try {
    assert.equal((await runWebSearchCommand(['refresh-managed'], paths, { deployment })).reason, 'not_managed');
    await saveWebSearchConfig(paths.webSearchConfig, {
      enabled: true, provider: 'searxng', endpoint: MANAGED_SEARXNG_ENDPOINT, managed: true,
    });
    const refreshed = await runWebSearchCommand(['refresh-managed'], paths, { deployment });
    assert.equal(refreshed.refreshed, true);
    assert.equal(refreshes, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('configuration is not persisted until endpoint validation succeeds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-cli-'));
  const paths = { webSearchConfig: join(root, 'config.json'), managedSearxng: join(root, 'managed') };
  try {
    await assert.rejects(runWebSearchCommand(['configure', 'https://search.invalid'], paths, {
      client: { test: async () => { throw Object.assign(new Error('offline'), { code: 'offline' }); } },
    }), { code: 'offline' });
    // Why: the standing defaults live in code, so "not persisted" means no configuration
    // file exists at all until a validated operator profile is saved.
    assert.equal(await stat(paths.webSearchConfig).then(() => true, () => false), false);
    const degraded = { test: async () => ({ ok: false, search_state: 'upstream_degraded' }) };
    await assert.rejects(runWebSearchCommand(['configure', 'https://search.example'], paths, { client: degraded }),
      { code: 'web_search_upstream_degraded' });
    assert.equal(await stat(paths.webSearchConfig).then(() => true, () => false), false);
    await runWebSearchCommand(['configure', 'https://primary.example'], paths, {
      client: { test: async () => ({ ok: true, search_state: 'no_results', results: 0 }) },
    });
    await assert.rejects(runWebSearchCommand(['add', 'backup', 'https://backup.example'], paths, { client: degraded }),
      { code: 'web_search_upstream_degraded' });
    assert.deepEqual((await loadWebSearchConfig(paths.webSearchConfig)).profiles
      .filter((item) => item.provider === 'searxng').map((item) => item.id), ['primary']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('failed fallback validation names the selected profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-status-'));
  const path = join(root, 'config.json');
  try {
    await saveWebSearchConfig(path, { enabled: true, profiles: [
      { id: 'primary', display_name: 'Primary', endpoint: 'https://primary.example' },
      { id: 'backup', display_name: 'Backup', endpoint: 'https://backup.example' },
    ] });
    const status = await webSearchStatus({
      path, client: { test: async () => ({ ok: false, error: 'web_search_upstream_degraded' }) },
    }, true, 'backup');
    assert.equal(status.test.profile_id, 'backup');
    assert.match(JSON.stringify(webSearchOverlay(status)), /Failed for backup/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('WebSearch CLI adds, promotes, and removes validated profiles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-cli-profiles-'));
  const paths = { webSearchConfig: join(root, 'config.json'), managedSearxng: join(root, 'managed') };
  const client = { test: async (endpoint) => ({ ok: true, endpoint, results: 1 }) };
  try {
    await runWebSearchCommand(['configure', 'https://primary.example'], paths, { client });
    const added = await runWebSearchCommand(['add', 'community', 'https://backup.example'], paths, { client });
    // Operator profiles keep their order ahead of the standing keyless defaults.
    assert.deepEqual(added.config.profiles.map((item) => item.id),
      ['primary', 'community', 'default-exa', 'default-firecrawl', 'default-parallel', 'default-tavily', 'default-tinyfish']);
    const promoted = await runWebSearchCommand(['promote', 'community'], paths, { client });
    assert.deepEqual(promoted.config.profiles.map((item) => item.id).slice(0, 3), ['community', 'primary', 'default-exa']);
    const removed = await runWebSearchCommand(['remove-profile', 'community'], paths, { client });
    assert.deepEqual(removed.config.profiles.map((item) => item.id).slice(0, 2), ['primary', 'default-exa']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('reset removes only saved WebSearch configuration for installer rediscovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-reset-'));
  const paths = { webSearchConfig: join(root, 'config.json'), managedSearxng: join(root, 'managed') };
  try {
    await mkdir(paths.managedSearxng, { recursive: true });
    await saveWebSearchConfig(paths.webSearchConfig, {
      enabled: true, provider: 'searxng', endpoint: 'http://127.0.0.1:8888', managed: true,
    });
    const result = await runWebSearchCommand(['reset'], paths);
    // A reset restores the standing default chain and re-points discovery at the file.
    assert.equal(result.configured, true);
    assert.deepEqual(result.config.profiles.map((item) => item.id),
      ['default-exa', 'default-firecrawl', 'default-parallel', 'default-tavily', 'default-tinyfish']);
    assert.equal((await loadWebSearchConfig(paths.webSearchConfig)).enabled, true);
    const disabled = await runWebSearchCommand(['disable'], paths);
    assert.equal(disabled.configured, false);
    assert.deepEqual(disabled.config.removed_defaults,
      ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish']);
    assert.equal((await loadWebSearchConfig(paths.webSearchConfig)).enabled, false);
    assert.equal((await stat(paths.managedSearxng)).isDirectory(), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('enabling WebSearch after a disable restores the keyless default chain', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-enable-'));
  const path = join(root, 'config', 'web-search.json');
  try {
    await saveWebSearchConfig(path, disableWebSearchConfig());
    const disabled = await loadWebSearchConfig(path);
    assert.equal(disabled.enabled, false);
    assert.deepEqual(disabled.profiles, []);
    const result = await enableWebSearch({ path });
    assert.equal(result.enabled, true);
    assert.equal(result.config.enabled, true);
    assert.deepEqual(result.config.removed_defaults, []);
    assert.deepEqual(result.config.profiles.map((item) => item.provider),
      ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish']);
    assert.ok(result.config.profiles.every((item) => item.default === true && !item.key));
    const reloaded = await loadWebSearchConfig(path);
    assert.equal(reloaded.enabled, true);
    assert.equal(reloaded.profiles.length, 5);
    // A saved operator profile stays ahead of the restored defaults.
    await saveWebSearchConfig(path, { enabled: false, profiles: [
      { id: 'primary', display_name: 'Primary', endpoint: 'https://search.example' },
    ], removed_defaults: ['tinyfish'] });
    const kept = await enableWebSearch({ path });
    assert.equal(kept.config.enabled, true);
    assert.equal(kept.config.profiles[0].id, 'primary');
    assert.deepEqual(kept.config.removed_defaults, ['tinyfish']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('managed deployment removal is explicit and idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-searxng-remove-'));
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    if (args[0] === 'info') return { stdout: 'linux\n', stderr: '' };
    return { stdout: 'ok\n', stderr: '' };
  };
  try {
    await mkdir(root, { recursive: true });
    await saveWebSearchConfig(join(root, 'unused-config.json'), {
      enabled: true, provider: 'searxng', endpoint: MANAGED_SEARXNG_ENDPOINT, managed: true,
    });
    await mkdir(join(root, 'deployment'), { recursive: true });
    await writeFile(join(root, 'deployment', 'compose.yaml'), 'services: {}\n');
    await writeFile(join(root, 'deployment', '.env'), `SEARXNG_SECRET=${'a'.repeat(64)}\n`);
    const deployment = new SearxngDeployment({ root: join(root, 'deployment'), run });
    assert.equal((await deployment.remove()).removed, true);
    assert.ok(calls.some((call) => call.includes('down') && call.includes('--remove-orphans')));
    assert.equal((await deployment.remove()).removed, false);

    const unmanaged = join(root, 'unmanaged');
    await mkdir(unmanaged);
    await writeFile(join(unmanaged, 'keep.txt'), 'preserve');
    await assert.rejects(new SearxngDeployment({ root: unmanaged, run }).remove(), { code: 'managed_root_unexpected' });
    assert.equal(await readFile(join(unmanaged, 'keep.txt'), 'utf8'), 'preserve');
    assert.throws(() => new SearxngDeployment({ root: 'relative', run }), { code: 'managed_root_unsafe' });
    assert.throws(() => new SearxngDeployment({ root: parse(root).root, run }), { code: 'managed_root_unsafe' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('/websearch exposes an actionable keyboard menu', () => {
  assert.equal(commandDefinition('/websearch').name, '/websearch');
  assert.equal(commandDefinition('/search_config').name, '/websearch');
  const view = webSearchOverlay({
    config: { enabled: true, profiles: [{ id: 'primary', display_name: 'Local', provider: 'searxng', endpoint: 'http://127.0.0.1:8888', managed: true }] },
    test: { ok: true, results: 1 },
  });
  assert.equal(view.kind, 'websearch');
  assert.deepEqual(view.items.map((item) => item.id), [
    'disable', 'action:configure', 'action:add', 'deploy', 'start', 'stop', 'remove',
    'provider:exa', 'provider:firecrawl', 'provider:parallel', 'provider:tavily', 'provider:tinyfish',
  ]);
  // Online providers read as a quiet roster; the state sits in the subdued detail.
  assert.deepEqual(view.items.filter((item) => item.section === 'Online providers').map((item) => item.detail),
    ['removed — not in the chain', 'removed — not in the chain', 'removed — not in the chain', 'removed — not in the chain', 'removed — not in the chain']);
  const disabled = webSearchOverlay({
    config: { enabled: false, profiles: [], removed_defaults: ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'] }, test: null,
  });
  assert.deepEqual(disabled.items.map((item) => item.id),
    ['action:enable', 'action:configure', 'action:add', 'deploy',
      'provider:exa', 'provider:firecrawl', 'provider:parallel', 'provider:tavily', 'provider:tinyfish']);
  assert.deepEqual(disabled.items.filter((item) => item.section === 'Online providers').map((item) => item.detail),
    ['removed — not in the chain', 'removed — not in the chain', 'removed — not in the chain', 'removed — not in the chain', 'removed — not in the chain']);
  // A standing default chain offers Enable and lists each provider's state.
  const defaulted = webSearchOverlay({
    config: { enabled: false, removed_defaults: ['tinyfish'], profiles: [
      { id: 'default-exa', display_name: 'Exa', provider: 'exa', endpoint: 'https://mcp.exa.ai/mcp', managed: false, default: true },
      { id: 'default-tavily', display_name: 'Tavily', provider: 'tavily', endpoint: 'https://api.tavily.com/search', managed: false, default: true,
        key: { source: 'environment', name: 'TAVILY_API_KEY' } },
    ] },
    test: null,
  });
  assert.deepEqual(defaulted.items.map((item) => item.id), [
    'action:enable', 'action:configure', 'action:add', 'deploy',
    'provider:default-exa', 'provider:firecrawl', 'provider:parallel', 'provider:default-tavily', 'provider:tinyfish',
  ]);
  assert.deepEqual(defaulted.items.filter((item) => item.section === 'Online providers').map((item) => item.detail),
    ['keyless', 'removed — not in the chain', 'removed — not in the chain', 'key: TAVILY_API_KEY', 'removed — not in the chain']);
});

test('WebSearch profiles are bounded, unique, ordered, and removable', () => {
  const legacy = {
    enabled: true, provider: 'searxng', endpoint: 'https://primary.example/search/', managed: false,
  };
  const withFallback = appendWebSearchProfile(legacy, 'Community backup', 'https://backup.example');
  assert.deepEqual(withFallback.profiles.map((item) => item.id), ['primary', 'community-backup']);
  assert.equal(withFallback.profiles[0].endpoint, 'https://primary.example');
  const promoted = promoteWebSearchProfile(withFallback, 'community-backup');
  assert.deepEqual(promoted.profiles.map((item) => item.id), ['community-backup', 'primary']);
  assert.deepEqual(removeWebSearchProfile(promoted, 'community-backup').profiles.map((item) => item.id), ['primary']);
  assert.throws(() => appendWebSearchProfile(withFallback, 'Duplicate', 'https://primary.example'), {
    code: 'web_search_endpoint_duplicate',
  });
});

test('web_search advances through failures and empty results until a profile returns sources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-fallback-'));
  const workspace = join(root, 'workspace'); const configPath = join(root, 'config.json'); const calls = [];
  const client = { search: async (endpoint, args) => {
    calls.push(endpoint);
    if (endpoint.includes('primary')) throw Object.assign(new Error('offline'), { code: 'web_search_request_failed' });
    if (endpoint.includes('empty')) return {
      endpoint, query: args.query, search_state: 'no_results', results: [], suggestions: [], upstream_failures: [],
    };
    return {
      endpoint, query: args.query, search_state: 'results_returned',
      results: [{ title: 'Found', url: 'https://source.example', content: 'evidence' }],
      suggestions: [], upstream_failures: [],
    };
  } };
  try {
    await mkdir(workspace);
    await saveWebSearchConfig(configPath, { enabled: true, profiles: [
      { id: 'primary', display_name: 'Primary', endpoint: 'https://primary.example' },
      { id: 'empty', display_name: 'Empty', endpoint: 'https://empty.example' },
      { id: 'working', display_name: 'Working', endpoint: 'https://working.example' },
    ] });
    const registry = new ToolRegistry(workspace, { webSearchConfigPath: configPath, webSearchClient: client });
    await registry.initialize();
    const request = await registry.seal({ providerCallId: 'fallback', name: 'web_search', args: { query: 'evidence' } }, sealContext());
    const result = await registry.definition('web_search').executor(request, new AbortController().signal);
    const content = JSON.parse(result.content);
    assert.deepEqual(calls, ['https://primary.example', 'https://empty.example', 'https://working.example']);
    assert.equal(content.used_profile_id, 'working');
    assert.deepEqual(content.profile_attempts.map((item) => item.outcome), ['request_failed', 'no_results', 'results_returned']);
    assert.equal(result.metadata.fallback_used, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('web_search preserves degraded empty evidence and fails only when every profile transport fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-exhaustion-'));
  const workspace = join(root, 'workspace'); const configPath = join(root, 'config.json');
  try {
    await mkdir(workspace);
    await saveWebSearchConfig(configPath, { enabled: true, profiles: [
      { id: 'one', display_name: 'One', endpoint: 'https://one.example' },
      { id: 'two', display_name: 'Two', endpoint: 'https://two.example' },
    ], removed_defaults: ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'] });
    const mixed = new ToolRegistry(workspace, { webSearchConfigPath: configPath, webSearchClient: {
      search: async (endpoint, args) => endpoint.includes('one')
        ? Promise.reject(Object.assign(new Error('offline'), { code: 'web_search_request_failed' }))
        : ({ endpoint, query: args.query, search_state: 'no_results', results: [], suggestions: [], upstream_failures: [] }),
    } });
    await mixed.initialize();
    const request = await mixed.seal({ providerCallId: 'mixed', name: 'web_search', args: { query: 'absent' } }, sealContext());
    const observation = JSON.parse((await mixed.definition('web_search').executor(request, new AbortController().signal)).content);
    assert.equal(observation.search_state, 'upstream_degraded');
    assert.deepEqual(observation.profile_attempts.map((item) => item.outcome), ['request_failed', 'no_results']);

    const failed = new ToolRegistry(workspace, { webSearchConfigPath: configPath, webSearchClient: {
      search: async () => { throw Object.assign(new Error('offline'), { code: 'web_search_request_failed' }); },
    } });
    await failed.initialize();
    const failedRequest = await failed.seal({ providerCallId: 'failed', name: 'web_search', args: { query: 'absent' } }, sealContext());
    await assert.rejects(failed.definition('web_search').executor(failedRequest, new AbortController().signal), {
      code: 'web_search_profiles_failed', message: /\/websearch[^]*https:\/\/searx\.space\//u,
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('web_search cancellation stops the profile chain', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-cancel-'));
  const workspace = join(root, 'workspace'); const configPath = join(root, 'config.json'); let calls = 0;
  try {
    await mkdir(workspace);
    await saveWebSearchConfig(configPath, { enabled: true, profiles: [
      { id: 'one', display_name: 'One', endpoint: 'https://one.example' },
      { id: 'two', display_name: 'Two', endpoint: 'https://two.example' },
    ] });
    const registry = new ToolRegistry(workspace, { webSearchConfigPath: configPath, webSearchClient: {
      search: async () => { calls += 1; throw new ContractError('web_search_cancelled', 'cancelled'); },
    } });
    await registry.initialize();
    const request = await registry.seal({ providerCallId: 'cancel', name: 'web_search', args: { query: 'stop' } }, sealContext());
    await assert.rejects(registry.definition('web_search').executor(request, new AbortController().signal), {
      code: 'web_search_cancelled',
    });
    assert.equal(calls, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('hosted WebSearch profiles normalize, persist, and refuse duplicates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-hosted-config-'));
  const path = join(root, 'web-search.json');
  try {
    const saved = await saveWebSearchConfig(path, { enabled: true, profiles: [
      { id: 'primary', display_name: 'Primary', endpoint: 'https://searx.example' },
      { id: 'exa-keyless', display_name: 'Exa', provider: 'exa' },
      { id: 'tavily-keyed', display_name: 'Tavily', provider: 'tavily', key: { source: 'environment', name: 'TAVILY_API_KEY' } },
    ] });
    assert.equal(saved.profiles[1].endpoint, 'https://mcp.exa.ai/mcp');
    assert.deepEqual(saved.profiles[2], {
      id: 'tavily-keyed', display_name: 'Tavily', provider: 'tavily',
      endpoint: 'https://api.tavily.com/search', managed: false,
      key: { source: 'environment', name: 'TAVILY_API_KEY' },
    });
    // The saved profiles persist verbatim and the standing defaults ride along after them.
    const loaded = await loadWebSearchConfig(path);
    assert.deepEqual(loaded.profiles.slice(0, 3), saved.profiles);
    assert.deepEqual(loaded.profiles.slice(3).map((item) => item.id),
      ['default-firecrawl', 'default-parallel', 'default-tinyfish']);
    // A stored vault binding round-trips through the same key shape.
    await writeFile(path, JSON.stringify({ enabled: true, profiles: [
      { id: 't', display_name: 'T', provider: 'tavily', key: { source: 'secret', secretId: 'sec_abc', field: 'api_key' } }] }));
    const secretBound = await loadWebSearchConfig(path);
    assert.deepEqual(secretBound.profiles[0].key, { source: 'secret', secretId: 'sec_abc', field: 'api_key' });
    // The legacy key_env spelling loads as an environment binding; the canonical key wins.
    await writeFile(path, JSON.stringify({ enabled: true, profiles: [
      { id: 't', display_name: 'T', provider: 'tavily', key_env: 'OLD_NAME' }] }));
    assert.deepEqual((await loadWebSearchConfig(path)).profiles[0].key,
      { source: 'environment', name: 'OLD_NAME' });
    await writeFile(path, JSON.stringify({ enabled: true, profiles: [
      { id: 't', display_name: 'T', provider: 'tavily', key: { source: 'environment', name: 'NEW' }, key_env: 'OLD' }] }));
    assert.deepEqual((await loadWebSearchConfig(path)).profiles[0].key, { source: 'environment', name: 'NEW' });
    // One profile per hosted provider, at either the append or the raw-document path.
    assert.throws(() => appendWebSearchProfile(saved, 'Exa again', undefined, { provider: 'exa' }),
      { code: 'web_search_provider_duplicate' });
    await writeFile(path, JSON.stringify({ enabled: true, profiles: [
      { id: 'a', display_name: 'A', provider: 'exa' }, { id: 'b', display_name: 'B', provider: 'exa' }] }));
    await assert.rejects(loadWebSearchConfig(path), { code: 'web_search_endpoint_duplicate' });
    // The credential binding is shape-checked on load.
    await writeFile(path, JSON.stringify({ enabled: true, profiles: [
      { id: 't', display_name: 'T', provider: 'tavily', key: { source: 'environment', name: 'not an env name' } }] }));
    await assert.rejects(loadWebSearchConfig(path), { code: 'credential_binding_invalid' });
    await writeFile(path, JSON.stringify({ enabled: true, profiles: [
      { id: 't', display_name: 'T', provider: 'tavily', key_env: 42 }] }));
    await assert.rejects(loadWebSearchConfig(path), { code: 'web_search_config_invalid' });
    await writeFile(path, JSON.stringify({ enabled: true, profiles: [
      { id: 'u', display_name: 'U', provider: 'brave', endpoint: 'https://brave.example' }] }));
    await assert.rejects(loadWebSearchConfig(path), { code: 'web_search_provider_invalid' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a provider is disabled in place and re-enabled only after a live probe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-disable-'));
  const path = join(root, 'config.json');
  try {
    const state = {
      path,
      client: { test: async () => ({ ok: true, results: 1 }) },
      hostedClient: { test: async (provider) => ({ ok: provider !== 'firecrawl', provider, results: provider === 'firecrawl' ? 0 : 1 }) },
    };
    // Disabling parks the provider: it persists flagged, out of the chain but listed.
    const disabled = await setWebSearchProviderState(state, 'default-firecrawl', true);
    assert.equal(disabled.config.profiles.find((item) => item.id === 'default-firecrawl').disabled, true);
    assert.deepEqual((await loadWebSearchConfig(path)).profiles.find((item) => item.id === 'default-firecrawl').disabled, true);
    // The tool's chain excludes it; the other four defaults keep serving.
    assert.deepEqual((await loadWebSearchConfig(path)).profiles.filter((item) => item.disabled !== true)
      .map((item) => item.provider), ['exa', 'parallel', 'tavily', 'tinyfish']);
    // Enabling a failing provider is refused and leaves the flag untouched.
    // Why: the probe failure surfaces by its own contract code — the wrap keeps the
    // original ContractError identity so the operator sees the real cause.
    await assert.rejects(setWebSearchProviderState(state, 'default-firecrawl', false),
      { code: 'web_search_upstream_degraded' });
    assert.equal((await loadWebSearchConfig(path)).profiles.find((item) => item.id === 'default-firecrawl').disabled, true);
    // Enabling a healthy provider proves it live, then returns it to the chain.
    await setWebSearchProviderState(state, 'default-exa', true);
    const enabled = await setWebSearchProviderState(state, 'default-exa', false);
    assert.equal(enabled.test.profile_id, 'default-exa');
    assert.equal(enabled.config.profiles.find((item) => item.id === 'default-exa').disabled, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('hosted search clients speak each provider protocol without a key', async () => {
  const requests = [];
  const respond = (body, headers = {}) => new Response(body, { status: 200, headers });
  const client = new HostedSearchClient({
    environment: {}, fetch: async (url, init) => {
      requests.push({ url: new URL(url), init });
      const endpoint = new URL(url).href;
      if (endpoint === 'https://api.tavily.com/search') {
        return respond(JSON.stringify({ results: [
          { title: 'T', url: 'https://tavily.example/1', content: 'c' },
          { title: 'Unsafe', url: 'javascript:alert(1)' },
        ] }));
      }
      if (endpoint === 'https://mcp.exa.ai/mcp') {
        return respond(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [
          { type: 'text', text: 'URL: https://exa.example/1\nTitle: E\nPublished: N/A\nText: exa body' },
        ] } }));
      }
      if (endpoint === 'https://search.parallel.ai/mcp') {
        return respond('data: ' + JSON.stringify({ jsonrpc: '2.0', id: 1, result: {
          structuredContent: { results: [{ url: 'https://parallel.example/1', title: 'P', excerpts: ['one', 'two'] }] },
        } }) + '\n\n');
      }
      if (endpoint === 'https://mcp.firecrawl.dev/v2/mcp') {
        return respond(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [
          { type: 'text', text: JSON.stringify({ success: true, data: { web: [
            { url: 'https://firecrawl.example/1', title: 'F', description: 'fire' },
            { url: 'https://firecrawl.example/2' },
          ] } }) },
        ] } }));
      }
      if (endpoint === 'https://agent.tinyfish.ai/mcp') {
        return respond(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [
          { type: 'text', text: JSON.stringify({ results: [
            { url: 'https://tinyfish.example/1', title: 'TF', snippet: 'fish' },
          ] }) },
        ] } }), { 'mcp-session-id': 'ses_1' });
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    },
  });
  const tavily = await client.search('tavily', undefined, { query: 'q' });  assert.equal(requests[0].init.headers['x-tavily-access-mode'], 'keyless');
  assert.equal(requests[0].init.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(requests[0].init.body),
    { query: 'q', search_depth: 'basic', chunks_per_source: 3, max_results: 20 });
  assert.deepEqual(tavily.results.map((item) => item.url), ['https://tavily.example/1']);
  assert.equal(tavily.search_state, 'results_returned');

  const exa = await client.search('exa', undefined, { query: 'q' });
  assert.equal(requests[1].url.searchParams.get('exaApiKey'), null);
  assert.deepEqual(exa.results.map((item) => item.url), ['https://exa.example/1']);
  assert.equal(exa.results[0].content, 'exa body');

  const parallel = await client.search('parallel', undefined, { query: 'q' });
  assert.deepEqual(JSON.parse(requests[2].init.body).params.arguments, { objective: 'q', search_queries: ['q'] });
  assert.deepEqual(parallel.results.map((item) => ({ url: item.url, content: item.content })),
    [{ url: 'https://parallel.example/1', content: 'one\n\ntwo' }]);

  const firecrawl = await client.search('firecrawl', undefined, { query: 'q' });
  assert.deepEqual(firecrawl.results.map((item) => item.url), ['https://firecrawl.example/1']);

  const tinyfish = await client.search('tinyfish', undefined, { query: 'q' });
  assert.equal(requests[4].init.headers['x-tinyfish-access-mode'], 'keyless');
  assert.deepEqual(tinyfish.results.map((item) => item.url), ['https://tinyfish.example/1']);
});

test('hosted search clients resolve keys from the named environment and honor Retry-After', async () => {
  const requests = [];
  let responses = [
    () => new Response('rate limited', { status: 429, headers: { 'retry-after': '7' } }),
    () => new Response(JSON.stringify({ results: [{ title: 'T', url: 'https://tavily.example/1' }] }), { status: 200 }),
  ];
  const client = new HostedSearchClient({
    environment: { TAVILY_API_KEY: ' secret-key ' },
    fetch: async (url, init) => {
      requests.push({ url: new URL(url), init });
      return responses.shift()();
    },
  });
  const envBinding = { source: 'environment', name: 'TAVILY_API_KEY' };
  await assert.rejects(client.search('tavily', envBinding, { query: 'q' }), (error) => {
    assert.equal(error.code, 'web_search_http_error');
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 7000);
    return true;
  });
  assert.equal(requests[0].init.headers.authorization, 'Bearer  secret-key ');
  assert.equal(requests[0].init.headers['x-tavily-access-mode'], undefined);
  const retry = await client.search('tavily', envBinding, { query: 'q' });
  assert.equal(retry.results.length, 1);
  // A named key that is absent fails the profile rather than silently degrading to keyless.
  await assert.rejects(new HostedSearchClient({ environment: {} })
    .search('tavily', envBinding, { query: 'q' }), { code: 'missing_credential' });
  // A vault-backed key resolves through the Secret Broker path, plaintext scoped to the consumer.
  const brokerUses = [];
  const vaultClient = new HostedSearchClient({
    fetch: async (url, init) => {
      requests.push({ url: new URL(url), init });
      return new Response(JSON.stringify({ results: [{ title: 'V', url: 'https://tavily.example/3' }] }), { status: 200 });
    },
    credentialResolver: new CredentialResolver({
      secretBroker: { withSecret: async (secretId, request, consumer) => {
        brokerUses.push({ secretId, request });
        return consumer({ api_key: 'vault-key' });
      } },
    }),
  });
  const vaulted = await vaultClient.search('tavily', { source: 'secret', secretId: 'sec_vault1', field: 'api_key' }, { query: 'q' });
  assert.equal(vaulted.results.length, 1);
  assert.equal(requests.at(-1).init.headers.authorization, 'Bearer vault-key');
  assert.deepEqual(brokerUses, [{
    secretId: 'sec_vault1',
    request: {
      consumer: 'web_search', destination: 'https://api.tavily.com',
      purpose: 'Hosted web search authentication', reviewerDecisionId: 'operator-configuration', sessionId: null,
    },
  }]);
  const keyedTinyfish = [];
  const tinyfish = new HostedSearchClient({
    environment: { TINYFISH_API_KEY: 'tf-key' },
    fetch: async (url, init) => {
      keyedTinyfish.push({ headers: init.headers, body: JSON.parse(init.body) });
      if (keyedTinyfish.length === 1) {
        return new Response('{}', { status: 200, headers: { 'mcp-session-id': 'ses_keyed' } });
      }
      if (keyedTinyfish.length === 2) return new Response('', { status: 200 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [
        { type: 'text', text: JSON.stringify({ results: [{ url: 'https://tinyfish.example/2', title: 'K' }] }) },
      ] } }), { status: 200 });
    },
  });
  const keyed = await tinyfish.search('tinyfish', { source: 'environment', name: 'TINYFISH_API_KEY' }, { query: 'q' });
  assert.equal(keyedTinyfish[0].body.method, 'initialize');
  assert.equal(keyedTinyfish[1].headers['mcp-session-id'], 'ses_keyed');
  assert.equal(keyedTinyfish[2].headers['mcp-session-id'], 'ses_keyed');
  assert.equal(keyedTinyfish[2].headers['x-api-key'], 'tf-key');
  assert.deepEqual(keyed.results.map((item) => item.url), ['https://tinyfish.example/2']);
});

test('web_search falls through to hosted providers and reports each attempt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-hosted-chain-'));
  const workspace = join(root, 'workspace'); const configPath = join(root, 'config.json'); const calls = [];
  const client = { search: async () => { throw Object.assign(new Error('offline'), { code: 'web_search_request_failed' }); } };
  const hosted = { search: async (provider, binding, args) => {
    calls.push(`${provider}:${binding?.source ?? 'keyless'}`);
    return {
      query: args.query, endpoint: 'https://api.tavily.com/search', search_state: 'results_returned',
      results: [{ title: 'Hosted', url: 'https://hosted.example/1', content: 'c' }],
      suggestions: [], upstream_failures: [],
    };
  } };
  try {
    await mkdir(workspace);
    await saveWebSearchConfig(configPath, { enabled: true, profiles: [
      { id: 'primary', display_name: 'Primary', endpoint: 'https://primary.example' },
      { id: 'tavily', display_name: 'Tavily', provider: 'tavily', key: { source: 'environment', name: 'TAVILY_API_KEY' } },
    ] });
    const registry = new ToolRegistry(workspace, { webSearchConfigPath: configPath, webSearchClient: client, hostedWebSearchClient: hosted });
    await registry.initialize();
    const request = await registry.seal({ providerCallId: 'hosted', name: 'web_search', args: { query: 'evidence' } }, sealContext());
    const result = await registry.definition('web_search').executor(request, new AbortController().signal);
    const content = JSON.parse(result.content);
    assert.deepEqual(calls, ['tavily:environment']);
    assert.equal(content.used_profile_id, 'tavily');
    assert.deepEqual(content.profile_attempts.map((item) => item.outcome), ['request_failed', 'results_returned']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('web_search keeps rate-limited profiles cooling and favors keyed profiles when all cool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-cooldown-'));
  const workspace = join(root, 'workspace'); const configPath = join(root, 'config.json');
  const searxngCalls = []; const hostedCalls = [];
  const rateLimited = () => {
    const error = new ContractError('web_search_http_error', 'HTTP 429');
    error.status = 429; error.retryAfterMs = 60_000;
    throw error;
  };
  const working = (into, label) => async (...args) => {
    into.push(label);
    return {
      query: 'q', endpoint: `https://${label}.example`, search_state: 'results_returned',
      results: [{ title: label, url: `https://${label}.example/1`, content: '' }],
      suggestions: [], upstream_failures: [],
    };
  };
  try {
    await mkdir(workspace);
    await saveWebSearchConfig(configPath, { enabled: true, profiles: [
      { id: 'primary', display_name: 'Primary', endpoint: 'https://primary.example' },
      { id: 'backup', display_name: 'Backup', endpoint: 'https://backup.example' },
    ], removed_defaults: ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'] });
    let searxngPlan;
    const client = { search: async (endpoint) => searxngPlan(endpoint) };
    const registry = new ToolRegistry(workspace, { webSearchConfigPath: configPath, webSearchClient: client, hostedWebSearchClient: { search: async () => { throw new ContractError('web_search_provider_invalid', 'unused'); } } });
    await registry.initialize();
    const run = async () => {
      const request = await registry.seal({ providerCallId: `cooldown-${searxngCalls.length}`, name: 'web_search', args: { query: 'q' } }, sealContext());
      return JSON.parse((await registry.definition('web_search').executor(request, new AbortController().signal)).content);
    };
    // First query: primary answers 429 and cools for 60s, backup serves; the cooldown is
    // in-memory per registry, so the very next query skips the cooling primary.
    searxngPlan = (endpoint) => endpoint.includes('primary') ? rateLimited() : working(searxngCalls, 'backup')(endpoint);
    const first = await run();
    assert.equal(first.used_profile_id, 'backup');
    searxngPlan = (endpoint) => working(searxngCalls, endpoint.includes('primary') ? 'primary' : 'backup')(endpoint);
    await run();
    assert.deepEqual(searxngCalls, ['backup', 'backup']);

    // All profiles cooling: a keyed hosted profile returns to rotation before a keyless one.
    await saveWebSearchConfig(configPath, { enabled: true, profiles: [
      { id: 'exa-free', display_name: 'Exa', provider: 'exa' },
      { id: 'tavily-keyed', display_name: 'Tavily', provider: 'tavily', key: { source: 'environment', name: 'TAVILY_API_KEY' } },
    ], removed_defaults: ['firecrawl', 'parallel', 'tinyfish'] });
    const keyedRegistry = new ToolRegistry(workspace, {
      webSearchConfigPath: configPath, webSearchClient: client,
      hostedWebSearchClient: { search: async (provider) => { hostedCalls.push(provider); rateLimited(); } },
    });
    await keyedRegistry.initialize();
    const keyedRun = async () => {
      const request = await keyedRegistry.seal({ providerCallId: `keyed-${hostedCalls.length}`, name: 'web_search', args: { query: 'q' } }, sealContext());
      await assert.rejects(keyedRegistry.definition('web_search').executor(request, new AbortController().signal),
        { code: 'web_search_profiles_failed' });
    };
    await keyedRun();
    await keyedRun();
    // Default cooldown is 60s for keyless but halved for the keyed profile, so the second
    // query returns to the keyed provider first even though its first attempt also
    // rate-limited. (When every profile is cooling, all are retried, keyed first.)
    assert.deepEqual(hostedCalls.slice(0, 3), ['exa', 'tavily', 'tavily']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('hosted profile management validates through the hosted client and persists only on success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-hosted-mgmt-'));
  const path = join(root, 'config.json');
  try {
    const seen = [];
    const state = {
      path,
      client: { test: async () => ({ ok: true, results: 1 }) },
      hostedClient: { test: async (provider, binding, signal, context) => {
        seen.push({ provider, binding, authorityRef: context.authorityRef });
        return { ok: true, provider, results: 1 };
      } },
    };
    // The standing defaults are keyless; binding a key proves it live before saving.
    const bound = await bindWebSearchProviderKey(state, 'exa', { source: 'environment', name: 'EXA_API_KEY' });
    const exa = bound.config.profiles.find((item) => item.provider === 'exa');
    assert.equal(exa.id, 'default-exa');
    assert.deepEqual(exa.key, { source: 'environment', name: 'EXA_API_KEY' });
    assert.deepEqual(seen.at(-1), { provider: 'exa', binding: { source: 'environment', name: 'EXA_API_KEY' }, authorityRef: 'operator-configuration' });
    // A removed default frees its provider for an explicit operator profile.
    await deleteWebSearchProfile(state, 'default-tinyfish');
    const added = await addWebSearchProfile(state, 'Saved key', undefined, { provider: 'tinyfish', key: { source: 'secret', secretId: 'sec_k', field: 'api_key' } });
    assert.equal(added.config.profiles.find((item) => item.provider === 'tinyfish').key.source, 'secret');
    assert.deepEqual(seen.at(-1), { provider: 'tinyfish', binding: { source: 'secret', secretId: 'sec_k', field: 'api_key' }, authorityRef: 'operator-configuration' });
    const failing = { path, client: state.client, hostedClient: { test: async () => ({ ok: false, results: 0 }) } };
    await assert.rejects(bindWebSearchProviderKey(failing, 'tavily', { source: 'environment', name: 'TAVILY_API_KEY' }),
      { code: 'web_search_upstream_degraded' });
    // The failed binding left the configuration untouched: tavily is still keyless.
    assert.equal((await loadWebSearchConfig(path)).profiles.find((item) => item.provider === 'tavily').key, undefined);
    // Removing a default persists the removal, so the next load does not resurrect it.
    const removed = await deleteWebSearchProfile(state, 'default-parallel');
    assert.deepEqual(removed.config.removed_defaults, ['tinyfish', 'parallel']);
    const reloaded = await loadWebSearchConfig(path);
    assert.equal(reloaded.profiles.some((item) => item.provider === 'parallel'), false);
    assert.deepEqual(reloaded.removed_defaults, ['tinyfish', 'parallel']);
    // Status validation dispatches by provider kind too.
    const status = await webSearchStatus(state, true, 'default-exa');
    assert.equal(status.test.profile_id, 'default-exa');
    assert.equal(status.test.ok, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('WebSearch CLI adds a hosted provider with an optional credential binding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-cli-hosted-'));
  const paths = { webSearchConfig: join(root, 'config.json'), managedSearxng: join(root, 'managed') };
  const hostedClient = { test: async (provider, binding) => ({ ok: true, provider, results: 2 }) };
  try {
    // Why: an explicitly emptied chain pins the append path — the standing defaults are
    // covered by the bind test below.
    await saveWebSearchConfig(paths.webSearchConfig, {
      version: 2, enabled: false, profiles: [],
      removed_defaults: ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'],
    });
    const added = await runWebSearchCommand(['add-hosted', 'tavily', 'Lab Tavily', 'TAVILY_API_KEY'], paths, { hostedClient });
    assert.deepEqual(added.config.profiles.map((item) => item.provider), ['tavily']);
    assert.deepEqual(added.config.profiles[0].key, { source: 'environment', name: 'TAVILY_API_KEY' });
    await assert.rejects(runWebSearchCommand(['add-hosted', 'tavily'], paths, { hostedClient }),
      { code: 'web_search_provider_duplicate' });
    // Validation failure leaves the configuration untouched.
    await assert.rejects(runWebSearchCommand(['add-hosted', 'exa'], paths, {
      hostedClient: { test: async () => ({ ok: false, results: 0 }) },
    }), { code: 'web_search_upstream_degraded' });
    assert.deepEqual((await loadWebSearchConfig(paths.webSearchConfig)).profiles.map((item) => item.provider), ['tavily']);
    assert.equal((await runWebSearchCommand(['add-hosted', 'exa'], paths, { hostedClient })).config.profiles[1].key, undefined);
    // A sec_-prefixed third argument binds a vault record and requires its field name.
    await assert.rejects(runWebSearchCommand(['add-hosted', 'parallel', 'P', 'sec_abc'], paths, { hostedClient }),
      { code: 'web_search_credential_missing' });
    const bound = await runWebSearchCommand(['add-hosted', 'parallel', 'P', 'sec_abc', 'api_key'], paths, { hostedClient });
    assert.deepEqual(bound.config.profiles.at(-1).key, { source: 'secret', secretId: 'sec_abc', field: 'api_key' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('WebSearch CLI binds a key to a standing keyless default in place', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-cli-bind-'));
  const paths = { webSearchConfig: join(root, 'config.json'), managedSearxng: join(root, 'managed') };
  const hostedClient = { test: async (provider, binding) => ({ ok: true, provider, binding, results: 2 }) };
  try {
    const bound = await runWebSearchCommand(['add-hosted', 'tavily', 'Lab Tavily', 'TAVILY_API_KEY'], paths, { hostedClient });
    const tavily = bound.config.profiles.find((item) => item.provider === 'tavily');
    assert.equal(tavily.id, 'default-tavily');
    assert.deepEqual(tavily.key, { source: 'environment', name: 'TAVILY_API_KEY' });
    assert.equal(tavily.default, undefined);
    // A keyed profile refuses a second binding instead of silently replacing it.
    await assert.rejects(runWebSearchCommand(['add-hosted', 'tavily', 'OTHER_KEY'], paths, { hostedClient }),
      { code: 'web_search_provider_duplicate' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('web_search resolves a stored hosted key through the Secret Broker under a reviewer decision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-web-vault-key-'));
  const workspace = join(root, 'workspace'); const configPath = join(root, 'config.json');
  const brokerUses = [];
  try {
    await mkdir(workspace);
    await saveWebSearchConfig(configPath, { enabled: true, profiles: [
      { id: 'tavily', display_name: 'Tavily', provider: 'tavily', key: { source: 'secret', secretId: 'sec_vault1', field: 'api_key' } },
    ], removed_defaults: ['exa', 'firecrawl', 'parallel', 'tinyfish'] });
    const broker = { withSecret: async (secretId, request, consumer) => {
      brokerUses.push({ secretId, request });
      return consumer({ api_key: 'vault-key' });
    } };
    const registry = new ToolRegistry(workspace, {
      webSearchConfigPath: configPath, secretBroker: broker,
      hostedWebSearchClient: new HostedSearchClient({
        fetch: async () => new Response(JSON.stringify({ results: [
          { title: 'V', url: 'https://tavily.example/9', content: '' },
        ] }), { status: 200 }),
        credentialResolver: new CredentialResolver({ secretBroker: broker }),
      }),
    });
    await registry.initialize();
    const seal = (id) => registry.seal({ providerCallId: id, name: 'web_search', args: { query: 'q' } }, sealContext());
    // Without a committed reviewer decision the stored key never leaves the vault; the
    // attempt is recorded and the chain reports exhaustion with the refusal as its cause.
    const unreviewed = await seal('vault-unreviewed');
    await assert.rejects(registry.definition('web_search').executor(unreviewed, new AbortController().signal),
      (error) => {
        assert.equal(error.code, 'web_search_profiles_failed');
        assert.equal(error.cause?.code, 'secret_review_missing');
        return true;
      });
    assert.deepEqual(brokerUses, []);
    const reviewed = await seal('vault-reviewed');
    const result = await registry.definition('web_search').executor(reviewed, new AbortController().signal,
      { reviewerDecisionId: 'decision-1' });
    assert.equal(JSON.parse(result.content).used_profile_id, 'tavily');
    assert.deepEqual(brokerUses, [{
      secretId: 'sec_vault1',
      request: {
        consumer: 'web_search', destination: 'https://api.tavily.com',
        purpose: 'Hosted web search authentication', reviewerDecisionId: 'decision-1', sessionId: null,
      },
    }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function sealContext() {
  return {
    policyVersion: 1, authority: { id: 'authority', version: 1 }, stepId: 'step',
    caller: 'primary', surface: 'interactive_tui',
  };
}
