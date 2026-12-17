// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount } from './dom.js';

const TASK_STATUS_OPTIONS = Object.freeze([
  ['pending', 'Pending'],
  ['in_progress', 'In progress'],
  ['completed', 'Completed'],
  ['blocked', 'Blocked'],
]);
const TASK_STATUS_LABELS = new Map(TASK_STATUS_OPTIONS);
const GOAL_STATUS_LABELS = new Map([
  ['active', 'Active'],
  ['completed', 'Completed'],
  ['blocked', 'Blocked'],
]);

export function workTaskCounts(work) {
  const tasks = Array.isArray(work?.tasks) ? work.tasks : [];
  const counts = { total: tasks.length, done: 0, pending: 0, inProgress: 0, blocked: 0 };
  for (const task of tasks) {
    if (task?.status === 'completed') counts.done += 1;
    else if (task?.status === 'in_progress') counts.inProgress += 1;
    else if (task?.status === 'blocked') counts.blocked += 1;
    else counts.pending += 1;
  }
  return counts;
}

export function workSummaryText(work) {
  const goal = work?.goal ?? null;
  const counts = workTaskCounts(work);
  const activeTask = Array.isArray(work?.tasks)
    ? work.tasks.find((task) => task?.status === 'in_progress') : null;
  if (!goal && counts.total === 0) return 'No goal or tasks yet';
  if (!goal) return `No goal set · ${counts.done}/${counts.total} tasks done`;
  if (activeTask) return `${goal.objective} · ${activeTask.id} in progress`;
  return goal.objective;
}

export function workTaskStatusLabel(status) {
  return TASK_STATUS_LABELS.get(status) ?? 'Pending';
}

export function workGoalStatusLabel(status) {
  return GOAL_STATUS_LABELS.get(status) ?? 'Active';
}

export function workGoalTone(status) {
  if (status === 'completed') return 'success';
  if (status === 'blocked') return 'warning';
  return 'info';
}

export function workTaskTone(status) {
  if (status === 'completed') return 'success';
  if (status === 'blocked') return 'warning';
  if (status === 'in_progress') return 'info';
  return 'subtle';
}

export function renderWorkPanel(container, app) {
  const { state } = app;
  const sessionId = state.selectedId;
  if (!sessionId || state.newSession) {
    mount(container);
    return;
  }
  const data = state.sessionData.get(sessionId);
  const work = data?.work ?? data?.context?.work ?? null;
  const tasks = Array.isArray(work?.tasks) ? work.tasks : [];
  const goal = work?.goal ?? null;
  const counts = workTaskCounts(work);
  const panel = ensureWorkPanelState(state);
  const collapsed = panel.collapsed.has(sessionId);
  const editingGoal = panel.editingGoal.has(sessionId);
  const header = renderPanelHeader(app, sessionId, work, goal, counts, collapsed);
  const body = collapsed ? null : renderPanelBody(app, sessionId, goal, tasks, counts, editingGoal);
  mount(container, h('div', { class: 'work-panel-card' }, header, body));
  applyPendingFocus(container, panel);
}

function renderPanelHeader(app, sessionId, work, goal, counts, collapsed) {
  const summary = workSummaryText(work);
  const progressLabel = counts.total > 0 ? `${counts.done}/${counts.total} done` : 'No tasks';
  return h('button', {
    class: 'work-panel-toggle', type: 'button',
    attrs: {
      'aria-expanded': collapsed ? 'false' : 'true',
      'aria-controls': 'work-panel-body',
    },
    on: {
      click: () => toggleCollapsed(app, sessionId),
    },
  },
  icon('target', 14),
  h('span', { class: 'work-panel-title' }, 'Work'),
  h('span', { class: 'work-panel-summary', title: summary }, summary),
  goal ? h('span', { class: `badge work-panel-goal-badge ${workGoalTone(goal.status)}` }, workGoalStatusLabel(goal.status)) : null,
  h('span', { class: 'badge subtle work-panel-progress' }, progressLabel),
  icon(collapsed ? 'chevron' : 'chevronDown', 14));
}

function renderPanelBody(app, sessionId, goal, tasks, counts, editingGoal) {
  const tasksSection = tasks.length === 0
    ? h('p', { class: 'muted small work-panel-empty-tasks' }, 'No tasks yet.')
    : h('div', { class: 'work-panel-task-list' }, tasks.map((task) => renderTaskRow(app, sessionId, task)));
  const sectionHead = h('div', { class: 'work-panel-section-head' },
    h('span', { class: 'work-panel-section-title' }, tasks.length > 0 ? `Tasks · ${counts.done}/${tasks.length} done` : 'Tasks'),
    goal || tasks.length > 0 ? h('button', {
      class: 'link-button work-panel-clear', type: 'button',
      attrs: { 'data-work-action': 'clear-work' },
      on: { click: () => void app.actions.clearWork(sessionId) },
    }, 'Clear work') : null);
  const empty = !goal && tasks.length === 0
    ? h('p', { class: 'muted small work-panel-empty' }, 'No goal or tasks yet. Set a goal or add a task to start tracking work.')
    : null;
  return h('div', { class: 'work-panel-body', id: 'work-panel-body' },
    empty,
    renderGoalSection(app, sessionId, goal, editingGoal),
    sectionHead,
    tasksSection,
    renderAddTask(app, sessionId));
}

function renderGoalSection(app, sessionId, goal, editingGoal) {
  if (!goal) return h('div', { class: 'work-goal' }, renderGoalForm(app, sessionId, '', 'empty'));
  if (editingGoal) return h('div', { class: 'work-goal' }, renderGoalForm(app, sessionId, goal.objective, 'edit'));
  const actions = goalActions(app, sessionId, goal);
  return h('div', { class: 'work-goal' },
    h('div', { class: 'work-goal-row' },
      icon('target', 13),
      h('span', { class: 'work-goal-objective', title: goal.objective }, goal.objective),
      h('span', { class: `badge ${workGoalTone(goal.status)}` }, workGoalStatusLabel(goal.status))),
    goal.evidence ? h('p', { class: 'muted small work-goal-note' }, `Evidence: ${goal.evidence}`) : null,
    goal.blockedReason ? h('p', { class: 'muted small work-goal-note' }, `Blocked: ${goal.blockedReason}`) : null,
    h('div', { class: 'work-goal-actions' }, actions));
}

function goalActions(app, sessionId, goal) {
  const actions = [];
  if (goal.status === 'active') {
    actions.push(h('button', {
      class: 'button secondary small', type: 'button',
      attrs: { 'data-work-action': 'complete-goal' },
      on: { click: () => void app.actions.goalAction(sessionId, 'complete', { evidence: 'Completed from the desktop work panel.' }) },
    }, 'Complete'));
    actions.push(h('button', {
      class: 'button ghost small', type: 'button',
      attrs: { 'data-work-action': 'block-goal' },
      on: { click: () => void app.actions.goalAction(sessionId, 'block', { reason: 'Blocked from the desktop work panel.' }) },
    }, 'Block'));
  } else {
    actions.push(h('button', {
      class: 'button secondary small', type: 'button',
      attrs: { 'data-work-action': 'reopen-goal' },
      on: { click: () => void app.actions.goalAction(sessionId, 'reopen') },
    }, 'Reopen'));
  }
  actions.push(h('button', {
    class: 'button ghost small', type: 'button',
    attrs: { 'data-work-action': 'edit-goal' },
    dataset: { workFocus: 'edit-goal' },
    on: { click: () => beginEditGoal(app, sessionId) },
  }, 'Edit'));
  return actions;
}

function renderGoalForm(app, sessionId, objective, mode) {
  const input = h('input', {
    class: 'input work-goal-input', type: 'text',
    placeholder: mode === 'empty' ? 'Set a durable goal...' : 'Update the goal...',
    value: objective,
    attrs: { 'aria-label': 'Goal objective', maxlength: '2048' },
    dataset: { workFocus: 'goal-input' },
    on: {
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault?.();
          void saveGoal(app, sessionId, input, mode);
        } else if (event.key === 'Escape') {
          event.preventDefault?.();
          cancelGoalEdit(app, sessionId, mode);
        }
      },
    },
  });
  const saveLabel = mode === 'empty' ? 'Set goal' : 'Save goal';
  const saveButton = h('button', {
    class: 'button secondary small', type: 'button',
    attrs: { 'data-work-action': 'save-goal' },
    on: { click: () => void saveGoal(app, sessionId, input, mode) },
  }, saveLabel);
  const cancelButton = mode === 'empty' ? null : h('button', {
    class: 'button ghost small', type: 'button',
    attrs: { 'data-work-action': 'cancel-goal' },
    on: { click: () => cancelGoalEdit(app, sessionId, mode) },
  }, 'Cancel');
  return h('div', { class: 'work-goal-form' },
    h('div', { class: 'work-goal-form-row' }, input, saveButton, cancelButton),
    mode === 'empty' ? h('span', { class: 'muted small work-goal-note' }, 'No goal is set for this session.') : null);
}

async function saveGoal(app, sessionId, input, mode) {
  const text = input.value.trim();
  if (!text) {
    app.actions.toast('Enter a goal objective.', 'error');
    return;
  }
  const work = await app.actions.setGoal(sessionId, text);
  if (!work) return;
  if (mode === 'edit') {
    const panel = ensureWorkPanelState(app.state);
    panel.editingGoal.delete(sessionId);
    panel.focusSelector = 'edit-goal';
    app.renderWorkPanel?.();
  }
}

function beginEditGoal(app, sessionId) {
  const panel = ensureWorkPanelState(app.state);
  panel.editingGoal.add(sessionId);
  panel.focusSelector = 'goal-input';
  app.renderWorkPanel?.();
}

function cancelGoalEdit(app, sessionId, mode) {
  if (mode !== 'edit') return;
  const panel = ensureWorkPanelState(app.state);
  panel.editingGoal.delete(sessionId);
  panel.focusSelector = 'edit-goal';
  app.renderWorkPanel?.();
}

function toggleCollapsed(app, sessionId) {
  const panel = ensureWorkPanelState(app.state);
  if (panel.collapsed.has(sessionId)) panel.collapsed.delete(sessionId);
  else panel.collapsed.add(sessionId);
  app.renderWorkPanel?.();
}

function renderTaskRow(app, sessionId, task) {
  const detail = task.status === 'completed' ? task.evidence
    : task.status === 'blocked' ? task.blockedReason : null;
  const select = h('select', {
    class: `input work-task-status ${workTaskTone(task.status)}`,
    attrs: {
      'aria-label': `Status for ${task.id}`,
      'data-work-task': task.id,
    },
    on: { change: (event) => void app.actions.setTaskStatus(sessionId, task.id, event.target.value) },
  }, TASK_STATUS_OPTIONS.map(([value, label]) => h('option', { value }, label)));
  select.value = task.status;
  return h('div', { class: `work-task-row ${workTaskTone(task.status)}` },
    h('span', { class: 'work-task-id' }, task.id),
    h('div', { class: 'work-task-main' },
      h('span', { class: `work-task-title ${task.status === 'completed' ? 'done' : ''}` }, task.title),
      detail ? h('span', { class: 'work-task-detail muted small', title: detail }, detail) : null),
    select);
}

function renderAddTask(app, sessionId) {
  const input = h('input', {
    class: 'input work-task-input', type: 'text', placeholder: 'Add a task...',
    attrs: { 'aria-label': 'New task title', maxlength: '512' },
    dataset: { workFocus: 'task-input' },
    on: {
      keydown: (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault?.();
        void addTaskFromInput(app, sessionId, input);
      },
    },
  });
  return h('div', { class: 'work-task-add' }, input, h('button', {
    class: 'button secondary small', type: 'button',
    attrs: { 'data-work-action': 'add-task' },
    on: { click: () => void addTaskFromInput(app, sessionId, input) },
  }, 'Add task'));
}

async function addTaskFromInput(app, sessionId, input) {
  const title = input.value.trim();
  if (!title) return;
  const work = await app.actions.addTask(sessionId, title);
  if (!work) return;
  input.value = '';
  const panel = ensureWorkPanelState(app.state);
  panel.focusSelector = 'task-input';
  app.renderWorkPanel?.();
}

function ensureWorkPanelState(state) {
  if (!state.workPanel) {
    state.workPanel = { collapsed: new Set(), editingGoal: new Set(), focusSelector: null };
  }
  return state.workPanel;
}

function applyPendingFocus(container, panel) {
  const selector = panel.focusSelector;
  if (!selector) return;
  panel.focusSelector = null;
  if (typeof container.querySelector !== 'function') return;
  const target = container.querySelector(`[data-work-focus="${selector}"]`);
  target?.focus?.();
}
