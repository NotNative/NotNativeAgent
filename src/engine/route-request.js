// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';
import { modelStepRequestOptions, providerRequest } from './runtime-helpers.js';

export function primaryProviderRequest(engine, route, context, reasoningMode, active) {
  // Why: the budget is planned here against the SAME resolved runtime and retry scale
  // the route admission stored (engine/components.js admitRoute) — the two sites must
  // stay in agreement or preflight and dispatch would measure different envelopes.
  if (typeof engine.reliability?.planContextBudget !== 'function') {
    throw new ContractError('provider_route_invalid', 'route budget planning is unavailable for the primary route');
  }
  if (!active?.runtimeModel) {
    throw new ContractError('provider_route_invalid', 'the primary route has no resolved model runtime');
  }
  const routeBudget = engine.reliability.planContextBudget(engine.config, [route], active.runtimeModel, active.contextRetryScale);
  return providerRequest(engine, route, context, modelStepRequestOptions(reasoningMode, active, routeBudget));
}
