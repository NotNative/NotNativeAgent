// SPDX-License-Identifier: Apache-2.0
import { hookContexts } from '../hook-runtime.js';
import { ContractError } from '../ids.js';

const LIFECYCLE_EVENT_RECORD = 'lifecycle_event';
const TURN_PRE_EVENT = 'turn.pre';
const TURN_ENTITY = 'turn';
const SESSION_ENTITY = 'session';
// Why: shared with the initialize/shutdown boundary call sites so the session
// event names cannot drift from the entity constant.
export const SESSION_START_EVENT = 'session.start';
export const SESSION_END_EVENT = 'session.end';
const PRE_PHASE = 'pre';
const IDENTITY_SCOPE_SCHEMA = 'notnative.identity-scope/1.0';
const LOCAL_OPERATOR_ROLE = 'local-operator';
const WORKSPACE_SCOPE = 'workspace';
const HOST_IDENTITY_UNAVAILABLE = 'host-identity-unavailable';

export async function dispatchSessionHook(engine, name, phase) {
  const event = engine.eventFactory.create(name, SESSION_ENTITY, phase, {}, hookPayload(engine));
  // Invariant: the journal append precedes dispatch, as in the engine's own publish —
  // a failing hook dispatch must not lose the audited session boundary.
  if (engine.store) await engine.store.append(LIFECYCLE_EVENT_RECORD, event);
  return engine.events.dispatch(event);
}

export async function dispatchTurnPreHook(engine, active, prompt) {
  assertHookTurn(active);
  const event = engine.eventFactory.create(
    TURN_PRE_EVENT, TURN_ENTITY, PRE_PHASE, active,
    // Why: hookPayload always derives `prompt` from the active turn (payload-protection
    // contract), so the extra key here would be silently ignored — do not pass it.
    hookPayload(engine, active, { authority_snapshot_id: active.authority.id }),
  );
  const dispatch = await engine.events.dispatch(event, active.controller.signal);
  await addHookContexts(engine, active, dispatch);
  // Why: guarded like hookContexts — a contract-incomplete dispatch must fail closed
  // as a contract error, not throw a TypeError or count as "not denied".
  if (dispatch?.decision === undefined) {
    throw new ContractError('hook_dispatch_invalid', 'hook dispatch returned no decision');
  }
  return dispatch.decision !== 'deny';
}

export function hookPayload(engine, active = null, extra = {}) {
  const loaded = typeof engine.skills?.loadedIds === 'function' ? engine.skills.loadedIds() : [];
  // Why: tolerant of partially built engines (unit seams construct minimal engines);
  // the identity scope helper already reads config defensively.
  return Object.freeze({
    ...extra,
    cwd: engine.config?.workspaceRoot ?? '', prompt: active?.prompt ?? '',
    model_name: active?.modelName ?? '', transcript_path: engine.store?.path ?? '',
    loaded_skills: Object.freeze(Array.isArray(loaded) ? [...loaded] : []),
    identity_scope: hookIdentityScope(engine),
  });
}

function hookIdentityFallback(manifest) {
  // Why: one fail-closed mapping — a hosted manifest with incomplete identity maps
  // every identity field to the explicit unavailable marker, never to the operator.
  return manifest == null ? LOCAL_OPERATOR_ROLE : HOST_IDENTITY_UNAVAILABLE;
}

export function hookIdentityScope(engine) {
  const manifest = engine.config?.executionManifest;
  const hosted = manifest?.hostIdentity;
  const list = (value) => {
    if (value === undefined && !hosted) return Object.freeze([]);
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      throw new ContractError('execution_manifest_mismatch', 'hosted hook identity contains an invalid scope list');
    }
    return Object.freeze([...value]);
  };
  if (hosted && [hosted.subjectId, hosted.platformRole, hosted.scope]
    .some((value) => typeof value !== 'string' || value.length === 0)) {
    throw new ContractError('execution_manifest_mismatch', 'hosted hook identity is incomplete');
  }
  return Object.freeze({
    schema: IDENTITY_SCOPE_SCHEMA,
    subject_id: hosted?.subjectId ?? hookIdentityFallback(manifest),
    platform_role: hosted?.platformRole ?? hookIdentityFallback(manifest),
    scope: hosted?.scope ?? (manifest == null ? WORKSPACE_SCOPE : HOST_IDENTITY_UNAVAILABLE),
    workspace_ids: list(hosted?.workspaceIds),
    group_ids: list(hosted?.groupIds),
    module_ids: list(hosted?.moduleIds),
    project_root: engine.config?.workspaceRoot ?? '',
    session_id: engine.sessionId ?? '',
  });
}

export async function addHookContexts(engine, active, dispatch) {
  const additions = hookContexts(dispatch);
  if (additions.length === 0) return;
  assertHookTurn(active);
  if (!Array.isArray(active.enrichment?.hooks)) {
    throw new ContractError('hook_context_unavailable', 'active turn hook context is unavailable');
  }
  const seen = new Set(active.enrichment.hooks.map(hookContextKey));
  const novel = additions.filter((item) => {
    const key = hookContextKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (novel.length === 0) return;
  if (typeof engine.grounding?.admitHook !== 'function') {
    throw new ContractError('hook_context_unavailable', 'hook context grounding is unavailable');
  }
  const governed = await engine.grounding.admitHook(novel, {
    turnId: active.turnId, authorityRef: active.authority?.id,
    scope: `session:${engine.sessionId}`,
  });
  if (!Array.isArray(governed?.admitted)) {
    throw new ContractError('hook_context_unavailable', 'hook context grounding returned an invalid result');
  }
  // Why: the admission await re-opened the race window — re-check the live keys so two
  // overlapping addHookContexts calls for the same turn cannot admit one hook twice.
  const admitted = governed.admitted.filter((item) => {
    if (item === null || typeof item !== 'object') return false;
    const key = hookContextKey(item);
    if (active.enrichment.hooks.some((existing) => hookContextKey(existing) === key)) return false;
    active.enrichment.hooks.push(item);
    return true;
  });
  if (admitted.length !== governed.admitted.length) {
    engine.telemetry?.record?.('context.hook_context_dropped', 'observed', {
      admitted: admitted.length, returned: governed.admitted.length,
    }, { turnId: active.turnId, stepId: active.stepId });
  }
}

function hookContextKey(item) {
  return `${item?.source ?? ''}\u0000${item?.content ?? ''}`;
}

function assertHookTurn(active) {
  if (!active || typeof active !== 'object' || !active.authority?.id || !active.controller?.signal) {
    throw new ContractError('hook_turn_invalid', 'hook dispatch requires an active authorized turn');
  }
}
