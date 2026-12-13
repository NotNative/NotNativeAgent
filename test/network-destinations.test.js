// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveManifest } from '../src/config.js';
import { inspectNetworkDestinations } from '../src/network-destinations.js';
import { saveWebSearchConfig } from '../src/web-search-config.js';

test('AC-PRIV-01 every configured and dynamic egress surface exposes destination and purpose', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-destinations-'));
  const webSearchConfigPath = join(root, 'web-search.json');
  await saveWebSearchConfig(webSearchConfigPath, {
    enabled: true, profiles: [
      { id: 'local', display_name: 'Local', endpoint: 'http://192.168.1.8:8080' },
      { id: 'public', display_name: 'Public', endpoint: 'https://search.example.test' },
      { id: 'hosted', display_name: 'Hosted', provider: 'exa', key: { source: 'environment', name: 'EXA_API_KEY' } },
      { id: 'vaulted', display_name: 'Vaulted', provider: 'tavily', key: { source: 'secret', secretId: 'sec_abc', field: 'api_key' } },
    ],
    removed_defaults: ['firecrawl', 'parallel', 'tinyfish'],
  });
  const config = resolveManifest({
    persistence: 'ephemeral', workspace_root: root,
    provider: {
      id: 'remote', endpoint: 'https://models.example.test/v1', model: 'model',
      trust_zone: 'public_network', credential_env: 'MODEL_TOKEN',
    },
    mcp_servers: [{
      id: 'memory', enabled: true, transport: 'streamable_http',
      endpoint: 'http://127.0.0.1:7788/mcp', credential_env: 'MEMORY_TOKEN',
    }],
    telemetry: { enabled: true, destination: 'https://telemetry.example.test/ingest' },
  });
  const report = await inspectNetworkDestinations({
    config, tools: { enabled: true, webSearchConfigPath },
    hooks: { health: () => ({ bundles: [{ bundle: 'memory-hooks', status: 'loaded' }] }) },
    extensions: { list: () => [{ id: 'adapter', state: 'ready' }] },
  });
  assert.equal(report.status, 'ready');
  assert.equal(report.default_unrelated_egress, false);
  assert.deepEqual(report.destinations.map((item) => item.kind), [
    'provider', 'mcp', 'telemetry', 'web_search', 'web_search', 'web_search', 'web_search',
    'governed_tool', 'governed_tool', 'governed_tool', 'hook', 'extension',
  ]);
  assert.deepEqual(report.destinations.filter((item) => item.kind === 'web_search').map((item) => item.state),
    ['primary', 'fallback', 'fallback', 'fallback']);
  const hosted = report.destinations.find((item) => item.id === 'hosted');
  assert.equal(hosted.trust_zone, 'public_network');
  assert.equal(hosted.credential_reference, 'EXA_API_KEY');
  assert.equal(report.destinations.find((item) => item.id === 'vaulted').credential_reference,
    'secret:sec_abc#api_key');
  assert.equal(report.destinations.every((item) => item.destination && item.purpose && item.state), true);
  assert.equal(report.destinations.find((item) => item.kind === 'provider').credential_reference, 'MODEL_TOKEN');
  // Credential references name where a key lives (env var or vault record); no value does.
  const withoutReferences = report.destinations.map(({ credential_reference: _reference, ...rest }) => rest);
  assert.equal(JSON.stringify(withoutReferences).includes('secret'), false);
});

test('AC-PRIV-01 local defaults disclose exactly the standing hosted search destinations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-local-destinations-'));
  const config = resolveManifest({
    persistence: 'ephemeral', workspace_root: root,
    provider: { id: 'local', endpoint: 'http://127.0.0.1:1234/v1', model: 'local', trust_zone: 'loopback' },
  });
  const report = await inspectNetworkDestinations({
    config, tools: { enabled: true, webSearchConfigPath: join(root, 'absent.json') },
    hooks: { health: () => ({ bundles: [] }) }, extensions: { list: () => [] },
  });
  const fixed = report.destinations.filter((item) => !['per_request', 'process_arguments', 'shell_script'].includes(item.destination));
  // The standing keyless defaults are the only fixed remote destinations a fresh
  // install carries, each disclosed with its vendor endpoint and purpose.
  assert.deepEqual(fixed.map((item) => [item.kind, item.id]), [
    ['provider', 'local'],
    ['web_search', 'default-exa'], ['web_search', 'default-firecrawl'], ['web_search', 'default-parallel'],
    ['web_search', 'default-tavily'], ['web_search', 'default-tinyfish'],
  ]);
  assert.ok(fixed.filter((item) => item.kind === 'web_search')
    .every((item) => item.trust_zone === 'public_network' && item.purpose === 'reviewed_web_search'
      && item.credential_reference === null));
});

test('telemetry destinations reject embedded credentials before runtime', () => {
  assert.throws(() => resolveManifest({
    provider: { id: 'local', endpoint: 'http://127.0.0.1:1/v1', model: 'local', trust_zone: 'loopback' },
    telemetry: { enabled: true, destination: 'https://token@example.test/ingest' },
  }), { code: 'telemetry_destination_invalid' });
});
