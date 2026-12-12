// SPDX-License-Identifier: Apache-2.0
import { createMenuOverlay } from './surface-engine.js';

export function webSearchOverlay(status, options = {}) {
  status = status ?? {}; const config = status.config ?? {};
  const profiles = config.profiles ?? []; const primary = profiles[0];
  const describe = (profile) => profile.managed
    ? `${profile.display_name} · managed SearXNG`
    : profile.provider === 'searxng'
      ? `${profile.display_name} · ${profile.endpoint}`
      : `${profile.display_name} · ${profile.provider}${keyNote(profile)}`;
  const keyNote = (profile) => !profile.key ? ' (keyless)'
    : profile.key.source === 'environment' ? ` (key: ${profile.key.name})` : ' (key: Secret vault)';
  const lines = [
    `Status     ${config.enabled ? 'Enabled' : 'Not configured'}`,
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
    ? 'WebSearch tries these profiles in order after failure, degradation, or zero results. Hosted providers work keyless; a configured key is favored.'
    : 'Connect a SearXNG service, add a hosted provider, or let NNA deploy SearXNG locally with Docker.');
  const items = profileActions(profiles, config.enabled);
  return createMenuOverlay('websearch', 'WebSearch profiles · SearXNG and hosted providers', lines, items, {
    activeId: options.selectedId ?? items[0]?.id,
  });
}

function profileActions(profiles, enabled) {
  const items = [
    { id: 'action:configure', label: enabled ? 'Change primary endpoint' : 'Connect primary SearXNG', detail: 'Validate and preserve configured fallbacks', section: 'Profiles' },
    { id: 'action:add', label: 'Add SearXNG fallback profile', detail: 'Name and validate another SearXNG endpoint', section: 'Profiles' },
    { id: 'action:add-hosted', label: 'Add hosted provider', detail: 'Exa, Firecrawl, Parallel, Tavily, or TinyFish; keyless or with an API key', section: 'Profiles' },
  ];
  for (const [index, profile] of profiles.entries()) {
    items.push({ id: `test:${profile.id}`, label: `Validate · ${profile.display_name}`, detail: profile.provider === 'searxng' ? profile.endpoint : `${profile.provider} search provider`, section: 'Profile actions' });
    if (index > 0) items.push({ id: `promote:${profile.id}`, label: `Make primary · ${profile.display_name}`, detail: 'Move this profile to the front of the fallback chain', section: 'Profile actions' });
    if (!profile.managed) items.push({ id: `remove-profile:${profile.id}`, label: `Remove · ${profile.display_name}`, detail: 'Remove this saved endpoint profile', section: 'Profile actions' });
  }
  const hasManaged = profiles.some((profile) => profile.managed);
  items.push({ id: 'deploy', label: hasManaged ? 'Redeploy local SearXNG' : 'Deploy SearXNG locally', detail: 'Use Docker to create and validate an NNA-managed service', section: 'Managed local service' });
  if (hasManaged) items.push(
    { id: 'start', label: 'Start local service', detail: 'Start the preserved NNA-managed deployment', section: 'Managed local service' },
    { id: 'stop', label: 'Stop local service', detail: 'Stop without deleting its container or data', section: 'Managed local service' },
  );
  if (enabled || profiles.length > 0) items.push({
    id: 'disable', label: 'Disable WebSearch', detail: 'Remove all saved profiles; preserve any local deployment', section: 'Configuration',
  });
  items.push({ id: 'remove', label: 'Remove local deployment', detail: 'Stop and delete NNA-managed containers and deployment data', section: 'Managed local service' });
  return items;
}
