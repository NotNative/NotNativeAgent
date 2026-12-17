// SPDX-License-Identifier: Apache-2.0
const TOKEN_KEYS = Object.freeze({
  input: ['prompt_tokens', 'input_tokens'],
  output: ['completion_tokens', 'output_tokens'],
  reasoning: ['reasoning_tokens', 'reasoningTokens'],
  cacheRead: ['cache_read_tokens', 'cacheReadTokens', 'prompt_cache_hit_tokens', 'cached_tokens'],
  cacheWrite: ['cache_write_tokens', 'cacheWriteTokens', 'cache_creation_input_tokens'],
  total: ['total_tokens', 'totalTokens'],
});

const MCP_STATE_LABELS = new Map([
  ['restart_required', 'Restart required'],
  ['connecting', 'Connecting'],
  ['authenticating', 'Authenticating'],
  ['reconnecting', 'Reconnecting'],
  ['ready', 'Ready'],
  ['degraded', 'Degraded'],
  ['failed', 'Failed'],
  ['closed', 'Closed'],
  ['disabled', 'Disabled'],
]);

export function tokenBreakdown(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const input = firstNonNegative(usage, TOKEN_KEYS.input);
  const output = firstNonNegative(usage, TOKEN_KEYS.output);
  const reasoning = firstNonNegative(usage, TOKEN_KEYS.reasoning)
    ?? nestedNonNegative(usage, 'completion_tokens_details', 'reasoning_tokens');
  const cacheRead = firstNonNegative(usage, TOKEN_KEYS.cacheRead)
    ?? nestedNonNegative(usage, 'prompt_tokens_details', 'cached_tokens')
    ?? firstNonNegative(usage, ['cache_read_input_tokens']);
  const cacheWrite = firstNonNegative(usage, TOKEN_KEYS.cacheWrite);
  const reportedTotal = firstNonNegative(usage, TOKEN_KEYS.total);
  const values = [input, output, reasoning, cacheRead, cacheWrite, reportedTotal];
  if (values.every((value) => value === null)) return null;
  const promptInput = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  const cacheHitPercent = promptInput > 0 && cacheRead !== null
    ? Math.round((cacheRead / promptInput) * 1000) / 10 : null;
  return {
    input: input ?? 0,
    output: output ?? 0,
    reasoning: reasoning ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
    total: reportedTotal ?? ((input ?? 0) + (output ?? 0)),
    cacheHitPercent,
  };
}

export function outcomeTokenBreakdown(outcome) {
  if (!outcome || typeof outcome !== 'object') return null;
  return tokenBreakdown(outcome.usage);
}

export function tokenSummaryText(tokens) {
  if (!tokens) return 'not reported';
  const parts = [`${formatCount(tokens.input)} in`, `${formatCount(tokens.output)} out`];
  if (tokens.reasoning > 0) parts.push(`${formatCount(tokens.reasoning)} reasoning`);
  if (tokens.cacheRead > 0 || tokens.cacheWrite > 0) {
    parts.push(`cache ${formatCount(tokens.cacheRead)} read / ${formatCount(tokens.cacheWrite)} write`);
  }
  if (tokens.cacheHitPercent !== null) parts.push(`${tokens.cacheHitPercent.toFixed(1)}% hit`);
  return parts.join(' · ');
}

export function contextSourcesSummaryText(sources, options = {}) {
  if (options.error && !sources) return `Unavailable: ${options.error}`;
  if (options.loading && !sources) return 'Loading context sources…';
  if (!sources) return 'Not loaded';
  const summary = sources.summary ?? {};
  const parts = [
    countLabel(summary.turnsLoaded ?? 0, 'turn'),
    countLabel(summary.toolCalls ?? 0, 'tool call'),
    countLabel(summary.filesRead ?? 0, 'file read'),
  ];
  if ((summary.attachments ?? 0) > 0) parts.push(countLabel(summary.attachments, 'attachment'));
  if ((summary.skillsLoaded ?? 0) > 0) parts.push(countLabel(summary.skillsLoaded, 'skill load'));
  if ((summary.subagents ?? 0) > 0) parts.push(countLabel(summary.subagents, 'subagent'));
  const mcpReady = summary.mcpReady ?? 0;
  const mcpTotal = summary.mcpTotal ?? 0;
  parts.push(`MCP ${mcpReady}/${mcpTotal}`);
  return parts.join(' · ');
}

export function turnSourceSummaryText(turn) {
  const counts = turn?.counts ?? {};
  const parts = [];
  if ((counts.filesRead ?? 0) > 0) parts.push(countLabel(counts.filesRead, 'file'));
  if ((counts.toolCalls ?? 0) > 0) parts.push(countLabel(counts.toolCalls, 'tool'));
  if ((counts.attachments ?? 0) > 0) parts.push(countLabel(counts.attachments, 'attachment'));
  if ((counts.skills ?? 0) > 0) parts.push(countLabel(counts.skills, 'skill'));
  if ((counts.subagents ?? 0) > 0) parts.push(countLabel(counts.subagents, 'subagent'));
  return parts.join(' · ') || 'No context sources';
}

export function turnHasSources(turn) {
  const counts = turn?.counts ?? {};
  return (counts.toolCalls ?? 0) > 0 || (counts.filesRead ?? 0) > 0 || (counts.attachments ?? 0) > 0
    || (counts.skills ?? 0) > 0 || (counts.subagents ?? 0) > 0;
}

export function mcpStateLabel(state) {
  return MCP_STATE_LABELS.get(state) ?? 'Restart required';
}

export function mcpStateTone(state) {
  if (state === 'ready') return 'success';
  if (state === 'failed') return 'error';
  if (['degraded', 'connecting', 'authenticating', 'reconnecting'].includes(state)) return 'warning';
  return 'subtle';
}

export function workspaceLabel(session) {
  if (session?.worktree?.branch) return `Worktree · ${session.worktree.branch}`;
  if (typeof session?.directory === 'string' && session.directory) return session.directory;
  return '—';
}

function firstNonNegative(source, keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  return null;
}

function nestedNonNegative(source, parentKey, key) {
  const parent = source?.[parentKey];
  const value = parent && typeof parent === 'object' ? parent[key] : null;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function formatCount(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function countLabel(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
