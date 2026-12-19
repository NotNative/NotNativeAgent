// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import { createScratchSync } from './scratch.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureInitialProvider, discoverProviderModels, loadManagedProviderCredentials, providerBootstrapStatus,
} from '../src/provider/bootstrap.js';

test('installer provider bootstrap discovers, encrypts, binds, and then skips an existing profile', async () => {
  const root = createScratchSync('nna-provider-bootstrap-');
  const paths = providerPaths(root);
  assert.deepEqual(await providerBootstrapStatus(paths), { configured: false });
  const models = await discoverProviderModels('http://127.0.0.1:1234/v1/', 'private-key', {
    fetch: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:1234/v1/models');
      assert.equal(init.headers.authorization, 'Bearer private-key');
      return new Response(JSON.stringify({ data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'a-model' }] }));
    },
  });
  assert.deepEqual(models, ['a-model', 'z-model']);
  const configured = await configureInitialProvider(paths, {
    endpoint: 'http://127.0.0.1:1234/v1/', model: models[0], key: 'private-key',
  });
  assert.equal(configured.authenticated, true);
  const manifest = JSON.parse(await readFile(join(paths.config, 'manifest.json'), 'utf8'));
  assert.equal(manifest.providers[0].model, 'a-model');
  assert.equal(manifest.providers[0].credential.source, 'secret');
  assert.equal(manifest.providers[0].credential.field, 'api_key');
  assert.doesNotMatch(JSON.stringify(manifest), /private-key/u);
  const vaultText = await readFile(paths.secretVault, 'utf8');
  assert.doesNotMatch(vaultText, /private-key/u);
  assert.equal(JSON.parse(vaultText).records[0].label, 'a-model-Provider');
  assert.equal(await loadManagedProviderCredentials(paths, {}), 0);
  assert.deepEqual(await providerBootstrapStatus(paths), { configured: true, count: 1 });
  assert.equal((await configureInitialProvider(paths, { endpoint: 'http://elsewhere/v1', model: 'other', key: '' })).skipped, true);
});

test('installer provider status recognizes a connection and selection profile', async () => {
  const root = createScratchSync('nna-provider-connections-');
  const paths = providerPaths(root);
  await mkdir(paths.config, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), `${JSON.stringify({
    format_version: 2, manifest_connection_version: 1, persistence: 'durable',
    connections: [
      { id: 'lan', display_name: 'LAN box', endpoint: 'http://127.0.0.1:1234/v1', trust_zone: 'loopback' },
      { id: 'remote', display_name: 'Remote', endpoint: 'https://provider.example/v1', trust_zone: 'public_network' },
    ],
    model_selections: [
      { id: 'big', connection_id: 'lan', model: 'glm' },
      { id: 'fast', connection_id: 'remote', model: 'spark' },
    ],
    routes: { primary: { selection_id: 'big', model: 'glm' } },
  }, null, 2)}\n`);
  // Why: ADR 0074 replaced the provider record with connections and selections. The installer
  // must not ask for a provider profile an existing installation already owns.
  assert.deepEqual(await providerBootstrapStatus(paths), { configured: true, count: 2 });
});

test('installer provider bootstrap replaces a deferred providerless manifest', async () => {
  const root = createScratchSync('nna-provider-deferred-');
  const paths = providerPaths(root);
  await mkdir(paths.config, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), `${JSON.stringify({
    format_version: 1, persistence: 'durable', provider_setup: 'deferred',
  }, null, 2)}\n`);
  assert.deepEqual(await providerBootstrapStatus(paths), { configured: false, count: 0 });
  const configured = await configureInitialProvider(paths, {
    endpoint: 'http://localhost:1234', model: 'local-model', key: '',
  });
  assert.equal(configured.skipped, false);
  assert.equal(configured.endpoint, 'http://localhost:1234/v1');
  assert.equal(configured.model, 'local-model');
  const manifest = JSON.parse(await readFile(join(paths.config, 'manifest.json'), 'utf8'));
  assert.equal(manifest.provider_setup, undefined);
  assert.equal(manifest.providers[0].model, 'local-model');
  assert.deepEqual(await providerBootstrapStatus(paths), { configured: true, count: 1 });
});

test('installer provider bootstrap supports providers without authentication', async () => {
  const root = createScratchSync('nna-provider-no-key-');
  const paths = providerPaths(root);
  const configured = await configureInitialProvider(paths, {
    endpoint: 'http://localhost:1234', model: 'local-model', key: '',
  });
  assert.equal(configured.endpoint, 'http://localhost:1234/v1');
  const manifest = JSON.parse(await readFile(join(paths.config, 'manifest.json'), 'utf8'));
  assert.equal(manifest.providers[0].credential_env, undefined);
  assert.equal(await loadManagedProviderCredentials(paths, {}), 0);
});

test('provider model discovery rejects malformed HTTP credential before sending', async () => {
  let fetchCalls = 0;
  await assert.rejects(discoverProviderModels('http://localhost:1234/v1', 'secret\r\nX-Injected: yes', {
    fetch: async () => { fetchCalls += 1; throw new Error('fetch must not run'); },
  }), { code: 'credential_value_invalid' });
  assert.equal(fetchCalls, 0);
});

test('provider credentials publish atomically and malformed JSON is quarantined with an actionable path', async () => {
  const root = createScratchSync('nna-provider-atomic-');
  const paths = providerPaths(root);
  await configureInitialProvider(paths, { endpoint: 'http://localhost:1234', model: 'local-model', key: 'private-key' });
  assert.equal((await readdir(paths.config)).some((name) => name.includes('.tmp-')), false);
  await writeFile(paths.providerCredentials, '{"format_version":', 'utf8');
  await assert.rejects(loadManagedProviderCredentials(paths, {}), (error) => {
    assert.equal(error.code, 'provider_credentials_invalid');
    assert.match(error.message, /provider credential store is malformed; preserved at .*\.corrupt-\d+/u);
    return true;
  });
  const names = await readdir(paths.config);
  assert.equal(names.includes('provider-credentials.json'), false);
  assert.equal(names.filter((name) => /^provider-credentials\.json\.corrupt-\d+$/u.test(name)).length, 1);
});

function providerPaths(root) {
  return {
    config: join(root, 'config'), providerCredentials: join(root, 'config', 'provider-credentials.json'),
    secretVault: join(root, 'config', 'secrets.json'), secretKey: join(root, 'config', 'secret.key'),
    secretAudit: join(root, 'config', 'secret-audit.jsonl'),
  };
}

test('installer sources expose idempotent interactive provider setup', async () => {
  const root = new URL('../', import.meta.url);
  const windows = await readFile(new URL('install.ps1', root), 'utf8');
  const posix = await readFile(new URL('install.sh', root), 'utf8');
  for (const source of [windows, posix]) {
    assert.match(source, /provider status/u);
    assert.match(source, /provider discover/u);
    assert.match(source, /provider configure/u);
    assert.match(source, /Choose a model by number or exact model name/u);
    assert.match(source, /Provider profile already configured/u);
  }
});
