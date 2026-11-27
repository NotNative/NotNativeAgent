// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { ContractError } from '../src/ids.js';
import { CredentialResolver, environmentCredential, httpCredentialValue, normalizeCredentialBinding, secretCredential } from '../src/credential-bindings.js';
import { OpenAICompatibleProvider } from '../src/provider.js';
import { resolveManifest } from '../src/config.js';

test('credential bindings preserve legacy environment references and resolve Secret Broker fields transiently', async () => {
  assert.deepEqual(normalizeCredentialBinding(undefined, 'LEGACY_KEY'), { source: 'environment', name: 'LEGACY_KEY' });
  const uses = [];
  const secretBroker = { async withSecret(id, request, consumer) {
    uses.push({ id, request });
    return consumer({ api_key: 'broker-secret-value' });
  } };
  const resolver = new CredentialResolver({ secretBroker, environment: {} });
  const value = await resolver.withCredential({ source: 'secret', secretId: 'sec_test', field: 'api_key' }, {
    consumer: 'provider:test', destination: 'https://example.test/v1', purpose: 'Test', authorityRef: 'configuration:test',
  }, async (secret) => secret);
  assert.equal(value, 'broker-secret-value');
  assert.equal(uses[0].request.purpose, 'Test');
});

test('Secret Broker bindings require an own field instead of an inherited object property', async () => {
  let used = false;
  const resolver = new CredentialResolver({ secretBroker: { async withSecret(_id, _request, consumer) {
    return consumer(Object.freeze({ api_key: 'real-secret' }));
  } } });
  await assert.rejects(resolver.withCredential({ source: 'secret', secretId: 'sec_test', field: 'constructor' }, {
    consumer: 'provider:test', destination: 'https://example.test/v1', purpose: 'Test',
  }, () => { used = true; }), { code: 'secret_field_not_found' });
  assert.equal(used, false);
});

test('provider discovery injects a selected Secret Broker credential without environment indirection', async () => {
  let authorization;
  const resolver = new CredentialResolver({ secretBroker: { async withSecret(_id, _request, consumer) {
    return consumer({ api_key: 'provider-secret-value' });
  } } });
  const provider = new OpenAICompatibleProvider({
    id: 'remote', endpoint: 'https://example.test/v1', model: 'model', trustZone: 'public_network',
    credential: { source: 'secret', secretId: 'sec_provider', field: 'api_key' }, capabilities: {},
  }, {}, {
    credentialResolver: resolver,
    fetch: async (_url, init) => {
      authorization = init.headers.authorization;
      return new Response(JSON.stringify({ data: [{ id: 'model' }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    },
  });
  const capabilities = await provider.capabilities(new AbortController().signal);
  assert.equal(authorization, 'Bearer provider-secret-value');
  assert.deepEqual(capabilities.models, ['model']);
});

test('HTTP credentials reject control characters at the request boundary while stored text may be multiline', async () => {
  const { validateSecretFields } = await import('../src/secret-contracts.js');
  assert.equal(validateSecretFields('text', { body: 'first\nsecond' }).body, 'first\nsecond');
  for (const value of ['line\r\ninjected', 'line\nnext', 'tab\tvalue', 'del\u007fvalue']) {
    assert.throws(() => httpCredentialValue(value), { code: 'credential_value_invalid' });
  }
  let fetchCalls = 0;
  const provider = new OpenAICompatibleProvider({
    id: 'remote', endpoint: 'https://example.test/v1', model: 'model', trustZone: 'public_network',
    credential: { source: 'environment', name: 'SERVER_TOKEN' }, capabilities: {},
  }, {}, {
    credentialResolver: new CredentialResolver({ environment: { SERVER_TOKEN: 'secret\r\nX-Injected: yes' } }),
    fetch: async () => { fetchCalls += 1; throw new Error('fetch must not run'); },
  });
  await assert.rejects(() => provider.capabilities(new AbortController().signal), { code: 'credential_value_invalid' });
  assert.equal(fetchCalls, 0);
});

test('credential binding grammar accepts environment names and secret references, and refuses violations with credential_binding_invalid', () => {
  // Acceptance: the two documented dynamic sources.
  assert.deepEqual(normalizeCredentialBinding({ source: 'environment', name: 'SERVER_TOKEN' }),
    { source: 'environment', name: 'SERVER_TOKEN' });
  assert.deepEqual(normalizeCredentialBinding({ source: 'secret', secret_id: 'sec_provider', field: 'api_key' }),
    { source: 'secret', secretId: 'sec_provider', field: 'api_key' });
  // Refusal: bad environment-name shape (digit-leading, then illegal character).
  for (const bad of ['', '1TOKEN', 'BAD NAME', 'TOKEN-UPPER']) {
    assert.throws(() => environmentCredential(bad), (error) =>
      error instanceof ContractError && error.code === 'credential_binding_invalid');
  }
  // Refusal: malformed sec_ id, then valid id with missing/invalid field.
  assert.throws(() => secretCredential('notsec', 'api_key'), (error) =>
    error instanceof ContractError && error.code === 'credential_binding_invalid');
  assert.throws(() => secretCredential('sec_', 'api_key'), (error) =>
    error instanceof ContractError && error.code === 'credential_binding_invalid');
  for (const badField of ['', '1field', 'field name']) {
    assert.throws(() => secretCredential('sec_provider', badField), (error) =>
      error instanceof ContractError && error.code === 'credential_binding_invalid');
  }
  // Refusal: not a binding object at all.
  assert.throws(() => normalizeCredentialBinding('SERVER_TOKEN'), (error) =>
    error instanceof ContractError && error.code === 'credential_binding_invalid');
  assert.throws(() => normalizeCredentialBinding({ source: 'keystore' }), (error) =>
    error instanceof ContractError && error.code === 'credential_binding_invalid');
  // The exact same refusal code reaches the normalizeCredentialBinding boundary.
  assert.throws(() => normalizeCredentialBinding({ source: 'environment', name: 'BAD NAME' }), (error) =>
    error instanceof ContractError && error.code === 'credential_binding_invalid');
  assert.throws(() => normalizeCredentialBinding({ source: 'secret', secret_id: 'sec_x', field: '1f' }), (error) =>
    error instanceof ContractError && error.code === 'credential_binding_invalid');
});

test('configuration accepts structured provider, MCP bearer, stdio-target, and custom-header bindings', () => {
  const config = resolveManifest({
    provider: {
      id: 'remote', endpoint: 'https://example.test/v1', model: 'model', trust_zone: 'public_network',
      credential: { source: 'secret', secret_id: 'sec_provider', field: 'api_key' },
    },
    mcp_servers: [{
      id: 'remote', transport: 'streamable_http', endpoint: 'https://mcp.example.test/service', enabled: true,
      credential: { source: 'secret', secret_id: 'sec_mcp', field: 'token' },
      header_credentials: { 'X-API-Key': { source: 'secret', secret_id: 'sec_header', field: 'value' } },
    }, {
      id: 'local', transport: 'stdio', command: 'server', enabled: true, credential_target: 'SERVER_TOKEN',
      credential: { source: 'secret', secret_id: 'sec_local', field: 'token' },
    }],
  });
  assert.deepEqual(config.connectionRecords.remote.credential, { source: 'secret', secretId: 'sec_provider', field: 'api_key' });
  assert.equal(config.mcpServers[0].headerCredentials['X-API-Key'].secretId, 'sec_header');
  assert.equal(config.mcpServers[1].credentialTarget, 'SERVER_TOKEN');
});

test('header credential validation sanitizes keys, dedupes case-insensitively, and bounds values', async () => {
  const { validateCredentialHeaders, httpCredentialValue, CredentialResolver } = await import('../src/credential-bindings.js');
  // A failed header key is quoted and truncated in the message, never raw.
  await assert.throws(() => validateCredentialHeaders({ 'bad\r\nX-Injected: 1': { source: 'environment', name: 'TOKEN' } }),
    (error) => error.code === 'invalid_mcp_headers' && !error.message.includes('\r') && error.message.includes('"bad'));
  // Case-insensitive duplicates are refused; the effective header must not depend on
  // object insertion order.
  await assert.throws(() => validateCredentialHeaders({
    'X-Api-Key': { source: 'environment', name: 'A' }, 'x-api-key': { source: 'environment', name: 'B' },
  }), /declared more than once/u);
  // The value bound is the HTTP Latin-1 range: a CJK credential fails at the contract
  // boundary, not inside the fetch layer.
  assert.throws(() => httpCredentialValue('保密凭据'), { code: 'credential_value_invalid' });
  assert.throws(() => httpCredentialValue('a'.repeat(2_049)), { code: 'credential_value_invalid' });
  assert.equal(httpCredentialValue('café-token-Ü'), 'café-token-Ü');
  // An omitted context is a contract error, not an opaque TypeError.
  const broker = { withSecret: async (id, options, consume) => consume({ Key: 42 }) };
  const resolver = new CredentialResolver({ secretBroker: broker });
  await assert.rejects(resolver.withCredential({ source: 'secret', secretId: 'sec_ab', field: 'Key' }, undefined,
    () => undefined), { code: 'credential_consumer_invalid' });
  // A non-text secret field value fails at the contract boundary.
  await assert.rejects(resolver.withCredential({ source: 'secret', secretId: 'sec_ab', field: 'Key' },
    { purpose: 'p', destination: 'd', consumer: 'c' }, (value) => value),
    { code: 'credential_value_invalid' });
  // Inherited environment members are not credentials.
  const inherited = Object.create({ constructor: 'polluted' });
  await assert.rejects(
    new CredentialResolver({ environment: inherited }).withCredential(
      { source: 'environment', name: 'constructor' }, { purpose: 'p' }, (value) => value),
    { code: 'missing_credential' });
});
