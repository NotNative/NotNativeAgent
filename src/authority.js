// SPDX-License-Identifier: Apache-2.0
import { ContractError, newId } from './ids.js';
import { credentialReference } from './credential-bindings.js';
import { deepFreeze } from './values.js';

const AUTHORITY_STATEMENT_KINDS = new Set(['statement', 'instruction', 'clarification', 'restriction']);
const MAX_IDENTITY_CHARS = 256;
const IDENTITY_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

function boundedIdentity(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_IDENTITY_CHARS
    && value.trim().length > 0 && !IDENTITY_CONTROL_CHARACTERS.test(value);
}

export class AuthorityRecord {
  #id = newId('auth');
  #version = 0;
  #restrictionVersion = 0;
  #intent = [];
  #complete = true;
  #missionTurns = new Map();
  #missionToolCalls = new Map();
  #missionStartedAt = new Map();

  addAuthenticatedIntent(content, origin, options = {}) {
    const kind = options.kind ?? 'statement';
    if (!AUTHORITY_STATEMENT_KINDS.has(kind)) {
      throw new ContractError('authority_statement_kind_invalid', 'authenticated authority statement kind is invalid');
    }
    const turnId = options.turnId === undefined ? undefined : this.#assertTurnId(options.turnId);
    // Why: the journal write path must satisfy the same contract recovery enforces
    // (typeof string), or an accepted record would wedge restart with authority_journal_invalid.
    if (typeof content !== 'string') {
      throw new ContractError('authority_intent_invalid', 'authenticated authority statement must be text');
    }
    const owned = ownedOrigin(origin, true);
    this.#version += 1;
    if (kind === 'restriction') this.#restrictionVersion += 1;
    const item = Object.freeze({
      content, origin: owned, sequence: this.#version, kind,
      ...(turnId === undefined ? {} : { turnId }),
    });
    this.#intent.push(item);
    return Object.freeze({ ...item, lineageId: this.#id, restrictionVersion: this.#restrictionVersion });
  }

  #assertTurnId(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
      throw new ContractError('authority_turn_id_invalid', 'authenticated authority turn identity is invalid');
    }
    return value;
  }

  rollbackAuthenticatedIntent(sequence) {
    const item = this.#intent.at(-1);
    if (!item || item.sequence !== sequence) throw new ContractError('authority_rollback_invalid', 'authority rollback is not the latest intent');
    this.#intent.pop();
    this.#version -= 1;
    if (item.kind === 'restriction') this.#restrictionVersion -= 1;
  }

  restore(records, missionUsage = [], options = {}) {
    if (!Array.isArray(records) || records.length > 1_000_000) throw new ContractError('authority_journal_invalid', 'authority recovery exceeds bounds');
    if (!Array.isArray(missionUsage) || missionUsage.length > 1_000_000) {
      throw new ContractError('authority_journal_invalid', 'mission budget recovery exceeds bounds');
    }
    if (options.requireMissionUsage && options.missionUsageComplete === false) {
      throw new ContractError('mission_budget_history_incomplete', 'mission budget history is outside the bounded recovery window');
    }
    let lineage = null;
    let restrictionVersion = 0;
    const intent = [];
    for (const record of records) {
      if (!record || typeof record.content !== 'string' || !validRestoredOrigin(record.origin)
        || typeof record.lineageId !== 'string' || (lineage && record.lineageId !== lineage)) {
        throw new ContractError('authority_journal_invalid', 'authority recovery record is invalid');
      }
      lineage ??= record.lineageId;
      const kind = record.kind ?? 'statement';
      if (!AUTHORITY_STATEMENT_KINDS.has(kind)) {
        throw new ContractError('authority_statement_kind_invalid', 'authenticated authority statement kind is invalid');
      }
      const turnId = record.turnId === undefined ? undefined : this.#assertTurnId(record.turnId);
      if (kind === 'restriction') restrictionVersion += 1;
      intent.push(Object.freeze({ content: record.content, origin: ownedOrigin(record.origin),
        sequence: intent.length + 1, kind, ...(turnId === undefined ? {} : { turnId }) }));
    }
    const { missionTurns, missionToolCalls, missionStartedAt } = restoredMissionUsage(missionUsage);
    if (lineage) this.#id = lineage;
    this.#complete = options.conversationComplete ?? true;
    this.#version = intent.length;
    this.#restrictionVersion = restrictionVersion;
    this.#intent = intent;
    this.#missionTurns = missionTurns;
    this.#missionToolCalls = missionToolCalls;
    this.#missionStartedAt = missionStartedAt;
  }

  clearConversation() {
    // Invariant: mission budgets deliberately survive a conversation reset — a mission
    // envelope outlives conversations, and its accumulated usage is the only defense
    // against re-arming to escape an exhausted budget. Retention is bounded by recovery's
    // record window rather than pruned here.
    this.#id = newId('auth');
    this.#version = 0;
    this.#restrictionVersion = 0;
    this.#intent = [];
    this.#complete = true;
  }

  snapshot(config) {
    const mission = config.mission ? this.#missionSnapshot(config.mission) : null;
    if (mission) this.#assertMissionWindow(mission, mission.usage);
    return Object.freeze({
      id: this.#id,
      version: this.#version,
      restrictionVersion: this.#restrictionVersion,
      complete: this.#complete,
      scope: mission ? 'mission' : 'conversation',
      intent: Object.freeze(this.#intent.map((item) => ({ ...item }))),
      mission: mission ? Object.freeze(mission) : null,
      principal: config.provenance,
      reviewRequired: true,
    });
  }

  // Why: the mission envelope is handed to the engine as active.authority.mission and read
  // by every budget check afterwards; a shallow freeze would leave bounds, schedule,
  // termination and credentialRefs mutable to any consumer holding the snapshot.
  #missionSnapshot(envelope) {
    const clone = structuredClone(envelope);
    clone.usage = this.missionUsage(envelope.id);
    return deepFreeze(clone);
  }

  #assertMissionWindow(mission, usage) {
    const now = Date.now();
    const notBefore = Date.parse(mission.schedule?.notBefore ?? '');
    const expiresAt = Date.parse(mission.expiresAt ?? '');
    if (!Number.isFinite(notBefore) || !Number.isFinite(expiresAt)) {
      throw new ContractError('mission_time_invalid', 'mission authority requires valid activation and expiration timestamps');
    }
    if (notBefore > now) throw new ContractError('mission_not_started', 'mission authority is not active yet');
    if (expiresAt <= now) {
      throw new ContractError('mission_expired', 'mission authority has expired and must be renewed by the authenticated host');
    }
    if (usage.startedAt !== null && now - usage.startedAt >= mission.bounds.maxDurationMs) {
      throw new ContractError('mission_duration_limit', 'mission duration budget is exhausted');
    }
  }

  authorizeTurn(config) {
    const mission = config.mission;
    if (mission) {
      this.#assertMissionWindow(mission, this.missionUsage(mission.id));
      const primaryProviderId = config.routes?.primary?.providerId;
      const profile = primaryProviderId ? config.connectionRecords?.[primaryProviderId] : null;
      const credential = credentialReference(profile?.credential);
      if (credential && !mission.credentialRefs.includes(credential)) {
        throw new ContractError('mission_credential_denied', 'primary provider credential is outside the mission envelope');
      }
      const turns = (this.#missionTurns.get(mission.id) ?? 0) + 1;
      if (turns > mission.bounds.maxTurns) throw new ContractError('mission_turn_limit', 'mission turn budget is exhausted');
      this.#missionTurns.set(mission.id, turns);
      if (!this.#missionStartedAt.has(mission.id)) this.#missionStartedAt.set(mission.id, Date.now());
      try {
        return this.snapshot(config);
      }
      catch (error) {
        this.rollbackMissionTurn(mission.id);
        throw error;
      }
    }
    return this.snapshot(config);
  }

  missionTurns(id) {
    return this.#missionTurns.get(id) ?? 0;
  }

  missionUsage(id) {
    return Object.freeze({
      turns: this.#missionTurns.get(id) ?? 0, toolCalls: this.#missionToolCalls.get(id) ?? 0,
      startedAt: this.#missionStartedAt.get(id) ?? null,
    });
  }

  reserveMissionToolCalls(mission, count) {
    if (!Number.isSafeInteger(count) || count < 0) throw new ContractError('mission_tool_limit', 'mission tool-call reservation is invalid');
    const next = (this.#missionToolCalls.get(mission.id) ?? 0) + count;
    if (next > mission.bounds.maxToolCalls) throw new ContractError('mission_tool_limit', 'mission tool-call budget is exhausted');
    this.#missionToolCalls.set(mission.id, next);
  }

  rollbackMissionToolCalls(id, count) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new ContractError('mission_rollback_invalid', 'mission tool rollback count is invalid');
    }
    const prior = this.#missionToolCalls.get(id) ?? 0;
    if (count > prior) throw new ContractError('mission_rollback_invalid', 'mission tool rollback exceeds use');
    this.#missionToolCalls.set(id, prior - count);
  }

  rollbackMissionTurn(id) {
    const turns = this.#missionTurns.get(id) ?? 0;
    if (turns <= 0) throw new ContractError('mission_rollback_invalid', 'mission turn rollback has no matching use');
    if (turns === 1) {
      this.#missionTurns.delete(id);
      // Why: the duration anchor survives while tool calls remain, so a failed turn's
      // rollback cannot re-baseline the mission clock and stretch its duration budget.
      if ((this.#missionToolCalls.get(id) ?? 0) === 0) this.#missionStartedAt.delete(id);
    } else this.#missionTurns.set(id, turns - 1);
  }
}

// Why: usage is aggregated per mission instance, and the revocation id separates
// instances: a mission revoked and re-armed under the same missionId must not inherit
// the previous instance's turns, tool calls, or duration anchor.
function restoredMissionUsage(missionUsage) {
  const missionTurns = new Map();
  const missionToolCalls = new Map();
  const missionStartedAt = new Map();
  const instanceRevocations = new Map();
  for (const record of missionUsage) {
    const toolCalls = record?.toolCalls ?? 0;
    const startedAt = record?.startedAt
      ?? Date.parse(record?.authorizedAt ?? record?.reservedAt ?? '');
    const revocation = record?.revocationId ?? null;
    if (!record || !boundedIdentity(record.missionId) || !Number.isSafeInteger(record.turns) || record.turns < 1
      || !Number.isSafeInteger(toolCalls) || toolCalls < 0 || !Number.isFinite(startedAt)
      || !(revocation === null || typeof revocation === 'string')) {
      throw new ContractError('authority_journal_invalid', 'mission budget recovery record is invalid');
    }
    if (instanceRevocations.has(record.missionId) && instanceRevocations.get(record.missionId) !== revocation) {
      missionTurns.set(record.missionId, record.turns);
      missionToolCalls.set(record.missionId, toolCalls);
      missionStartedAt.set(record.missionId, startedAt);
    } else {
      missionTurns.set(record.missionId, Math.max(missionTurns.get(record.missionId) ?? 0, record.turns));
      missionToolCalls.set(record.missionId, Math.max(missionToolCalls.get(record.missionId) ?? 0, toolCalls));
      missionStartedAt.set(record.missionId, Math.min(missionStartedAt.get(record.missionId) ?? startedAt, startedAt));
    }
    instanceRevocations.set(record.missionId, revocation);
  }
  return { missionTurns, missionToolCalls, missionStartedAt };
}

function validRestoredOrigin(value) {
  if (typeof value === 'string') return boundedIdentity(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  // Security: NNO principals carry the complete envelope; integration session hosts can
  // supply a smaller authenticated principal. Recovery accepts only owned fields.
  const keys = ['subjectId', 'platformRole', 'permissions', 'workspaceIds', 'groupIds', 'traceId', 'issuedAt', 'requestId'];
  const bounded = (text) => typeof text === 'string' && text.trim().length > 0 && text.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(text);
  const list = (items) => Array.isArray(items) && items.length <= 512 && items.every(bounded);
  const ownKeys = Reflect.ownKeys(value);
  return ownKeys.length === Object.keys(value).length && ownKeys.every((key) => keys.includes(key))
    && Object.hasOwn(value, 'subjectId') && Object.hasOwn(value, 'workspaceIds')
    && bounded(value.subjectId) && list(value.workspaceIds)
    && (value.platformRole === undefined || bounded(value.platformRole))
    && (value.traceId === undefined || bounded(value.traceId))
    && (value.requestId === undefined || bounded(value.requestId))
    && (value.permissions === undefined || list(value.permissions))
    && (value.groupIds === undefined || list(value.groupIds))
    && (value.issuedAt === undefined || bounded(value.issuedAt) && Number.isFinite(Date.parse(value.issuedAt)));
}

function ownedOrigin(origin, allowDate = false) {
  if (typeof origin === 'string') {
    if (!validRestoredOrigin(origin)) {
      throw new ContractError('authority_origin_invalid', 'authenticated authority origin is invalid');
    }
    return origin;
  }
  if (origin && typeof origin === 'object' && Reflect.ownKeys(origin).length !== Object.keys(origin).length) {
    throw new ContractError('authority_origin_invalid', 'authenticated authority origin is invalid');
  }
  const issuedAt = allowDate && origin?.issuedAt instanceof Date && Number.isFinite(origin.issuedAt.getTime())
    ? origin.issuedAt.toISOString() : origin?.issuedAt;
  const candidate = origin && typeof origin === 'object' && !Array.isArray(origin)
    ? { ...origin, ...(Object.hasOwn(origin, 'issuedAt') ? { issuedAt } : {}) } : origin;
  if (!validRestoredOrigin(candidate)) {
    throw new ContractError('authority_origin_invalid', 'authenticated authority origin is invalid');
  }
  const owned = { subjectId: candidate.subjectId,
    workspaceIds: Object.freeze([...candidate.workspaceIds]) };
  for (const key of ['platformRole', 'traceId', 'requestId', 'issuedAt']) {
    if (candidate[key] !== undefined) owned[key] = candidate[key];
  }
  for (const key of ['permissions', 'groupIds']) {
    if (candidate[key] !== undefined) owned[key] = Object.freeze([...candidate[key]]);
  }
  return Object.freeze(owned);
}

export function assertMissionBudget(active, additionalToolCalls = 0) {
  const mission = active.authority?.mission;
  if (!mission) return;
  // Why: NaN operands make every budget comparison false, so a missing anchor would
  // silently disable the budget instead of failing closed.
  const startedAt = mission.usage?.startedAt ?? active.startedAt;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
    throw new ContractError('mission_duration_limit', 'mission duration budget has no usable time anchor');
  }
  if (Date.now() - startedAt >= mission.bounds.maxDurationMs) {
    throw new ContractError('mission_duration_limit', 'mission duration budget is exhausted');
  }
  const toolCalls = mission.usage?.toolCalls ?? active.toolCalls;
  if (!Number.isSafeInteger(toolCalls)) {
    throw new ContractError('mission_tool_limit', 'mission tool-call budget has no usable usage anchor');
  }
  if (toolCalls + additionalToolCalls > mission.bounds.maxToolCalls) {
    throw new ContractError('mission_tool_limit', 'mission tool-call budget is exhausted');
  }
}

export function missionConditionFailure(active, condition, cause = null) {
  const mission = active.authority?.mission;
  if (!mission) return null;
  // Why: this runs inside failure classification; a malformed envelope must fall through
  // to the genuine failure, not replace it with a TypeError.
  const termination = mission.termination;
  if (!termination || !Array.isArray(termination.terminateOn) || !Array.isArray(termination.suspendOn)) return null;
  const terminal = termination.terminateOn.includes(condition);
  const suspended = termination.suspendOn.includes(condition);
  if (!terminal && !suspended) return null;
  const error = new ContractError(
    terminal ? 'mission_terminated' : 'mission_suspended',
    `mission ${terminal ? 'terminated' : 'suspended'} by declared condition ${condition}`,
  );
  error.missionId = mission.id;
  error.missionCondition = condition;
  error.missionPolicy = terminal ? 'terminate_turn' : 'suspend_mission';
  error.causeCode = cause?.code ?? null;
  return error;
}

export function armMissionDeadline(active) {
  const mission = active.authority?.mission;
  if (!mission) return;
  // Why: snapshot() tolerates a null duration anchor for a mission that has not spent a
  // turn yet; treating null as epoch would abort the turn with a bogus mission_duration_limit.
  // With no anchor only the envelope expiration bounds the turn.
  const startedAt = mission.usage?.startedAt;
  const durationAt = Number.isFinite(startedAt) ? startedAt + mission.bounds.maxDurationMs : Number.POSITIVE_INFINITY;
  const expirationAt = Date.parse(mission.expiresAt);
  const expiresFirst = expirationAt <= durationAt;
  const deadline = expiresFirst ? expirationAt : durationAt;
  const code = expiresFirst ? 'mission_expired' : 'mission_duration_limit';
  const message = expiresFirst ? 'mission authority expired during active work' : 'mission duration budget expired during active work';
  const expire = () => {
    const failure = new ContractError(code, message);
    active.missionFailure = failure;
    active.missionTimer = null;
    // Why: the abort carries its reason, so cancellation handlers can classify the
    // deadline expiry without reading mutable turn state.
    active.controller.abort(failure);
  };
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    expire();
    throw active.missionFailure;
  }
  active.missionTimer = setTimeout(expire, remaining);
  // Why: the timer must not hold the process open past turn settlement; finalization
  // clears it, and an unref'd timer cannot block shutdown on its own.
  active.missionTimer.unref?.();
}

export function missionFailureForError(active, error) {
  const cause = active?.missionFailure ?? error;
  if (cause?.code === 'mission_expired') return missionConditionFailure(active, 'expiration', cause) ?? cause;
  if (/^mission_(?:duration|turn|tool)_limit$/u.test(cause?.code ?? '')) {
    return missionConditionFailure(active, 'budget_exhaustion', cause) ?? cause;
  }
  if (/^(?:provider|route)_/u.test(cause?.code ?? '')) return missionConditionFailure(active, 'provider_failure', cause) ?? cause;
  return cause;
}

export async function persistAuthenticatedIntent(authority, content, origin, persist, options = {}) {
  const intent = authority.addAuthenticatedIntent(content, origin, options);
  try {
    await persist(intent);
  }
  catch (error) {
    // Why: a concurrent commit can invalidate the rollback; its failure must ride as the
    // cause of the genuine persistence error, never replace it.
    try {
      authority.rollbackAuthenticatedIntent(intent.sequence);
    } catch (rollback) {
      error.cause = rollback;
    }
    throw error;
  }
  return intent;
}

export async function authorizeAndPersistTurn(authority, config, persist) {
  const snapshot = authority.authorizeTurn(config);
  if (!config.mission) return snapshot;
  const usage = authority.missionUsage(config.mission.id);
  const record = Object.freeze({
    missionId: config.mission.id, revocationId: config.mission.revocationId,
    ...usage, authorizedAt: new Date().toISOString(),
  });
  try {
    await persist(record);
  }
  catch (error) {
    try {
      authority.rollbackMissionTurn(config.mission.id);
    } catch (rollback) {
      error.cause = rollback;
    }
    throw error;
  }
  return snapshot;
}

export async function reserveAndPersistMissionTools(authority, config, count, persist) {
  if (!config.mission || count === 0) return authority.snapshot(config);
  authority.reserveMissionToolCalls(config.mission, count);
  const record = Object.freeze({
    missionId: config.mission.id, revocationId: config.mission.revocationId,
    ...authority.missionUsage(config.mission.id), reservedAt: new Date().toISOString(),
  });
  try {
    await persist(record);
  }
  catch (error) {
    try {
      authority.rollbackMissionToolCalls(config.mission.id, count);
    } catch (rollback) {
      error.cause = rollback;
    }
    throw error;
  }
  return authority.snapshot(config);
}
