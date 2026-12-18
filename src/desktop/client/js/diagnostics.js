// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatNumber, formatRelative } from './dom.js';
import { findSession } from './state.js';

const STATUS_TONES = new Map([
  ['ready', 'success'],
  ['warning', 'warning'],
  ['degraded', 'error'],
  ['unavailable', 'error'],
  ['unknown', 'subtle'],
  ['disabled', 'subtle'],
]);

const STATUS_LABELS = new Map([
  ['ready', 'Ready'],
  ['warning', 'Review'],
  ['degraded', 'Degraded'],
  ['unavailable', 'Unavailable'],
  ['unknown', 'Unknown'],
  ['disabled', 'Disabled'],
]);

const PROVIDER_STATUS_LABELS = new Map([
  ['ready', 'Ready'],
  ['needs_setup', 'Needs setup'],
  ['unavailable', 'Unavailable'],
]);

const MCP_STATE_LABELS = new Map([
  ['configured', 'Configured'],
  ['disabled', 'Disabled'],
  ['ready', 'Ready'],
  ['failed', 'Failed'],
  ['degraded', 'Degraded'],
  ['connecting', 'Connecting'],
  ['authenticating', 'Authenticating'],
  ['reconnecting', 'Reconnecting'],
  ['closed', 'Closed'],
  ['restart_required', 'Restart required'],
]);

export function diagnosticStatusTone(status) {
  return STATUS_TONES.get(status) ?? 'subtle';
}

export function diagnosticStatusLabel(status) {
  return STATUS_LABELS.get(status) ?? 'Unknown';
}

export function diagnosticProviderLabel(status) {
  return PROVIDER_STATUS_LABELS.get(status) ?? 'Unavailable';
}

export function diagnosticMcpStateLabel(state) {
  return MCP_STATE_LABELS.get(state) ?? 'Configured';
}

export function diagnosticMcpStateTone(state) {
  if (state === 'ready') return 'success';
  if (state === 'failed') return 'error';
  if (['degraded', 'connecting', 'authenticating', 'reconnecting'].includes(state)) return 'warning';
  return 'subtle';
}

export function formatDiagnosticBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function diagnosticsExportTarget(state) {
  const selected = state.selectedId ? findSession(state.selectedId) : null;
  if (selected) return { sessionId: selected.id, label: selected.title || 'Selected session', selected: true };
  return { sessionId: null, label: 'Most recent session', selected: false };
}

export function renderDiagnosticsDialog(app) {
  const current = app.state.diagnostics;
  const footerActions = h('div', { class: 'diagnostics-footer-actions' },
    h('button', {
      class: 'button secondary small', type: 'button', disabled: current.loading,
      on: { click: () => void app.actions.loadDiagnostics(true) },
    }, icon('refresh', 13), current.loading ? 'Refreshing…' : 'Refresh'),
    h('button', {
      class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() },
    }, 'Close'));
  return h('div', {
    class: 'dialog-card wide diagnostics-dialog',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Diagnostics and health', tabindex: '-1' },
  },
  h('div', { class: 'dialog-head' },
    h('h2', null, 'Diagnostics and health'),
    h('button', {
      class: 'icon-button', type: 'button', attrs: { 'aria-label': 'Close diagnostics' },
      on: { click: () => app.actions.closeDialog() },
    }, icon('x', 16))),
  h('div', { class: 'dialog-body' }, renderDiagnosticsBody(app, current)),
  h('div', { class: 'dialog-footer' },
    h('span', { class: 'muted small' }, 'Local only · support bundles are redacted and saved under ~/.nna/support'),
    footerActions));
}

function renderDiagnosticsBody(app, current) {
  if (!current.data && current.loading) {
    return h('div', { class: 'view-state inline' }, h('span', { class: 'spinner' }), 'Collecting diagnostics…');
  }
  if (!current.data && current.error) {
    return h('div', { class: 'view-state inline error' },
      icon('alert'), current.error,
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.loadDiagnostics(true) },
      }, 'Retry'));
  }
  if (!current.data) {
    return h('div', { class: 'view-state inline' }, 'Diagnostics are not loaded.');
  }
  const data = current.data;
  return [
    current.error ? h('div', { class: 'callout warning' }, icon('alert', 15),
      h('div', null, h('strong', null, 'Refresh failed.'), h('p', null, current.error))) : null,
    renderStatusBanner(data),
    renderIssuesCard(data),
    renderChecksCard(data.checks ?? []),
    renderServiceCard(data),
    renderProvidersCard(data.providers ?? {}),
    renderMcpCard(data.mcp ?? {}),
    renderBundleCard(app, data),
  ];
}

function renderStatusBanner(data) {
  const tone = diagnosticStatusTone(data.status);
  return h('div', { class: 'view-card diagnostics-status-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Health summary'),
      h('span', { class: `badge ${tone}` }, diagnosticStatusLabel(data.status))),
    h('div', { class: 'key-values compact' },
      keyValue('Product', `${data.product?.name ?? 'NNA Desktop'} ${data.product?.version ?? ''}`.trim()),
      keyValue('Runtime', `Node ${data.runtime?.node ?? 'unknown'} · ${data.runtime?.platform ?? 'unknown'} ${data.runtime?.arch ?? ''}`.trim()),
      keyValue('Generated', data.generatedAt ? formatRelative(data.generatedAt) : '—'),
      keyValue('Health issues', String((data.issues ?? []).length))));
}

function renderIssuesCard(data) {
  const issues = data.issues ?? [];
  return h('div', { class: 'view-card diagnostics-issues-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Health issues'),
      h('span', { class: 'badge subtle' }, String(issues.length))),
    issues.length === 0
      ? h('p', { class: 'muted' }, 'No health issues detected.')
      : h('div', { class: 'diagnostic-issue-list' }, issues.map((item) => h('div', {
        class: `diagnostic-issue tone-${item.severity === 'error' ? 'error' : 'warning'}`,
      },
      icon('alert', 14),
      h('div', null,
        h('strong', null, item.message || item.code),
        h('span', { class: 'muted small' }, `${item.scope} · ${item.code}`))))),
    data.bounds?.issuesTruncated ? h('p', { class: 'muted small' }, 'Issue list truncated by bound.') : null);
}

function renderChecksCard(checks) {
  return h('div', { class: 'view-card diagnostics-checks-card' },
    h('h3', null, 'Health checks'),
    h('div', { class: 'diagnostic-check-list' }, checks.map((item) => h('div', { class: 'diagnostic-check-row' },
      h('span', { class: 'diagnostic-check-label' }, item.label),
      h('span', { class: 'muted small diagnostic-check-detail' }, item.detail ?? ''),
      h('span', { class: `badge ${diagnosticStatusTone(item.status)}` }, diagnosticStatusLabel(item.status))))));
}

function renderServiceCard(data) {
  const service = data.service ?? {};
  const permissions = service.dataPermissions ?? {};
  const sessions = data.sessions ?? {};
  const scheduled = data.scheduled ?? {};
  return h('div', { class: 'view-card diagnostics-service-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Service'),
      h('span', { class: `badge ${diagnosticStatusTone(permissions.status)}` }, diagnosticStatusLabel(permissions.status))),
    h('div', { class: 'key-values compact' },
      keyValue('Service', service.name ?? 'NNA Desktop'),
      keyValue('Instance', h('span', { class: 'mono' }, service.instanceId || '—')),
      keyValue('Started', service.startedAt ? formatRelative(service.startedAt) : '—'),
      keyValue('Data root', h('span', { class: 'mono' }, service.dataRoot || '—')),
      keyValue('Data root permissions', permissions.warning || permissions.mode || permissions.status || 'unknown'),
      keyValue('Sessions', `${sessions.total ?? 0} total · ${sessions.running ?? 0} running · ${sessions.waiting ?? 0} waiting`),
      keyValue('Scheduled tasks', `${scheduled.enabled ?? 0} enabled · ${scheduled.total ?? 0} total · ${scheduled.errors ?? 0} failed`)));
}

function renderProvidersCard(providers) {
  const tone = providers.available === false ? 'error'
    : providers.status === 'needs_setup' ? 'warning' : 'success';
  const rows = (providers.profiles ?? []).slice(0, 8).map((profile) => h('div', { class: 'diagnostics-provider-row' },
    icon('bot', 13),
    h('span', null, profile.name || profile.providerId || 'Provider'),
    h('span', { class: 'muted small' }, profile.model || ''),
    profile.active ? h('span', { class: 'badge success' }, 'Active') : null));
  return h('div', { class: 'view-card diagnostics-providers-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Providers'),
      h('span', { class: `badge ${tone}` }, diagnosticProviderLabel(providers.status))),
    h('div', { class: 'key-values compact' },
      keyValue('Primary route', providers.primary ? `${providers.primary.providerId} / ${providers.primary.model}` : 'Not configured'),
      keyValue('Profiles', String(providers.profileCount ?? 0)),
      providers.available === false ? keyValue('Error', providers.error?.message || providers.error?.code || 'Unavailable') : null),
    rows.length > 0 ? h('div', { class: 'diagnostics-provider-list' }, rows) : null,
    providers.profilesTruncated ? h('p', { class: 'muted small' }, 'Showing the first provider profiles.') : null);
}

function renderMcpCard(mcp) {
  const servers = mcp.servers ?? [];
  return h('div', { class: 'view-card diagnostics-mcp-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'MCP servers'),
      h('span', { class: 'badge subtle' }, `${mcp.enabled ?? 0} enabled / ${mcp.total ?? 0}`)),
    servers.length === 0 ? h('p', { class: 'muted' }, 'No MCP servers configured.')
      : h('div', { class: 'diagnostic-mcp-list' }, servers.map((server) => h('div', { class: 'diagnostic-mcp-row' },
        h('span', { class: 'mono' }, server.id || 'server'),
        h('span', { class: 'muted small' }, `${server.transport}${server.trusted ? ' · trusted' : ''}`),
        h('span', { class: `badge ${diagnosticMcpStateTone(server.state)}` }, diagnosticMcpStateLabel(server.state))))),
    mcp.truncated ? h('p', { class: 'muted small' }, 'Showing the first MCP servers.') : null);
}

function renderBundleCard(app, data) {
  const current = app.state.diagnostics;
  const target = diagnosticsExportTarget(app.state);
  const noSession = (data.sessions?.total ?? 0) === 0;
  const exported = current.exportResult;
  return h('div', { class: 'view-card diagnostics-bundle-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Support bundle'),
      h('span', { class: 'badge subtle' }, 'Redacted ZIP')),
    h('p', { class: 'muted' }, 'Creates a local ZIP with health, configuration, logs, and reviewer/governance evidence. Raw transcript, prompt, tool, memory, and credential content are excluded.'),
    h('div', { class: 'key-values compact' },
      keyValue('Target', noSession ? 'No session available' : target.selected ? target.label : `${target.label} (server chooses)`),
      keyValue('Saved under', '~/.nna/support')),
    h('div', { class: 'diagnostics-export-actions' },
      h('button', {
        class: 'button primary small', type: 'button', disabled: current.exporting || noSession,
        on: { click: () => void app.actions.exportDiagnosticBundle() },
      }, icon('download', 14), current.exporting ? 'Creating bundle…' : 'Export support bundle'),
      exported ? h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => app.actions.downloadDiagnosticBundle() },
      }, icon('download', 13), 'Download again') : null),
    current.exportError ? h('div', { class: 'callout warning' }, icon('alert', 15),
      h('div', null, h('strong', null, 'Bundle export failed.'), h('p', null, current.exportError))) : null,
    exported ? h('div', { class: 'diagnostics-export-result' },
      h('strong', null, exported.filename),
      h('span', { class: 'muted small' }, `${formatDiagnosticBytes(exported.bytes)} · ${exported.session?.title || exported.session?.id || 'session'}`),
      h('span', { class: 'muted small mono' }, exported.savedPath ?? '')) : null,
    noSession ? h('p', { class: 'muted small' }, 'Create or start a session before exporting a support bundle.') : null);
}

function keyValue(label, value) {
  return h('div', { class: 'key-value' },
    h('span', { class: 'key' }, label),
    h('span', { class: 'value' }, value ?? '—'));
}
