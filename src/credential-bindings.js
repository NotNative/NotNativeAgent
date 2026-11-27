// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const SECRET_ID = /^sec_[A-Za-z0-9-]{1,128}$/u;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
// Why: ISO-8859-1, not just C0/DEL — HTTP header values must stay in the Latin-1
// range, and a credential beyond it fails deep inside the fetch layer with a raw
// TypeError instead of this contract boundary.
const HTTP_HEADER_CONTROLS = /[^\x20-\x7e\xa0-\xff]/u;
const MAX_HTTP_CREDENTIAL_CHARS = 2_048;
const MAX_HEADER_CREDENTIALS = 16;
const HTTP_HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/u;
// Why: protocol-owned header names the operator may not override with a credential.
const RESERVED_HEADERS = new Set(['authorization', 'content-type', 'accept', 'mcp-protocol-version']);

export function httpCredentialValue(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_HTTP_CREDENTIAL_CHARS
    || HTTP_HEADER_CONTROLS.test(value)) {
    throw new ContractError('credential_value_invalid', 'configured HTTP credential contains invalid header characters');
  }
  return value;
}

export function normalizeCredentialBinding(value, legacyEnvironment) {
  if (value === null || value === undefined) {
    return legacyEnvironment ? environmentCredential(legacyEnvironment) : null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidBinding();
  if (value.source === 'environment') return environmentCredential(value.name);
  // Compatibility: stored documents may carry the legacy snake_case key. camelCase
  // wins when both spellings are present, so an explicitly blank camelCase value
  // shadows the legacy field rather than silently rescuing it.
  if (value.source === 'secret') return secretCredential(value.secretId ?? value.secret_id, value.field);
  throw invalidBinding();
}

export function environmentCredential(name) {
  if (!ENVIRONMENT_NAME.test(name ?? '')) throw invalidBinding('credential environment name is invalid');
  return Object.freeze({ source: 'environment', name });
}

export function secretCredential(secretId, field) {
  if (!SECRET_ID.test(secretId ?? '') || !FIELD_NAME.test(field ?? '')) {
    throw invalidBinding('secret credential reference is invalid');
  }
  return Object.freeze({ source: 'secret', secretId, field });
}

export function credentialManifest(binding) {
  if (!binding) return undefined;
  // Why: an explicit source check — treating "not environment" as "is secret" would
  // serialize an unknown binding shape as a secret reference with undefined fields.
  if (binding.source === 'environment') return { source: 'environment', name: binding.name };
  if (binding.source === 'secret') return { source: 'secret', secret_id: binding.secretId, field: binding.field };
  throw invalidBinding('credential binding source is invalid');
}

export function credentialReference(binding) {
  if (!binding) return null;
  if (binding.source === 'environment') return binding.name;
  if (binding.source === 'secret') return `secret:${binding.secretId}#${binding.field}`;
  throw invalidBinding('credential binding source is invalid');
}

export function credentialTarget(value) {
  return value ? environmentCredential(value).name : undefined;
}

export function validateCredentialHeaders(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > MAX_HEADER_CREDENTIALS) {
    throw new ContractError('invalid_mcp_headers', `MCP header_credentials must be an object with at most ${MAX_HEADER_CREDENTIALS} entries`);
  }
  const result = {};
  const seen = new Set();
  for (const [header, binding] of Object.entries(value)) {
    // Why: sanitized into the message — the header key failed the name check, so it can
    // carry CR/LF or escape sequences that would forge log lines or terminal output.
    if (!HTTP_HEADER_NAME.test(header)) {
      throw new ContractError('invalid_mcp_headers', `MCP header ${JSON.stringify(String(header).slice(0, 64))} is invalid`);
    }
    // Why: HTTP header names are case-insensitive; two spellings of one header would
    // make the credential actually sent depend on object insertion order.
    const canonical = header.toLowerCase();
    if (RESERVED_HEADERS.has(canonical)) {
      throw new ContractError('invalid_mcp_headers', `MCP header ${header} is reserved`);
    }
    if (seen.has(canonical)) {
      throw new ContractError('invalid_mcp_headers', `MCP header ${header} is declared more than once`);
    }
    seen.add(canonical);
    result[header] = normalizeCredentialBinding(binding);
  }
  return result;
}

export class CredentialResolver {
  constructor(options = {}) {
    this.secretBroker = options.secretBroker;
    this.environment = options.environment ?? process.env;
  }

  async withCredential(binding, context, consumer) {
    if (typeof consumer !== 'function') throw new ContractError('credential_consumer_invalid', 'trusted credential consumer is required');
    // Why: the secret branch reads context fields; an omitted context must fail with
    // the contract error instead of an opaque TypeError deeper in the broker call.
    if (!context || typeof context !== 'object') {
      throw new ContractError('credential_consumer_invalid', 'credential resolution requires a consumer context');
    }
    const normalized = normalizeCredentialBinding(binding);
    if (!normalized) return consumer(null);
    if (normalized.source === 'environment') {
      // Why: own-property lookup only — bracket access on the environment bag would
      // also resolve inherited members such as constructor or toString.
      const value = Object.hasOwn(this.environment, normalized.name) ? this.environment[normalized.name] : undefined;
      if (typeof value !== 'string' || value.length === 0) {
        throw new ContractError('missing_credential', `configured environment credential ${normalized.name} is unavailable`);
      }
      return consumer(value);
    }
    if (!this.secretBroker) throw new ContractError('missing_credential', 'configured Secret Broker credential is unavailable');
    return this.secretBroker.withSecret(normalized.secretId, {
      consumer: context.consumer,
      destination: context.destination,
      purpose: context.purpose,
      reviewerDecisionId: context.authorityRef ?? 'operator-configuration',
      sessionId: context.sessionId,
    }, async (fields) => {
      if (!Object.hasOwn(fields, normalized.field)) {
        throw new ContractError('secret_field_not_found', 'configured secret field is unavailable');
      }
      // Why: mirror the environment branch — a null, numeric, object or empty field
      // value would otherwise reach consumers and surface as `Bearer null` or a
      // non-contract failure deep in the transport.
      const value = fields[normalized.field];
      if (typeof value !== 'string' || value.length === 0) {
        throw new ContractError('credential_value_invalid', 'configured secret field is empty or not text');
      }
      return consumer(value);
    });
  }
}

function invalidBinding(message = 'credential binding must select a Secret Broker field or environment variable') {
  return new ContractError('credential_binding_invalid', message);
}
