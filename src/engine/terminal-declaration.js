// SPDX-License-Identifier: Apache-2.0
import { toolContinuationHint } from '../tools/loop.js';
import { PROTOCOL_TOOL_NAMES } from '../tools/core-names.js';
import { completionEvidence, completionEvidenceHint } from './completion-evidence.js';
import { refreshReviewerCompletion } from './reviewer-completion.js';
import { assistantMessage, responseCandidateRecord } from './records.js';

export async function persistSupervisedResponse(active, supervised, persist) {
  if (supervised.preserveCandidate === true) {
    const candidate = responseCandidateRecord(active.turnId, active.stepText, active.stepId);
    await persist('response_candidate', candidate);
    // Invariant: memory learns about the candidate only after the journal accepts it.
    active.provisionalFinal = Object.freeze({ text: candidate.content, stepId: candidate.stepId });
    return null;
  }
  // Why: some providers emit whitespace-only content alongside tool calls; persisting
  // it as an assistant message replays dead weight into every later request, and an
  // all-whitespace answer must not become the turn's delivered text.
  if (active.stepText.trim().length === 0) return '';
  await persist('message', assistantMessage(active.turnId, active.stepText, {
    partial_data: true, stepId: active.stepId,
  }));
  return active.stepText;
}

export async function continueAfterTerminalDeclaration(engine, active, items, trustedHandoff, settleStep, recordRecovery) {
  if (!isSuccessfulDeclarationBatch(items)) {
    active.provisionalFinal = null;
    // Why: a failed or mixed tool batch cannot settle the declaration. Its
    // outcome must not silently govern a later plain-text completion.
    active.terminalDeclaration = null;
    return null;
  }
  // Why: turn_finish is bookkeeping for the completion supervisor, not another unit of
  // user work. Charging it against the bounded work-step budget would reduce the useful
  // budget merely because the model followed the terminal-outcome protocol.
  refreshReviewerCompletion(engine, active);
  active.completionEvidence = completionEvidence(engine.transcript, active.turnId);
  // Invariant: provider whitespace beside a tool call still forms the candidate — the
  // declaration settles with empty delivered text (pinned by the whitespace test);
  // only provisionalFinal or non-empty step text builds a deliverable reference.
  const candidate = active.provisionalFinal ?? (active.stepText
    ? Object.freeze({ text: active.stepText, stepId: active.stepId })
    : null);
  const settled = candidate ? await settleCandidate(engine, active, candidate, settleStep, recordRecovery) : null;
  if (settled?.result) return settled.result;
  await settleStep('continued');
  engine.state.transition('preparing_continuation', { trigger: 'terminal_declaration_recorded', turnId: active.turnId });
  const gateHint = settled?.gateHint ?? null;
  const evidenceHint = completionEvidenceHint(active.completionEvidence);
  return Object.freeze({
    continue: true, countModelStep: false,
    hint: [gateHint, trustedHandoff?.hint ?? toolContinuationHint(items, null, engine.tools)].filter(Boolean).join('\n\n'),
    notice: evidenceHint,
  });
}

async function settleCandidate(engine, active, candidate, settleStep, recordRecovery) {
  const supervised = engine.reliability.evaluateCompletion(
    active, candidate.text, engine.work?.snapshot(),
  );
  // Why: a rejected declaration that names a typed terminal outcome still owns the settlement.
  // A promise-of-action rejection has no typed outcome to trust — it has no valid terminal
  // disposition at all, so it is supervised as a bounded recovery episode below instead of
  // leaking an invalid 'continue' terminal outcome.
  if (supervised.disposition !== 'continue') {
    await settleStep(supervised.disposition);
    // Why: delivered text must not carry provider whitespace padding; gating above
    // already ran on the raw text, so only the payload is trimmed here.
    return { result: Object.freeze({
      continue: false, text: candidate.text.trim(), outcome: supervised.disposition,
      deliverableStepId: candidate.stepId, terminalDeclarationSettled: true,
    }) };
  }
  // Why: a rejected declaration and answer cannot reserve a terminal outcome for a
  // later step. A fresh text-only step must not inherit the rejected disposition.
  active.provisionalFinal = null;
  active.terminalDeclaration = null;
  // Why: a rejected terminal declaration is a supervised continuation, not free
  // bookkeeping. Without episode accounting, a model repeating one unchanged answer
  // could be nudged forever because bookkeeping steps never consume the model-step
  // budget. Exhaustion parks for operator attention instead of re-asking indefinitely.
  const plan = engine.reliability.continuation(active, supervised.category, supervised.progressEvidence, {}, {
    allowCompaction: active.contextPressureTier === 'compact',
  });
  if (plan.action) await recordRecovery(plan.action, active);
  if (!plan.continue) {
    await settleStep('incomplete');
    return { result: Object.freeze({ exhausted: true, category: supervised.category, count: plan.count }) };
  }
  return { gateHint: supervised.hint ?? engine.reliability.hint(plan.action) };
}

function isSuccessfulDeclarationBatch(items) {
  return items.length > 0 && items.every((item) => declarationName(item) === PROTOCOL_TOOL_NAMES[0]
    && item.result?.status === 'succeeded');
}

function declarationName(item) {
  return item.result?.tool_name ?? item.request?.toolName ?? item.call?.name;
}
