// SPDX-License-Identifier: Apache-2.0
import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ContractError } from '../../ids.js';
import { DiagnosticBundle } from '../../diagnostic-bundle.js';
import { inspectDataPermissions } from '../../data-permissions.js';
import { PRODUCT_NAME, VERSION } from '../../product.js';
import { redactText } from '../../redaction.js';
import { summarizeOverviewProviders } from './overview.js';

export const DIAGNOSTICS_LIMITS = Object.freeze({
  maxIssues: 32,
  maxChecks: 16,
  maxMcpServers: 12,
  maxProfiles: 12,
  maxWarnings: 8,
  maxText: 240,
});

const BUNDLE_FILE = /^NotNativeAgent-support-[A-Za-z0-9._-]{1,140}\.zip$/u;
const PROVIDER_STATUSES = new Set(['ready', 'needs_setup', 'unavailable']);
const CHECK_STATUSES = new Set(['ready', 'warning', 'degraded', 'unavailable', 'unknown', 'disabled']);
const MCP_STATES = new Set([
  'connecting', 'authenticating', 'ready', 'reconnecting', 'degraded', 'failed', 'closed', 'disabled', 'restart_required',
]);

export async function buildDesktopDiagnostics(context) {
  const info = typeof context.info === 'function' ? context.info() : { name: 'NNA Desktop', version: VERSION };
  const sessions = context.host.list();
  const sessionSummary = summarizeDiagnosticsSessions(sessions);
  const [rawProviders, settingsResult, permission] = await Promise.all([
    summarizeOverviewProviders(context.providers),
    readProviderSettings(context.providers),
    safePermissions(context.paths.root),
  ]);
  const providers = sanitizeProviders(rawProviders);
  const scheduled = summarizeScheduled(context.scheduledTasks);
  const mcp = summarizeDiagnosticMcp(settingsResult.settings?.mcpServers);
  const checks = buildDiagnosticChecks({ providers, permission, mcp, sessions: sessionSummary, scheduled, info });
  const collected = collectDiagnosticIssues({
    providers, permission, settingsResult, scheduled, warnings: settingsResult.settings?.warnings,
  });
  const issues = collected.slice(0, DIAGNOSTICS_LIMITS.maxIssues);
  const status = issues.some((issue) => issue.severity === 'error')
    ? 'degraded' : issues.length > 0 ? 'warning' : 'ready';
  return {
    generatedAt: Date.now(),
    status,
    product: { name: boundedDiagnosticText(info?.name ?? 'NNA Desktop', 80), version: boundedDiagnosticText(info?.version ?? VERSION, 40) },
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    service: summarizeService(context, info, permission),
    sessions: sessionSummary,
    providers,
    mcp,
    scheduled,
    checks,
    issues,
    bounds: {
      maxIssues: DIAGNOSTICS_LIMITS.maxIssues,
      maxChecks: DIAGNOSTICS_LIMITS.maxChecks,
      maxMcpServers: DIAGNOSTICS_LIMITS.maxMcpServers,
      maxWarnings: DIAGNOSTICS_LIMITS.maxWarnings,
      issuesTruncated: collected.length > issues.length,
    },
  };
}

export async function createDesktopDiagnosticBundle(context, options = {}) {
  const session = resolveBundleSession(context, options.sessionId);
  const ctx = await context.host.ensureContext(session.id);
  const bundle = new DiagnosticBundle({
    engine: ctx.engine,
    supportRoot: context.paths.support,
    sessions: [{ id: session.id, engine: ctx.engine }],
    activeSessionId: session.id,
  });
  const created = await bundle.create();
  const filename = basename(created.path);
  return {
    bundle: {
      filename,
      bytes: created.bytes,
      savedPath: boundedDiagnosticText(created.path, 400),
      downloadUrl: `/api/diagnostics/bundle?name=${encodeURIComponent(filename)}`,
      manifest: created.manifest,
      session: { id: boundedDiagnosticText(session.id, 120), title: boundedDiagnosticText(session.title, 200) },
    },
  };
}

export function validateDiagnosticBundleRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError('desktop_bundle_request_invalid', 'support bundle request must be an object');
  }
  if (Object.keys(body).some((key) => key !== 'sessionId')) {
    throw new ContractError('desktop_bundle_request_invalid', 'support bundle request contains an unknown field');
  }
  if (body.sessionId === undefined || body.sessionId === null) return { sessionId: null };
  if (typeof body.sessionId !== 'string' || body.sessionId.length === 0 || body.sessionId.length > 200) {
    throw new ContractError('desktop_bundle_request_invalid', 'sessionId must be a non-empty identifier');
  }
  return { sessionId: body.sessionId };
}

export async function resolveDiagnosticBundleFile(context, name) {
  if (typeof name !== 'string' || !BUNDLE_FILE.test(name)) {
    throw new ContractError('desktop_bundle_name_invalid', 'support bundle name is invalid');
  }
  const filePath = join(context.paths.support, name);
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new ContractError('desktop_bundle_missing', 'support bundle was not found');
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new ContractError('desktop_bundle_invalid', 'support bundle is not a regular file');
  }
  return Object.freeze({ path: filePath, name, bytes: info.size });
}

function resolveBundleSession(context, requestedId) {
  const sessions = context.sessions.list();
  if (requestedId !== null && requestedId !== undefined) {
    if (!context.sessions.has(requestedId)) {
      throw new ContractError('desktop_session_missing', 'session was not found');
    }
    return context.sessions.get(requestedId);
  }
  if (sessions.length === 0) {
    throw new ContractError('desktop_bundle_session_required', 'open or create a session before exporting a support bundle');
  }
  const ordered = [...sessions].sort((left, right) => activityTime(right) - activityTime(left));
  return ordered.find((session) => !Number.isSafeInteger(session.archivedAt)) ?? ordered[0];
}

function summarizeDiagnosticsSessions(sessions) {
  const summary = {
    total: sessions.length,
    archived: 0,
    drafts: 0,
    running: 0,
    waiting: 0,
    waitingOnOperator: 0,
    unread: 0,
    attentionError: 0,
  };
  for (const session of sessions) {
    if (Number.isSafeInteger(session?.archivedAt)) summary.archived += 1;
    if (session?.draft === true) summary.drafts += 1;
    if (session?.unread === true) summary.unread += 1;
    if (session?.status === 'running') summary.running += 1;
    if (session?.status === 'waiting') summary.waiting += 1;
    if (session?.status === 'waiting' || (Array.isArray(session?.waiting) && session.waiting.length > 0)) {
      summary.waitingOnOperator += 1;
    }
    if (session?.attention?.kind === 'error') summary.attentionError += 1;
  }
  return summary;
}

function summarizeService(context, info, permission) {
  const startedAt = Number.isSafeInteger(info?.startedAt) ? info.startedAt : null;
  return {
    name: boundedDiagnosticText(info?.name ?? 'NNA Desktop', 80),
    instanceId: boundedDiagnosticText(info?.instanceId ?? '', 120),
    startedAt,
    uptimeMs: startedAt === null ? null : Math.max(0, Date.now() - startedAt),
    dataRoot: boundedDiagnosticText(context.paths.root, 260),
    dataPermissions: permissionSummary(permission),
  };
}

function permissionSummary(permission) {
  const status = CHECK_STATUSES.has(permission?.status) ? permission.status : 'unknown';
  return {
    status,
    mode: boundedDiagnosticText(permission?.mode ?? '', 20) || null,
    code: boundedDiagnosticText(permission?.code ?? '', 80) || null,
    warning: boundedDiagnosticText(permission?.warning ?? '', DIAGNOSTICS_LIMITS.maxText) || null,
  };
}

async function safePermissions(root) {
  try {
    return await inspectDataPermissions(root);
  } catch (error) {
    return {
      status: 'degraded',
      code: boundedDiagnosticText(error?.code ?? 'permission_check_failed', 80),
      warning: 'data-root permissions could not be inspected',
    };
  }
}

async function readProviderSettings(providerService) {
  try {
    const settings = await providerService.settings();
    return { settings, error: null };
  } catch (error) {
    return { settings: null, error: boundedFailure(error, 'provider_settings_unavailable') };
  }
}

function sanitizeProviders(summary) {
  const status = PROVIDER_STATUSES.has(summary?.status) ? summary.status : 'unavailable';
  const profiles = Array.isArray(summary?.profiles) ? summary.profiles : [];
  return {
    available: summary?.available === true,
    status,
    providerless: summary?.providerless === true,
    primary: summary?.primary ? {
      providerId: boundedDiagnosticText(summary.primary.providerId, 160),
      model: boundedDiagnosticText(summary.primary.model, 160),
    } : null,
    profileCount: safeCount(summary?.profileCount),
    profiles: profiles.slice(0, DIAGNOSTICS_LIMITS.maxProfiles).map((profile) => ({
      providerId: boundedDiagnosticText(profile?.providerId, 160),
      name: boundedDiagnosticText(profile?.name, 160),
      model: boundedDiagnosticText(profile?.model, 160),
      active: profile?.active === true,
    })),
    profilesTruncated: summary?.profilesTruncated === true || profiles.length > DIAGNOSTICS_LIMITS.maxProfiles,
    error: summary?.error ? {
      code: boundedDiagnosticText(summary.error.code ?? '', 80) || 'provider_configuration_unavailable',
      message: boundedDiagnosticText(summary.error.message ?? '', DIAGNOSTICS_LIMITS.maxText),
    } : null,
  };
}

function summarizeDiagnosticMcp(configInput) {
  const configs = Array.isArray(configInput) ? configInput : [];
  const all = configs.map((server) => ({
    id: boundedDiagnosticText(server?.id ?? '', 64),
    transport: server?.transport === 'stdio' ? 'stdio' : 'http',
    enabled: server?.enabled !== false,
    trusted: server?.trusted === true,
    state: mcpState(server),
  }));
  return {
    total: all.length,
    enabled: all.filter((server) => server.enabled).length,
    trusted: all.filter((server) => server.enabled && server.trusted).length,
    truncated: all.length > DIAGNOSTICS_LIMITS.maxMcpServers,
    servers: all.slice(0, DIAGNOSTICS_LIMITS.maxMcpServers),
  };
}

function mcpState(server) {
  if (server?.enabled === false) return 'disabled';
  return MCP_STATES.has(server?.state) ? server.state : 'configured';
}

function summarizeScheduled(scheduledTasks) {
  const tasks = typeof scheduledTasks?.list === 'function' ? safeTaskList(scheduledTasks) : [];
  const enabled = tasks.filter((task) => task?.enabled === true).length;
  return {
    total: tasks.length,
    enabled,
    paused: tasks.length - enabled,
    errors: tasks.filter((task) => task?.lastStatus === 'error').length,
    tickError: boundedDiagnosticText(scheduledTasks?.tickError ?? '', DIAGNOSTICS_LIMITS.maxText) || null,
  };
}

function safeTaskList(scheduledTasks) {
  try {
    const tasks = scheduledTasks.list();
    return Array.isArray(tasks) ? tasks : [];
  } catch {
    return [];
  }
}

function buildDiagnosticChecks(input) {
  const checks = [
    check('service', 'Loopback service', 'ready', `${input.info?.name ?? 'NNA Desktop'} ${input.info?.version ?? VERSION}`),
    check('data_root', 'Data root permissions', input.permission?.status ?? 'unknown', permissionDetail(input.permission)),
    check('providers', 'Provider configuration', providerCheckStatus(input.providers), providerCheckDetail(input.providers)),
    check('mcp', 'MCP servers', mcpCheckStatus(input.mcp), mcpCheckDetail(input.mcp)),
    check('sessions', 'Sessions', input.sessions.attentionError > 0 ? 'warning' : 'ready',
      `${input.sessions.total} total · ${input.sessions.running} running · ${input.sessions.waiting} waiting`),
    check('scheduled_tasks', 'Scheduled tasks', input.scheduled.errors > 0 || input.scheduled.tickError ? 'warning' : 'ready',
      `${input.scheduled.enabled} enabled · ${input.scheduled.total} total · ${input.scheduled.errors} failed`),
  ];
  return checks.slice(0, DIAGNOSTICS_LIMITS.maxChecks).map((item) => ({
    ...item,
    status: CHECK_STATUSES.has(item.status) ? item.status : 'unknown',
    detail: boundedDiagnosticText(item.detail, DIAGNOSTICS_LIMITS.maxText),
  }));
}

function check(id, label, status, detail) {
  return { id, label, status, detail };
}

function permissionDetail(permission) {
  if (permission?.warning) return permission.warning;
  if (permission?.mode) return `mode ${permission.mode}`;
  return permission?.status ?? 'unknown';
}

function providerCheckStatus(providers) {
  if (providers.available === false) return 'unavailable';
  return providers.status === 'needs_setup' ? 'warning' : 'ready';
}

function providerCheckDetail(providers) {
  if (providers.available === false) return providers.error?.message || 'Provider configuration is unavailable.';
  if (providers.status === 'needs_setup') return 'Choose a primary provider and model in Settings.';
  if (providers.primary) return `${providers.primary.providerId} / ${providers.primary.model} · ${providers.profileCount} profiles`;
  return 'Primary route configured.';
}

function mcpCheckStatus(mcp) {
  if (mcp.total === 0) return 'ready';
  if (mcp.enabled === 0) return 'disabled';
  return 'ready';
}

function mcpCheckDetail(mcp) {
  if (mcp.total === 0) return 'No MCP servers configured.';
  return `${mcp.enabled} enabled · ${mcp.trusted} trusted · ${mcp.total} configured`;
}

function collectDiagnosticIssues(input) {
  const issues = [];
  if (input.providers.available === false) {
    issues.push(issue('error', 'provider', input.providers.error?.code ?? 'provider_configuration_unavailable',
      input.providers.error?.message || 'Provider configuration is unavailable.'));
  } else if (input.providers.status === 'needs_setup') {
    issues.push(issue('warning', 'provider', 'provider_setup_required',
      'No primary provider and model are configured.'));
  }
  if (input.settingsResult.error && input.providers.available !== false) {
    issues.push(issue('warning', 'provider', input.settingsResult.error.code, input.settingsResult.error.message));
  }
  if (input.permission?.status === 'degraded') {
    issues.push(issue('warning', 'storage', input.permission.code ?? 'data_root_permissions_degraded',
      input.permission.warning ?? 'Data root permissions are degraded.'));
  }
  const warnings = Array.isArray(input.warnings) ? input.warnings.slice(0, DIAGNOSTICS_LIMITS.maxWarnings) : [];
  for (const warning of warnings) {
    issues.push(issue('warning', 'provider', 'provider_configuration_warning', warningText(warning)));
  }
  if (input.scheduled.errors > 0) {
    issues.push(issue('warning', 'scheduled_tasks', 'scheduled_tasks_failed',
      `${input.scheduled.errors} scheduled ${input.scheduled.errors === 1 ? 'task' : 'tasks'} last run failed.`));
  }
  if (input.scheduled.tickError) {
    issues.push(issue('warning', 'scheduled_tasks', 'scheduled_tick_failed', input.scheduled.tickError));
  }
  return issues;
}

function issue(severity, scope, code, message) {
  return {
    severity,
    scope,
    code: boundedDiagnosticText(code, 80) || 'diagnostic_issue',
    message: boundedDiagnosticText(message, DIAGNOSTICS_LIMITS.maxText, true),
  };
}

function warningText(warning) {
  if (typeof warning === 'string') return warning;
  if (warning && typeof warning === 'object') {
    const code = typeof warning.code === 'string' ? warning.code : '';
    const message = typeof warning.message === 'string' ? warning.message : '';
    if (code || message) return [code, message].filter(Boolean).join(': ');
    try {
      return JSON.stringify(warning);
    } catch {
      return 'Configuration warning';
    }
  }
  return String(warning ?? 'Configuration warning');
}

function boundedFailure(error, fallbackCode) {
  const code = boundedDiagnosticText(typeof error?.code === 'string' && error.code ? error.code : fallbackCode, 80);
  const message = boundedDiagnosticText(
    typeof error?.message === 'string' && error.message ? error.message : 'Provider settings are unavailable.',
    DIAGNOSTICS_LIMITS.maxText,
  );
  return { code, message };
}

export function boundedDiagnosticText(value, maximum = DIAGNOSTICS_LIMITS.maxText, collapse = false) {
  if (typeof value !== 'string' || value.length === 0) return '';
  const limit = Number.isSafeInteger(maximum) && maximum > 0 ? maximum : DIAGNOSTICS_LIMITS.maxText;
  const source = value.length > limit + 64 ? value.slice(0, limit + 64) : value;
  let text = redactText(source).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '');
  text = collapse ? text.replace(/\s+/gu, ' ').trim() : text.trim();
  return text.length > limit ? `${[...text].slice(0, limit - 1).join('')}…` : text;
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function activityTime(session) {
  if (Number.isSafeInteger(session?.lastActivityAt)) return session.lastActivityAt;
  if (Number.isSafeInteger(session?.updatedAt)) return session.updatedAt;
  return 0;
}
