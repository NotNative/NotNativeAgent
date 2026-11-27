// SPDX-License-Identifier: Apache-2.0

// Why: one schema vocabulary — the ledger emits it, these accessors validate it.
const COMPLETION_SCHEMA = 'nna.reviewer-completion.v1';
const CARRIED_OUTCOMES = new Set(['blocked', 'failed', 'incomplete', 'needs_input', 'cancelled', 'denied']);
// Why: these classifications can never be settled by a later operation. Carrying them
// forward would rearm the completion gate on every future turn, and durable turn_outcome
// records written before they were classified as final still exist in old journals.
const NON_CARRIABLE_STATES = new Set(['not_approved', 'review_pending']);
const MAX_CARRIED_REQUESTS = 64;

function carriableCompletion(terminal) {
  if (!terminal || !CARRIED_OUTCOMES.has(terminal.outcome)) return null;
  const state = terminal.reviewer_completion;
  return state?.schema === COMPLETION_SCHEMA && Array.isArray(state.unresolved) ? state : null;
}

export function carriedReviewerRequestIds(transcriptOrTerminal) {
  const state = carriableCompletion(latestTerminal(transcriptOrTerminal));
  if (!state) return Object.freeze([]);
  // Why: usable ids are collected before the cap — malformed entries must not consume
  // carried quota and silently shrink the carry below its bound.
  return Object.freeze(state.unresolved
    .filter((item) => !NON_CARRIABLE_STATES.has(item?.state))
    .map((item) => item?.request_id)
    .filter((value) => typeof value === 'string' && value.length > 0)
    .slice(0, MAX_CARRIED_REQUESTS));
}

export function carriedReviewerTurnIds(transcriptOrTerminal) {
  const state = carriableCompletion(latestTerminal(transcriptOrTerminal));
  if (!state) return Object.freeze([]);
  // Why: a persisted unresolved_turn_ids list must not bypass the legacy-journal
  // protection — entries whose matching unresolved record is non-carriable are dropped.
  const nonCarriable = new Set(Array.isArray(state.unresolved)
    ? state.unresolved.filter((item) => NON_CARRIABLE_STATES.has(item?.state)).map((item) => item?.origin_turn_id)
    : []);
  const origins = Array.isArray(state.unresolved_turn_ids)
    ? state.unresolved_turn_ids.filter((id) => !nonCarriable.has(id))
    : state.unresolved.filter((item) => !NON_CARRIABLE_STATES.has(item?.state)).map((item) => item?.origin_turn_id);
  return Object.freeze([...new Set(origins.filter((id) => typeof id === 'string' && id.length > 0))]
    .slice(0, MAX_CARRIED_REQUESTS));
}

export function carriedReviewerOverflow(transcriptOrTerminal) {
  const terminal = latestTerminal(transcriptOrTerminal);
  const state = terminal?.reviewer_completion;
  return Boolean(terminal && CARRIED_OUTCOMES.has(terminal.outcome) && state?.schema === COMPLETION_SCHEMA
    && (state.unresolved_turn_ids_truncated || state.carry_overflow
      || (state.unresolved_truncated && !Array.isArray(state.unresolved_turn_ids))));
}

function latestTerminal(value) {
  if (Array.isArray(value)) return [...value].reverse().find((item) => item?.type === 'turn_outcome') ?? null;
  // Why: the scalar branch must enforce the same record identity as the array branch.
  return value?.type === 'turn_outcome' ? value : null;
}

export function initializeReviewerCarry(active, terminal) {
  active.carriedReviewerRequestIds = carriedReviewerRequestIds(terminal);
  active.carriedReviewerTurnIds = carriedReviewerTurnIds(terminal);
  active.carriedReviewerOverflow = carriedReviewerOverflow(terminal);
}

export function refreshReviewerCompletion(engine, active) {
  // Why: callers disagree about ledger availability (finalization guards it,
  // terminal-declaration does not) — an unavailable ledger keeps the prior carry.
  if (!engine.ledger?.completionState) return active.reviewerCompletion ?? null;
  const state = engine.ledger.completionState({
    turnIds: [active.turnId], carriedTurnIds: active.carriedReviewerTurnIds,
    requestIds: active.carriedReviewerRequestIds,
  });
  // Why: a missing or renamed count must degrade to the bounded list length — a NaN
  // would serialize as null into the durable turn_outcome and corrupt the record.
  const count = Number.isSafeInteger(state?.unresolved_count) ? state.unresolved_count
    : (Array.isArray(state?.unresolved) ? state.unresolved.length : 0);
  const overflow = active.carriedReviewerOverflow || state?.unresolved_turn_ids_truncated;
  active.reviewerCompletion = overflow ? Object.freeze({ ...state, carry_overflow: true,
    unresolved_count: Math.max(1, count), unresolved_truncated: true }) : state;
  return active.reviewerCompletion;
}

export function reviewerCompletionHint(state) {
  // Why: a missing state or a non-array unresolved list is an absent obligation, not
  // a crash — active.reviewerCompletion starts as null on every fresh turn.
  if (!state || !Array.isArray(state.unresolved)) return null;
  const count = Number.isSafeInteger(state.unresolved_count) ? state.unresolved_count : state.unresolved.length;
  if (count < 1) return null;
  const records = state.unresolved.map((item) => ({
    request_id: item.request_id, tool: item.tool, state: item.state,
    reason_code: item.reason_code, effect_certainty: item.effect_certainty,
  }));
  const truncated = state.unresolved_truncated === true && count > records.length
    ? `\n${count - records.length} additional unresolved outcomes are outside this bounded inventory; consult the reviewer ledger before claiming completion.` : '';
  return `Unresolved reviewed tool outcomes remain:\n${JSON.stringify(records)}${state.carry_overflow ? '\nThe prior carry exceeded its bounded origin list; completion requires operator reconciliation of the reviewer ledger.' : ''}${truncated}\nInspect each target before retrying an operation that may have applied. Retry only when its effect is safely repeatable or known not to have applied. If effects remain uncertain, use turn_finish with blocked, incomplete, failed, or needs_input. Do not report completion without settlement evidence.`;
}
