// SPDX-License-Identifier: Apache-2.0
import { open, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { resolveManifest } from '../config.js';
import { ContractError } from '../ids.js';
import { OUTPUT_HEADROOM_VERSION } from '../reliability/output-headroom.js';
import { withManifestLock, readLockedManifestSnapshot, transactLockedManifest } from '../persistence/manifest-transaction.js';
import { quarantineMalformedJson } from '../persistence/atomic-json.js';
import { SecretBroker } from '../secret-broker.js';
import { httpCredentialValue } from '../credential-bindings.js';

const CREDENTIAL_ENV = 'NNA_PROVIDER_INITIAL_KEY';
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_KEY_BYTES = 16_384;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_DISCOVERY_TIMEOUT_MS = 300_000;

export async function runProviderBootstrapCommand(args, paths, options = {}) {
  const [action, endpoint, model] = args;
  if (action === 'status') return providerBootstrapStatus(paths);
  if (action === 'discover' && endpoint && !model) {
    return { models: await discoverProviderModels(endpoint, await readKey(options.input), options) };
  }
  if (action === 'configure' && endpoint && model) {
    return configureInitialProvider(paths, { endpoint, model, key: await readKey(options.input) });
  }
  throw new ContractError('provider_bootstrap_command_invalid', 'use provider status, discover ENDPOINT, or configure ENDPOINT MODEL');
}

export async function providerBootstrapStatus(paths) {
  const manifestPath = join(paths.config, 'manifest.json');
  let manifest;
  try {
    manifest = await readJson(manifestPath, 'provider manifest');
  } catch (error) {
    if (error.code === 'ENOENT') return { configured: false };
    throw error;
  }
  // Why: the resolved manifest owns both the legacy provider record and the connection and
  // selection records that replaced it, so one count reports a usable profile in either shape.
  const count = Object.keys(resolveManifest(manifest).connectionRecords ?? {}).length;
  return { configured: count > 0, count };
}

export async function discoverProviderModels(endpoint, key = '', options = {}) {
  const normalized = normalizeEndpoint(endpoint);
  const headers = { accept: 'application/json' };
  if (key) headers.authorization = `Bearer ${httpCredentialValue(key)}`;
  let response;
  try {
    response = await (options.fetch ?? globalThis.fetch)(`${normalized}/models`, {
      headers, redirect: 'error', signal: AbortSignal.timeout(discoveryTimeout(options.timeoutMs)),
    });
  } catch (error) {
    throw new ContractError('provider_discovery_unreachable', 'unable to reach the provider model catalog', { cause: error });
  }
  if (!response.ok) throw new ContractError('provider_discovery_failed', `provider model catalog returned HTTP ${response.status}`);
  const body = JSON.parse(await boundedResponseText(response));
  const models = Array.isArray(body?.data)
    ? body.data.map((item) => item?.id).filter(validModel).slice(0, 4096) : [];
  if (models.length === 0) throw new ContractError('provider_models_empty', 'the provider returned no usable model identifiers');
  return [...new Set(models)].sort((left, right) => left.localeCompare(right));
}

export async function configureInitialProvider(paths, input) {
  await mkdir(paths.config, { recursive: true, mode: 0o700 });
  return withManifestLock(join(paths.config, 'manifest.json'), {}, async (lease) => {
    const snapshot = await readLockedManifestSnapshot(lease);
    if (snapshot.state === 'present') {
      const config = resolveManifest(snapshot.rawManifest);
      // Why: a deferred first-run document is providerless, so installer setup must replace it
      // rather than reporting a configured profile the operator still does not have.
      if (!config.providerless) return { configured: true, skipped: true };
    }
    return configureMissingProvider(paths, input, lease, snapshot.revision);
  });
}

async function configureMissingProvider(paths, input, lease, revision) {
  const endpoint = normalizeEndpoint(input.endpoint);
  if (!validModel(input.model)) throw new ContractError('invalid_model', 'selected provider model is invalid');
  if (input.key) validateProviderKey(input.key);
  const broker = input.key ? new SecretBroker({
    vaultPath: paths.secretVault, keyPath: paths.secretKey, auditPath: paths.secretAudit,
  }) : null;
  const secret = broker ? await broker.create({
    label: `${input.model}-Provider`, kind: 'api_key', fields: { api_key: input.key },
  }) : null;
  const manifest = initialProviderManifest(endpoint, input.model, secret);
  resolveManifest(manifest);
  try {
    await transactLockedManifest(lease, { expectedRevision: revision, operationId: randomUUID(),
      payload: { action: 'bootstrap-provider', manifest }, transform: () => manifest, validate: resolveManifest });
  } catch (error) {
    // Invariant: an uncertain or completed publication may already reference this secret.
    if (secret && error.persistence === 'unpublished') {
      try {
        await broker.remove(secret.id);
      }
      catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Provider configuration failed; secret cleanup failed');
      }
    }
    throw error;
  }
  return { configured: true, skipped: false, endpoint, model: input.model, authenticated: Boolean(input.key) };
}

function initialProviderManifest(endpoint, model, secret) {
  return {
    format_version: 1, routing_inheritance_version: 1, output_headroom_version: OUTPUT_HEADROOM_VERSION, persistence: 'durable',
    providers: [{
      id: 'initial-provider', display_name: model, endpoint, model,
      trust_zone: endpointTrustZone(endpoint), ...(secret ? {
        credential: { source: 'secret', secret_id: secret.id, field: 'api_key' },
      } : {}),
    }],
    routes: { primary: { provider_id: 'initial-provider', model } },
  };
}

export async function loadManagedProviderCredentials(paths, environment = process.env,
  { quarantineMalformed = true } = {}) {
  let document;
  try {
    document = await readJson(paths.providerCredentials, 'provider credential store');
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    if (error.code === 'provider_bootstrap_file_invalid') {
      if (quarantineMalformed) {
        await quarantineMalformedJson(paths.providerCredentials, 'provider credential store', 'provider_credentials_invalid');
      }
      throw new ContractError('provider_credentials_invalid', 'provider credential store is not valid UTF-8 JSON', { cause: error });
    }
    throw error;
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)
    || document.format_version !== 1 || !document.credentials
    || typeof document.credentials !== 'object' || Array.isArray(document.credentials)) {
    throw new ContractError('provider_credentials_invalid', 'provider credential store has an unsupported shape');
  }
  let count = 0;
  for (const [name, value] of Object.entries(document.credentials)) {
    if (name !== CREDENTIAL_ENV || typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_KEY_BYTES) {
      throw new ContractError('provider_credentials_invalid', 'provider credential store contains an invalid entry');
    }
    if (environment[name] === undefined) environment[name] = value;
    count += 1;
  }
  return count;
}

function validateProviderKey(value) {
  if (typeof value !== 'string' || value.length < 1 || Buffer.byteLength(value, 'utf8') > MAX_KEY_BYTES || /[\r\n\u0000]/u.test(value)) {
    throw new ContractError('provider_key_invalid', 'provider API key must contain 1–16,384 bytes without line breaks');
  }
}

async function readKey(input) {
  if (!input) return '';
  let value = '';
  let bytes = 0;
  try {
    for await (const chunk of input) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      bytes += Buffer.byteLength(text, 'utf8');
      if (bytes > MAX_KEY_BYTES + 1) throw new ContractError('provider_key_invalid', 'provider API key exceeds its bound');
      value += text;
    }
  } catch (error) {
    if (error instanceof ContractError) throw error;
    throw new ContractError('provider_key_read_failed', 'provider API key input could not be read', { cause: error });
  }
  return value.replace(/[\r\n]+$/u, '');
}

async function readJson(path, label) {
  const handle = await open(path, 'r');
  let bytes;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_RESPONSE_BYTES) throw new ContractError('provider_bootstrap_file_too_large', `${label} exceeds its bound`);
    const buffer = Buffer.alloc(MAX_RESPONSE_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const result = await handle.read(buffer, size, buffer.length - size, null);
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    if (size > MAX_RESPONSE_BYTES) throw new ContractError('provider_bootstrap_file_too_large', `${label} exceeds its bound`);
    bytes = buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ContractError('provider_bootstrap_file_invalid', `${label} is not valid UTF-8 JSON`);
  }
}

async function boundedResponseText(response) {
  if (typeof response.body?.getReader !== 'function') {
    throw new ContractError('provider_discovery_failed', 'provider model catalog returned no readable body');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ContractError('provider_discovery_too_large', 'provider model catalog exceeds its bound');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function normalizeEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ContractError('invalid_endpoint', 'provider endpoint must be an HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ContractError('invalid_endpoint', 'provider endpoint must be a credential-free HTTP(S) URL');
  }
  url.pathname = url.pathname.replace(/\/+$/u, '');
  if (!url.pathname || url.pathname === '/') url.pathname = '/v1';
  return url.toString().replace(/\/$/u, '');
}

function endpointTrustZone(endpoint) {
  const host = new URL(endpoint).hostname.toLowerCase();
  if (['localhost', '127.0.0.1', '::1'].includes(host)) return 'loopback';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(host)) return 'private_network';
  return 'public_network';
}

function validModel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function discoveryTimeout(value) {
  const timeout = value ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > MAX_DISCOVERY_TIMEOUT_MS) {
    throw new ContractError('provider_discovery_timeout_invalid', 'provider discovery timeout is outside the supported range');
  }
  return timeout;
}
