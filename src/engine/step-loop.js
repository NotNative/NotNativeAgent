// SPDX-License-Identifier: Apache-2.0
import { awaitEngineAttention } from './attention.js';
import { applyPendingConfiguration } from '../runtime-config.js';
import { appendContinuationNotice, appendRecoveryHint } from '../context.js';
import { ContractError } from '../ids.js';

// Why: bound the model-step loop by wall-clock so a runaway continuation cannot spend
// unbounded time or tokens unattended. Always allow at least one step, then stop cleanly at
// a step boundary (never mid-stream), preserving committed work and recovery diagnostics.
export function turnWallClockReached(active, attemptedSteps, turnWallClockMs) {
  return Boolean(turnWallClockMs) && attemptedSteps >= 1
    && Date.now() - active.startedAt >= turnWallClockMs;
}

async function modelStepExhausted(engine, active, result, dependencies) {
  const attention = await awaitEngineAttention(engine, active, result, {
    persist: dependencies.persist, consumeSteering: dependencies.consumeSteering,
  });
  if (attention.terminal) {
    return dependencies.finalize('limit_reached', attention.explanation, attention.detail, { emitText: true });
  }
  applyPendingConfiguration(engine, active);
  let context = await dependencies.prepareContext(engine.transcript, '', active);
  context = appendRecoveryHint(context, attention.hint);
  return { continue: true, context };
}

function limitDetail(engine, active, category, count) {
  return engine.reliability.exhaustionDetail(active.recovery, engine.transcript, active.unresolvedToolFailures, {
    category, count,
  });
}

function limitText(engine, active, detail) {
  return engine.reliability.exhaustionText(detail, { transcript: engine.transcript, turnId: active.turnId });
}

async function awaitSteeringAdmissions(active, attemptedSteps, turnWallClockMs) {
  while (active.steeringAdmissions > 0) {
    if (active.cancelled || active.controller?.signal.aborted) {
      throw new ContractError('turn_cancelled', 'turn was cancelled');
    }
    if (turnWallClockReached(active, attemptedSteps, turnWallClockMs)) return;
    const remaining = turnWallClockMs
      ? Math.max(1, turnWallClockMs - (Date.now() - active.startedAt)) : null;
    let timer;
    let onAbort;
    try {
      await Promise.race([
        active.steeringAdmissionsDone,
        ...(remaining === null ? [] : [new Promise((resolve) => {
          timer = setTimeout(resolve, remaining);
        })]),
        ...(active.controller?.signal ? [new Promise((resolve) => {
          onAbort = resolve;
          active.controller.signal.addEventListener('abort', onAbort, { once: true });
        })] : []),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) active.controller?.signal?.removeEventListener('abort', onAbort);
    }
  }
  if (active.cancelled || active.controller?.signal.aborted) {
    throw new ContractError('turn_cancelled', 'turn was cancelled');
  }
}

export async function runModelStepLoop(engine, active, initialContext, dependencies) {
  let context = initialContext;
  let modelStepIndex = 0;
  let attemptedSteps = 0;
  // Why: limits are read per iteration — applyPendingConfiguration can replace
  // engine.config wholesale between steps, and a stale snapshot would enforce
  // superseded bounds for the rest of the turn.
  const limits = () => engine.config.limits;
  const finalizeWallClock = () => {
    const detail = limitDetail(engine, active, 'turn_wall_clock_limit', attemptedSteps);
    return dependencies.finalize('limit_reached', limitText(engine, active, detail), detail, { emitText: true });
  };
  while (modelStepIndex < limits().maxModelSteps) {
    if (turnWallClockReached(active, attemptedSteps, limits().turnWallClockMs)) return finalizeWallClock();
    const result = await dependencies.runModelStep(context, active);
    attemptedSteps += 1;
    if (result.countModelStep !== false) modelStepIndex += 1;
    if (result.exhausted) {
      const recovered = await modelStepExhausted(engine, active, result, dependencies);
      if (recovered.continue) {
        context = recovered.context;
        continue;
      }
      return recovered;
    }
    if (!result.continue) {
      // Invariant: a steering admission begun before this completion checkpoint
      // settles before the turn can commit. Accepted direction gets a model step.
      // An admission may replace the settled promise before this continuation
      // runs, so observe the current reservation count after every wake.
      await awaitSteeringAdmissions(active, attemptedSteps, limits().turnWallClockMs);
      if (turnWallClockReached(active, attemptedSteps, limits().turnWallClockMs)) return finalizeWallClock();
      if (engine.steering.length > 0) {
        if (modelStepIndex >= limits().maxModelSteps) {
          const detail = limitDetail(engine, active, 'model_step_limit', modelStepIndex);
          return dependencies.finalize('limit_reached', limitText(engine, active, detail), detail, { emitText: true });
        }
        await dependencies.consumeSteering(active);
        applyPendingConfiguration(engine, active);
        context = await dependencies.prepareContext(engine.transcript, '', active);
        continue;
      }
      return dependencies.completeFromStep(result, active);
    }
    if (turnWallClockReached(active, attemptedSteps, limits().turnWallClockMs)) return finalizeWallClock();
    applyPendingConfiguration(engine, active);
    context = await dependencies.prepareContext(engine.transcript, '', active, result.forceCompact);
    context = appendRecoveryHint(context, result.hint);
    context = appendContinuationNotice(context, result.notice);
  }
  const detail = limitDetail(engine, active, 'model_step_limit', limits().maxModelSteps);
  return dependencies.finalize('limit_reached', limitText(engine, active, detail), detail, { emitText: true });
}
