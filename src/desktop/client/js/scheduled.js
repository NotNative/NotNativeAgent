// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import { destinationLabel, modelLabel } from './state.js';
import { formatScheduledTimestamp, scheduleSummary, scheduledStatusSummary } from './scheduled-format.js';

const POSTURES = [
  ['auto-review', 'Auto-review'],
  ['prompt', 'Prompt'],
  ['unattended', 'Unattended'],
];

export function renderScheduledDialog(app) {
  const scheduled = app.state.scheduledTasks;
  const body = h('div', { class: 'scheduled-layout' },
    scheduled.form ? renderTaskEditor(app) : renderTaskList(app));
  const footer = h('div', { class: 'dialog-footer' },
    h('span', { class: 'muted small' }, 'Scheduled runs create normal sessions with normal review and waiting.'),
    h('button', {
      class: 'button ghost', type: 'button',
      on: { click: () => app.actions.closeDialog() },
    }, 'Done'));
  return h('div', {
    class: 'dialog-card wide scheduled-dialog',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Scheduled tasks', tabindex: '-1' },
  },
  h('div', { class: 'dialog-head' },
    h('h2', null, 'Scheduled tasks'),
    h('button', {
      class: 'icon-button', type: 'button', attrs: { 'aria-label': 'Close scheduled tasks' },
      on: { click: () => app.actions.closeDialog() },
    }, icon('x', 16))),
  h('div', { class: 'dialog-body' }, body),
  footer);
}

function renderTaskList(app) {
  const scheduled = app.state.scheduledTasks;
  const nodes = [];
  nodes.push(h('div', { class: 'scheduled-toolbar' },
    h('div', null,
      h('h3', null, 'Tasks'),
      h('p', { class: 'muted small' }, 'Durable schedules stored under ~/.nna/desktop.')),
    h('button', {
      class: 'button primary small', type: 'button',
      on: { click: () => app.actions.openScheduledEditor(null) },
    }, icon('plus', 14), 'New task')));
  if (scheduled.error) {
    nodes.push(h('div', { class: 'callout warning' }, icon('alert', 15), h('div', null, scheduled.error)));
  }
  if (!scheduled.loaded) {
    nodes.push(h('div', { class: 'section-empty' }, 'Loading scheduled tasks…'));
    return h('div', { class: 'settings-section' }, nodes);
  }
  if (scheduled.tasks.length === 0) {
    nodes.push(h('div', { class: 'callout' },
      icon('clock', 15),
      h('div', null, h('strong', null, 'No scheduled tasks'),
        h('p', null, 'Create a task to send a prompt to a new session on a schedule.'))));
    return h('div', { class: 'settings-section' }, nodes);
  }
  nodes.push(h('div', { class: 'scheduled-list' }, scheduled.tasks.map((task) => renderTaskCard(app, task))));
  return h('div', { class: 'settings-section' }, nodes);
}

function renderTaskCard(app, task) {
  const scheduled = app.state.scheduledTasks;
  const running = task.lastStatus === 'running';
  const loopHold = task.loopApproval === 'required'
    ? 'Awaiting local approval'
    : task.loopApproval === 'outdated' ? 'Loop changed; approve again' : null;
  const nextLabel = task.enabled && task.nextRunAt !== null
    ? formatScheduledTimestamp(task.nextRunAt)
    : loopHold ?? 'Paused';
  const target = task.targetSessionId
    ? app.state.sessions.find((session) => session.id === task.targetSessionId)
    : null;
  const destinationText = task.targetSessionId
    ? `Session · ${target?.title ?? task.targetSessionId}`
    : destinationLabel(task);
  const actions = scheduled.confirmDeleteId === task.id
    ? h('span', { class: 'scheduled-confirm' },
      h('span', { class: 'small muted' }, 'Delete this task?'),
      h('button', {
        class: 'button danger small', type: 'button',
        on: { click: () => void app.actions.deleteScheduledTask(task.id) },
      }, 'Delete'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => app.actions.cancelDeleteScheduledTask() },
      }, 'Cancel'))
    : h('button', {
      class: 'button ghost small danger-text', type: 'button',
      on: { click: () => app.actions.confirmDeleteScheduledTask(task.id) },
    }, icon('trash', 13), 'Delete');
  const lastSession = task.lastSessionId
    ? h('button', {
      class: 'button ghost small', type: 'button',
      on: {
        click: () => {
          const sessionId = task.lastSessionId;
          app.actions.closeDialog();
          void app.actions.selectSession(sessionId);
        },
      },
    }, 'Open session')
    : null;
  return h('div', { class: `scheduled-card ${task.enabled ? '' : 'paused'}` },
    h('div', { class: 'scheduled-card-head' },
      h('div', { class: 'scheduled-card-title' },
        h('strong', null, task.name),
        h('span', { class: `badge ${task.enabled ? 'success' : 'subtle'}` }, task.enabled ? 'Active' : 'Paused'),
        h('span', { class: 'badge subtle' }, scheduleSummary(task.schedule)),
        task.loopFile ? h('span', { class: 'badge subtle' }, task.loopScope === 'project' ? 'Loop file' : 'User loop') : null),
      h('span', { class: 'scheduled-next muted small' }, `Next: ${nextLabel}`)),
    loopHold ? h('div', { class: 'scheduled-error warning-text small' }, loopHold) : null,
    h('p', { class: 'scheduled-prompt' }, task.prompt.length > 180 ? `${task.prompt.slice(0, 177)}…` : task.prompt),
    h('div', { class: 'scheduled-meta muted small' },
      h('span', null, `${destinationText} · ${modelLabel(task.model)} · ${postureLabel(task.reviewPosture)}${task.check ? ' · Check' : ''}${task.runInWorktree ? ' · Worktree' : ''}`),
      h('span', null, scheduledStatusSummary(task))),
    task.lastError ? h('div', { class: 'scheduled-error error-text small' }, task.lastError) : null,
    renderTaskHistory(task),
    h('div', { class: 'scheduled-actions' },
      h('button', {
        class: 'button secondary small', type: 'button', disabled: running,
        on: { click: () => void app.actions.runScheduledTask(task.id) },
      }, icon('play', 13), running ? 'Running…' : 'Run now'),
      h('button', {
        class: 'button ghost small', type: 'button', disabled: running,
        on: { click: () => void app.actions.toggleScheduledTask(task.id, !task.enabled) },
      }, task.enabled ? 'Pause' : 'Resume'),
      h('button', {
        class: 'button ghost small', type: 'button', disabled: running || Boolean(task.loopFile),
        title: task.loopFile ? 'Edit the loop markdown file to change its fields' : null,
        on: { click: () => app.actions.openScheduledEditor(task.id) },
      }, 'Edit'),
      lastSession,
      actions));
}

function renderTaskHistory(task) {
  const history = Array.isArray(task.history) ? task.history.slice(-3).reverse() : [];
  if (history.length === 0) return null;
  return h('div', { class: 'scheduled-history muted small' },
    history.map((entry) => {
      const detail = entry.error ? ` · ${entry.error.slice(0, 120)}` : '';
      const trigger = entry.trigger === 'manual' ? 'manual' : 'scheduled';
      return h('div', null, `${formatScheduledTimestamp(entry.runAt)} · ${entry.status} (${trigger})${detail}`);
    }));
}

function renderTaskEditor(app) {
  const scheduled = app.state.scheduledTasks;
  const form = scheduled.form;
  const error = scheduled.error
    ? h('div', { class: 'callout warning' }, icon('alert', 15), h('div', null, scheduled.error))
    : null;
  const title = scheduled.editingId ? 'Edit scheduled task' : 'New scheduled task';
  const body = h('form', {
    class: 'form-stack scheduled-form',
    on: {
      submit: (event) => {
        event.preventDefault();
        void app.actions.saveScheduledTask();
      },
    },
  },
  error,
  field('Task name',
    h('input', {
      class: 'input', type: 'text', value: form.name, placeholder: 'Daily repository summary',
      attrs: { 'aria-label': 'Task name', 'data-scheduled-field': 'name', maxlength: '80', autocomplete: 'off' },
      on: { input: (event) => app.actions.setScheduledFormField('name', event.target.value) },
    }),
    'Up to 80 characters. Used as the new session title.'),
  field('Prompt',
    h('textarea', {
      class: 'input textarea', value: form.prompt, rows: 6, placeholder: 'Summarize repository changes since yesterday.',
      attrs: { 'aria-label': 'Task prompt', 'data-scheduled-field': 'prompt', maxlength: '20000' },
      on: { input: (event) => app.actions.setScheduledFormField('prompt', event.target.value) },
    }),
    'Up to 20000 characters. Sent through normal session ingress.'),
  field('Pre-run check',
    h('input', {
      class: 'input', type: 'text', value: form.check, placeholder: 'Optional shell command; exit 0 runs, exit 1 skips',
      attrs: { 'aria-label': 'Pre-run check', 'data-scheduled-field': 'check', maxlength: '4000', autocomplete: 'off' },
      on: { input: (event) => app.actions.setScheduledFormField('check', event.target.value) },
    }),
    'Exit 0 with output appends the output to the prompt; exit 0 without output or exit 1 skips; other errors fail.'),
  renderScheduleFields(app, form),
  field('Target',
    renderTargetSelect(app, form.targetSessionId),
    'Target an existing idle session through normal ingress, or leave New session selected.'),
  form.targetSessionId
    ? h('p', { class: 'muted small' }, 'The target session keeps its own destination, model, and review posture.')
    : h('div', { class: 'form-grid' },
      field('Destination', renderDestinationSelect(app, form.destination)),
      field('Review posture', renderPostureSelect(app, form.reviewPosture))),
  form.targetSessionId ? null : field('Model', renderModelSelect(app, form.model), 'Default uses the primary route when the run starts.'),
  form.targetSessionId ? null : h('label', { class: 'switch-field' },
    h('input', {
      type: 'checkbox', checked: form.runInWorktree === true,
      attrs: { 'aria-label': 'Run in isolated worktree' },
      on: { change: (event) => app.actions.setScheduledFormField('runInWorktree', event.target.checked) },
    }),
    h('span', null, 'Run in an isolated worktree (project tasks only; cleaned up after the turn settles)')),
  h('div', { class: 'scheduled-form-actions' },
    h('button', {
      class: 'button ghost', type: 'button',
      on: { click: () => app.actions.closeScheduledEditor() },
    }, 'Cancel'),
    h('button', {
      class: 'button primary', type: 'submit', disabled: scheduled.busy === true,
    }, scheduled.busy ? 'Saving…' : scheduled.editingId ? 'Save changes' : 'Create task')));
  return h('div', { class: 'scheduled-editor' },
    h('div', { class: 'settings-section-head' }, h('h3', null, title)), body);
}

function renderScheduleFields(app, form) {
  const kind = h('select', {
    class: 'input', value: form.scheduleKind, attrs: { 'aria-label': 'Schedule kind' },
    on: {
      change: (event) => {
        app.actions.setScheduledFormField('scheduleKind', event.target.value);
        app.renderDialogs();
      },
    },
  },
  option('interval', 'Every interval', form.scheduleKind),
  option('daily', 'Daily', form.scheduleKind),
  option('cron', 'Cron expression', form.scheduleKind),
  option('once', 'Once', form.scheduleKind));
  let detail = null;
  if (form.scheduleKind === 'cron') {
    detail = field('Cron expression',
      h('input', {
        class: 'input', type: 'text', value: form.cron, placeholder: '0 9 * * *',
        attrs: { 'aria-label': 'Cron expression', 'data-scheduled-field': 'cron', maxlength: '120', autocomplete: 'off' },
        on: { input: (event) => app.actions.setScheduledFormField('cron', event.target.value) },
      }),
      'Five fields: minute hour day-of-month month day-of-week, service local time.');
  } else if (form.scheduleKind === 'interval') {
    detail = field('Every N minutes',
      h('input', {
        class: 'input', type: 'number', min: 1, max: 10_080, value: form.minutes,
        attrs: { 'aria-label': 'Interval minutes' },
        on: { input: (event) => app.actions.setScheduledFormField('minutes', event.target.value) },
      }),
      '1 to 10080 minutes (7 days).');
  } else if (form.scheduleKind === 'daily') {
    detail = field('Time of day',
      h('input', {
        class: 'input', type: 'time', value: form.time, attrs: { 'aria-label': 'Daily time' },
        on: { input: (event) => app.actions.setScheduledFormField('time', event.target.value) },
      }),
      'Uses the local time zone of the service.');
  } else {
    detail = field('Run at',
      h('input', {
        class: 'input', type: 'datetime-local', value: form.at, attrs: { 'aria-label': 'Once date and time' },
        on: { input: (event) => app.actions.setScheduledFormField('at', event.target.value) },
      }),
      'The task pauses after this occurrence.');
  }
  return h('div', { class: 'form-grid' },
    field('Schedule', kind),
    detail);
}

function renderTargetSelect(app, value) {
  const options = [option('', 'New session', value)];
  const sessions = app.state.sessions.filter((session) => session.archivedAt === null || session.archivedAt === undefined);
  for (const session of sessions) {
    options.push(option(session.id, `${session.title} · ${destinationLabel(session)}`, value));
  }
  if (value && !sessions.some((session) => session.id === value)) {
    options.push(option(value, `${value} (unavailable)`, value));
  }
  return h('select', {
    class: 'input', value, attrs: { 'aria-label': 'Target session' },
    on: {
      change: (event) => {
        app.actions.setScheduledFormField('targetSessionId', event.target.value);
        app.renderDialogs();
      },
    },
  }, options);
}

function renderDestinationSelect(app, value) {
  const options = [option('chats', 'Chats (new projectless chat)', value)];
  for (const project of app.state.projects) {
    options.push(option(`project:${project.id}`, `New session in ${project.name}`, value));
  }
  return h('select', {
    class: 'input', value, attrs: { 'aria-label': 'Destination' },
    on: { change: (event) => app.actions.setScheduledFormField('destination', event.target.value) },
  }, options);
}

function renderPostureSelect(app, value) {
  return h('select', {
    class: 'input', value, attrs: { 'aria-label': 'Review posture' },
    on: { change: (event) => app.actions.setScheduledFormField('reviewPosture', event.target.value) },
  }, POSTURES.map(([id, label]) => option(id, label, value)));
}

function renderModelSelect(app, value) {
  const options = [option('', 'Default model', value)];
  const seen = new Set();
  for (const profile of app.state.providers.profiles) {
    const providerId = profile.providerId ?? profile.profile_id;
    const model = profile.model;
    if (!providerId || !model) continue;
    const key = JSON.stringify({ providerId, model });
    if (seen.has(key)) continue;
    seen.add(key);
    const name = profile.displayName ?? profile.display_name ?? providerId;
    options.push(option(key, `${name} · ${model}`, value));
  }
  return h('select', {
    class: 'input', value, attrs: { 'aria-label': 'Model' },
    on: { change: (event) => app.actions.setScheduledFormField('model', event.target.value) },
  }, options);
}

function field(label, control, hint) {
  return h('label', { class: 'field' },
    h('span', { class: 'field-label' }, label),
    control,
    hint ? h('span', { class: 'field-hint' }, hint) : null);
}

function option(value, label, selected) {
  return h('option', { value, selected: value === selected }, label);
}

function postureLabel(posture) {
  const match = POSTURES.find(([id]) => id === posture);
  return match ? match[1] : 'Auto-review';
}
