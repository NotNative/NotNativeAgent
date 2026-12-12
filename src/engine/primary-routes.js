// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';
import { emitEngineStatus } from './output.js';

// Why: optional first-run setup leaves a providerless configuration valid. Turn execution is
// the first place the absence becomes actionable, so report the remedy, not an internals code.
export function requireConfiguredProvider(engine) {
  if (engine.config?.providerless) {
    throw new ContractError('setup_required', 'No provider is configured. Run /provider to add one, then retry.');
  }
}

export async function preparePrimaryRoutes(engine, active) {
  // Why: guarded like context-status — a partially wired engine must fail with a
  // contract error, not a TypeError off router.
  if (!engine.router || typeof engine.router.candidates !== 'function') {
    throw new ContractError('provider_route_missing', 'no provider router is available for the primary route');
  }
  requireConfiguredProvider(engine);
  const routes = engine.router.candidates('primary', { requiredCapabilities: ['tools'] });
  if (routes.length === 0) throw new ContractError('route_capability_unavailable', 'no Primary provider route supports tool calls');
  if (!active) throw new ContractError('turn_state_invalid', 'primary route preparation requires an active turn');
  active.sessionId = engine.sessionId;
  await emitEngineStatus(engine, 'waiting_provider', active);
  return routes;
}
