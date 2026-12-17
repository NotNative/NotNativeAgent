// SPDX-License-Identifier: Apache-2.0
import {
  appendWebSearchProfile, bindHostedWebSearchKey, defaultWebSearchConfig, disableWebSearchConfig,
  loadWebSearchConfig, promoteWebSearchProfile, removeWebSearchProfile, replacePrimaryWebSearch,
  resetWebSearchConfig, saveWebSearchConfig, setWebSearchProfileDisabled,
} from '../web-search-config.js';
import { ContractError } from '../ids.js';
import { requireSearxngValidation } from '../searxng-client.js';
import { hostedSearchProvider } from '../web-search-hosted.js';
import { CredentialResolver } from '../credential-bindings.js';

export async function webSearchStatus(state, test = false, profileId = null) {
  requireWebSearchState(state, { client: test });
  const config = await loadWebSearchConfig(state.path);
  let checked = null;
  if (test && config.enabled) {
    const profile = selectedProfile(config, profileId);
    checked = await testProfile(state, profile).catch((error) => ({
      ok: false, profile_id: profile.id, endpoint: profile.endpoint, error: error.code ?? error.message,
    }));
    checked = { ...checked, profile_id: profile.id };
  }
  return { config, test: checked };
}

export async function configureWebSearch(state, endpoint, managed = false) {
  requireWebSearchState(state, { client: true });
  const current = await loadWebSearchConfig(state.path);
  const candidate = replacePrimaryWebSearch(current, endpoint, managed);
  try {
    const checked = await state.client.test(candidate.profiles[0].endpoint);
    requireSearxngValidation(checked);
    return { config: await saveWebSearchConfig(state.path, candidate), test: checked };
  } catch (error) {
    throw operationFailure(error, 'web_search_configuration_failed', 'WebSearch configuration could not be verified and saved');
  }
}

export async function addWebSearchProfile(state, displayName, endpoint, options = {}) {
  requireWebSearchState(state, { client: true });
  const current = await loadWebSearchConfig(state.path);
  const candidate = appendWebSearchProfile(current, displayName, endpoint, options);
  // Why: the appended profile is the one whose identity is new — operator profiles
  // enter ahead of the standing defaults, so "last" is not necessarily the addition.
  const known = new Set(current.profiles.map((item) => item.id));
  const added = candidate.profiles.find((item) => !known.has(item.id)) ?? candidate.profiles.at(-1);
  try {
    const checked = await testProfile(state, added, 'operator-configuration');
    requireProfileValidation(checked);
    return { config: await saveWebSearchConfig(state.path, candidate), test: { ...checked, profile_id: added.id } };
  } catch (error) {
    throw operationFailure(error, 'web_search_configuration_failed', 'WebSearch profile could not be verified and saved');
  }
}

// Why: validation dispatch follows the profile kind so an operator can prove a hosted
// provider works before it enters the fallback chain, exactly as with SearXNG endpoints.
// A vault-backed key is exercised through the real broker path before it is saved.
function testProfile(state, profile, authorityRef) {
  if (!hostedSearchProvider(profile.provider)) return state.client.test(profile.endpoint);
  return state.hostedClient.test(profile.provider, profile.key ?? null, undefined, {
    authorityRef: authorityRef ?? 'operator-configuration', sessionId: state.sessionId ?? null,
  });
}

function requireProfileValidation(checked) {
  if (checked?.ok !== true) {
    throw new ContractError('web_search_upstream_degraded', 'WebSearch validation did not return a usable search result');
  }
}

export async function setWebSearchProviderState(state, profileId, disabled) {
  requireWebSearchState(state, { client: disabled !== true });
  const current = await loadWebSearchConfig(state.path);
  const profile = current.profiles.find((item) => item.id === profileId);
  if (!profile) throw new ContractError('web_search_profile_missing', `WebSearch profile does not exist: ${profileId}`);
  if ((profile.disabled === true) === (disabled === true)) return { config: current, test: null };
  const candidate = setWebSearchProfileDisabled(current, profileId, disabled);
  const updated = candidate.profiles.find((item) => item.id === profileId);
  if (disabled === true) {
    return { config: await saveWebSearchConfig(state.path, candidate), test: null, disabled: true };
  }
  // Why: rejoining the chain is proven like any explicit profile — the provider must
  // answer a bounded search before it re-enters the rotation.
  try {
    const checked = await testProfile(state, updated, 'operator-configuration');
    requireProfileValidation(checked);
    return { config: await saveWebSearchConfig(state.path, candidate), test: { ...checked, profile_id: updated.id } };
  } catch (error) {
    throw operationFailure(error, 'web_search_configuration_failed', 'WebSearch provider could not be verified and enabled');
  }
}

export async function setPrimaryWebSearchProfile(state, profileId) {
  requireWebSearchState(state);
  const config = promoteWebSearchProfile(await loadWebSearchConfig(state.path), profileId);
  return { config: await saveWebSearchConfig(state.path, config), test: null };
}

// Why: binding a key to an already-standing default is validated like any explicit
// profile — the key is proven against the live provider before the profile is saved.
export async function bindWebSearchProviderKey(state, provider, credential) {
  requireWebSearchState(state, { client: true });
  const candidate = bindHostedWebSearchKey(await loadWebSearchConfig(state.path), provider, credential);
  const bound = candidate.profiles.find((item) => item.provider === provider);
  try {
    const checked = await testProfile(state, bound, 'operator-configuration');
    requireProfileValidation(checked);
    return { config: await saveWebSearchConfig(state.path, candidate), test: { ...checked, profile_id: bound.id } };
  } catch (error) {
    throw operationFailure(error, 'web_search_configuration_failed', 'WebSearch credential could not be verified and saved');
  }
}

export async function enableWebSearch(state) {
  requireWebSearchState(state);
  const current = await loadWebSearchConfig(state.path);
  if (current.enabled) return { config: current, test: null, enabled: false };
  // Why: an explicit disable clears the saved chain and records every hosted default
  // as removed, so enabling an empty chain must restore the keyless online defaults.
  const candidate = current.profiles.length > 0 ? { ...current, enabled: true } : defaultWebSearchConfig();
  return { config: await saveWebSearchConfig(state.path, candidate), test: null, enabled: true };
}

export async function deleteWebSearchProfile(state, profileId) {
  requireWebSearchState(state);
  const config = removeWebSearchProfile(await loadWebSearchConfig(state.path), profileId);
  return { config: await saveWebSearchConfig(state.path, config), test: null, removed_profile_id: profileId };
}

export async function disableWebSearch(state) {
  requireWebSearchState(state);
  // Why: an explicit disable persists as removed defaults — deleting the file would
  // let the next load resurrect the standing default chain.
  return { config: await saveWebSearchConfig(state.path, disableWebSearchConfig()), test: null, disabled: true };
}

export async function resetWebSearch(state) {
  return resetConfiguration(state, 'reset');
}

export async function deployWebSearch(state) {
  requireWebSearchState(state, { client: true, deployment: true });
  const deployment = await state.deployment.deploy();
  try {
    return { ...await configureWebSearch(state, deployment.endpoint, true),
    deployment };
  }
  catch (error) {
    // The deployment may have existed before this command, so destructive rollback is unsafe.
    const failure = new ContractError(error?.code ?? 'web_search_configuration_failed',
      error?.message ?? 'WebSearch deployment configuration failed', error?.retryable === true, { cause: error });
    failure.partialDeployment = deployment;
    throw failure;
  }
}

export async function removeWebSearchDeployment(state) {
  requireWebSearchState(state, { deployment: true });
  const current = await loadWebSearchConfig(state.path);
  const deployment = await state.deployment.remove();
  const managed = current.profiles.filter((item) => item.managed).map((item) => item.id);
  let config = current;
  for (const id of managed) config = removeWebSearchProfile(config, id);
  if (managed.length > 0) config = await saveWebSearchConfig(state.path, config);
  return { config, test: null, deployment, removed: true };
}

function selectedProfile(config, profileId) {
  const profile = profileId
    ? config.profiles.find((item) => item.id === profileId) : config.profiles[0];
  if (!profile) throw new ContractError('web_search_profile_missing', `WebSearch profile does not exist: ${profileId ?? 'primary'}`);
  return profile;
}

export async function manageWebSearch(state, action) {
  requireWebSearchState(state, { deployment: true });
  try {
    if (action === 'start') await state.deployment.start();
    else if (action === 'stop') await state.deployment.stop();
    else throw new ContractError('web_search_action_invalid', 'unknown managed WebSearch action');
  } catch (error) {
    throw operationFailure(error, 'web_search_management_failed', `Managed WebSearch could not ${action}`);
  }
  if (action !== 'start') return webSearchStatus(state, false);
  const config = await loadWebSearchConfig(state.path);
  const managed = config.profiles.find((item) => item.managed);
  return webSearchStatus(state, true, managed?.id ?? null);
}

async function resetConfiguration(state, outcome) {
  requireWebSearchState(state);
  return { config: await resetWebSearchConfig(state.path), test: null, [outcome]: true };
}

function requireWebSearchState(state, requirements = {}) {
  if (!state || typeof state.path !== 'string' || state.path.length === 0
    || (requirements.client && typeof state.client?.test !== 'function')
    || (requirements.deployment && !state.deployment)) {
    throw new ContractError('web_search_state_invalid', 'WebSearch management state is unavailable');
  }
}

function operationFailure(error, code, message) {
  if (error instanceof ContractError) return error;
  const failure = new ContractError(code, `${message}: ${error?.message ?? 'unknown failure'}`);
  failure.cause = error;
  return failure;
}
