// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import {
  buildContinuationPrompt,
  decideGoalLoop,
  normalizeGoalLoopError,
} from './goal-loop-policy.js';
import { updateGoalLoop } from './session-goals.js';

const MAX_RECOVERY_SESSIONS = 50;
const MAX_ERROR_LENGTH = 500;

export class DesktopGoalLoop {
  #pending = new Map();
  #closed = false;

  constructor(options) {
    this.host = options.host;
    this.sessions = options.sessions;
    this.eventBus = options.eventBus;
    this.messageQueue = options.messageQueue ?? null;
    this.now = options.now ?? (() => Date.now());
    this.recoveryError = null;
    this.recovery = Promise.resolve();
  }

  start() {
    if (this.#closed) return this.recovery;
    this.recovery = this.#recover().catch((error) => {
      this.recoveryError = normalizeGoalLoopError(error);
    });
    return this.recovery;
  }

  stop() {
    this.#closed = true;
  }

  notifyTurnSettled(sessionId, info = {}) {
    if (this.#closed) return Promise.resolve(null);
    return this.#enqueue(sessionId, () => this.#evaluate(sessionId, info));
  }

  async #recover() {
    const candidates = this.sessions.list()
      .filter((session) => session.goalLoop?.enabled === true && session.draft !== true && session.archivedAt === null)
      .sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0))
      .slice(0, MAX_RECOVERY_SESSIONS);
    for (const candidate of candidates) {
      if (this.#closed) return;
      try {
        const ctx = await this.host.ensureContext(candidate.id);
        const outcome = ctx.engine.latestTurnOutcome;
        const session = this.sessions.get(candidate.id);
        const loop = session.goalLoop;
        if (!outcome?.turn_id || !loop?.enabled || loop.lastTurnId === outcome.turn_id) continue;
        if (!['armed', 'continuing'].includes(loop.state)) continue;
        await this.notifyTurnSettled(candidate.id, { outcome: outcome.outcome ?? null, turnId: outcome.turn_id });
      } catch (error) {
        this.recoveryError = normalizeGoalLoopError(error);
      }
    }
  }

  #enqueue(sessionId, task) {
    const prior = this.#pending.get(sessionId) ?? Promise.resolve();
    const next = prior.then(task, task).finally(() => {
      if (this.#pending.get(sessionId) === next) this.#pending.delete(sessionId);
    });
    this.#pending.set(sessionId, next);
    return next;
  }

  async #evaluate(sessionId, info) {
    if (this.#closed) return null;
    const session = this.#readSession(sessionId);
    if (!session?.goalLoop?.enabled) return session?.goalLoop ?? null;
    const ctx = await this.host.ensureContext(sessionId);
    if (this.#closed) return null;
    const latestOutcome = ctx.engine.latestTurnOutcome ?? null;
    const outcome = info.outcome ?? latestOutcome?.outcome ?? null;
    const turnId = info.turnId ?? latestOutcome?.turn_id ?? null;
    let shouldContinue = false;
    let goal = null;
    let turnsUsedBefore = 0;
    let prompt = null;
    const saved = await updateGoalLoop(this.host, sessionId, (prior, currentSession) => {
      if (!prior.enabled) return prior;
      const work = ctx.engine.work.snapshot();
      goal = work.goal;
      const decision = decideGoalLoop({
        loop: prior,
        goal,
        outcome,
        waitingCount: ctx.waiting.length,
        queued: this.messageQueue?.hasItems(sessionId) === true,
        busy: this.host.detail(sessionId).status !== 'idle',
        archived: currentSession.archivedAt !== null,
      });
      const next = transitionFromDecision(prior, decision, turnId, this.now());
      if (decision.shouldContinue && goal) {
        shouldContinue = true;
        turnsUsedBefore = prior.turnsUsed;
        prompt = buildContinuationPrompt(goal.objective, decision.turnsUsed, prior.maxTurns);
      }
      return next;
    });
    if (!shouldContinue || this.#closed) return saved.session.goalLoop;
    const beforeSubmit = this.#readSession(sessionId)?.goalLoop;
    if (!beforeSubmit?.enabled) return beforeSubmit ?? null;
    const failure = await this.#submitContinuation(sessionId, prompt);
    if (!failure) return saved.session.goalLoop;
    const message = normalizeGoalLoopError(failure);
    await updateGoalLoop(this.host, sessionId, (current) => {
      if (current.goalId !== goal.id || current.state !== 'continuing') return current;
      if (current.turnsUsed !== turnsUsedBefore + 1) return current;
      return {
        ...current,
        state: 'stopped',
        reason: 'dispatch_failed',
        turnsUsed: turnsUsedBefore,
        lastError: message.slice(0, MAX_ERROR_LENGTH),
        updatedAt: this.now(),
      };
    });
    this.eventBus?.publish('session.error', {
      sessionId,
      error: { code: 'desktop_goal_loop_dispatch_failed', message },
    });
    return null;
  }

  async #submitContinuation(sessionId, prompt) {
    try {
      const result = await this.host.submitPrompt(sessionId, { content: prompt });
      if (result?.accepted === false && result?.duplicate !== true) {
        return new ContractError('desktop_goal_loop_rejected', 'goal continuation prompt was not accepted');
      }
      return null;
    } catch (error) {
      return error;
    }
  }

  #readSession(sessionId) {
    try {
      return this.sessions.get(sessionId);
    } catch {
      return null;
    }
  }
}

function transitionFromDecision(prior, decision, turnId, now) {
  const nextTurnId = typeof turnId === 'string' && turnId.length > 0
    ? turnId.slice(0, 128) : prior.lastTurnId;
  return {
    ...prior,
    state: decision.state,
    reason: decision.reason,
    turnsUsed: decision.turnsUsed,
    goalId: decision.goalId,
    lastTurnId: nextTurnId,
    lastError: null,
    updatedAt: now,
  };
}
