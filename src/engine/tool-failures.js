// SPDX-License-Identifier: Apache-2.0

const CORRECTABLE = new Set(['invalid_request', 'completed_nonzero']);

export function updateToolFailures(active, items) {
  // Why: a non-iterable items argument must fail with the batch contract, not a
  // TypeError deep inside the engine turn.
  if (!Array.isArray(items)) throw new TypeError('tool failure updates require an item batch array');
  active.toolFailureLedger ??= new Map();
  for (const item of items) updateFailure(active.toolFailureLedger, item);
  active.unresolvedToolFailures = [...active.toolFailureLedger.values()]
    .map((entry) => entry.reasonCode).slice(-64);
  // Why: a failed read can still supply usable diagnostic evidence. Its nonzero exit
  // does not create an effect or a mandatory retry; the answer may qualify the evidence.
  // Deliberate asymmetry: the ledger skips every no-effect failure, while the
  // correctable filter keeps an invalid_request even with no effect — a malformed
  // request is always correctable refeedback, not a settled obligation.
  active.correctableToolFailures = items.filter((item) => CORRECTABLE.has(item?.result?.status)
    && !(item.result.status === 'completed_nonzero' && item.result.effect_certainty === 'none'))
    .map((item) => item.result.reason_code ?? item.result.status).slice(0, 64);
}

// Why: one predicate for "settled non-success with no possible effect" — the ledger
// skip and the correctable filter must never disagree about which failures repair.
function hasNoPossibleEffect(result) {
  return result?.effect_certainty === 'none';
}

// Why: one predicate for the "settled nonzero with no possible effect" case so the
// correctable filter's condition reads by name instead of by inline shape.
function isNonEffectNonzero(result) {
  return result?.status === 'completed_nonzero' && result?.effect_certainty === 'none';
}

function updateFailure(ledger, item) {
  const status = item?.result?.status;
  if (CORRECTABLE.has(status) && item.result.effect_certainty === 'none') return;
  const scope = failureScope(item);
  if (status === 'succeeded') {
    // Deliberate: an unknown-effect failure (`unknown:${scope}`) survives a later successful retry; see recovery.test.js 'possible-effect failures'.
    ledger.delete(scope);
    return;
  }
  const effect = item?.result?.effect_certainty ?? 'unknown';
  // Why: a settled non-success with no possible effect (denial, missing target, failed
  // read) is repair feedback, not a dangling obligation. Recording it here would keep
  // completion supervision nagging long after the model chose a different route.
  if (effect === 'none') return;
  const key = effect === 'unknown' ? `unknown:${scope}` : scope;
  ledger.set(key, Object.freeze({
    reasonCode: item?.result?.reason_code ?? status ?? 'tool_failed', effectCertainty: effect, scope,
  }));
}

function failureScope(item) {
  const name = item?.request?.toolName ?? item?.call?.name ?? item?.result?.tool_name ?? 'unknown';
  const args = item?.request?.args ?? item?.call?.args ?? {};
  const target = args.path ?? args.url ?? args.cwd ?? args.id ?? args.name ?? null;
  // Why: sorted keys — a canonical scope key cannot depend on property insertion
  // order, or a successful retry would fail to clean up its own earlier failure.
  const stable = (value) => (value !== null && typeof value === 'object'
    ? JSON.stringify(value, Object.keys(value).sort()) : JSON.stringify(value));
  return `${name}:${stable(target ?? args)}`;
}
