// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';

export const GOAL_LOOP_DEFAULT_MAX_TURNS = 10;
export const GOAL_LOOP_MAX_TURNS = 50;
const GOAL_LOOP_STATES = new Set(['off', 'armed', 'continuing', 'waiting', 'limit_reached', 'stopped', 'complete']);
const LOOP_REASON = /^[a-z][a-z0-9_]{0,63}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const CONTROL_CHARACTERS_GLOBAL = /[\u0000-\u001f\u007f]/gu;
const MAX_ERROR_LENGTH = 500;
const MAX_REFERENCE_LENGTH = 128;
const MAX_GOAL_TEXT = 2_048;
const BODY_FIELDS = new Set(['enabled', 'maxTurns']);

export function defaultGoalLoop(now = 0) {
  return {
    enabled: false,
    maxTurns: GOAL_LOOP_DEFAULT_MAX_TURNS,
    turnsUsed: 0,
    state: 'off',
    reason: null,
    goalId: null,
    lastTurnId: null,
    lastError: null,
    updatedAt: now,
  };
}

export function validateStoredGoalLoop(value) {
  if (value === undefined) return defaultGoalLoop();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw sessionsInvalid();
  if (typeof value.enabled !== 'boolean') throw sessionsInvalid();
  if (!Number.isSafeInteger(value.maxTurns) || value.maxTurns < 1 || value.maxTurns > GOAL_LOOP_MAX_TURNS) {
    throw sessionsInvalid();
  }
  if (!Number.isSafeInteger(value.turnsUsed) || value.turnsUsed < 0 || value.turnsUsed > GOAL_LOOP_MAX_TURNS) {
    throw sessionsInvalid();
  }
  if (!GOAL_LOOP_STATES.has(value.state)) throw sessionsInvalid();
  if (!value.enabled && value.state !== 'off') throw sessionsInvalid();
  if (value.enabled && value.state === 'off') throw sessionsInvalid();
  if (value.reason !== null && (typeof value.reason !== 'string' || !LOOP_REASON.test(value.reason))) {
    throw sessionsInvalid();
  }
  if (!validReference(value.goalId) || !validReference(value.lastTurnId)) throw sessionsInvalid();
  if (value.lastError !== null && !validError(value.lastError)) throw sessionsInvalid();
  if (!Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0) throw sessionsInvalid();
  return Object.freeze({
    enabled: value.enabled,
    maxTurns: value.maxTurns,
    turnsUsed: value.turnsUsed,
    state: value.state,
    reason: value.reason,
    goalId: value.goalId,
    lastTurnId: value.lastTurnId,
    lastError: value.lastError,
    updatedAt: value.updatedAt,
  });
}

export function applyGoalLoopPatch(priorInput, body, now = Date.now()) {
  const prior = validateStoredGoalLoop(priorInput);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidBody('goal loop body must be an object');
  const keys = Object.keys(body);
  if (keys.length === 0) throw invalidBody('goal loop body requires enabled or maxTurns');
  if (keys.some((key) => !BODY_FIELDS.has(key))) throw invalidBody('goal loop body contains an unknown field');
  if (Object.hasOwn(body, 'enabled') && typeof body.enabled !== 'boolean') {
    throw invalidBody('goal loop enabled must be boolean');
  }
  if (Object.hasOwn(body, 'maxTurns')
    && (!Number.isSafeInteger(body.maxTurns) || body.maxTurns < 1 || body.maxTurns > GOAL_LOOP_MAX_TURNS)) {
    throw invalidBody(`goal loop maxTurns must be an integer from 1 to ${GOAL_LOOP_MAX_TURNS}`);
  }
  const next = { ...prior, updatedAt: now };
  if (Object.hasOwn(body, 'maxTurns')) {
    next.maxTurns = body.maxTurns;
    if (next.enabled && next.state === 'limit_reached' && next.turnsUsed < next.maxTurns) {
      next.state = 'armed';
      next.reason = 'armed';
    }
  }
  if (Object.hasOwn(body, 'enabled')) {
    if (body.enabled && !prior.enabled) {
      next.enabled = true;
      next.turnsUsed = 0;
      next.state = 'armed';
      next.reason = 'armed';
      next.goalId = null;
      next.lastTurnId = null;
      next.lastError = null;
    } else if (!body.enabled) {
      next.enabled = false;
      next.state = 'off';
      next.reason = prior.enabled ? 'operator_stopped' : prior.reason ?? 'operator_stopped';
      next.lastError = null;
    }
  }
  return validateStoredGoalLoop(next);
}

export function decideGoalLoop(input = {}) {
  const loop = input.loop ?? {};
  const goal = input.goal ?? null;
  const turnsUsedPrior = Number.isSafeInteger(loop.turnsUsed) ? loop.turnsUsed : 0;
  const maxTurns = Number.isSafeInteger(loop.maxTurns) ? loop.maxTurns : GOAL_LOOP_DEFAULT_MAX_TURNS;
  const goalId = goal?.id ?? loop.goalId ?? null;
  if (loop.enabled !== true) return decision('off', 'disabled', false, turnsUsedPrior, goalId);
  if (!goal) return decision('complete', 'goal_cleared', false, 0, null);
  if (goal.status !== 'active') {
    const reason = goal.status === 'completed' ? 'goal_completed' : goal.status === 'blocked' ? 'goal_blocked' : 'goal_cleared';
    return decision('complete', reason, false, 0, goal.id ?? null);
  }
  const turnsUsed = loop.goalId === goal.id ? turnsUsedPrior : 0;
  if (input.archived === true) return decision('stopped', 'session_archived', false, turnsUsed, goal.id);
  const outcome = input.outcome ?? null;
  if (outcome === 'cancelled') return decision('stopped', 'turn_cancelled', false, turnsUsed, goal.id);
  if (outcome === 'failed') return decision('stopped', 'turn_failed', false, turnsUsed, goal.id);
  if (outcome === 'blocked') return decision('stopped', 'turn_blocked', false, turnsUsed, goal.id);
  if (input.waitingCount > 0) return decision('waiting', 'operator_waiting', false, turnsUsed, goal.id);
  if (outcome === 'needs_input') return decision('waiting', 'turn_needs_input', false, turnsUsed, goal.id);
  if (input.queued === true) return decision('waiting', 'queued_message', false, turnsUsed, goal.id);
  if (input.busy === true) return decision('waiting', 'session_busy', false, turnsUsed, goal.id);
  if (turnsUsed >= maxTurns) return decision('limit_reached', 'max_turns', false, turnsUsed, goal.id);
  if (outcome !== 'completed' && outcome !== 'incomplete') {
    return decision('waiting', 'no_turn_outcome', false, turnsUsed, goal.id);
  }
  return decision('continuing', 'continuation_ready', true, turnsUsed + 1, goal.id);
}

export function buildContinuationPrompt(objective, turnNumber, maxTurns) {
  const text = typeof objective === 'string' ? objective.trim().slice(0, MAX_GOAL_TEXT) : '';
  return [
    'Continue toward the active durable goal.',
    '',
    `Goal: ${text}`,
    '',
    `Continuation ${turnNumber} of ${maxTurns}. Review the current state and make concrete progress.`,
    'Update durable tasks with work_task_update or work_plan as work changes.',
    'Mark the goal completed with evidence only when all work is done.',
    'If you are blocked or need the operator, record that and stop.',
  ].join('\n');
}

export function normalizeGoalLoopError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : null;
  const message = typeof error?.message === 'string' && error.message
    ? error.message : String(error ?? 'goal continuation failed');
  const text = (code ? `${code}: ${message}` : message).replace(CONTROL_CHARACTERS_GLOBAL, ' ')
    .replace(/\s+/gu, ' ').trim();
  return text.slice(0, MAX_ERROR_LENGTH) || 'goal continuation failed';
}

function decision(state, reason, shouldContinue, turnsUsed, goalId) {
  return { state, reason, shouldContinue, turnsUsed, goalId };
}

function validReference(value) {
  return value === null || (typeof value === 'string' && value.length > 0
    && value.length <= MAX_REFERENCE_LENGTH && !CONTROL_CHARACTERS.test(value));
}

function validError(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ERROR_LENGTH
    && !CONTROL_CHARACTERS.test(value);
}

function invalidBody(message) {
  return new ContractError('desktop_goal_loop_invalid', message);
}

function sessionsInvalid() {
  return new ContractError('desktop_sessions_invalid', 'session index goal loop is invalid');
}
