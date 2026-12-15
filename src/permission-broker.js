// SPDX-License-Identifier: Apache-2.0
import { ContractError, newId } from './ids.js';
import { requestDigest } from './persistence/reviewer-ledger.js';
import { PreauthorizationRegistry } from './preauthorization.js';
import { safeToolArguments } from './tools/presentation.js';

const ONE_SHOT_CHOICES = Object.freeze(['allow_once', 'deny', 'cancel']);
const PERMISSION_CHOICES = Object.freeze(['allow_once', 'allow_session', 'allow_workspace', 'deny', 'cancel']);
const DEFAULT_TIMEOUT_MS = 120_000;
const DECISION_TTL_MS = 14_400_000;

export class InteractivePermissionBroker {
  #pending = new Map();

  constructor(options = {}) {
    this.output = options.output ?? (async () => undefined);
    this.timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
    if (this.timeoutMs !== null && (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1)) {
      throw new ContractError('permission_timeout_invalid', 'permission timeout must be a positive integer or null');
    }
    this.maxPending = options.maxPending ?? 16;
    this.decisionTtlMs = this.timeoutMs ?? DECISION_TTL_MS;
    this.preauthorizations = new PreauthorizationRegistry({
      ...options.preauthorization, decisionTtlMs: this.decisionTtlMs,
    });
  }

  async request(request, escalation, context, signal) {
    const oneShot = context.definition?.operatorConfirmation === 'one_shot';
    const grant = oneShot ? null : this.preauthorizations.match(request, context);
    if (grant) return this.preauthorizations.decision(grant, request);
    if (this.#pending.size >= this.maxPending) {
      throw new ContractError('permission_queue_full', 'interactive permission queue is full');
    }
    const token = newId('permission');
    const expiresAt = this.timeoutMs === null ? Number.MAX_SAFE_INTEGER : Date.now() + this.timeoutMs;
    const deferred = createDeferred();
    const pending = { token, request, escalation, context, expiresAt, deferred, oneShot, settled: false };
    this.#pending.set(token, pending);
    const abort = () => this.#resolveDenied(pending, 'operator_cancelled');
    signal.addEventListener('abort', abort, { once: true });
    const timer = this.timeoutMs === null ? null
      : setTimeout(() => this.#resolveDenied(pending, 'operator_timeout'), this.timeoutMs);
    try {
      if (signal.aborted) this.#resolveDenied(pending, 'operator_cancelled');
      else await this.output(promptRecord(pending));
      return await deferred.promise;
    } finally {
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      this.#pending.delete(token);
    }
  }

  decide(command, principal) {
    const pending = this.#pending.get(command.permission_token);
    if (!pending || pending.settled || (this.timeoutMs !== null && pending.expiresAt <= Date.now())) {
      throw new ContractError('permission_stale', 'permission request is stale or unavailable');
    }
    if (command.tool_request_id !== pending.request.id) {
      throw new ContractError('permission_mismatch', 'permission decision does not match the pending tool request');
    }
    if (!PERMISSION_CHOICES.includes(command.choice)
      || (pending.oneShot && !ONE_SHOT_CHOICES.includes(command.choice))) {
      throw new ContractError('permission_choice_invalid', 'this operation only supports one-time approval, denial, or cancellation');
    }
    const grant = ['allow_session', 'allow_workspace'].includes(command.choice)
      ? this.preauthorizations.grant(command.choice, pending.request, pending.context, principal) : null;
    const decision = grant ? this.preauthorizations.decision(grant, pending.request)
      : operatorDecision(command.choice, pending.request, principal, null, this.decisionTtlMs);
    if (!this.#settle(pending, decision)) throw new ContractError('permission_stale', 'permission request is stale or unavailable');
    return { accepted: true, permission_token: pending.token, outcome: decision.outcome };
  }

  snapshot() {
    const now = Date.now();
    return Object.freeze([...this.#pending.values()].filter((item) => !item.settled && (this.timeoutMs === null || item.expiresAt > now)).map((item) => Object.freeze({
      token: item.token, requestId: item.request.id, tool: item.request.toolName,
      expiresAt: this.timeoutMs === null ? null : item.expiresAt, summary: safeToolArguments(item.request.args),
    })));
  }

  grants() {
    return this.preauthorizations.snapshot();
  }

  revoke(id, principal) {
    return this.preauthorizations.revoke(id, principal);
  }

  #resolveDenied(pending, reason) {
    this.#settle(pending, operatorDecision('cancel', pending.request, 'engine', reason, this.decisionTtlMs));
  }

  #settle(pending, decision) {
    if (pending.settled) return false;
    pending.settled = true;
    pending.deferred.resolve(decision);
    return true;
  }
}

function promptRecord(pending) {
  const definition = pending.context.definition;
  return {
    version: '1.0', type: 'permission_prompt', permission_token: pending.token,
    tool_request_id: pending.request.id, tool: pending.request.toolName,
    action: definition.purpose, scope: definition.scope, effect: definition.sideEffect,
    reversibility: verifiedRecovery(pending.request) ? 'verified_checkpoint' : 'not_verified',
    blast_radius: definition.scope, risk: 'review_required',
    reason_code: pending.escalation.reasonCode, guidance: pending.escalation.guidance,
    arguments: safeToolArguments(pending.request.args), expires_at: pending.expiresAt === Number.MAX_SAFE_INTEGER ? null : pending.expiresAt,
    choices: pending.oneShot ? ONE_SHOT_CHOICES : PERMISSION_CHOICES,
  };
}

function verifiedRecovery(request) {
  const checkpoint = request.resolved?.recoveryCheckpoint;
  return checkpoint?.verified === true && typeof checkpoint.id === 'string' && checkpoint.id.length > 0;
}

function operatorDecision(choice, request, principal, forcedReason = null, ttlMs = DEFAULT_TIMEOUT_MS) {
  const approved = choice === 'allow_once';
  const reasonCode = forcedReason ?? (approved ? 'operator_allow_once' : choice === 'deny' ? 'operator_denied' : 'operator_cancelled');
  return Object.freeze({
    id: newId('decision'), outcome: approved ? 'approve' : 'deny_with_guidance',
    reasonCode, guidance: approved ? null : 'The authenticated operator did not authorize this operation.',
    requestId: request.id, requestDigest: requestDigest(request),
    authorityId: request.authorityId, authorityVersion: request.authorityVersion,
    authorityRestrictionVersion: request.authorityRestrictionVersion ?? 0, policyVersion: request.policyVersion,
    provenance: 'authenticated_interactive_operator', principal,
    committedAt: Date.now(), expiresAt: Date.now() + ttlMs,
  });
}

function createDeferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
