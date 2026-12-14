// SPDX-License-Identifier: Apache-2.0
import { createMenuOverlay } from './surface-engine.js';
import { HOSTED_SEARCH_PROVIDERS } from '../web-search-providers.js';

const HOSTED_PROVIDER_IDS = Object.freeze(Object.keys(HOSTED_SEARCH_PROVIDERS));

export function webSearchOverlay(status, options = {}) {
  status = status ?? {};
  const config = status.config ?? {};
  const profiles = config.profiles ?? [];
  const primary = profiles[0];
  const describe = (profile) => profile.managed
    ? `${profile.display_name} · managed SearXNG`
    : profile.provider === 'searxng'
      ? `${profile.display_name} · ${profile.endpoint}`
      : `${profile.display_name} · ${profile.provider}${keyNote(profile)}`;
  const keyNote = (profile) => !profile.key
    ? profile.default === true ? ' (keyless · default)' : ' (keyless)'
    : profile.key.source === 'environment' ? ` (key: ${profile.key.name})` : ' (key: Secret vault)';
  const lines = [
    `Status     ${config.enabled ? 'Enabled' : 'Disabled'}`,
    `Profiles   ${profiles.length}`,
    `Primary    ${primary ? describe(primary) : '--'}`,
  ];
  for (const [index, profile] of profiles.slice(1).entries()) {
    lines.push(`Fallback ${index + 1} ${describe(profile)}`);
  }
  if (status.test) lines.push(`Validation ${status.test.ok
    ? `Passed for ${status.test.profile_id ?? 'primary'} (${status.test.results} results)`
    : `Failed for ${status.test.profile_id ?? 'primary'} (${status.test.error})`}`);
  if (options.message) lines.push('', options.message);
  lines.push('', config.enabled
    ? 'WebSearch tries these profiles in order after failure, degradation, or zero results. Enter an online provider to manage it.'
    : 'WebSearch is disabled. Enable it to use the chain, connect a SearXNG service, or let NNA deploy SearXNG locally with Docker.');
  const items = menuSections(config, profiles);
  return createMenuOverlay('websearch', 'WebSearch · configuration, local and online providers', lines, items, {
    activeId: options.selectedId ?? items[0]?.id,
  });
}

function menuSections(config, profiles) {
  const enabled = config.enabled === true;
  const items = [enabled
    ? { id: 'disable', label: 'Disable WebSearch', detail: 'Turn the chain off and keep it off, including the online defaults', section: 'Configuration' }
    : { id: 'action:enable', label: 'Enable WebSearch', detail: 'Activate the configured chain, including the keyless online providers', section: 'Configuration' }];
  const hasManaged = profiles.some((profile) => profile.managed);
  items.push(
    { id: 'action:configure', label: enabled ? 'Change primary endpoint' : 'Connect primary SearXNG',
      detail: 'Validate and preserve configured fallbacks', section: 'Local providers' },
    { id: 'action:add', label: 'Add SearXNG fallback profile',
      detail: 'Name and validate another SearXNG endpoint', section: 'Local providers' },
    { id: 'deploy', label: hasManaged ? 'Redeploy local SearXNG' : 'Deploy SearXNG locally',
      detail: 'Use Docker to create and validate an NNA-managed service', section: 'Local providers' },
  );
  if (hasManaged) items.push(
    { id: 'start', label: 'Start local service', detail: 'Start the preserved NNA-managed deployment', section: 'Local providers' },
    { id: 'stop', label: 'Stop local service', detail: 'Stop without deleting its container or data', section: 'Local providers' },
    { id: 'remove', label: 'Remove local deployment', detail: 'Stop and delete NNA-managed containers and deployment data', section: 'Local providers' },
  );
  for (const provider of HOSTED_PROVIDER_IDS) {
    const profile = profiles.find((item) => item.provider === provider);
    // Why: the section stays a quiet roster — the provider name plus its state in
    // the subdued detail line; the actions live in the provider's own sub-menu.
    // A removed provider stays listed so it can be restored from its sub-menu.
    items.push({
      id: `provider:${profile?.id ?? provider}`, label: HOSTED_SEARCH_PROVIDERS[provider].name,
      detail: profile ? credentialState(profile) : 'removed — not in the chain',
      section: 'Online providers',
    });
  }
  return items;
}

function credentialState(profile) {
  if (profile.disabled === true) return 'disabled';
  if (!profile.key) return 'keyless';
  return profile.key.source === 'environment' ? `key: ${profile.key.name}` : 'key: Secret vault';
}
