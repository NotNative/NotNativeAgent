// SPDX-License-Identifier: Apache-2.0
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { restoreSessionRecords } from '../../persistence/session-history.js';
import { recoverJournal } from '../../store.js';

export const OVERVIEW_RECENT_LIMIT = 8;
const MAX_PROVIDER_PROFILES = 12;
const MAX_USAGE_SESSIONS = 24;
const MAX_JOURNAL_BYTES = 8_388_608;
const MAX_TOTAL_JOURNAL_BYTES = 16_777_216;
const MAX_ERROR_CHARS = 240;
const MAX_FIELD_CHARS = 160;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/u;
const POSTURES = new Set(['prompt', 'auto-review', 'unattended']);
const ATTENTION_KINDS = new Set(['ready', 'waiting', 'error']);

export async function buildDesktopOverview(context) {
  const described = context.host.list();
  return {
    generatedAt: Date.now(),
    sessions: summarizeOverviewSessions(described),
    recent: recentOverviewSessions(described),
    projects: summarizeOverviewProjects(context.projects?.list?.() ?? []),
    providers: await summarizeOverviewProviders(context.providers),
    usage: await summarizeOverviewUsage(described, context.paths?.sessions),
    scheduled: summarizeOverviewScheduled(context.scheduledTasks?.list?.() ?? []),
  };
}

export function summarizeOverviewSessions(sessions) {
  const summary = {
    total: sessions.length,
    archived: 0,
    drafts: 0,
    running: 0,
    waiting: 0,
    idle: 0,
    waitingOnOperator: 0,
    permissionWaiting: 0,
    questionWaiting: 0,
    unread: 0,
    attentionReady: 0,
    attentionWaiting: 0,
    attentionError: 0,
    reviewPostures: { prompt: 0, 'auto-review': 0, unattended: 0 },
  };
  for (const session of sessions) {
    const status = sessionStatus(session);
    summary[status] += 1;
    if (isArchived(session)) summary.archived += 1;
    if (session.draft === true) summary.drafts += 1;
    if (session.unread === true) summary.unread += 1;
    const waiting = Array.isArray(session.waiting) ? session.waiting : [];
    if (status === 'waiting' || waiting.length > 0) summary.waitingOnOperator += 1;
    for (const item of waiting) {
      if (item?.kind === 'permission') summary.permissionWaiting += 1;
      else if (item?.kind === 'question') summary.questionWaiting += 1;
    }
    const attention = session.attention?.kind;
    if (attention === 'ready') summary.attentionReady += 1;
    else if (attention === 'waiting') summary.attentionWaiting += 1;
    else if (attention === 'error') summary.attentionError += 1;
    summary.reviewPostures[normalizePosture(session.reviewPosture)] += 1;
  }
  return summary;
}

export function recentOverviewSessions(sessions) {
  return sessions
    .filter((session) => !isArchived(session))
    .sort((left, right) => activityTime(right) - activityTime(left)
      || String(left.id).localeCompare(String(right.id)))
    .slice(0, OVERVIEW_RECENT_LIMIT)
    .map(recentSessionRow);
}

function recentSessionRow(session) {
  const worktree = session.worktree && typeof session.worktree === 'object'
    ? { branch: boundedText(session.worktree.branch, MAX_FIELD_CHARS) } : null;
  return {
    id: boundedText(session.id, 200),
    title: boundedText(session.title, 200),
    destination: session.destination ?? { kind: 'chats' },
    status: sessionStatus(session),
    waitingCount: Array.isArray(session.waiting) ? session.waiting.length : 0,
    unread: session.unread === true,
    attentionKind: ATTENTION_KINDS.has(session.attention?.kind) ? session.attention.kind : null,
    workState: session.workState === 'done' ? 'done' : 'open',
    draft: session.draft === true,
    reviewPosture: normalizePosture(session.reviewPosture),
    worktree,
    lastActivityAt: activityTime(session),
  };
}

export async function summarizeOverviewProviders(providerService) {
  try {
    const listed = await providerService.list();
    const profiles = (Array.isArray(listed?.profiles) ? listed.profiles : [])
      .map(providerProfileRow);
    const primary = {
      providerId: boundedText(listed?.primary?.providerId, MAX_FIELD_CHARS) || null,
      model: boundedText(listed?.primary?.model, MAX_FIELD_CHARS) || null,
    };
    const providerless = listed?.providerless === true || profiles.length === 0;
    const configured = Boolean(primary.providerId && primary.model);
    return {
      available: true,
      status: configured && !providerless ? 'ready' : 'needs_setup',
      providerless,
      primary: configured ? primary : null,
      profileCount: profiles.length,
      profiles: profiles.slice(0, MAX_PROVIDER_PROFILES),
      profilesTruncated: profiles.length > MAX_PROVIDER_PROFILES,
      error: null,
    };
  } catch (error) {
    return {
      available: false,
      status: 'unavailable',
      providerless: true,
      primary: null,
      profileCount: 0,
      profiles: [],
      profilesTruncated: false,
      error: boundedFailure(error),
    };
  }
}

function providerProfileRow(profile) {
  const providerId = boundedText(profile?.providerId ?? profile?.profile_id, MAX_FIELD_CHARS);
  return {
    providerId,
    name: boundedText(profile?.displayName ?? profile?.display_name ?? providerId, MAX_FIELD_CHARS),
    model: boundedText(profile?.model, MAX_FIELD_CHARS),
    active: profile?.active === true,
  };
}

export async function summarizeOverviewUsage(sessions, sessionsRoot) {
  const result = {
    available: false,
    scannedSessions: 0,
    sessionsWithUsage: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedTokens: 0,
    truncated: false,
  };
  if (typeof sessionsRoot !== 'string' || !sessionsRoot) return result;
  const ordered = [...sessions]
    .filter((session) => !isArchived(session))
    .sort((left, right) => activityTime(right) - activityTime(left));
  const candidates = ordered.slice(0, MAX_USAGE_SESSIONS);
  let totalBytes = 0;
  let truncated = ordered.length > candidates.length;
  for (const session of candidates) {
    const journal = await readUsageOutcome(session.id, sessionsRoot, totalBytes);
    if (journal.truncated) truncated = true;
    if (!journal.read) continue;
    totalBytes += journal.bytes;
    result.scannedSessions += 1;
    const counts = usageCounts(journal.outcome);
    if (!counts) continue;
    result.sessionsWithUsage += 1;
    result.promptTokens = safeAdd(result.promptTokens, counts.promptTokens);
    result.completionTokens = safeAdd(result.completionTokens, counts.completionTokens);
    result.totalTokens = safeAdd(result.totalTokens, counts.totalTokens);
    result.estimatedTokens = safeAdd(result.estimatedTokens, counts.estimatedTokens);
  }
  result.available = result.sessionsWithUsage > 0;
  result.truncated = truncated;
  return result;
}

async function readUsageOutcome(sessionId, sessionsRoot, totalBytes) {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID.test(sessionId)) {
    return { read: false, truncated: false, bytes: 0, outcome: null };
  }
  const journalPath = join(sessionsRoot, `${sessionId}.journal.ndjson`);
  let info;
  try {
    info = await stat(journalPath);
  } catch (error) {
    return { read: false, truncated: error?.code !== 'ENOENT', bytes: 0, outcome: null };
  }
  if (!info.isFile()) return { read: false, truncated: false, bytes: 0, outcome: null };
  if (info.size > MAX_JOURNAL_BYTES || totalBytes + info.size > MAX_TOTAL_JOURNAL_BYTES) {
    return { read: false, truncated: true, bytes: 0, outcome: null };
  }
  try {
    const recovered = await recoverJournal(journalPath, { maxBytes: MAX_JOURNAL_BYTES });
    const restored = restoreSessionRecords(recovered.records);
    return { read: true, truncated: false, bytes: info.size, outcome: restored.latestTurnOutcome ?? null };
  } catch {
    return { read: true, truncated: true, bytes: info.size, outcome: null };
  }
}

function usageCounts(outcome) {
  if (!outcome || typeof outcome !== 'object') return null;
  const usage = outcome.usage && typeof outcome.usage === 'object' ? outcome.usage : {};
  const accounting = outcome.token_accounting && typeof outcome.token_accounting === 'object'
    ? outcome.token_accounting : {};
  const prompt = safeCount(usage.prompt_tokens ?? usage.input_tokens ?? accounting.accounted_input_tokens);
  const completion = safeCount(usage.completion_tokens ?? usage.output_tokens ?? accounting.accounted_output_tokens);
  let total = safeCount(usage.total_tokens ?? usage.totalTokens ?? accounting.measured_total_tokens
    ?? accounting.accounted_total_tokens);
  if (total === 0) total = safeAdd(prompt, completion);
  const estimated = safeCount(accounting.estimated_unreported_tokens);
  if (total === 0 && prompt === 0 && completion === 0 && estimated === 0) return null;
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total, estimatedTokens: estimated };
}

function summarizeOverviewProjects(projects) {
  return {
    total: projects.length,
    trusted: projects.filter((project) => project?.trusted !== false).length,
  };
}

function summarizeOverviewScheduled(tasks) {
  const enabled = tasks.filter((task) => task?.enabled === true).length;
  return {
    total: tasks.length,
    enabled,
    paused: tasks.length - enabled,
    errors: tasks.filter((task) => task?.lastStatus === 'error').length,
  };
}

function sessionStatus(session) {
  if (session?.status === 'waiting') return 'waiting';
  if (session?.status === 'running') return 'running';
  return 'idle';
}

function normalizePosture(value) {
  return POSTURES.has(value) ? value : 'auto-review';
}

function isArchived(session) {
  return Number.isSafeInteger(session?.archivedAt);
}

function activityTime(session) {
  if (Number.isSafeInteger(session?.lastActivityAt)) return session.lastActivityAt;
  if (Number.isSafeInteger(session?.updatedAt)) return session.updatedAt;
  return 0;
}

function boundedText(value, maximum) {
  if (typeof value !== 'string') return '';
  return value.length > maximum ? value.slice(0, maximum) : value;
}

function boundedFailure(error) {
  const code = boundedText(typeof error?.code === 'string' ? error.code : 'desktop_request_failed', 80);
  const raw = typeof error?.message === 'string' && error.message ? error.message : 'Provider configuration is unavailable.';
  return { code, message: boundedText(raw, MAX_ERROR_CHARS) };
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function safeAdd(left, right) {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}
