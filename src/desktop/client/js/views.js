// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatNumber, formatRelative, prettyJson } from './dom.js';
import { destinationLabel, modelLabel } from './state.js';
import { POSTURE_LABELS } from './composer.js';
import { contextPinLabel } from './context-pins.js';
import { goalLoopStateLabel, goalLoopTone } from './goal-loop.js';
import {
  contextSourcesSummaryText, mcpStateLabel, mcpStateTone, outcomeTokenBreakdown,
  tokenSummaryText, turnHasSources, turnSourceSummaryText, workspaceLabel,
} from './context-details.js';

export function renderTrajectory(container, app) {
  const data = app.state.sessionData.get(app.state.selectedId);
  if (!data) return;
  if (!data.trajectoryLoaded && !data.trajectory) {
    mount(container, h('div', { class: 'view-state' }, h('span', { class: 'spinner' }), 'Loading trajectory…'));
    return;
  }
  const trajectory = data.trajectory;
  if (!trajectory) {
    mount(container, h('div', { class: 'view-state error' }, icon('alert'), data.error ?? 'Trajectory is unavailable.'));
    return;
  }
  const outcome = trajectory.outcome;
  const records = trajectory.records ?? [];
  const audit = [
    ...(trajectory.reviewerAudit ?? []).map((entry) => ({ family: 'reviewer', entry })),
    ...(trajectory.governanceAudit ?? []).map((entry) => ({ family: 'governance', entry })),
  ];
  mount(container, h('div', { class: 'view-scroll trajectory-view' },
    h('div', { class: 'view-head' },
      h('div', null, h('h2', null, 'Trajectory'), h('p', null, 'Behind-the-scenes evidence record for this session.')),
      h('button', { class: 'button secondary small', type: 'button', on: { click: () => {
        void app.actions.loadTrajectory(true);
      } } },
        icon('refresh', 13), 'Refresh')),
    h('div', { class: 'stat-grid' },
      statCard('Health', trajectory.health?.status ?? 'unknown'),
      statCard('Turn outcome', outcome?.outcome ?? 'none yet'),
      statCard('Journal records', String(trajectory.records?.length ?? 0)),
      statCard('Audit entries', String(audit.length))),
    outcome ? h('div', { class: 'view-card' },
      h('h3', null, 'Latest turn result'),
      h('div', { class: 'key-values' },
        keyValue('Outcome', outcome.outcome ?? 'unknown'),
        keyValue('Turn', outcome.turn_id ?? '—'),
        keyValue('Failure', outcome.failure?.code ?? outcome.failure?.message ?? 'none'),
        keyValue('Usage', outcome.usage ? prettyCompact(outcome.usage) : 'not reported')),
      h('pre', { class: 'detail-pre' }, prettyJson(outcome))) : null,
    h('div', { class: 'view-card' },
      h('h3', null, 'Reviewer and governance audit'),
      audit.length === 0 ? h('p', { class: 'muted' }, 'No reviewer or governance decisions recorded yet.')
        : h('div', { class: 'audit-list' }, audit.map(({ family, entry }) => h('details', { class: 'audit-row' },
          h('summary', null, h('span', { class: 'badge subtle' }, family), h('span', null, auditSummary(entry))),
          h('pre', { class: 'detail-pre' }, prettyJson(entry)))))),
    h('div', { class: 'view-card' },
      h('h3', null, 'Journal records'),
      records.length === 0 ? h('p', { class: 'muted' }, 'This session has no journal records yet.')
        : h('div', { class: 'record-list' }, records.slice().reverse().map((record) => h('details', { class: 'record-row' },
          h('summary', null, h('span', { class: 'record-seq' }, `#${record.sequence}`), h('span', { class: 'badge subtle' }, record.type),
            h('span', { class: 'record-brief' }, recordBrief(record.payload))),
          h('pre', { class: 'detail-pre' }, prettyJson(record.payload))))))));
}

export function renderContext(container, app) {
  const data = app.state.sessionData.get(app.state.selectedId);
  if (!data) return;
  if (!data.contextLoaded && !data.context) {
    mount(container, h('div', { class: 'view-state' }, h('span', { class: 'spinner' }), 'Loading context…'));
    return;
  }
  const context = data.context;
  if (!context) {
    mount(container, h('div', { class: 'view-state error' }, icon('alert'), data.error ?? 'Context details are unavailable.'));
    return;
  }
  const usage = usageNumbers(context);
  mount(container, h('div', { class: 'view-scroll context-view' },
    h('div', { class: 'view-head' },
      h('div', null, h('h2', null, 'Context'), h('p', null, 'What this session knows, uses, and is trying to finish.')),
      h('button', { class: 'button secondary small', type: 'button', on: { click: () => {
        void app.actions.loadContext(true);
        void app.actions.loadContextSources(true);
      } } },
        icon('refresh', 13), 'Refresh')),
    h('div', { class: 'stat-grid' },
      statCard('Context fill', usage.percent === null ? 'unknown' : `${usage.percent}%`),
      statCard('Estimated tokens', formatNumber(usage.used)),
      statCard('Window', usage.limit ? formatNumber(usage.limit) : 'unreported'),
      statCard('Transcript items', String(context.transcriptItems ?? 0))),
    h('div', { class: 'view-card' },
      h('h3', null, 'Context meter'),
      usage.percent !== null ? h('div', { class: 'meter' }, h('div', { class: 'meter-fill', style: { width: `${Math.min(100, usage.percent)}%` } })) : null,
      h('div', { class: 'key-values' },
        keyValue('Session model', modelLabel(context.session?.model ?? context.model)),
        keyValue('Primary route', context.route ? `${context.route.providerId ?? '—'} / ${context.route.model ?? '—'}` : '—'),
        keyValue('Review posture', POSTURE_LABELS.get(context.session?.reviewPosture) ?? 'Auto-review'),
        keyValue('Persistence', context.persistence ?? 'durable'),
        keyValue('Measurement', context.measurement ? prettyCompact(context.measurement) : 'no measurement yet'))),
    renderPinnedContextCard(app, context),
    renderWorkCard(app, context),
    h('div', { class: 'view-card' },
      h('h3', null, 'Latest turn usage'),
      context.latestOutcome ? h('div', { class: 'key-values' },
        keyValue('Outcome', context.latestOutcome.outcome ?? '—'),
        keyValue('Usage', context.latestOutcome.usage ? prettyCompact(context.latestOutcome.usage) : 'not reported'),
        keyValue('Step context usage', context.latestOutcome.context_usage ? prettyCompact(context.latestOutcome.context_usage) : 'not reported'),
        keyValue('Token accounting', context.latestOutcome.token_accounting ? prettyCompact(context.latestOutcome.token_accounting) : 'not reported'))
        : h('p', { class: 'muted' }, 'No completed turn yet.')),
    renderTokenBreakdownCard(context),
    renderContextSourcesCard(app, data),
    (context.warnings ?? []).length > 0 ? h('div', { class: 'view-card warning' },
      h('h3', null, 'Configuration warnings'),
      h('ul', null, context.warnings.map((warning) => h('li', null, typeof warning === 'string' ? warning : prettyCompact(warning))))) : null));
}

function renderTokenBreakdownCard(context) {
  const tokens = outcomeTokenBreakdown(context.latestOutcome);
  return h('div', { class: 'view-card token-breakdown-card' },
    h('h3', null, 'Latest turn token breakdown'),
    tokens ? h('div', { class: 'key-values' },
      keyValue('Input tokens', formatNumber(tokens.input)),
      keyValue('Output tokens', formatNumber(tokens.output)),
      keyValue('Reasoning tokens', formatNumber(tokens.reasoning)),
      keyValue('Cache read / write', `${formatNumber(tokens.cacheRead)} / ${formatNumber(tokens.cacheWrite)}`),
      keyValue('Cache hit rate', tokens.cacheHitPercent === null ? 'unavailable' : `${tokens.cacheHitPercent.toFixed(1)}%`),
      keyValue('Total tokens', formatNumber(tokens.total)))
      : h('p', { class: 'muted' }, 'No token usage has been reported for a completed turn yet.'));
}

function renderContextSourcesCard(app, data) {
  const sources = data.sources;
  if (!sources && data.sourcesLoading) {
    return h('div', { class: 'view-card context-sources-card' },
      h('h3', null, 'Context sources'),
      h('div', { class: 'view-state inline' }, h('span', { class: 'spinner' }), 'Loading context sources…'));
  }
  if (!sources && data.sourcesError) {
    return h('div', { class: 'view-card context-sources-card warning' },
      h('h3', null, 'Context sources'),
      h('div', { class: 'view-state inline error' }, icon('alert'), data.sourcesError),
      h('div', { class: 'source-actions' }, h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.loadContextSources(true) },
      }, 'Retry sources')));
  }
  if (!sources) {
    return h('div', { class: 'view-card context-sources-card' },
      h('h3', null, 'Context sources'),
      h('p', { class: 'muted' }, 'Context sources load on demand.'),
      h('div', { class: 'source-actions' }, h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.loadContextSources() },
      }, 'Load sources')));
  }
  const summary = sources.summary ?? {};
  return h('div', { class: 'view-card context-sources-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Context sources'),
      h('span', { class: 'badge subtle' }, `${summary.turnsLoaded ?? 0} turns`)),
    h('p', { class: 'muted' }, contextSourcesSummaryText(sources)),
    data.sourcesError ? h('p', { class: 'muted small source-error' }, `Refresh failed: ${data.sourcesError}`) : null,
    renderCurrentSources(sources),
    renderTurnSources(sources));
}

function renderCurrentSources(sources) {
  const workspace = sources.workspace ?? {};
  const skills = sources.skills ?? {};
  const mcp = sources.mcp ?? {};
  const attachments = sources.attachments ?? {};
  return h('div', { class: 'source-current' },
    h('div', { class: 'source-group' },
      h('h4', null, 'Workspace'),
      h('div', { class: 'key-values compact' },
        keyValue('Directory', workspace.directory || '—'),
        keyValue('Worktree branch', workspace.worktreeBranch || '—'),
        keyValue('Pinned context', String(sources.pins?.count ?? 0)))),
    h('div', { class: 'source-group' },
      h('h4', null, 'Skills'),
      h('p', { class: 'muted small' }, `${skills.catalogTotal ?? 0} available · ${skills.loadedTotal ?? 0} loaded${skills.loadedTruncated ? ' (list truncated)' : ''}`),
      renderSourceList((skills.loaded ?? []).map((skill) => `${skill.id}${skill.version ? ` v${skill.version}` : ''}${skill.source ? ` · ${skill.source}` : ''}`))),
    renderMcpSourceGroup(mcp),
    h('div', { class: 'source-group' },
      h('h4', null, 'Attachments'),
      (attachments.items ?? []).length === 0 ? h('p', { class: 'muted small' }, 'No attachment records in this session.')
        : renderSourceList((attachments.items ?? []).map((item) => `${item.name || item.id} · ${item.mime || 'unknown type'} · ${item.state}`)),
      attachments.truncated ? h('span', { class: 'muted small' }, 'Attachment list truncated by bound.') : null));
}

function renderMcpSourceGroup(mcp) {
  const servers = mcp.servers ?? [];
  return h('div', { class: 'source-group' },
    h('h4', null, 'MCP servers'),
    servers.length === 0 ? h('p', { class: 'muted small' }, 'No MCP servers configured.')
      : h('div', { class: 'source-mcp-list' }, servers.map((server) => h('div', { class: 'source-mcp-row' },
        h('span', { class: 'source-mcp-id' }, server.id || 'server'),
        h('span', { class: 'muted small' }, `${server.transport}${server.enabled ? '' : ' · disabled'}${server.trusted ? ' · trusted' : ''}`),
        h('span', { class: `badge ${mcpStateTone(server.state)}` }, mcpStateLabel(server.state))))),
    mcp.total === 0 ? null : h('span', { class: 'muted small' }, `${mcp.ready ?? 0} of ${mcp.total} ready${mcp.truncated ? ' (list truncated)' : ''}`));
}

function renderTurnSources(sources) {
  const turns = sources.turns ?? [];
  const note = sources.bounds?.turnsTruncated
    ? `Showing the newest ${turns.length} of ${sources.summary?.turnsTotal ?? turns.length} turns.`
    : null;
  return h('div', { class: 'source-turns' },
    h('h4', null, 'Per-turn context'),
    note ? h('p', { class: 'muted small' }, note) : null,
    turns.length === 0 ? h('p', { class: 'muted' }, 'No turns yet. Send a prompt to see per-turn context sources.')
      : h('div', { class: 'source-turn-list' }, turns.map((turn) => renderTurnSourceRow(turn))));
}

function renderTurnSourceRow(turn) {
  const title = `Turn ${(turn.index ?? 0) + 1}${turn.promptPreview ? ` · ${turn.promptPreview}` : ''}`;
  return h('details', { class: 'source-turn' },
    h('summary', null,
      h('span', { class: 'source-turn-title' }, title),
      h('span', { class: 'badge subtle' }, turnSourceSummaryText(turn))),
    turnHasSources(turn) ? h('div', { class: 'source-turn-body' },
      renderSourceGroup('Files read', (turn.filesRead ?? []).map((file) => `${file.path}${(file.reads ?? 1) > 1 ? ` (${file.reads}×)` : ''}`), turn.truncated?.filesRead),
      renderSourceGroup('Tools', (turn.tools ?? []).map((tool) => toolLine(tool)), turn.truncated?.tools),
      renderSourceGroup('Attachments', (turn.attachments ?? []).map((item) => `${item.name}${item.mime ? ` · ${item.mime}` : ''}`), turn.truncated?.attachments),
      renderSourceGroup('Skills loaded', (turn.skills ?? []).map((skill) => `${skill.id}${skill.version ? ` v${skill.version}` : ''}${skill.source ? ` · ${skill.source}` : ''}`), turn.truncated?.skills),
      renderSourceGroup('Subagents', (turn.subagents ?? []).map((subagent) => subagentLine(subagent)), turn.truncated?.subagents),
      renderTurnOutcome(turn.outcome),
      turn.truncated?.calls ? h('p', { class: 'muted small' }, 'Tool list truncated by per-turn bound.') : null)
      : h('p', { class: 'muted small' }, 'No context sources recorded for this turn.'));
}

function toolLine(tool) {
  const calls = (tool.calls ?? 1) > 1 ? ` (${tool.calls}×)` : '';
  const failed = (tool.failed ?? 0) > 0 ? ` · ${tool.failed} failed` : '';
  const mcp = tool.mcpServerId ? ` · MCP ${tool.mcpServerId}` : '';
  return `${tool.name}${calls}${failed}${mcp}`;
}

function subagentLine(subagent) {
  const kind = subagent.kind === 'child' ? 'Child session' : 'Subagent';
  const type = subagent.type ?? 'agent';
  const task = subagent.task ? ` · ${subagent.task}` : '';
  const outcome = subagent.outcome ?? subagent.status ?? '';
  const tokens = subagent.tokens?.total === undefined ? '' : ` · ${formatNumber(subagent.tokens.total)} tokens`;
  return `${kind} · ${type}${task}${outcome ? ` · ${outcome}` : ''}${tokens}`;
}

function renderTurnOutcome(outcome) {
  if (!outcome) return null;
  const tokens = outcome.tokens ? ` · ${tokenSummaryText(outcome.tokens)}` : '';
  return h('p', { class: 'muted small' }, `Outcome: ${outcome.outcome ?? 'unknown'}${tokens}`);
}

function renderSourceGroup(title, lines, truncated) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  return h('div', { class: 'source-group' },
    h('h5', null, title),
    renderSourceList(lines),
    truncated ? h('span', { class: 'muted small' }, 'List truncated by bound.') : null);
}

function renderSourceList(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  return h('ul', { class: 'source-list' }, lines.map((line) => h('li', null, line)));
}

function renderPinnedContextCard(app, context) {
  const sessionId = app.state.selectedId;
  const pins = context.pins ?? [];
  const noteInput = h('textarea', {
    class: 'input pin-note-input', placeholder: 'Pin a standing note for this session...',
    attrs: { 'aria-label': 'Pinned context note', rows: '2' },
  });
  const pinNote = async () => {
    const pinned = await app.actions.pinContextNote(sessionId, noteInput.value);
    if (pinned) noteInput.value = '';
  };
  return h('div', { class: 'view-card pinned-context-card' },
    h('div', { class: 'card-head' },
      h('h3', null, 'Pinned context'),
      h('span', { class: 'badge subtle' }, `${pins.length}`)),
    h('p', { class: 'muted' }, 'Pinned notes and messages stay in mandatory session context across turns and compaction.'),
    h('div', { class: 'pin-note-row' },
      noteInput,
      h('button', { class: 'button secondary small', type: 'button', on: { click: () => void pinNote() } }, 'Pin note')),
    pins.length === 0 ? h('p', { class: 'muted' }, 'No pinned context yet.')
      : h('div', { class: 'pin-list' }, pins.map((pin) => h('div', { class: 'pin-row' },
        h('div', { class: 'pin-head' },
          h('span', { class: 'badge subtle' }, contextPinLabel(pin)),
          h('span', { class: 'muted small' }, `${formatRelative(pin.createdAt)}${pin.truncated ? ' · truncated snapshot' : ''}`),
          h('button', {
            class: 'icon-button pin-remove', type: 'button', title: 'Unpin from context',
            attrs: { 'aria-label': `Unpin ${contextPinLabel(pin).toLowerCase()}` },
            on: { click: () => void app.actions.unpinContext(sessionId, pin.id) },
          }, icon('x', 13))),
        h('div', { class: 'pin-content' }, pin.content)))));
}

function renderWorkCard(app, context) {
  const sessionId = app.state.selectedId;
  const work = context.work ?? {};
  const objectiveInput = h('input', {
    class: 'input', type: 'text', placeholder: 'Set a durable goal for this session...', value: work.goal?.objective ?? '',
    attrs: { 'aria-label': 'Durable goal objective' },
    on: { keydown: (event) => {
      if (event.key === 'Enter') void app.actions.setGoal(sessionId, objectiveInput.value.trim());
    } },
  });
  const taskInput = h('input', {
    class: 'input', type: 'text', placeholder: 'Add a task...', attrs: { 'aria-label': 'New task title' },
    on: { keydown: (event) => {
      if (event.key !== 'Enter') return;
      void app.actions.addTask(sessionId, taskInput.value);
      taskInput.value = '';
    } },
  });
  const goalButtons = [];
  if (work.goal) {
    if (work.goal.status === 'active') {
      goalButtons.push(h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.goalAction(sessionId, 'complete', { evidence: 'Completed from the desktop work panel.' }) },
      }, 'Complete goal'));
      goalButtons.push(h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => void app.actions.goalAction(sessionId, 'block', { reason: 'Blocked from the desktop work panel.' }) },
      }, 'Block goal'));
    } else {
      goalButtons.push(h('button', {
        class: 'button secondary small', type: 'button', on: { click: () => void app.actions.goalAction(sessionId, 'reopen') },
      }, 'Reopen goal'));
    }
  }
  goalButtons.push(h('button', {
    class: 'button ghost small', type: 'button', on: { click: () => void app.actions.setGoal(sessionId, null) },
  }, work.goal ? 'Clear goal' : 'Save goal'));
  const session = app.state.sessions.find((item) => item.id === sessionId);
  return h('div', { class: 'view-card' },
    h('h3', null, 'Durable work and goal'),
    h('div', { class: 'work-editor' }, objectiveInput, workSaveButton(app, sessionId, objectiveInput, work.goal)),
    work.goal ? h('div', { class: 'goal-line' }, icon('target', 15), h('strong', null, work.goal.objective),
      h('span', { class: 'badge' }, work.goal.status)) : h('p', { class: 'muted' }, 'No durable goal is set for this session.'),
    work.goal?.evidence ? h('p', { class: 'muted' }, `Evidence: ${work.goal.evidence}`) : null,
    work.goal?.blockedReason ? h('p', { class: 'muted' }, `Blocked: ${work.goal.blockedReason}`) : null,
    h('div', { class: 'goal-actions' }, goalButtons),
    renderGoalLoopControls(app, sessionId, session?.goalLoop),
    (work.tasks ?? []).length > 0 ? h('div', { class: 'task-list' }, work.tasks.map((task) => h('div', { class: 'task-row editable' },
      h('span', { class: 'task-id' }, task.id), h('span', { class: 'task-title' }, task.title),
      taskSelect(app, sessionId, task)))) : h('p', { class: 'muted' }, 'No tasks yet.'),
    h('div', { class: 'task-add' }, taskInput, h('button', {
      class: 'button secondary small', type: 'button',
      on: { click: () => {
        void app.actions.addTask(sessionId, taskInput.value);
        taskInput.value = '';
      } },
    }, 'Add task')));
}

function renderGoalLoopControls(app, sessionId, loop) {
  if (!loop) return null;
  const label = goalLoopStateLabel(loop);
  const tone = goalLoopTone(loop);
  const limitInput = h('input', {
    class: 'input goal-loop-limit', type: 'number', min: '1', max: '50', step: '1', value: String(loop.maxTurns),
    attrs: { 'aria-label': 'Goal continuation limit' },
    on: { change: (event) => {
      const value = Number(event.target.value);
      if (Number.isInteger(value)) void app.actions.setGoalLoop(sessionId, { maxTurns: value });
    } },
  });
  return h('div', { class: 'goal-loop-panel' },
    h('div', { class: 'goal-loop-head' },
      h('strong', null, 'Goal continuation loop'),
      h('span', { class: `badge ${tone === 'subtle' ? 'subtle' : tone}` }, label)),
    h('p', { class: 'muted' }, 'Continue automatically after a turn while the goal stays active.'),
    h('div', { class: 'goal-loop-controls' },
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.setGoalLoop(sessionId, { enabled: !loop.enabled }) },
      }, loop.enabled ? 'Stop loop' : 'Start loop'),
      h('label', { class: 'goal-loop-limit-label' }, 'Limit', limitInput),
      h('span', { class: 'muted small' }, `${loop.turnsUsed} / ${loop.maxTurns} continuations`)),
    loop.lastError ? h('p', { class: 'muted small goal-loop-error' }, loop.lastError) : null);
}

function workSaveButton(app, sessionId, input, goal) {
  return h('button', {
    class: 'button secondary small', type: 'button',
    on: { click: () => void app.actions.setGoal(sessionId, input.value.trim()) },
  }, goal ? 'Update goal' : 'Set goal');
}

function taskSelect(app, sessionId, task) {
  const select = h('select', {
    class: 'input task-status-select', attrs: { 'aria-label': `Status for ${task.id}` },
    on: { change: (event) => void app.actions.setTaskStatus(sessionId, task.id, event.target.value) },
  }, ['pending', 'in_progress', 'completed', 'blocked'].map((status) => h('option', { value: status }, status.replaceAll('_', ' '))));
  select.value = task.status;
  return select;
}

export function renderContextPopover(container, app) {
  const { state } = app;
  const session = state.sessions.find((item) => item.id === state.selectedId);
  const data = state.sessionData.get(state.selectedId);
  if (!session || !data) return;
  const context = data.context;
  const usage = context ? usageNumbers(context) : null;
  mount(container, h('div', { class: 'popover-card context-popover' },
    h('div', { class: 'popover-head' },
      h('strong', null, session.title),
      h('button', {
        class: 'icon-button', type: 'button', attrs: { 'aria-label': 'Close context summary' },
        on: { click: () => app.actions.closeContextPopover() },
      }, icon('x', 14))),
    h('div', { class: 'key-values compact' },
      keyValue('Destination', destinationLabel(session)),
      keyValue('Workspace', workspaceLabel(session)),
      keyValue('Model', modelLabel(session.model)),
      keyValue('Review posture', POSTURE_LABELS.get(session.reviewPosture) ?? 'Auto-review'),
      keyValue('Status', data.status ?? session.status ?? 'idle'),
      keyValue('Pinned context', String((context?.pins ?? []).length)),
      keyValue('Goal loop', session.goalLoop?.enabled ? goalLoopStateLabel(session.goalLoop) : 'Off'),
      keyValue('Latest tokens', tokenSummaryText(outcomeTokenBreakdown(context?.latestOutcome))),
      keyValue('Context sources', contextSourcesSummaryText(data.sources, {
        loading: data.sourcesLoading, error: data.sourcesError,
      })),
      keyValue('Activity', formatRelative(session.lastActivityAt ?? session.updatedAt))),
    usage ? h('div', { class: 'popover-context' },
      h('div', { class: 'popover-label' }, 'Context fill'),
      usage.percent !== null ? h('div', { class: 'meter small' }, h('div', { class: 'meter-fill', style: { width: `${Math.min(100, usage.percent)}%` } })) : null,
      h('div', { class: 'muted small' }, `${formatNumber(usage.used)} / ${usage.limit ? formatNumber(usage.limit) : 'unknown'} tokens${usage.percent !== null ? ` · ${usage.percent}% used` : ''}`)) : null,
    context?.work?.goal ? h('div', { class: 'popover-goal' },
      icon('target', 14), h('span', null, context.work.goal.objective)) : null,
    h('div', { class: 'popover-actions' },
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => {
          app.actions.setView('context');
          app.actions.closeContextPopover();
        } },
      }, 'Open Context details'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => {
          app.actions.setView('trajectory');
          app.actions.closeContextPopover();
        } },
      }, 'Open Trajectory'))));
}

function usageNumbers(context) {
  const measurement = context.measurement ?? {};
  const observed = context.contextUsage ?? {};
  const used = finiteOrNull(measurement.tokens) ?? finiteOrNull(measurement.estimated_tokens)
    ?? finiteOrNull(observed.estimatedTokens) ?? 0;
  const limit = finiteOrNull(measurement.windowTokens) ?? finiteOrNull(measurement.limitTokens)
    ?? finiteOrNull(observed.limitTokens) ?? null;
  const percent = limit ? Math.round((used / limit) * 100) : null;
  return { used, limit, percent };
}

function statCard(label, value) {
  return h('div', { class: 'stat-card' }, h('span', { class: 'stat-label' }, label), h('strong', { class: 'stat-value' }, value));
}

function keyValue(label, value) {
  return h('div', { class: 'key-value' }, h('span', { class: 'key' }, label), h('span', { class: 'value' }, value ?? '—'));
}

function auditSummary(entry) {
  const id = entry?.decisionId ?? entry?.decision_id ?? entry?.id ?? entry?.requestId ?? entry?.request_id ?? '';
  const status = entry?.outcome ?? entry?.status ?? entry?.kind ?? '';
  return [status, id].filter(Boolean).join(' · ') || 'entry';
}

function recordBrief(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.content === 'string') return payload.content.replace(/\s+/gu, ' ').slice(0, 90);
  if (typeof payload.text === 'string') return payload.text.replace(/\s+/gu, ' ').slice(0, 90);
  if (payload.turnId ?? payload.turn_id) return String(payload.turnId ?? payload.turn_id);
  if (payload.toolName ?? payload.tool_name) return String(payload.toolName ?? payload.tool_name);
  return Object.keys(payload).slice(0, 4).join(', ');
}

function prettyCompact(value) {
  const text = prettyJson(value);
  return text.length > 220 ? `${text.replace(/\s+/gu, ' ').slice(0, 217)}…` : text.replace(/\s+/gu, ' ');
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}
