// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { applyGoalLoopPatch } from './goal-loop-policy.js';

export async function readWork(host, sessionId) {
  const ctx = await host.ensureContext(sessionId);
  return ctx.engine.work.snapshot();
}

export async function writeGoal(host, sessionId, objective) {
  const ctx = await host.ensureContext(sessionId);
  if (objective === null || objective === undefined || objective === '') {
    await ctx.engine.clearWork();
  } else {
    await ctx.engine.setGoal(objective);
  }
  return ctx.engine.work.snapshot();
}

export async function addWorkTask(host, sessionId, title) {
  const ctx = await host.ensureContext(sessionId);
  await ctx.engine.addTask(title);
  return ctx.engine.work.snapshot();
}

export async function updateWorkTask(host, sessionId, taskId, status, detail) {
  const ctx = await host.ensureContext(sessionId);
  await ctx.engine.updateTask(taskId, status, detail);
  return ctx.engine.work.snapshot();
}

export async function runGoalAction(host, sessionId, action, body = {}) {
  const ctx = await host.ensureContext(sessionId);
  if (action === 'complete') await ctx.engine.completeGoal(body.evidence ?? '');
  else if (action === 'block') await ctx.engine.blockGoal(body.reason ?? '');
  else if (action === 'reopen') await ctx.engine.reopenGoal();
  else if (action === 'clear') await ctx.engine.clearWork();
  else throw new ContractError('desktop_goal_action_invalid', 'goal action is not supported');
  return ctx.engine.work.snapshot();
}

export async function setGoalLoop(host, sessionId, body) {
  const result = await updateGoalLoop(host, sessionId, (prior) => applyGoalLoopPatch(prior, body));
  return result.session;
}

export async function updateGoalLoop(host, sessionId, transform) {
  const result = await host.sessions.updateGoalLoop(sessionId, transform);
  if (result.changed) {
    const described = host.describe(result.session);
    host.eventBus.publish('session.updated', { sessionId, session: described });
    host.eventBus.publish('goal.loop.changed', { sessionId, goalLoop: result.session.goalLoop });
  }
  return result;
}

export async function notifyGoalLoop(host, ctx, fallbackOutcome) {
  if (!host.goalLoopRunner) return;
  const outcome = ctx.engine.latestTurnOutcome ?? null;
  try {
    await host.goalLoopRunner.notifyTurnSettled(ctx.sessionId, {
      outcome: outcome?.outcome ?? fallbackOutcome ?? null,
      turnId: outcome?.turn_id ?? null,
    });
  } catch {
    // Why: goal continuation is an optional projection; a failure must not fail the completed turn.
  }
}
