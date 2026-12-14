
// SPDX-License-Identifier: Apache-2.0
const QUARANTINE_STATUSES = Object.freeze(['unknown_effect', 'timed_out', 'failed', 'cancelled', 'denied']);
const QUARANTINE = new Set(QUARANTINE_STATUSES);
const MINIMUM_REPEATED_REASON_COUNT = 3;
const MAX_ISSUES = 16;
// Why: a code-point tie-break, not localeCompare — the order decides which
// repeated_reason issues survive the MAX_ISSUES slice, so the produced learning
// candidates and their fingerprints must not differ across machines for identical
// evidence.
const ISSUE_ACTIONS = Object.freeze({
  unknown_effect: 'verify side effects before retrying or learning',
  timed_out: 'inspect provider or tool latency and retry evidence',
  denied: 'preserve the authority decision; do not promote the attempted effect',
  cancelled: 'treat the episode as incomplete',
});

export function diagnoseDreamEvidence(rows) {
  // Why: a non-array source is an evidence-pipe failure, not one malformed row —
  // counting it as a single bad row conflated an integration bug with dirty data.
  if (!Array.isArray(rows)) {
    return Object.freeze({
      status: 'attention', turns: 0, eligible_turns: 0, quarantined_turns: 0,
      invalid_evidence_source: true, issues: Object.freeze([]),
      issues_total: 0, issues_truncated: false,
    });
  }
  const turns = new Map(), turnStatuses = new Map(), turnReasons = new Map();
  let invalidRows = 0;
  for (const row of rows) {
    // Why: an unrecognized status is fail-closed — a new or misspelled terminal status
    // from the producer must not silently count as a healthy, learnable turn.
    if (!row || typeof row !== 'object' || typeof row.turn_id !== 'string' || !row.turn_id
      || typeof row.status !== 'string' || !row.status || !TERMINAL_STATUSES.has(row.status)) {
      invalidRows += 1;
      continue;
    }
    if (!turns.has(row.turn_id)) turns.set(row.turn_id, new Set());
    turns.get(row.turn_id).add(row.status);
    if (!turnStatuses.has(row.turn_id)) turnStatuses.set(row.turn_id, new Map());
    const counts = turnStatuses.get(row.turn_id);
    counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
    if (QUARANTINE.has(row.status) && typeof row.reason_code === 'string' && row.reason_code) {
      if (!turnReasons.has(row.reason_code)) turnReasons.set(row.reason_code, new Set());
      turnReasons.get(row.reason_code).add(row.turn_id);
    }
  }
  return diagnosis(turns, turnStatuses, turnReasons, invalidRows);
}

// Why: every status the evidence walk accepts — unknown values are routed to
// invalidRows fail-closed, so the healthy-turn set cannot silently grow.
const TERMINAL_STATUSES = new Set([...QUARANTINE, 'succeeded']);

function diagnosis(turns, turnStatuses, turnReasons, invalidRows) {
  // Why: counts are per unique turn id — statuses counted rows, so duplicated evidence
  // for one turn made terminal_failed.count exceed quarantined_turns and pushed
  // genuine per-turn signal out of the issue window.
  const statuses = new Map();
  for (const counts of turnStatuses.values()) {
    for (const status of counts.keys()) {
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
    }
  }
  const quarantined = [...turns.values()].filter((values) => [...values].some((value) => QUARANTINE.has(value))).length;
  const issues = issueSummary(statuses, turnReasons);
  if (invalidRows > 0) issues.unshift(Object.freeze({ code: 'invalid_evidence_rows', count: invalidRows, action: 'inspect malformed evidence before learning' }));
  const truncated = issues.length > MAX_ISSUES;
  return Object.freeze({
    status: issues.length === 0 ? 'clean' : 'attention',
    turns: turns.size, eligible_turns: turns.size - quarantined,
    quarantined_turns: quarantined,
    issues: Object.freeze(issues.slice(0, MAX_ISSUES)),
    // Why: truncation is visible — a partial report must not look complete to a
    // consumer deciding what was learned from.
    issues_total: issues.length, issues_truncated: truncated,
  });
}

function issueSummary(statuses, turnReasons) {
  const issues = [];
  for (const status of QUARANTINE_STATUSES) {
    const count = statuses.get(status) ?? 0;
    if (count > 0) issues.push(Object.freeze({ code: `terminal_${status}`, count, action: action(status) }));
  }
  const repeated = [...turnReasons].map(([key, turns]) => [key, turns.size])
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  for (const [reason, count] of repeated) {
    if (count < MINIMUM_REPEATED_REASON_COUNT) continue;
    issues.push(Object.freeze({ code: 'repeated_reason', reason, count, action: 'inspect the affected turn before learning from it' }));
  }
  return issues;
}

function action(status) {
  return ISSUE_ACTIONS[status] ?? 'inspect bounded turn diagnostics before promotion';
}
