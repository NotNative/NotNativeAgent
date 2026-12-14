// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';

export const INTERMEDIATE_TOOL_STATUSES = Object.freeze([
  'review_pending', 'approved', 'running',
]);

const INTERMEDIATE = new Set(INTERMEDIATE_TOOL_STATUSES);
const TERMINAL = new Set([
  'succeeded', 'failed', 'completed_nonzero', 'cancelled', 'timed_out', 'unknown_effect',
  'invalid', 'invalid_request', 'denied', 'denied_with_guidance', 'hard_denied',
  'escalation_pending', 'duplicate_ignored',
]);

export function isIntermediateToolStatus(status) {
  return INTERMEDIATE.has(status);
}
export function isTerminalToolStatus(status) {
  return TERMINAL.has(status);
}

// Why: named non-failure vocabulary — a new lifecycle status must be added to
// INTERMEDIATE/TERMINAL deliberately, not silently classified as a failure by
// an allow-list omission. This is the single owner; record builders and
// renderers consume it instead of restating status membership.
export const NON_FAILURE_TOOL_STATUSES = Object.freeze([
  'review_pending', 'approved', 'running', 'succeeded', 'duplicate_ignored',
]);
const SUCCESSFUL = new Set(['succeeded', 'duplicate_ignored']);
// Terminal outcomes an operator can correct or that carry partial evidence —
// warned about, not painted as execution failures.
const WARNING = new Set(['completed_nonzero', 'invalid_request']);

export function isNonFailureToolStatus(status) {
  return NON_FAILURE_TOOL_STATUSES.includes(status);
}
export function isSuccessfulToolStatus(status) {
  return SUCCESSFUL.has(status);
}

/** One severity reading of a tool lifecycle status: 'pending' | 'running' |
 *  'success' | 'warning' | 'failure'. Unknown statuses are failures by name,
 *  never by omission. */
export function toolStatusSeverity(status) {
  if (status === 'running') return 'running';
  if (status === 'review_pending' || status === 'approved') return 'pending';
  if (SUCCESSFUL.has(status)) return 'success';
  if (WARNING.has(status)) return 'warning';
  return 'failure';
}

export function toolHasDiagnostics(record) {
  return record?.diagnostic_outcome === 'stderr_present'
    || record?.diagnostic_visibility === 'reduced_by_script';
}

export function toolStatusIdentity(record) {
  return record?.tool_request_id ?? record?.provider_call_id ?? null;
}

export function latestToolStatusIndexes(records) {
  if (!Array.isArray(records)) throw new ContractError('transcript_invalid', 'tool status records must be an array');
  const latest = new Map();
  for (let index = 0; index < records.length; index += 1) {
    if (records[index]?.type !== 'tool_status') continue;
    const identity = toolStatusIdentity(records[index]);
    if (identity) latest.set(identity, index);
  }
  return latest;
}
