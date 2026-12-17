// SPDX-License-Identifier: Apache-2.0
const REASON_LABELS = new Map([
  ['turn_needs_input', 'Waiting for your input'],
  ['operator_waiting', 'Waiting on review'],
  ['queued_message', 'Waiting for queued message'],
  ['session_busy', 'Waiting for turn'],
  ['no_turn_outcome', 'Waiting for turn'],
  ['goal_completed', 'Goal complete'],
  ['goal_blocked', 'Goal blocked'],
  ['goal_cleared', 'Goal cleared'],
  ['turn_cancelled', 'Stopped after cancel'],
  ['turn_failed', 'Stopped after failure'],
  ['turn_blocked', 'Stopped after blocked turn'],
  ['session_archived', 'Stopped because archived'],
  ['dispatch_failed', 'Continuation failed'],
  ['operator_stopped', 'Stopped'],
  ['max_turns', 'Continuation limit reached'],
]);

export function goalLoopStateLabel(loop) {
  if (!loop) return 'Off';
  if (!loop.enabled) return loop.reason === 'operator_stopped' ? 'Stopped' : 'Off';
  if (loop.state === 'armed') return 'Armed';
  if (loop.state === 'continuing') return 'Continuing';
  return REASON_LABELS.get(loop.reason) ?? 'Off';
}

export function goalLoopTone(loop) {
  if (!loop?.enabled) return 'subtle';
  if (loop.state === 'continuing' || (loop.state === 'complete' && loop.reason === 'goal_completed')) return 'success';
  if (loop.state === 'waiting' || loop.state === 'limit_reached') return 'warning';
  if (loop.state === 'stopped' && ['turn_failed', 'dispatch_failed'].includes(loop.reason)) return 'error';
  return 'subtle';
}
