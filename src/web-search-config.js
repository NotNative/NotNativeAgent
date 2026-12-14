// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ContractError } from './ids.js';
import { normalizeCredentialBinding } from './credential-bindings.js';
import { HOSTED_SEARCH_PROVIDERS } from './web-search-providers.js';

const SEARXNG_PROVIDER = 'searxng';
const HOSTED_PROVIDER_IDS = Object.freeze(Object.keys(HOSTED_SEARCH_PROVIDERS));
const HOSTED_PROVIDER_SET = new Set(HOSTED_PROVIDER_IDS);
export const WEB_SEARCH_PROVIDER_IDS = Object.freeze([SEARXNG_PROVIDER, ...HOSTED_PROVIDER_IDS]);
export const MAX_WEB_SEARCH_CONFIG_BYTES = 65_536;
export const MAX_WEB_SEARCH_PROFILES = 8;

export const DEFAULT_WEB_SEARCH_CONFIG = Object.freeze({
  version: 2, enabled: false, profiles: Object.freeze([]),
});

// Why: the hosted providers are operator-supported defaults, not implicit egress —
// the chain is synthesized at load from this fixed vendor order, and a removal is
// persisted so it survives every later load. Each default is keyless; binding a key
// converts the profile to an operator-owned one.
export function defaultWebSearchProfiles() {
  return HOSTED_PROVIDER_IDS.map((provider) => Object.freeze({
    id: `default-${provider}`, display_name: HOSTED_SEARCH_PROVIDERS[provider].name,
    provider, endpoint: HOSTED_SEARCH_PROVIDERS[provider].endpoint, managed: false, default: true,
  }));
}

export function defaultWebSearchConfig() {
  return normalizeWebSearchConfig({
    version: 2, enabled: true, profiles: defaultWebSearchProfiles(), removed_defaults: [],
  });
}

export async function loadWebSearchConfig(path) {
  try {
    const bytes = await readFile(path);
    if (bytes.length > MAX_WEB_SEARCH_CONFIG_BYTES) {
      throw new ContractError('web_search_config_too_large', 'WebSearch configuration exceeds its size bound');
    }
    return synthesizeDefaultProviders(normalizeWebSearchConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))));
  } catch (error) {
    if (error.code === 'ENOENT') return defaultWebSearchConfig();
    if (error instanceof ContractError) throw error;
    throw new ContractError('web_search_config_invalid', 'WebSearch configuration is not valid JSON encoded as UTF-8');
  }
}

export async function saveWebSearchConfig(path, value) {
  const config = normalizeWebSearchConfig(value);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return config;
}

export async function resetWebSearchConfig(path) {
  await rm(path, { force: true });
  return defaultWebSearchConfig();
}

/** An explicit disable stays disabled: every default provider is recorded as removed. */
export function disableWebSearchConfig() {
  return normalizeWebSearchConfig({
    version: 2, enabled: false, profiles: [], removed_defaults: [...HOSTED_PROVIDER_IDS],
  });
}

/** Appends the keyless defaults for hosted providers that are neither configured nor removed. */
function synthesizeDefaultProviders(config) {
  // Why: a persisted document with no profiles and no recorded removals was never
  // explicitly configured or disabled — the pre-defaults remove-last-profile flow
  // wrote exactly that shape — so it serves the enabled default chain. A document
  // with removals is an explicit Disable and stays off.
  const unconfigured = config.profiles.length === 0 && config.removed_defaults.length === 0;
  const present = new Set(config.profiles.map((item) => item.provider));
  const missing = HOSTED_PROVIDER_IDS.filter((provider) => !present.has(provider)
    && !config.removed_defaults.includes(provider));
  if (missing.length === 0 && !unconfigured) return config;
  return buildConfig(config.profiles, config.removed_defaults,
    unconfigured ? true : config.enabled,
    defaultWebSearchProfiles().filter((item) => missing.includes(item.provider)));
}

export function normalizeWebSearchConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('web_search_config_invalid', 'WebSearch configuration must be an object');
  }
  // Compatibility: version 1 stored one unnamed SearXNG endpoint at the configuration root.
  const sourceProfiles = Array.isArray(value.profiles) ? value.profiles : legacyProfiles(value);
  // Why: the size cap bounds operator-authored configuration; synthesized defaults ride
  // along without consuming it, so the chain stays intact beside a full profile list.
  if (sourceProfiles.filter((item) => item?.default !== true).length > MAX_WEB_SEARCH_PROFILES) {
    throw new ContractError('web_search_profiles_too_many', `WebSearch supports at most ${MAX_WEB_SEARCH_PROFILES} profiles`);
  }
  const profiles = sourceProfiles.map((item, index) => normalizeProfile(item, index));
  if (new Set(profiles.map((item) => item.id)).size !== profiles.length) {
    throw new ContractError('web_search_profile_duplicate', 'WebSearch profile identifiers must be unique');
  }
  if (new Set(profiles.filter((item) => item.endpoint).map((item) => item.endpoint)).size
    !== profiles.filter((item) => item.endpoint).length) {
    throw new ContractError('web_search_endpoint_duplicate', 'WebSearch profile endpoints must be unique');
  }
  // Why: one hosted profile per provider — the key environment variable is the only
  // configuration difference between them, so duplicates would be indistinguishable attempts.
  const hosted = profiles.filter((item) => HOSTED_PROVIDER_SET.has(item.provider));
  if (new Set(hosted.map((item) => item.provider)).size !== hosted.length) {
    throw new ContractError('web_search_provider_duplicate', `WebSearch supports one profile per hosted provider: ${hosted
      .map((item) => item.provider).filter((value, index, all) => all.indexOf(value) !== index).join(', ')}`);
  }
  const enabled = value.enabled === true;
  if (enabled && profiles.length === 0) {
    throw new ContractError('web_search_endpoint_required', 'Enabled WebSearch requires at least one profile');
  }
  return Object.freeze({
    version: 2, enabled, profiles: Object.freeze(profiles),
    removed_defaults: normalizeRemovedDefaults(value.removed_defaults),
  });
}

function normalizeRemovedDefaults(value) {
  if (value === undefined || value === null) return Object.freeze([]);
  if (!Array.isArray(value) || value.some((item) => !HOSTED_PROVIDER_SET.has(item))) {
    throw new ContractError('web_search_config_invalid', 'removed_defaults must list hosted provider identifiers');
  }
  return Object.freeze([...new Set(value)]);
}

export function normalizeSearxngEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ContractError('web_search_endpoint_invalid', 'SearXNG endpoint must be an HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ContractError('web_search_endpoint_invalid', 'SearXNG endpoint must be a credential-free HTTP(S) base URL');
  }
  url.pathname = url.pathname.replace(/\/(?:search)?\/?$/u, '') || '/';
  return url.href.replace(/\/$/u, '');
}

export function replacePrimaryWebSearch(config, endpoint, managed = false, displayName) {
  const current = normalizeWebSearchConfig(config);
  // Why: the primary slot belongs to the SearXNG profile; a synthesized default that
  // happens to sit first must keep its identity, or the next load would collide with
  // the re-synthesized default for the same provider.
  const existingPrimary = current.profiles.find((item) => item.provider === SEARXNG_PROVIDER);
  const primary = profile(existingPrimary?.id ?? 'primary', displayName ?? existingPrimary?.display_name
    ?? (managed ? 'Local SearXNG' : 'Primary SearXNG'), endpoint, managed);
  return buildConfig([primary, ...current.profiles.filter((item) => item.id !== primary.id)],
    current.removed_defaults, true);
}

export function appendWebSearchProfile(config, displayName, endpoint, options = {}) {
  const current = normalizeWebSearchConfig(config);
  if (current.profiles.filter((item) => item.default !== true).length >= MAX_WEB_SEARCH_PROFILES) {
    throw new ContractError('web_search_profiles_too_many', `WebSearch supports at most ${MAX_WEB_SEARCH_PROFILES} profiles`);
  }
  const provider = options.provider ?? SEARXNG_PROVIDER;
  const id = availableProfileId(displayName, current.profiles.map((item) => item.id));
  if (HOSTED_PROVIDER_SET.has(provider)) {
    if (current.profiles.some((item) => item.provider === provider)) {
      throw new ContractError('web_search_provider_duplicate', `A ${provider} profile already exists; bind a key to it instead of adding another`);
    }
    // Why: an operator-added profile belongs ahead of the synthesized defaults — the
    // operator chose it explicitly, so it precedes the standing vendor order.
    const firstDefault = current.profiles.findIndex((item) => item.default === true);
    const appended = hostedProfile(id, displayName, provider, options.key);
    const profiles = [...current.profiles];
    profiles.splice(firstDefault < 0 ? profiles.length : firstDefault, 0, appended);
    return buildConfig(profiles, current.removed_defaults);
  }
  if (provider !== SEARXNG_PROVIDER) {
    throw new ContractError('web_search_provider_invalid', `Unknown WebSearch provider: ${provider}`);
  }
  const normalizedEndpoint = normalizeSearxngEndpoint(endpoint);
  if (current.profiles.some((item) => item.endpoint === normalizedEndpoint)) {
    throw new ContractError('web_search_endpoint_duplicate', 'That SearXNG endpoint already has a WebSearch profile');
  }
  const firstDefault = current.profiles.findIndex((item) => item.default === true);
  const appended = profile(id, displayName, normalizedEndpoint, false);
  const profiles = [...current.profiles];
  profiles.splice(firstDefault < 0 ? profiles.length : firstDefault, 0, appended);
  return buildConfig(profiles, current.removed_defaults);
}

/** Replaces the credential binding on the one profile of a hosted provider. */
export function bindHostedWebSearchKey(config, provider, key) {
  if (!HOSTED_PROVIDER_SET.has(provider)) {
    throw new ContractError('web_search_provider_invalid', `Unknown WebSearch provider: ${provider}`);
  }
  const current = normalizeWebSearchConfig(config);
  const index = current.profiles.findIndex((item) => item.provider === provider);
  if (index < 0) {
    throw new ContractError('web_search_profile_missing', `No ${provider} profile exists; add one instead`);
  }
  const existing = current.profiles[index];
  // Why: binding a key — or clearing one — is an operator decision, so the profile
  // stops being a synthesized default and its removal becomes an ordinary removal.
  // Why: binding a key — or clearing one — is an operator decision, so the profile
  // stops being a synthesized default; a disabled state is kept as configured.
  const updated = hostedProfile(existing.id, existing.display_name, provider,
    key ? normalizeCredentialBinding(key) : undefined, false, existing.disabled === true);
  const profiles = [...current.profiles];
  profiles.splice(index, 1, updated);
  return buildConfig(profiles, current.removed_defaults);
}

export function promoteWebSearchProfile(config, profileId) {
  const current = normalizeWebSearchConfig(config);
  const index = current.profiles.findIndex((item) => item.id === profileId);
  if (index < 0) throw new ContractError('web_search_profile_missing', `WebSearch profile does not exist: ${profileId}`);
  if (index === 0) return current;
  const profiles = [...current.profiles];
  const [selected] = profiles.splice(index, 1);
  profiles.unshift(selected);
  return buildConfig(profiles, current.removed_defaults, current.enabled);
}

export function removeWebSearchProfile(config, profileId) {
  const current = normalizeWebSearchConfig(config);
  if (!current.profiles.some((item) => item.id === profileId)) {
    throw new ContractError('web_search_profile_missing', `WebSearch profile does not exist: ${profileId}`);
  }
  const removed = current.profiles.find((item) => item.id === profileId);
  const profiles = current.profiles.filter((item) => item.id !== profileId);
  // Why: removing a synthesized default must persist, or the next load would
  // resurrect it — the provider joins removed_defaults instead of just disappearing.
  const removedDefaults = removed.default === true && !current.removed_defaults.includes(removed.provider)
    ? [...current.removed_defaults, removed.provider] : current.removed_defaults;
  return Object.freeze({
    version: 2, enabled: profiles.length > 0 && current.enabled,
    profiles: Object.freeze(profiles), removed_defaults: Object.freeze(removedDefaults),
  });
}

function legacyProfiles(value) {
  if (value.provider !== undefined && value.provider !== SEARXNG_PROVIDER) {
    throw new ContractError('web_search_provider_invalid', 'Only the SearXNG search provider is currently supported');
  }
  if (value.endpoint === null || value.endpoint === undefined) return [];
  return [{
    id: 'primary', display_name: value.managed === true ? 'Local SearXNG' : 'Primary SearXNG',
    provider: SEARXNG_PROVIDER, endpoint: value.endpoint, managed: value.managed === true,
  }];
}

function normalizeProfile(value, index) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('web_search_profile_invalid', 'Each WebSearch profile must be an object');
  }
  if (value.provider !== undefined && value.provider !== SEARXNG_PROVIDER
    && !HOSTED_PROVIDER_SET.has(value.provider)) {
    throw new ContractError('web_search_provider_invalid', `Unknown WebSearch provider: ${value.provider}`);
  }
  if (HOSTED_PROVIDER_SET.has(value.provider)) {
    const id = normalizeProfileId(value.id ?? `search-${index + 1}`);
    const displayName = normalizeDisplayName(value.display_name ?? value.displayName ?? id);
    return hostedProfile(id, displayName, value.provider, normalizeHostedKey(value),
      value.default === true, value.disabled === true);
  }
  const id = normalizeProfileId(value.id ?? `search-${index + 1}`);
  const displayName = normalizeDisplayName(value.display_name ?? value.displayName ?? id);
  return Object.freeze({
    id, display_name: displayName, provider: SEARXNG_PROVIDER,
    endpoint: normalizeSearxngEndpoint(value.endpoint), managed: value.managed === true,
    ...(value.disabled === true ? { disabled: true } : {}),
  });
}

/** Why: a provider leaves the chain by being disabled, not removed — it stays
 *  configured and listed so the operator can inspect it and enable it again. */
export function setWebSearchProfileDisabled(config, profileId, disabled) {
  const current = normalizeWebSearchConfig(config);
  if (!current.profiles.some((item) => item.id === profileId)) {
    throw new ContractError('web_search_profile_missing', `WebSearch profile does not exist: ${profileId}`);
  }
  const profiles = current.profiles.map((item) => item.id === profileId
    ? normalizeProfile({ ...item, disabled }, item) : item);
  return buildConfig(profiles, current.removed_defaults, current.enabled);
}

// Why: a hosted profile carries no endpoint — the endpoint is fixed per provider in
// code — and names an optional credential binding resolved at call time. The binding is
// either an environment variable or a Secret Broker record, so no credential value is
// ever persisted in the configuration file. The legacy key_env spelling loads as an
// environment binding; the canonical `key` document key wins when both are present.
function hostedProfile(id, displayName, provider, key, isDefault = false, isDisabled = false) {
  return Object.freeze({
    id, display_name: displayName, provider,
    endpoint: HOSTED_SEARCH_PROVIDERS[provider].endpoint, managed: false,
    ...(isDefault ? { default: true } : {}),
    ...(isDisabled ? { disabled: true } : {}),
    ...(key ? { key } : {}),
  });
}

function normalizeHostedKey(value) {
  if (value.key !== undefined && value.key !== null) {
    const binding = normalizeCredentialBinding(value.key);
    return binding ? Object.freeze({ ...binding }) : undefined;
  }
  if (typeof value.key_env === 'string' && value.key_env) {
    return Object.freeze({ ...normalizeCredentialBinding({ source: 'environment', name: value.key_env }) });
  }
  if (value.key_env !== undefined) throw new ContractError('web_search_config_invalid', 'Hosted WebSearch key environment name must look like ENV_VAR_NAME');
  return undefined;
}

function profile(id, displayName, endpoint, managed) {
  return normalizeProfile({ id, display_name: displayName, provider: SEARXNG_PROVIDER, endpoint, managed }, 0);
}

function buildConfig(profiles, removedDefaults = [], enabled, extraProfiles = []) {
  const all = [...profiles, ...extraProfiles];
  return normalizeWebSearchConfig({
    version: 2, enabled: enabled ?? all.length > 0, profiles: all, removed_defaults: removedDefaults,
  });
}

function normalizeProfileId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(value)) {
    throw new ContractError('web_search_profile_id_invalid', 'WebSearch profile ID must use 1–64 lowercase letters, numbers, or hyphens');
  }
  return value;
}
export function normalizeWebSearchProfileId(value) {
  return normalizeProfileId(value);
}

function normalizeDisplayName(value) {
  if (typeof value !== 'string' || value.trim().length < 1 || Array.from(value.trim()).length > 128) {
    throw new ContractError('web_search_profile_name_invalid', 'WebSearch profile name must contain 1–128 characters');
  }
  return value.trim();
}
export function normalizeWebSearchDisplayName(value) {
  return normalizeDisplayName(value);
}

function availableProfileId(label, existingIds) {
  const stem = String(label).normalize('NFKD').replaceAll(/\p{Mark}/gu, '').toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, '-').replaceAll(/^-+|-+$/gu, '').slice(0, 56) || 'search';
  const existing = new Set(existingIds);
  if (!existing.has(stem)) return stem;
  for (let index = 2; index <= 9999; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${stem.slice(0, 64 - suffix.length)}${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
  throw new ContractError('web_search_profile_id_exhausted', 'Unable to create a unique WebSearch profile identifier');
}
