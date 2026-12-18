// SPDX-License-Identifier: Apache-2.0
import { SELECTABLE_AGENTS } from '../agent-roles.js';

/** Build the OpenCode agent catalog from NNA's selectable roles. Why here: the
 *  fixed-route catalog and the provider-settings catalog must advertise the
 *  same agents with the same descriptions. */
export function openCodeAgents(reference) {
  return SELECTABLE_AGENTS.map(({ id, name, description }) => ({
    id,
    name,
    mode: 'primary',
    hidden: false,
    ...(reference ? { model: reference } : {}),
    request: { settings: {}, headers: {}, body: {} },
    permissions: [],
    description,
  }));
}
