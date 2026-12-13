// SPDX-License-Identifier: Apache-2.0
import {
  appendWebSearchProfile, bindHostedWebSearchKey, disableWebSearchConfig, loadWebSearchConfig,
  promoteWebSearchProfile, removeWebSearchProfile, replacePrimaryWebSearch, resetWebSearchConfig,
  saveWebSearchConfig,
} from './web-search-config.js';
import { requireSearxngValidation, SearxngClient } from './searxng-client.js';
import { hostedSearchProvider, HostedSearchClient } from './web-search-hosted.js';
import { SearxngDeployment } from './searxng-deployment.js';
import { ContractError } from './ids.js';

const ACTION = Object.freeze({
  status: 'status', refreshManaged: 'refresh-managed', reset: 'reset', disable: 'disable',
  installIfUnconfigured: 'install-if-unconfigured', configure: 'configure', deploy: 'deploy',
  installLocal: 'install-local', remove: 'remove', removeDeployment: 'remove-deployment',
  add: 'add', addHosted: 'add-hosted', promote: 'promote', removeProfile: 'remove-profile',
});

export async function runWebSearchCommand(args, paths, options = {}) {
  validateRuntime(args, paths, options);
  const action = args[0] ?? ACTION.status;
  let client, hosted;
  const searchClient = () => (client ??= options.client ?? new SearxngClient());
  const hostedClient = () => (hosted ??= options.hostedClient ?? new HostedSearchClient());
  const managedDeployment = () => options.deployment
    ?? new SearxngDeployment({ root: paths.managedSearxng, client: searchClient() });
  const current = await loadWebSearchConfig(paths.webSearchConfig);
  if (action === ACTION.status) return { configured: current.enabled, config: current };
  if (action === ACTION.refreshManaged) {
    if (!current.enabled || !current.profiles.some((item) => item.managed)) return { skipped: true, reason: 'not_managed', config: current };
    const refreshed = await managedDeployment().refreshIfNeeded();
    return { configured: true, config: current, deployment: refreshed, refreshed: refreshed.refreshed === true };
  }
  if (action === ACTION.reset) {
    return { configured: true, reset: true, config: await resetWebSearchConfig(paths.webSearchConfig) };
  }
  if (action === ACTION.disable) {
    return { configured: false, disabled: true, config: await saveWebSearchConfig(paths.webSearchConfig, disableWebSearchConfig()) };
  }
  if (action === ACTION.installIfUnconfigured && current.enabled) return { skipped: true, reason: 'already_configured', config: current };
  if (action === ACTION.installIfUnconfigured && !args[1]) {
    throw new ContractError('web_search_endpoint_required', 'install-if-unconfigured requires an endpoint; use deploy for managed local SearXNG');
  }
  if (action === ACTION.configure || action === ACTION.installIfUnconfigured) return configureEndpoint(paths, searchClient(), current, args);
  if (action === ACTION.add) {
    if (!args[1] || !args[2]) throw new ContractError('web_search_endpoint_required', 'add requires PROFILE_NAME and URL');
    const candidate = appendWebSearchProfile(current, args[1], args[2]);
    const added = candidate.profiles.at(-1);
    const test = requireSearxngValidation(await searchClient().test(added.endpoint));
    return { config: await saveWebSearchConfig(paths.webSearchConfig, candidate), test: { ...test, profile_id: added.id } };
  }
  if (action === ACTION.addHosted) return addHostedProfile(current, paths, hostedClient(), args);
  if (action === ACTION.promote) {
    if (!args[1]) throw new ContractError('web_search_profile_missing', 'promote requires a profile ID');
    return { config: await saveWebSearchConfig(paths.webSearchConfig, promoteWebSearchProfile(current, args[1])) };
  }
  if (action === ACTION.removeProfile) {
    if (!args[1]) throw new ContractError('web_search_profile_missing', 'remove-profile requires a profile ID');
    return { config: await saveWebSearchConfig(paths.webSearchConfig, removeWebSearchProfile(current, args[1])) };
  }
  if (action === ACTION.deploy || action === ACTION.installLocal) {
    const deployed = await managedDeployment().deploy();
    const config = await saveWebSearchConfig(paths.webSearchConfig, replacePrimaryWebSearch(current, deployed.endpoint, true));
    return { config, deployment: deployed };
  }
  if (action === ACTION.remove || action === ACTION.removeDeployment) {
    const removed = await managedDeployment().remove();
    let config = current;
    for (const item of current.profiles.filter((entry) => entry.managed)) config = removeWebSearchProfile(config, item.id);
    if (config !== current) config = await saveWebSearchConfig(paths.webSearchConfig, config);
    return { config, deployment: removed, removed: true };
  }
  throw new ContractError('invalid_web_search_command', 'invalid WebSearch command');
}

// Why: a hosted profile enters the chain only after a live keyless-or-keyed validation
// query, mirroring the SearXNG endpoint rule so a saved profile is always a proven one.
async function configureEndpoint(paths, client, current, args) {
  if (typeof args[1] !== 'string' || !args[1].trim()) {
    throw new ContractError('web_search_endpoint_required', 'configure requires a SearXNG endpoint');
  }
  const candidate = replacePrimaryWebSearch(current, args[1], false);
  const test = requireSearxngValidation(await client.test(candidate.profiles[0].endpoint));
  return { config: await saveWebSearchConfig(paths.webSearchConfig, candidate), test };
}

async function addHostedProfile(current, paths, client, args) {
  const provider = args[1];
  if (!provider) throw new ContractError('web_search_provider_invalid', 'add-hosted requires a provider id (exa, firecrawl, parallel, tavily, tinyfish)');
  const key = hostedKeyArgument(args);
  const existing = current.profiles.find((item) => item.provider === provider);
  if (existing) return bindHostedProfile(current, paths, client, provider, key, existing);
  const candidate = appendWebSearchProfile(current, args[2] ?? hostedSearchProvider(provider)?.name ?? provider,
    undefined, { provider, key });
  // Why: operator profiles enter ahead of the standing defaults, so the addition is
  // the new identity, not necessarily the last profile.
  const known = new Set(current.profiles.map((item) => item.id));
  const added = candidate.profiles.find((item) => !known.has(item.id)) ?? candidate.profiles.at(-1);
  const checked = await client.test(added.provider, added.key ?? null);
  if (checked.ok !== true) {
    throw new ContractError('web_search_upstream_degraded', 'Hosted search validation did not return a usable search result');
  }
  return { config: await saveWebSearchConfig(paths.webSearchConfig, candidate), test: { ...checked, profile_id: added.id } };
}

// Why: a provider standing as a keyless default takes a credential through the bind
// path — one profile per provider, so a second add-hosted would be indistinguishable.
async function bindHostedProfile(current, paths, client, provider, key, existing) {
  if (existing.key) {
    throw new ContractError('web_search_provider_duplicate', `A keyed ${provider} profile already exists; remove it before adding another`);
  }
  const candidate = bindHostedWebSearchKey(current, provider, key);
  const bound = candidate.profiles.find((item) => item.provider === provider);
  const checked = await client.test(bound.provider, bound.key ?? null);
  if (checked.ok !== true) {
    throw new ContractError('web_search_upstream_degraded', 'Hosted search validation did not return a usable search result');
  }
  return { config: await saveWebSearchConfig(paths.webSearchConfig, candidate), test: { ...checked, profile_id: bound.id } };
}

// Why: `add-hosted exa "Lab Exa" sec_abc123 api_key` binds a vault record; any other
// third argument is an environment-variable name, and no argument at all is keyless.
function hostedKeyArgument(args) {
  if (!args[3]) return undefined;
  if (args[3].startsWith('sec_')) {
    if (!args[4]) throw new ContractError('web_search_credential_missing', 'a secret binding requires SECRET_ID and FIELD');
    return { source: 'secret', secretId: args[3], field: args[4] };
  }
  return { source: 'environment', name: args[3] };
}

function validateRuntime(args, paths, options) {
  if (!Array.isArray(args) || args.some((item) => typeof item !== 'string')) {
    throw new ContractError('invalid_web_search_command', 'WebSearch arguments must be strings');
  }
  if (typeof paths?.webSearchConfig !== 'string' || typeof paths?.managedSearxng !== 'string'
    || !options || typeof options !== 'object' || Array.isArray(options)) {
    throw new ContractError('web_search_runtime_invalid', 'WebSearch requires valid runtime paths and options');
  }
}
