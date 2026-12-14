// SPDX-License-Identifier: Apache-2.0
import { emitCurrentContextUsage } from './context-status.js';
import { ContractError } from '../ids.js';

export async function settleEngineChildren(engine, active, outcome, publish) {
  validateSettlement(engine, active, publish);
  const failures = [];
  if (active.attemptId) await settleEngineAttempt(engine, active, outcome, publish)
    .catch((error) => failures.push(error));
  if (active.stepId) await settleEngineStep(engine, active, outcome, publish)
    .catch((error) => failures.push(error));
  if (failures.length > 0) throw new AggregateError(failures, 'child finalization failed');
}

function validateSettlement(engine, active, publish) {
  if (!engine?.lifecycles || !active || typeof active !== 'object' || typeof publish !== 'function') {
    throw new ContractError('engine_settlement_invalid', 'engine child settlement requires lifecycle state and a publisher');
  }
}

export async function settleEngineAttempt(engine, active, outcome, publish) {
  validateSettlement(engine, active, publish);
  // Why: finish the registry claim BEFORE clearing the id — if finish() throws the id
  // must remain available for a retry, not be lost with the record stuck active.
  await settleChild(engine, active, 'attemptId', outcome, publish, 'provider_attempt.terminal', 'provider_attempt');
}

export async function settleEngineStep(engine, active, outcome, publish) {
  validateSettlement(engine, active, publish);
  const stepId = await settleChild(engine, active, 'stepId', outcome, publish, 'model_step.terminal', 'model_step');
  // Why: context usage is observability — its failure must not fail the settlement
  // that already committed, nor surface as a lifecycle fault.
  try {
    await emitCurrentContextUsage(engine, active, stepId);
  }
  catch { /* observability cannot replace a settled step */ }
}

async function settleChild(engine, active, field, outcome, publish, event, entity) {
  const id = active[field];
  if (id === null || id === undefined) return null;
  engine.lifecycles.finish(id, outcome);
  active[field] = null;
  await publish(event, entity, 'terminal', {
    ...active, [field]: id,
  }, outcome);
  return id;
}
