// SPDX-License-Identifier: Apache-2.0
import { createMenuOverlay } from './surface-engine.js';
import { HOSTED_SEARCH_PROVIDERS } from '../web-search-providers.js';

const HOSTED_PROVIDER_IDS = Object.freeze(Object.keys(HOSTED_SEARCH_PROVIDERS));

export function webSearchOverlay(status, options = {}) {
  status = status ?? {}; const config = status.config ?? {};
  const profiles = config.profiles ?? []; const primary = profiles[0];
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
    ? 'WebSearch tries these profiles in order after failure, degradation, or zero results. The online providers below stand in the chain keyless by default; a configured key is favored.'
    : 'WebSearch is disabled. Enable it to use the chain, connect a SearXNG service, or let NNA deploy SearXNG locally with Docker.');
  const items = profileActions(profiles, config, config.enabled);
  return createMenuOverlay('websearch', 'WebSearch profiles · SearXNG and hosted providers', lines, items, {
    activeId: options.selectedId ?? items[0]?.id,
  });
}

function profileActions(profiles, config, enabled) {
  const items = [
    { id: 'action:configure', label: enabled ? 'Change primary endpoint' : 'Connect primary SearXNG', detail: 'Validate and preserve configured fallbacks', section: 'Profiles' },
    { id: 'action:add', label: 'Add SearXNG fallback profile', detail: 'Name and validate another SearXNG endpoint', section: 'Profiles' },
  ];
  for (const [index, profile] of profiles.entries()) {
    items.push({ id: `test:${profile.id}`, label: `Validate · ${profile.display_name}`, detail: profile.provider === 'searxng' ? profile.endpoint : `${profile.provider} search provider`, section: 'Profile actions' });
    if (index > 0) items.push({ id: `promote:${profile.id}`, label: `Make primary · ${profile.display_name}`, detail: 'Move this profile to the front of the fallback chain', section: 'Profile actions' });
    if (!profile.managed) items.push({ id: `remove-profile:${profile.id}`, label: `Remove · ${profile.display_name}`, detail: profile.default === true
      ? 'Take this keyless default out of the chain; it stays removed' : 'Remove this saved endpoint profile', section: 'Profile actions' });
  }
  for (const provider of HOSTED_PROVIDER_IDS) {
    if ((config.removed_defaults ?? []).includes(provider)) continue;
    const profile = profiles.find((item) => item.provider === provider);
    if (!profile) {
      items.push({ id: `restore-hosted:${provider}`, label: `Restore · ${HOSTED_SEARCH_PROVIDERS[provider].name}`, detail: 'Return the keyless default to the fallback chain', section: 'Online providers' });
    } else {
      items.push({ id: `key:${profile.id}`, label: `${profile.key ? 'Change' : 'Add'} API key · ${profile.display_name}`,
        detail: profile.key ? 'Replace or clear this profile\'s credential' : 'Optional; a keyed profile is favored after failures', section: 'Online providers' });
    }
  }
  if (!enabled && profiles.length > 0) {
    items.push({ id: 'action:enable', label: 'Enable WebSearch', detail: 'Activate the configured chain, including the keyless online providers', section: 'Configuration' });
  }
  const hasManaged = profiles.some((profile) => profile.managed);
  items.push({ id: 'deploy', label: hasManaged ? 'Redeploy local SearXNG' : 'Deploy SearXNG locally', detail: 'Use Docker to create and validate an NNA-managed service', section: 'Managed local service' });
  if (hasManaged) items.push(
    { id: 'start', label: 'Start local service', detail: 'Start the preserved NNA-managed deployment', section: 'Managed local service' },
    { id: 'stop', label: 'Stop local service', detail: 'Stop without deleting its container or data', section: 'Managed local service' },
  );
  if (enabled) items.push({
    id: 'disable', label: 'Disable WebSearch', detail: 'Turn the chain off and keep it off, including the online defaults', section: 'Configuration',
  });
  items.push({ id: 'remove', label: 'Remove local deployment', detail: 'Stop and delete NNA-managed containers and deployment data', section: 'Managed local service' });
  return items;
}
