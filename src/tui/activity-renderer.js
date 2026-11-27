// SPDX-License-Identifier: Apache-2.0
import { displayWidth, wrapTerminalLine } from './terminal-markdown.js';
import { TUI_THEME } from './theme.js';
import { isIntermediateToolStatus } from '../experience/tool-lifecycle.js';

const TOOL_STATUS = Object.freeze({
  REVIEW_PENDING: 'review_pending', APPROVED: 'approved', RUNNING: 'running',
  SUCCEEDED: 'succeeded', DUPLICATE: 'duplicate_ignored', COMPLETED_NONZERO: 'completed_nonzero',
  INVALID_REQUEST: 'invalid_request',
});
const COMPLETED_TASK_VERBS = Object.freeze({
  reviewing: 'reviewed', updating: 'updated', testing: 'tested', planning: 'planned', 'working on': 'finished',
});
const MAX_TARGET_LENGTH = 56;
const TARGET_ELLIPSIS_LENGTH = 3;

export function decorateToolActivityLine(line, lineKind, paint) {
  if (lineKind?.startsWith('tool_status:')) {
    const status = lineKind.slice('tool_status:'.length);
    if (status === 'observed') return paint(TUI_THEME.muted, line);
    if (status === 'diagnostic') return paint(TUI_THEME.warning, line);
    if (status === TOOL_STATUS.SUCCEEDED) {
      const match = line.match(/^(\s*)(\u2713)(.*)$/u);
      return match ? `${match[1]}${paint(TUI_THEME.success, match[2])}${paint(TUI_THEME.muted, match[3])}` : paint(TUI_THEME.muted, line);
    }
    if ([TOOL_STATUS.REVIEW_PENDING, TOOL_STATUS.APPROVED, TOOL_STATUS.RUNNING].includes(status)) {
      const style = status === TOOL_STATUS.REVIEW_PENDING ? TUI_THEME.warning : TUI_THEME.success;
      const match = line.match(/^(\s*)(●|\+)(.*)$/u);
      return match ? `${match[1]}${paint(style, match[2])}${paint(TUI_THEME.muted, match[3])}` : paint(TUI_THEME.muted, line);
    }
    if ([TOOL_STATUS.COMPLETED_NONZERO, TOOL_STATUS.INVALID_REQUEST].includes(status)) {
      return paint(TUI_THEME.warning, line);
    }
    return paint(status === TOOL_STATUS.RUNNING ? TUI_THEME.muted : TUI_THEME.danger, line);
  }
  if (/^\s+(?:Review|Result):/u.test(line)) return paint(TUI_THEME.muted, line);
  const match = line.match(/^(\s*)(\u2713)(.*)$/u);
  if (match) return `${match[1]}${paint(TUI_THEME.success, match[2])}${paint(TUI_THEME.muted, match[3])}`;
  if (/^\s+\+/u.test(line)) return paint(TUI_THEME.muted, line);
  if (/^\s+>|^\s+</u.test(line)) return paint(TUI_THEME.activity, line);
  if (/^\s+!/u.test(line)) return paint(TUI_THEME.warning, line);
  if (/^\s+X|^!/u.test(line)) return paint(TUI_THEME.danger, line);
  return null;
}

export function subagentProgressLines(record, width) {
  const direction = record.phase === 'returned' ? '<' : record.phase === 'failed' ? 'X' : '>';
  const phase = { started: 'started', returned: 'completed', failed: 'failed' }[record.phase];
  if (!phase) return [];
  const text = record.phase === 'returned' ? completedTask(record.text) : record.text;
  const prefix = `    ${direction} ${record.agent_type ?? 'sub-agent'} ${phase} · `;
  return wrapTerminalLine(text ?? '', width, prefix, ' '.repeat(displayWidth(prefix)));
}

function completedTask(value) {
  return String(value ?? '').replace(/^(reviewing|updating|testing|planning|working on)\b/u, (verb) => COMPLETED_TASK_VERBS[verb]);
}

export function collapsedFailureRows(records) {
  const failed = toolCalls(records).filter((item) => !successfulToolStatus(item.result?.status));
  const rows = failed.slice(0, 2).map((item) => {
    const timing = formatElapsed(item.result?.elapsed_ms);
    return `    ${toolSymbol(item.result?.status)} ${item.tool}${toolTargetSuffix(item)}${timing}${toolFailureSuffix(item.result)}`;
  });
  const omitted = failed.slice(rows.length);
  if (omitted.length > 0) {
    const warningOnly = omitted.every((item) => [TOOL_STATUS.COMPLETED_NONZERO, TOOL_STATUS.INVALID_REQUEST]
      .includes(item.result?.status));
    rows.push(`    ${warningOnly ? '!' : 'X'} ${omitted.length} more call${omitted.length === 1 ? '' : 's'} need attention`);
  }
  return rows;
}

export function summaryActivityRows(records) {
  const groups = new Map();
  for (const item of toolCalls(records)) {
    const group = groups.get(item.tool) ?? { tool: item.tool, count: 0, failed: 0, invalid: 0, nonzero: 0, observed: 0, diagnostic: 0, elapsed: 0, targets: [] };
    group.count += 1;
    if (item.result?.status === TOOL_STATUS.COMPLETED_NONZERO) group.nonzero += 1;
    else if (item.result?.status === TOOL_STATUS.INVALID_REQUEST) group.invalid += 1;
    else if (!successfulToolStatus(item.result?.status)) group.failed += 1;
    if (item.result?.observation_outcome) group.observed += 1;
    if (toolHasDiagnostics(item.result)) group.diagnostic += 1;
    if (Number.isFinite(item.result?.elapsed_ms)) group.elapsed += item.result.elapsed_ms;
    if (item.target && !group.targets.includes(item.target)) group.targets.push(item.target);
    groups.set(item.tool, group);
  }
  const rows = ['    Activity summary'];
  for (const group of groups.values()) rows.push(summaryGroupRow(group));
  return rows;
}

// Why: rows carry a semantic kind so decoration never re-parses rendered text;
// this detail view is our own grammar, not operator or model prose.
const DETAIL_KIND = Object.freeze({ header: 'detail:header', call: 'detail:call', field: 'detail:field', output: 'detail:output' });
/** Bounded excerpt rows shown per call before an explicit truncation marker. */
const MAX_OUTPUT_ROWS = 24;

export function activityDetailRows(records, width, wrap) {
  const rows = [{ text: wrap(`    v Activity detail`, width)[0], kind: DETAIL_KIND.header }];
  for (const item of toolCalls(records)) {
    const boundary = [item.effect, item.scope].filter(Boolean).join(' | ');
    rows.push(...wrap(`    ${toolSymbol(item.result?.status, item.result?.observation_outcome, toolHasDiagnostics(item.result))} ${item.tool}${item.target ? ` (${item.target})` : ''}${boundary ? ` | ${boundary}` : ''}`, width)
      .map((text) => ({ text, kind: DETAIL_KIND.call })));
    if (item.arguments) rows.push(...wrap(`      Arguments: ${JSON.stringify(item.arguments)}`, width)
      .map((text) => ({ text, kind: DETAIL_KIND.field })));
    if (item.review) rows.push(...wrap(`      Review: ${item.review.outcome ?? '--'} | ${item.review.reason_code ?? '--'}`, width)
      .map((text) => ({ text, kind: DETAIL_KIND.field })));
    if (item.result) {
      rows.push(...wrap(`      Result: ${resultDetail(item.result)}`, width)
        .map((text) => ({ text, kind: DETAIL_KIND.field })));
      rows.push(...outputRows(item.result.display_content, width, wrap));
    }
  }
  for (const record of records.filter((item) => item.type === 'subagent_progress')) {
    rows.push(...wrap(`      ${record.agent_type ?? 'sub-agent'} ${record.phase} | ${record.text ?? ''}`, width)
      .map((text) => ({ text, kind: DETAIL_KIND.field })));
  }
  return rows;
}

function outputRows(content, width, wrap) {
  if (typeof content !== 'string' || content.trim() === '') return [];
  const lines = wrap(`      Output: ${content}`, width);
  if (lines.length <= MAX_OUTPUT_ROWS) return lines.map((text) => ({ text, kind: DETAIL_KIND.output }));
  const shown = lines.slice(0, MAX_OUTPUT_ROWS);
  shown.push(`      ... output excerpt truncated (${lines.length - MAX_OUTPUT_ROWS} more ${lines.length - MAX_OUTPUT_ROWS === 1 ? 'line' : 'lines'})`);
  return shown.map((text) => ({ text, kind: DETAIL_KIND.output }));
}

function summaryGroupRow(group) {
  const succeeded = group.count - group.failed - group.invalid - group.nonzero - group.observed;
  const parts = [`${succeeded} succeeded`];
  if (group.observed) parts.push(`${group.observed} neutral observation${group.observed === 1 ? '' : 's'}`);
  if (group.diagnostic) parts.push(`${group.diagnostic} with diagnostics`);
  if (group.nonzero) parts.push(`${group.nonzero} completed nonzero`);
  if (group.invalid) parts.push(`${group.invalid} needs correction`);
  if (group.failed) parts.push(`${group.failed} failed`);
  const status = group.failed || group.invalid || group.nonzero || group.observed || group.diagnostic ? parts.join(' | ') : 'all succeeded';
  const elapsed = group.elapsed ? ` | ${Math.round(group.elapsed)} ms` : '';
  const targets = group.targets.slice(0, 2).map((value) => compactTarget(value));
  const target = targets.length ? ` | ${targets.join('; ')}${group.targets.length > 2 ? '; ...' : ''}` : '';
  return `      ${group.failed ? 'X' : group.invalid || group.nonzero || group.diagnostic ? '!' : group.observed ? '–' : '\u2713'} ${group.tool} x${group.count} | ${status}${elapsed}${target}`;
}

function compactTarget(value) {
  const text = String(value).replace(/\s+/gu, ' ').trim();
  return text.length > MAX_TARGET_LENGTH ? `${text.slice(0, MAX_TARGET_LENGTH - TARGET_ELLIPSIS_LENGTH)}...` : text;
}

function toolCalls(records) {
  const calls = new Map();
  for (const record of records) {
    if (!['tool_status', 'review_status'].includes(record.type)) continue;
    const id = record.tool_request_id ?? record.provider_call_id ?? `activity:${calls.size}`;
    const item = calls.get(id) ?? { tool: record.tool ?? 'tool request', target: null, arguments: null, effect: null, scope: null, review: null, result: null };
    if (record.type === 'review_status') item.review = record;
    else Object.assign(item, { tool: record.tool, target: record.target ?? item.target, arguments: record.arguments ?? item.arguments, effect: record.effect ?? item.effect, scope: record.scope ?? item.scope, result: record });
    calls.set(id, item);
  }
  return [...calls.values()];
}

export function toolTargetSuffix(item) {
  if (item.target) return ` (${item.target})`;
  return !isIntermediateToolStatus(item.result?.status)
    && item.result?.status !== 'succeeded' && (item.tool.startsWith('fs.') || item.tool.startsWith('fs_')) ? ' (path unavailable)' : '';
}

export function toolFailureSuffix(record) {
  if (!record || isIntermediateToolStatus(record.status) || successfulToolStatus(record.status)) return '';
  if (record.status === TOOL_STATUS.COMPLETED_NONZERO) return ` | completed · exit ${record.exit_code ?? 'nonzero'}`;
  if (record.reason_code === 'process_signal_exit') return ` | signal ${record.signal ?? 'unknown'}`;
  const reason = [record.reason_code, record.failure_reason].filter(Boolean).join(': ');
  return reason ? ` | ${reason}` : ` | ${record.status}`;
}

export function toolFailureText(record) {
  return [record?.reason_code, record?.failure_reason].filter(Boolean).join(': ');
}

function resultDetail(record) {
  const values = [record.status === TOOL_STATUS.COMPLETED_NONZERO ? `completed · exit ${record.exit_code ?? 'nonzero'}` : record.status];
  if (Number.isFinite(record.elapsed_ms)) values.push(`${Math.round(record.elapsed_ms)} ms`);
  if (record.effect_certainty) values.push(`effect ${record.effect_certainty}`);
  if (record.observation_outcome) values.push(observationLabel(record.observation_outcome));
  if (record.diagnostic_outcome === 'stderr_present') values.push('stderr present');
  if (record.diagnostic_visibility === 'reduced_by_script') values.push('diagnostic visibility reduced');
  const failure = toolFailureText(record); if (failure) values.push(failure);
  return values.join(' | ');
}

export function toolSymbol(status, observationOutcome = null, diagnostics = false) {
  if (!status) return '-';
  if (status === TOOL_STATUS.REVIEW_PENDING || status === TOOL_STATUS.APPROVED) return '\u25cf';
  if (status === TOOL_STATUS.RUNNING) return '+';
  if (status === TOOL_STATUS.SUCCEEDED) return observationOutcome ? '–' : diagnostics ? '!' : '\u2713';
  if ([TOOL_STATUS.COMPLETED_NONZERO, TOOL_STATUS.INVALID_REQUEST].includes(status)) return '!';
  return 'X';
}

function toolHasDiagnostics(record) {
  return record?.diagnostic_outcome === 'stderr_present' || record?.diagnostic_visibility === 'reduced_by_script';
}

export function observationLabel(value) {
  return {
    no_matches: 'no matches', target_not_found: 'target not found', empty_directory: 'empty directory',
    target_not_git_repository: 'target is not a Git repository', connection_test_failed: 'connection test failed',
    no_turn_available: 'no turn available', no_failed_session: 'no failed session',
    no_durable_session: 'no durable session', turn_not_found: 'turn not found',
  }[value] ?? value;
}

function successfulToolStatus(status) {
  return status === TOOL_STATUS.SUCCEEDED || status === TOOL_STATUS.DUPLICATE;
}

function formatElapsed(elapsedMs) {
  return Number.isFinite(elapsedMs) ? ` | ${Math.round(elapsedMs)} ms` : '';
}
