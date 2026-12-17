// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatRelative, formatNumber } from './dom.js';
import { destinationLabel } from './state.js';

const MAX_PROFILE_ROWS = 8;

export function overviewProviderHealth(overview, connection) {
  const service = connection === 'connected'
    ? { label: 'Connected', tone: 'success' }
    : connection === 'reconnecting'
      ? { label: 'Reconnecting', tone: 'warning' }
      : { label: 'Connecting', tone: 'subtle' };
  const providers = overview?.providers;
  if (!providers || providers.available === false) {
    return {
      service,
      provider: {
        label: 'Unavailable',
        tone: 'warning',
        detail: providers?.error?.message ?? 'Provider configuration is unavailable.',
      },
    };
  }
  if (providers.status === 'needs_setup' || providers.providerless === true) {
    return {
      service,
      provider: {
        label: 'Needs setup',
        tone: 'warning',
        detail: providers.profileCount > 0
          ? 'Choose a primary provider and model in Settings.'
          : 'Add a provider connection in Settings to send prompts.',
      },
    };
  }
  return {
    service,
    provider: {
      label: 'Ready',
      tone: 'success',
      detail: providers.primary ? `${providers.primary.providerId} / ${providers.primary.model}` : 'Primary route configured.',
    },
  };
}

export function recentSessionStatus(session) {
  if (session?.status === 'running') return { label: 'Running', tone: 'info' };
  if (session?.status === 'waiting' || session?.waitingCount > 0) return { label: 'Waiting on you', tone: 'warning' };
  if (session?.attentionKind === 'error') return { label: 'Needs attention', tone: 'error' };
  if (session?.draft === true) return { label: 'Draft', tone: 'subtle' };
  if (session?.attentionKind === 'ready' || session?.unread === true) return { label: 'Unread', tone: 'info' };
  return { label: 'Idle', tone: 'subtle' };
}

export function renderOverview(container, app) {
  const { state } = app;
  const overview = state.overview ?? {};
  if (overview.error && !overview.data) {
    mount(container, h('div', { class: 'view-state error' },
      icon('alert', 22),
      h('strong', null, 'Overview is unavailable'),
      h('p', null, overview.error),
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.loadOverview(true) },
      }, icon('refresh', 13), 'Retry')));
    return;
  }
  if (!overview.data) {
    mount(container, h('div', { class: 'view-state' },
      h('span', { class: 'spinner' }),
      'Loading workspace overview…'));
    return;
  }
  const data = overview.data;
  const header = h('div', { class: 'view-head' },
    h('div', null,
      h('h2', null, 'Workspace overview'),
      h('p', null, 'What is running, waiting, and configured across your local NNA workspace.')),
    h('button', {
      class: 'button secondary small', type: 'button',
      on: { click: () => void app.actions.loadOverview(true) },
    }, icon('refresh', 13), 'Refresh'));
  const stale = overview.error
    ? h('div', { class: 'callout warning overview-error' }, icon('alert', 15),
      h('div', null, h('strong', null, 'Refresh failed.'), h('p', null, overview.error)))
    : null;
  const sessions = data.sessions ?? {};
  mount(container, h('div', { class: 'view-scroll overview' },
    header,
    stale,
    h('div', { class: 'stat-grid' },
      statCard('Sessions', String(sessions.total ?? 0)),
      statCard('Running', String(sessions.running ?? 0)),
      statCard('Waiting on you', String(sessions.waitingOnOperator ?? 0)),
      statCard('Unread', String(sessions.unread ?? 0))),
    h('div', { class: 'overview-grid' },
      renderQuickActions(app),
      renderHealthCard(app, data),
      renderReviewCard(sessions),
      renderUsageCard(data.usage ?? {}),
      renderWorkspaceCard(data),
      renderRecentCard(app, data.recent ?? []))));
}

function renderQuickActions(app) {
  return h('div', { class: 'view-card overview-actions-card' },
    h('h3', null, 'Quick actions'),
    h('p', { class: 'muted' }, 'Start work or reach configuration without leaving the workspace.'),
    h('div', { class: 'overview-quick-actions' },
      h('button', {
        class: 'button primary small', type: 'button',
        on: { click: () => void app.actions.openNewSession(null) },
      }, icon('plus', 14), 'New session'),
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.openNewSession('chats') },
      }, icon('chat', 14), 'New chat'),
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => app.actions.openAddProjectDialog() },
      }, icon('folder', 14), 'Add project'),
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.openScheduledTasks() },
      }, icon('clock', 14), 'Scheduled tasks'),
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => app.actions.openSettings() },
      }, icon('settings', 14), 'Settings')));
}

function renderHealthCard(app, data) {
  const providers = data.providers ?? {};
  const health = overviewProviderHealth(data, app.state.connection);
  const profiles = Array.isArray(providers.profiles) ? providers.profiles : [];
  const rows = profiles.slice(0, MAX_PROFILE_ROWS).map((profile) => h('div', { class: 'overview-provider-row' },
    icon('bot', 13),
    h('span', { class: 'overview-provider-name' }, profile.name || profile.providerId || 'Provider'),
    h('span', { class: 'overview-provider-model' }, profile.model || ''),
    profile.active ? h('span', { class: 'badge success' }, 'Active') : null));
  return h('div', { class: 'view-card overview-health-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Service and providers'),
      h('span', { class: `badge ${health.provider.tone}` }, health.provider.label)),
    h('div', { class: 'key-values' },
      keyValue('Service connection', h('span', { class: `badge ${health.service.tone}` }, health.service.label)),
      keyValue('Provider configuration', health.provider.detail),
      keyValue('Primary route', providers.primary
        ? `${providers.primary.providerId} / ${providers.primary.model}` : 'Not configured'),
      keyValue('Provider profiles', String(providers.profileCount ?? 0))),
    rows.length > 0 ? h('div', { class: 'overview-provider-list' }, rows) : null,
    providers.profilesTruncated ? h('p', { class: 'muted small' }, 'Showing the first provider profiles.') : null,
    h('div', { class: 'overview-card-actions' },
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => app.actions.openSettings('providers') },
      }, icon('settings', 13), 'Configure providers'),
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.openDiagnostics() },
      }, icon('alert', 13), 'Diagnostics')));
}

function renderReviewCard(sessions) {
  const postures = sessions.reviewPostures ?? {};
  return h('div', { class: 'view-card overview-review-card' },
    h('h3', null, 'Waiting and review'),
    h('div', { class: 'key-values' },
      keyValue('Waiting on you', String(sessions.waitingOnOperator ?? 0)),
      keyValue('Approval requests', String(sessions.permissionWaiting ?? 0)),
      keyValue('Questions', String(sessions.questionWaiting ?? 0)),
      keyValue('Running', String(sessions.running ?? 0)),
      keyValue('Review posture · Prompt', String(postures.prompt ?? 0)),
      keyValue('Review posture · Auto-review', String(postures['auto-review'] ?? 0)),
      keyValue('Review posture · Unattended', String(postures.unattended ?? 0))));
}

function renderUsageCard(usage) {
  if (usage.available !== true) {
    return h('div', { class: 'view-card overview-usage-card' },
      h('h3', null, 'Token usage'),
      h('p', { class: 'muted' }, 'No token usage is recorded in the bounded recent-session journal scan.'));
  }
  const rows = [
    keyValue('Total tokens', formatNumber(usage.totalTokens ?? 0)),
    keyValue('Prompt tokens', formatNumber(usage.promptTokens ?? 0)),
    keyValue('Completion tokens', formatNumber(usage.completionTokens ?? 0)),
  ];
  if ((usage.estimatedTokens ?? 0) > 0) {
    rows.push(keyValue('Estimated unreported tokens', formatNumber(usage.estimatedTokens)));
  }
  rows.push(keyValue('Measured sessions', `${usage.sessionsWithUsage ?? 0} of ${usage.scannedSessions ?? 0}`));
  return h('div', { class: 'view-card overview-usage-card' },
    h('h3', null, 'Token usage'),
    h('p', { class: 'muted' }, 'Latest recorded outcome per session in the bounded recent journal scan.'),
    h('div', { class: 'key-values' }, rows),
    usage.truncated ? h('p', { class: 'muted small' }, 'The overview scan reached its session or byte bound.') : null);
}

function renderWorkspaceCard(data) {
  const projects = data.projects ?? {};
  const scheduled = data.scheduled ?? {};
  const sessions = data.sessions ?? {};
  return h('div', { class: 'view-card overview-workspace-card' },
    h('h3', null, 'Workspace'),
    h('div', { class: 'key-values' },
      keyValue('Trusted projects', `${projects.trusted ?? 0} of ${projects.total ?? 0}`),
      keyValue('Scheduled tasks', `${scheduled.enabled ?? 0} enabled · ${scheduled.total ?? 0} total`),
      keyValue('Scheduled errors', String(scheduled.errors ?? 0)),
      keyValue('Archived sessions', String(sessions.archived ?? 0)),
      keyValue('Drafts', String(sessions.drafts ?? 0))));
}

function renderRecentCard(app, recent) {
  const rows = recent.map((session) => {
    const status = recentSessionStatus(session);
    const subtitle = [
      session.draft ? 'Draft' : null,
      destinationLabel(session),
      session.worktree?.branch ? `Worktree · ${session.worktree.branch}` : null,
      session.reviewPosture === 'auto-review' ? null : session.reviewPosture,
    ].filter(Boolean).join(' · ');
    return h('button', {
      class: 'overview-session-row', type: 'button',
      on: { click: () => void app.actions.selectSession(session.id) },
    },
    h('span', { class: `overview-session-dot ${status.tone}` }),
    h('span', { class: 'overview-session-main' },
      h('span', { class: 'overview-session-title' }, session.title || 'New chat'),
      h('span', { class: 'overview-session-sub' }, subtitle)),
    h('span', { class: `badge ${status.tone}` }, status.label),
    h('span', { class: 'overview-session-time' }, formatRelative(session.lastActivityAt)));
  });
  return h('div', { class: 'view-card overview-recent-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Recent sessions'),
      h('span', { class: 'badge subtle' }, String(recent.length))),
    rows.length === 0
      ? h('p', { class: 'muted' }, 'No recent sessions yet. Start a new session or add a project.')
      : h('div', { class: 'overview-session-list' }, rows));
}

function statCard(label, value) {
  return h('div', { class: 'stat-card' },
    h('span', { class: 'stat-label' }, label),
    h('strong', { class: 'stat-value' }, value));
}

function keyValue(label, value) {
  return h('div', { class: 'key-value' },
    h('span', { class: 'key' }, label),
    h('span', { class: 'value' }, value ?? '—'));
}
