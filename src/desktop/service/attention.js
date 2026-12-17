// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';

const MAX_VIEWERS = 64;
const VIEWER_TTL_MS = 5 * 60_000;
const ERROR_OUTCOMES = new Set(['failed', 'blocked', 'limit_reached']);

export function attentionKindForOutcome(outcome) {
  if (outcome === 'cancelled') return null;
  if (ERROR_OUTCOMES.has(outcome)) return 'error';
  return 'ready';
}

export class DesktopAttention {
  #viewers = new Map();

  constructor(options) {
    this.sessions = options.sessions;
    this.eventBus = options.eventBus;
    this.describe = options.describe;
    this.now = options.now ?? Date.now;
    this.viewerTtlMs = options.viewerTtlMs ?? VIEWER_TTL_MS;
    this.maxViewers = options.maxViewers ?? MAX_VIEWERS;
  }

  reportPresence(input) {
    const report = validatedPresence(input);
    const now = this.now();
    this.#prune(now);
    if (!this.#viewers.has(report.clientId) && this.#viewers.size >= this.maxViewers) {
      const oldest = this.#viewers.keys().next().value;
      this.#viewers.delete(oldest);
    }
    this.#viewers.delete(report.clientId);
    this.#viewers.set(report.clientId, Object.freeze({ ...report, at: now }));
    if (!report.focused || !report.visible || report.sessionId === null) {
      return { presence: presenceView(report), session: null };
    }
    if (!this.sessions.has(report.sessionId)) {
      return { presence: presenceView(report), session: null };
    }
    const result = this.#setAttention(report.sessionId, { unread: false, attention: null });
    return result.then((outcome) => ({ presence: presenceView(report), session: outcome.session }));
  }

  clearPresence(clientId) {
    if (typeof clientId !== 'string' || !clientId) return { cleared: false };
    this.#prune(this.now());
    return { cleared: this.#viewers.delete(clientId) };
  }

  isActivelyViewed(sessionId) {
    const now = this.now();
    this.#prune(now);
    for (const viewer of this.#viewers.values()) {
      if (viewer.focused && viewer.visible && viewer.sessionId === sessionId) return true;
    }
    return false;
  }

  async markRead(sessionId) {
    const current = this.sessions.get(sessionId);
    if (!current.unread && current.attention === null) return this.describe(current);
    const result = await this.#setAttention(sessionId, { unread: false, attention: null });
    return result.session;
  }

  turnStarted(sessionId) {
    return this.#transition(() => this.#clear(sessionId));
  }

  turnSettled(sessionId, outcome) {
    const kind = attentionKindForOutcome(outcome);
    if (kind === null) return Promise.resolve(null);
    return this.#transition(() => this.#mark(sessionId, kind));
  }

  turnFailed(sessionId) {
    return this.#transition(() => this.#mark(sessionId, 'error'));
  }

  onWaitingChanged(sessionId, waiting) {
    return this.#transition(() => (waiting ? this.#mark(sessionId, 'waiting') : this.#clearWaiting(sessionId)));
  }

  #transition(operation) {
    return Promise.resolve().then(operation).catch(() => undefined);
  }

  async #mark(sessionId, kind) {
    if (!this.sessions.has(sessionId)) return null;
    if (this.isActivelyViewed(sessionId)) return this.#clear(sessionId);
    const current = this.sessions.get(sessionId);
    if (current.unread === true && current.attention?.kind === kind) {
      return { session: this.describe(current), changed: false };
    }
    return this.#setAttention(sessionId, { unread: true, attention: { kind, at: this.now() } });
  }

  async #clear(sessionId) {
    if (!this.sessions.has(sessionId)) return null;
    const current = this.sessions.get(sessionId);
    if (!current.unread && current.attention === null) {
      return { session: this.describe(current), changed: false };
    }
    return this.#setAttention(sessionId, { unread: false, attention: null });
  }

  async #clearWaiting(sessionId) {
    if (!this.sessions.has(sessionId)) return null;
    const current = this.sessions.get(sessionId);
    if (current.attention?.kind !== 'waiting') {
      return { session: this.describe(current), changed: false };
    }
    return this.#setAttention(sessionId, { unread: false, attention: null });
  }

  async #setAttention(sessionId, changes) {
    const updated = await this.sessions.patch(sessionId, changes);
    const described = this.describe(updated);
    this.eventBus.publish('session.updated', { sessionId, session: described });
    if (changes.unread === true && changes.attention) {
      this.eventBus.publish('attention.changed', {
        sessionId,
        session: described,
        kind: changes.attention.kind,
        unread: true,
        at: changes.attention.at,
      });
    }
    return { session: described, changed: true };
  }

  #prune(now) {
    for (const [clientId, viewer] of this.#viewers) {
      if (now - viewer.at > this.viewerTtlMs) this.#viewers.delete(clientId);
    }
  }
}

function validatedPresence(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ContractError('desktop_attention_invalid', 'presence report must be an object');
  }
  const allowed = new Set(['clientId', 'sessionId', 'focused', 'visible']);
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    throw new ContractError('desktop_attention_invalid', 'presence report contains an unknown field');
  }
  if (typeof input.clientId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/u.test(input.clientId)) {
    throw new ContractError('desktop_attention_invalid', 'clientId must be bounded printable text');
  }
  const sessionId = input.sessionId ?? null;
  if (sessionId !== null && !isSessionId(sessionId)) {
    throw new ContractError('desktop_attention_invalid', 'sessionId must be a session identifier or null');
  }
  if (input.focused !== undefined && typeof input.focused !== 'boolean') {
    throw new ContractError('desktop_attention_invalid', 'focused must be boolean');
  }
  if (input.visible !== undefined && typeof input.visible !== 'boolean') {
    throw new ContractError('desktop_attention_invalid', 'visible must be boolean');
  }
  return {
    clientId: input.clientId,
    sessionId,
    focused: input.focused === true,
    visible: input.visible === true,
  };
}

function isSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function presenceView(report) {
  return {
    clientId: report.clientId,
    sessionId: report.sessionId,
    focused: report.focused,
    visible: report.visible,
  };
}
