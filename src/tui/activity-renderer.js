// SPDX-License-Identifier: Apache-2.0
import { displayWidth, wrapIndentedTerminalLine, wrapTerminalLine } from './terminal-markdown.js';
import { TUI_THEME } from './theme.js';
import { isIntermediateToolStatus, isSuccessfulToolStatus, toolHasDiagnostics, toolStatusSeverity } from '../experience/tool-lifecycle.js';

const COMPLETED_TASK_VERBS = Object.freeze({
  reviewing: 'reviewed', updating: 'updated', testing: 'tested', planning: 'planned', 'working on': 'finished',
});
const MAX_TARGET_LENGTH = 56;
const TARGET_ELLIPSIS_LENGTH = 3;
/** Bounded excerpt rows shown per call before an explicit truncation marker. */
const MAX_OUTPUT_ROWS = 24;

// Why: rows carry a semantic kind, a leading marker glyph with its column and a
// severity tone so decoration never re-parses rendered text — this is our own
// grammar, not operator or model prose.

export function decorateToolActivityLine(line, lineKind, paint, marker = null) {
  if (lineKind?.startsWith('tool_status:')) {
    const statusClass = lineKind.slice('tool_status:'.length);
    if (statusClass === 'observed') return paint(TUI_THEME.muted, line);
    if (statusClass === 'diagnostic' || statusClass === 'warning'
      || statusClass === 'completed_nonzero' || statusClass === 'invalid_request') {
      return paint(TUI_THEME.warning, line);
    }
    if (statusClass === 'failure') return paint(TUI_THEME.danger, line);
    if (marker) return paintMarkerLine(line, marker, statusClass, paint);
    return paint(TUI_THEME.muted, line);
  }
  return null;
}

function paintMarkerLine(line, marker, statusClass, paint) {
  const style = {
    review_pending: TUI_THEME.warning, approved: TUI_THEME.success, running: TUI_THEME.success, succeeded: TUI_THEME.success,
  }[statusClass] ?? TUI_THEME.muted;
  return paintMarkerSpan(line, marker, style, paint, TUI_THEME.muted);
}

/** Splits our own row grammar at the recorded marker column + glyph width. */
export function paintMarkerSpan(line, marker, markerStyle, paint, bodyStyle = null) {
  const column = Math.max(0, line.length - line.trimStart().length);
  const glyphWidth = displayWidth(marker);
  const head = line.slice(0, column);
  const glyph = line.slice(column, column + glyphWidth);
  const body = line.slice(column + glyphWidth);
  return `${head}${paint(markerStyle, glyph)}${bodyStyle ? paint(bodyStyle, body) : body}`;
}

export function subagentProgressRows(record, width) {
  const phase = { started: 'started', returned: 'completed', failed: 'failed' }[record.phase];
  if (!phase) return [];
  const direction = record.phase === 'returned' ? '<' : record.phase === 'failed' ? 'X' : '>';
  const text = record.phase === 'returned' ? completedTask(record.text) : record.text;
  const prefix = `    ${direction} ${record.agent_type ?? 'sub-agent'} ${phase} · `;
  return wrapTerminalLine(text ?? '', width, prefix, ' '.repeat(displayWidth(prefix)))
    .map((text, index) => ({
      text,
      kind: `subagent_progress:${record.phase}`,
      marker: direction,
      tone: record.phase === 'returned' ? 'success' : record.phase === 'failed' ? 'failure' : 'muted',
    }));
}

function completedTask(value) {
  return String(value ?? '').replace(/^(reviewing|updating|testing|planning|working on)\b/u, (verb) => COMPLETED_TASK_VERBS[verb]);
}

export function collapsedFailureRows(records, width) {
  const failed = toolCalls(records).filter((item) => !isSuccessfulToolStatus(item.result?.status));
  const rows = failed.slice(0, 2).map((item) => {
    const timing = formatElapsed(item.result?.elapsed_ms);
    const text = `    ${toolSymbol(item.result?.status)} ${item.tool}${toolTargetSuffix(item)}${timing}${toolFailureSuffix(item.result)}`;
    return {
      text: wrapIndented(text, width),
      kind: `activity:collapsed:${toolStatusSeverity(item.result?.status)}`,
      marker: toolSymbol(item.result?.status),
      tone: 'failure',
    };
  });
  const omitted = failed.slice(rows.length);
  if (omitted.length > 0) {
    const warningOnly = omitted.every((item) => toolStatusSeverity(item.result?.status) === 'warning');
    rows.push({
      text: wrapIndented(`    ${warningOnly ? '!' : 'X'} ${omitted.length} more call${omitted.length === 1 ? '' : 's'} need attention`, width),
      kind: `activity:collapsed:${warningOnly ? 'warning' : 'failure'}`,
      marker: warningOnly ? '!' : 'X',
      tone: warningOnly ? 'warning' : 'failure',
    });
  }
  return rows;
}

export function summaryActivityRows(records, width) {
  const groups = new Map();
  for (const item of toolCalls(records)) {
    const group = groups.get(item.tool) ?? { tool: item.tool, count: 0, failed: 0, invalid: 0, nonzero: 0, observed: 0, diagnostic: 0, elapsed: 0, targets: [] };
    group.count += 1;
    const severity = toolStatusSeverity(item.result?.status);
    if (item.result?.status === 'completed_nonzero') group.nonzero += 1;
    else if (item.result?.status === 'invalid_request') group.invalid += 1;
    else if (!isSuccessfulToolStatus(item.result?.status)) group.failed += 1;
    if (item.result?.observation_outcome) group.observed += 1;
    if (toolHasDiagnostics(item.result)) group.diagnostic += 1;
    if (Number.isFinite(item.result?.elapsed_ms)) group.elapsed += item.result.elapsed_ms;
    if (item.target && !group.targets.includes(item.target)) group.targets.push(item.target);
    groups.set(item.tool, group);
  }
  const rows = [row('    Activity summary', 'activity:summary:header', null, 'muted', width)];
  for (const group of groups.values()) rows.push(summaryGroupRow(group, width));
  return rows;
}

const DETAIL_KIND = Object.freeze({ header: 'detail:header', call: 'detail:call', field: 'detail:field', output: 'detail:output' });

export function activityDetailRows(records, width, wrap) {
  const rows = [{ text: wrap(`    v Activity detail`, width)[0], kind: DETAIL_KIND.header }];
  for (const item of toolCalls(records)) {
    const boundary = [item.effect, item.scope].filter(Boolean).join(' | ');
    const symbol = toolSymbol(item.result?.status, item.result?.observation_outcome, toolHasDiagnostics(item.result));
    const callKind = `${DETAIL_KIND.call}:${toolStatusSeverity(item.result?.status)}`;
    rows.push(...wrap(`    ${symbol} ${item.tool}${item.target ? ` (${item.target})` : ''}${boundary ? ` | ${boundary}` : ''}`, width)
      .map((text, index) => ({
        text,
        kind: callKind,
        marker: index === 0 ? symbol : null,
        tone: toolStatusSeverity(item.result?.status),
      })));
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

function summaryGroupRow(group, width) {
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
  const tone = group.failed ? 'failure' : group.invalid || group.nonzero || group.diagnostic ? 'warning' : group.observed ? 'muted' : 'success';
  const symbol = { failure: 'X', warning: '!', muted: '–', success: '\u2713' }[tone];
  return row(`      ${symbol} ${group.tool} x${group.count} | ${status}${elapsed}${target}`, `activity:summary:${tone}`, symbol, tone, width);
}

function row(text, kind, marker, tone, width) {
  return { text: wrapIndented(text, width), kind, marker, tone };
}

function wrapIndented(text, width) {
  return wrapIndentedTerminalLine(text, width)[0] ?? text;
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
  if (!record || isIntermediateToolStatus(record.status) || isSuccessfulToolStatus(record.status)) return '';
  if (record.status === 'completed_nonzero') return ` | completed · exit ${record.exit_code ?? 'nonzero'}`;
  if (record.reason_code === 'process_signal_exit') return ` | signal ${record.signal ?? 'unknown'}`;
  const reason = [record.reason_code, record.failure_reason].filter(Boolean).join(': ');
  return reason ? ` | ${reason}` : ` | ${record.status}`;
}

export function toolFailureText(record) {
  return [record?.reason_code, record?.failure_reason].filter(Boolean).join(': ');
}

/** Why: a failure's detail belongs in its own wrapped row under the call — asked and
 *  got read as adjacent blocks — rather than truncated into the single status line. */
export function failureGotRows(record, width) {
  if (!record || toolStatusSeverity(record.status) !== 'failure') return [];
  if (record.reason_code !== 'process_signal_exit' && !toolFailureText(record)) return [];
  const parts = [];
  if (record.reason_code === 'process_signal_exit') parts.push(`signal ${record.signal ?? 'unknown'}`);
  else parts.push(toolFailureText(record));
  return wrapTerminalLine(`got  ${parts.join(' | ')}`, width, '      ', '      ')
    .map((text) => ({ text, kind: 'tool_status:failure' }));
}

function resultDetail(record) {
  const values = [record.status === 'completed_nonzero' ? `completed · exit ${record.exit_code ?? 'nonzero'}` : record.status];
  if (Number.isFinite(record.elapsed_ms)) values.push(`${Math.round(record.elapsed_ms)} ms`);
  if (record.effect_certainty) values.push(`effect ${record.effect_certainty}`);
  if (record.observation_outcome) values.push(observationLabel(record.observation_outcome));
  if (record.diagnostic_outcome === 'stderr_present') values.push('stderr present');
  if (record.diagnostic_visibility === 'reduced_by_script') values.push('diagnostic visibility reduced');
  const failure = toolFailureText(record);
  if (failure) values.push(failure);
  return values.join(' | ');
}

/** The operator-facing outcome label for a live tool_status record — the single
 *  formatter for both the live row and the activity summary. */
export function toolStatusOutcome(record) {
  if (record.status === 'review_pending') return 'awaiting review';
  if (record.status === 'approved') return 'approved';
  if (record.status === 'running') return record.execution_phase === 'awaiting_authorization' ? 'awaiting Windows authorization' : 'running';
  if (record.status === 'completed_nonzero') return `completed · exit ${record.exit_code ?? 'nonzero'}`;
  if (record.status === 'succeeded' && record.observation_outcome) return observationLabel(record.observation_outcome);
  if (record.status === 'succeeded' && toolHasDiagnostics(record)) {
    const detail = [record.diagnostic_outcome === 'stderr_present' ? 'stderr present' : null,
      record.diagnostic_visibility === 'reduced_by_script' ? 'visibility reduced' : null].filter(Boolean);
    return `succeeded · ${detail.join(' · ')}`;
  }
  return `${record.status}${toolFailureSuffix(record)}`;
}

export function toolSymbol(status, observationOutcome = null, diagnostics = false) {
  if (!status) return '-';
  const severity = toolStatusSeverity(status);
  if (severity === 'pending') return '\u25cf';
  if (severity === 'running') return '+';
  if (severity === 'success') return observationOutcome ? '–' : diagnostics ? '!' : '\u2713';
  if (severity === 'warning') return '!';
  return 'X';
}

export function observationLabel(value) {
  return {
    no_matches: 'no matches', target_not_found: 'target not found', empty_directory: 'empty directory',
    target_not_git_repository: 'target is not a Git repository', connection_test_failed: 'connection test failed',
    no_turn_available: 'no turn available', no_failed_session: 'no failed session',
    no_durable_session: 'no durable session', turn_not_found: 'turn not found',
  }[value] ?? value;
}

function formatElapsed(elapsedMs) {
  return Number.isFinite(elapsedMs) ? ` | ${Math.round(elapsedMs)} ms` : '';
}
