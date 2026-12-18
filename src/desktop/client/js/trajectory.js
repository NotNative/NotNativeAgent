// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatNumber, prettyJson, formatDuration } from './dom.js';
import { tokenSummaryText } from './context-details.js';

export const TRAJECTORY_FAMILIES = Object.freeze([
  'all', 'turn', 'tool', 'review', 'recovery', 'compaction', 'other',
]);

const FAMILY_LABELS = new Map([
  ['all', 'All'],
  ['turn', 'Turn'],
  ['tool', 'Tool'],
  ['review', 'Review'],
  ['recovery', 'Recovery'],
  ['compaction', 'Compaction'],
  ['other', 'Other'],
]);

const DECISION_TONES = new Map([
  ['approve', 'success'],
  ['admit', 'success'],
  ['promote', 'success'],
  ['completed', 'success'],
  ['succeeded', 'success'],
  ['deny_with_guidance', 'warning'],
  ['reject', 'warning'],
  ['hard_deny', 'error'],
  ['quarantine', 'error'],
  ['denied', 'error'],
  ['failed', 'error'],
  ['escalate_to_operator', 'info'],
]);

const DECISION_LABELS = new Map([
  ['approve', 'approve'],
  ['admit', 'admit'],
  ['promote', 'promote'],
  ['deny_with_guidance', 'deny with guidance'],
  ['hard_deny', 'hard deny'],
  ['reject', 'reject'],
  ['quarantine', 'quarantine'],
  ['escalate_to_operator', 'escalate to operator'],
]);

export function trajectoryFamilyLabel(family) {
  return FAMILY_LABELS.get(family) ?? 'Other';
}

export function decisionLabel(outcome) {
  if (typeof outcome !== 'string' || outcome.length === 0) return '';
  return DECISION_LABELS.get(outcome) ?? outcome.replaceAll('_', ' ');
}

export function decisionTone(outcome) {
  return DECISION_TONES.get(outcome) ?? 'subtle';
}

export function trajectoryQueryString(input = {}) {
  const params = new URLSearchParams();
  if (typeof input.family === 'string' && input.family && input.family !== 'all') {
    params.set('family', input.family);
  }
  if (typeof input.query === 'string' && input.query.trim()) {
    params.set('q', input.query.trim());
  }
  if (Number.isSafeInteger(input.limit) && input.limit > 0) {
    params.set('limit', String(input.limit));
  }
  if (input.cursor !== null && input.cursor !== undefined && input.cursor !== '') {
    params.set('cursor', String(input.cursor));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

export function mergeTrajectoryPage(previous, next) {
  if (!previous?.evidence || !next?.evidence) return next;
  const items = [];
  const seen = new Set();
  for (const item of [...(previous.evidence.items ?? []), ...(next.evidence.items ?? [])]) {
    if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  return { ...next, evidence: { ...next.evidence, items } };
}

export function selectedEvidenceItems(trajectory, selectedIds) {
  const selected = selectedIds instanceof Set ? selectedIds : new Set(selectedIds ?? []);
  const items = trajectory?.evidence?.items ?? [];
  return items.filter((item) => selected.has(item.id));
}

export function trajectoryExportText(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const exportedAt = Number.isFinite(input.exportedAt) ? input.exportedAt : Date.now();
  const documentValue = {
    format: 'nna.trajectory.evidence.v1',
    exportedAt: new Date(exportedAt).toISOString(),
    sessionId: typeof input.sessionId === 'string' ? input.sessionId : null,
    filter: {
      family: typeof input.family === 'string' ? input.family : 'all',
      query: typeof input.query === 'string' ? input.query : '',
    },
    count: items.length,
    entries: items,
  };
  return JSON.stringify(documentValue, null, 2);
}

export function trajectoryExportFilename(sessionId) {
  const safe = String(sessionId ?? 'session').replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 80) || 'session';
  return `trajectory-${safe}.json`;
}

export function latencySummaryText(latency) {
  if (!latency || typeof latency !== 'object') return 'not reported';
  const parts = [];
  if ((latency.toolCallsMeasured ?? 0) > 0) {
    parts.push(`${formatCount(latency.toolCallsMeasured)} tool calls · ${formatMs(latency.toolMsTotal)} total · ${formatMs(latency.toolMsAverage)} avg`);
  }
  if ((latency.reviewerDecisionsMeasured ?? 0) > 0) {
    parts.push(`${formatCount(latency.reviewerDecisionsMeasured)} reviewer decisions · ${formatMs(latency.reviewerMsTotal)} total · ${formatMs(latency.reviewerMsAverage)} avg`);
  }
  return parts.join(' · ') || 'not reported';
}

export function trajectoryTokenSummaryText(tokens) {
  if (!tokens || (tokens.turnsReported ?? 0) === 0) return 'not reported';
  return `${tokenSummaryText(tokens)} · ${formatNumber(tokens.total)} total across ${formatCount(tokens.turnsReported)} turns`;
}

export function renderTrajectoryView(container, app) {
  const data = app.state.sessionData.get(app.state.selectedId);
  if (!data) return;
  const loading = data.trajectoryLoading === true;
  if (!data.trajectoryLoaded && !data.trajectory) {
    if (data.trajectoryError) {
      mount(container, trajectoryErrorState(app, data.trajectoryError));
      return;
    }
    mount(container, h('div', { class: 'view-state' }, h('span', { class: 'spinner' }), 'Loading trajectory…'));
    return;
  }
  const trajectory = data.trajectory;
  if (!trajectory) {
    mount(container, trajectoryErrorState(app, data.trajectoryError ?? data.error ?? 'Trajectory is unavailable.'));
    return;
  }
  const evidence = trajectory.evidence ?? emptyEvidence();
  mount(container, h('div', { class: 'view-scroll trajectory-view' },
    trajectoryHeader(app, loading),
    trajectoryStats(trajectory, evidence),
    trajectorySummaryCard(evidence),
    trajectoryOutcomeCard(trajectory.outcome),
    trajectoryControls(app, data, evidence),
    data.trajectoryError ? h('p', { class: 'muted small source-error' }, `Refresh failed: ${data.trajectoryError}`) : null,
    trajectorySelectionBar(app, data, evidence),
    renderEvidenceList(app, data, evidence),
    trajectoryLoadMore(app, data, evidence)));
}

function trajectoryErrorState(app, message) {
  return h('div', { class: 'view-state error', attrs: { role: 'alert' } },
    icon('alert'),
    h('span', null, message),
    h('button', {
      class: 'button secondary small', type: 'button',
      on: { click: () => void app.actions.loadTrajectory(true) },
    }, icon('refresh', 12), 'Retry'));
}

function trajectoryHeader(app, loading) {
  return h('div', { class: 'view-head' },
    h('div', null, h('h2', null, 'Trajectory'), h('p', null, 'Behind-the-scenes evidence record for this session.')),
    h('button', {
      class: 'button secondary small', type: 'button', disabled: loading === true,
      on: { click: () => void app.actions.loadTrajectory(true) },
    }, icon('refresh', 13), loading ? 'Refreshing…' : 'Refresh'));
}

function trajectoryStats(trajectory, evidence) {
  const auditCount = (trajectory.reviewerAudit?.length ?? 0) + (trajectory.governanceAudit?.length ?? 0);
  return h('div', { class: 'stat-grid' },
    statCard('Health', trajectory.health?.status ?? 'unknown'),
    statCard('Turn outcome', trajectory.outcome?.outcome ?? 'none yet'),
    statCard('Evidence entries', String(evidence.total ?? 0)),
    statCard('Audit entries', String(auditCount)));
}

function trajectorySummaryCard(evidence) {
  const bounds = evidence.bounds ?? {};
  const scope = bounds.recordsTruncated
    ? `${formatCount(bounds.recordsScanned ?? 0)} newest of ${formatCount(bounds.recordsTotal ?? 0)} records`
    : `${formatCount(bounds.recordsTotal ?? 0)} records`;
  return h('div', { class: 'view-card trajectory-summary-card' },
    h('h3', null, 'Evidence summary'),
    h('div', { class: 'key-values' },
      keyValue('Scanned scope', scope),
      keyValue('Token totals', trajectoryTokenSummaryText(evidence.tokens)),
      keyValue('Tool latency', latencySummaryText({ ...(evidence.latency ?? {}), reviewerDecisionsMeasured: 0 })),
      keyValue('Reviewer latency', latencySummaryText({ ...(evidence.latency ?? {}), toolCallsMeasured: 0 })),
      keyValue('Coverage', `${formatCount(evidence.matched ?? 0)} matched · limit ${formatCount(evidence.limit ?? 0)} per page`)));
}

function trajectoryOutcomeCard(outcome) {
  if (!outcome) return null;
  return h('div', { class: 'view-card' },
    h('h3', null, 'Latest turn result'),
    h('div', { class: 'key-values' },
      keyValue('Outcome', outcome.outcome ?? 'unknown'),
      keyValue('Turn', outcome.turn_id ?? '—'),
      keyValue('Failure', outcome.failure?.code ?? outcome.failure?.message ?? 'none'),
      keyValue('Usage', outcome.usage ? prettyJsonCompact(outcome.usage) : 'not reported')),
    h('pre', { class: 'detail-pre' }, prettyJson(outcome)));
}

function trajectoryControls(app, data, evidence) {
  const input = h('input', {
    class: 'input trajectory-search-input', type: 'search', value: data.trajectoryQuery ?? evidence.query ?? '',
    placeholder: 'Search evidence text, tools, decisions…',
    attrs: { 'aria-label': 'Search trajectory evidence' },
  });
  const counts = evidence.families ?? {};
  const activeFamily = data.trajectoryFamily ?? evidence.family ?? 'all';
  return h('div', { class: 'view-card trajectory-controls' },
    h('form', {
      class: 'trajectory-search', attrs: { role: 'search' },
      on: { submit: (event) => {
        event.preventDefault();
        void app.actions.applyTrajectorySearch(input.value);
      } },
    },
    input,
    h('button', { class: 'button secondary small', type: 'submit' }, icon('search', 13), 'Search')),
    h('div', { class: 'evidence-family-bar', attrs: { role: 'group', 'aria-label': 'Evidence event family' } },
      TRAJECTORY_FAMILIES.map((family) => h('button', {
        class: `evidence-filter ${activeFamily === family ? 'active' : ''}`, type: 'button',
        attrs: { 'aria-pressed': activeFamily === family ? 'true' : 'false' },
        on: { click: () => void app.actions.setTrajectoryFilter(family) },
      }, `${trajectoryFamilyLabel(family)} (${counts[family] ?? 0})`))));
}

function trajectorySelectionBar(app, data, evidence) {
  const selected = data.trajectorySelected instanceof Set ? data.trajectorySelected : new Set();
  const loadedIds = (evidence.items ?? []).map((item) => item.id);
  const allSelected = loadedIds.length > 0 && loadedIds.every((id) => selected.has(id));
  const count = selected.size;
  return h('div', { class: 'evidence-selection-bar' },
    h('span', { class: 'muted small' }, `${count} selected`),
    h('button', {
      class: 'button ghost small', type: 'button', disabled: loadedIds.length === 0,
      on: { click: () => void app.actions.selectLoadedTrajectory() },
    }, allSelected ? 'Clear loaded' : 'Select loaded'),
    h('button', {
      class: 'button secondary small', type: 'button', disabled: count === 0,
      on: { click: () => void app.actions.copyTrajectorySelection() },
    }, icon('copy', 13), 'Copy selected'),
    h('button', {
      class: 'button secondary small', type: 'button', disabled: count === 0,
      on: { click: () => app.actions.exportTrajectorySelection() },
    }, icon('download', 13), 'Export selected'),
    h('button', {
      class: 'button ghost small', type: 'button', disabled: count === 0,
      on: { click: () => void app.actions.clearTrajectorySelection() },
    }, 'Clear selection'));
}

function renderEvidenceList(app, data, evidence) {
  const items = evidence.items ?? [];
  if (items.length === 0) {
    const filtered = (data.trajectoryFamily ?? 'all') !== 'all' || (evidence.query ?? '').length > 0;
    return h('div', { class: 'view-card' },
      h('p', { class: 'muted' }, filtered ? 'No evidence matches this filter.' : 'This session has no journal records yet.'));
  }
  const selected = data.trajectorySelected instanceof Set ? data.trajectorySelected : new Set();
  return h('div', { class: 'evidence-list' }, items.map((item) => renderEvidenceItem(app, item, selected)));
}

function renderEvidenceItem(app, item, selected) {
  const decision = typeof item.decision === 'string' && item.decision ? item.decision : null;
  const tone = decision ? decisionTone(decision) : 'subtle';
  const classes = ['evidence-row', 'record-row', `family-${item.family}`];
  if (decision) classes.push(`decision-${tone}`);
  const sequence = item.sequence === null || item.sequence === undefined ? item.source : `#${item.sequence}`;
  return h('details', { class: classes, dataset: { evidenceId: item.id } },
    h('summary', null,
      h('input', {
        class: 'evidence-select', type: 'checkbox', checked: selected.has(item.id),
        attrs: { 'aria-label': `Select evidence ${item.id}` },
        on: { click: (event) => {
          event?.stopPropagation?.();
          void app.actions.toggleTrajectorySelection(item.id);
        } },
      }),
      h('span', { class: 'record-seq' }, String(sequence)),
      h('span', { class: 'badge subtle' }, trajectoryFamilyLabel(item.family)),
      h('span', { class: 'evidence-type' }, item.type ?? 'entry'),
      decision ? h('span', { class: `badge ${tone} evidence-decision` }, `Decision: ${decisionLabel(decision)}`) : null,
      h('span', { class: 'record-brief' }, item.summary ?? '')),
    h('div', { class: 'evidence-detail' },
      evidenceKeyValues(item, decision),
      h('pre', { class: 'detail-pre' }, prettyJson(item.entry !== null && item.entry !== undefined ? item.entry : item.payload))));
}

function evidenceKeyValues(item, decision) {
  return h('div', { class: 'key-values compact' },
    keyValue('Source', item.source ?? 'journal'),
    item.sequence === null || item.sequence === undefined ? null : keyValue('Sequence', `#${item.sequence}`),
    keyValue('Family', trajectoryFamilyLabel(item.family)),
    keyValue('Type', item.type ?? 'entry'),
    item.turnId ? keyValue('Turn', item.turnId) : null,
    item.toolName ? keyValue('Tool', item.toolName) : null,
    decision ? keyValue('Decision', decisionLabel(decision)) : null,
    item.decisionReason ? keyValue('Reason', item.decisionReason) : null,
    item.elapsedMs === null || item.elapsedMs === undefined ? null : keyValue('Elapsed', formatDuration(item.elapsedMs) || `${item.elapsedMs}ms`),
    item.tokens ? keyValue('Tokens', tokenSummaryText(item.tokens)) : null);
}

function trajectoryLoadMore(app, data, evidence) {
  const hasMore = evidence.nextCursor !== null && evidence.nextCursor !== undefined;
  if (!hasMore) return null;
  const loading = data.trajectoryLoading === true;
  return h('div', { class: 'trajectory-more' },
    h('button', {
      class: 'button secondary small', type: 'button', disabled: loading,
      on: { click: () => void app.actions.loadTrajectory({ append: true }) },
    }, loading ? 'Loading…' : `Load more evidence (${evidence.items?.length ?? 0} of ${evidence.matched ?? 0})`));
}

function emptyEvidence() {
  return {
    items: [], families: {}, total: 0, matched: 0, limit: 50, offset: 0, nextCursor: null,
    family: 'all', query: '', tokens: null, latency: null, bounds: {},
  };
}

function statCard(label, value) {
  return h('div', { class: 'stat-card' }, h('span', { class: 'stat-label' }, label), h('strong', { class: 'stat-value' }, value));
}

function keyValue(label, value) {
  return h('div', { class: 'key-value' }, h('span', { class: 'key' }, label), h('span', { class: 'value' }, value ?? '—'));
}

function prettyJsonCompact(value) {
  const text = prettyJson(value);
  return text.length > 220 ? `${text.replace(/\s+/gu, ' ').slice(0, 217)}…` : text.replace(/\s+/gu, ' ');
}

function formatCount(value) {
  return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M`
    : value >= 1_000 ? `${(value / 1_000).toFixed(1)}k` : String(Math.round(value ?? 0));
}

function formatMs(value) {
  if (!Number.isFinite(value) || value < 0) return 'not reported';
  if (value >= 60_000) return `${Math.floor(value / 60_000)}m ${Math.round((value % 60_000) / 1000)}s`;
  if (value >= 1_000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.round(value)}ms`;
}
