// SPDX-License-Identifier: Apache-2.0
import { fromLocalDateTimeInput, toLocalDateTimeInput } from './scheduled-format.js';

export function emptyScheduledForm() {
  return {
    name: '',
    prompt: '',
    scheduleKind: 'interval',
    minutes: '60',
    time: '09:00',
    at: toLocalDateTimeInput(Date.now() + 3_600_000),
    cron: '0 9 * * *',
    targetSessionId: '',
    check: '',
    destination: 'chats',
    model: '',
    reviewPosture: 'auto-review',
    runInWorktree: false,
  };
}

export function scheduledFormFromTask(task) {
  return {
    name: task.name,
    prompt: task.prompt,
    scheduleKind: task.schedule?.kind ?? 'interval',
    minutes: String(task.schedule?.minutes ?? 60),
    time: task.schedule?.time ?? '09:00',
    at: toLocalDateTimeInput(task.schedule?.kind === 'once' ? task.schedule.at : Date.now() + 3_600_000),
    cron: task.schedule?.kind === 'cron' ? task.schedule.cron : '0 9 * * *',
    targetSessionId: task.targetSessionId ?? '',
    check: task.check ?? '',
    destination: task.destination?.kind === 'project' ? `project:${task.destination.projectId}` : 'chats',
    model: task.model ? JSON.stringify(task.model) : '',
    reviewPosture: task.reviewPosture ?? 'auto-review',
    runInWorktree: task.runInWorktree === true,
  };
}

export function scheduledBodyFromForm(form) {
  const schedule = buildSchedule(form);
  const destination = buildDestination(form.destination);
  let model = null;
  if (form.model) {
    try {
      model = JSON.parse(form.model);
    } catch {
      throw new Error('Model selection is invalid.');
    }
  }
  const check = (form.check ?? '').trim();
  const targetSessionId = (form.targetSessionId ?? '').trim() || null;
  const runInWorktree = Boolean(form.runInWorktree) && !targetSessionId && destination.kind === 'project';
  return {
    name: (form.name ?? '').trim(),
    prompt: (form.prompt ?? '').trim(),
    schedule,
    destination,
    targetSessionId,
    check: check || null,
    model,
    reviewPosture: form.reviewPosture || 'auto-review',
    runInWorktree,
  };
}

function buildSchedule(form) {
  if (form.scheduleKind === 'interval') {
    const minutes = Number(form.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10_080) {
      throw new Error('Interval must be between 1 and 10080 minutes.');
    }
    return { kind: 'interval', minutes };
  }
  if (form.scheduleKind === 'daily') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/u.test(form.time ?? '')) {
      throw new Error('Choose a valid daily time.');
    }
    return { kind: 'daily', time: form.time };
  }
  if (form.scheduleKind === 'once') {
    const at = fromLocalDateTimeInput(form.at);
    if (at === null) throw new Error('Choose a valid date and time.');
    return { kind: 'once', at };
  }
  if (form.scheduleKind === 'cron') {
    const cron = (form.cron ?? '').trim();
    if (!cron || cron.length > 120 || cron.split(/\s+/u).length !== 5) {
      throw new Error('Cron expression requires five fields.');
    }
    return { kind: 'cron', cron };
  }
  throw new Error('Choose a schedule.');
}

function buildDestination(value) {
  if (value === 'chats') return { kind: 'chats' };
  if (typeof value === 'string' && value.startsWith('project:')) {
    const projectId = value.slice('project:'.length);
    if (projectId) return { kind: 'project', projectId };
  }
  throw new Error('Choose a destination.');
}

export function installScheduledActions(app, actions) {
  installScheduledLoadActions(app, actions);
  installScheduledRunActions(app, actions);
}

function installScheduledLoadActions(app, actions) {
  const { state, api } = app;
  const store = () => state.scheduledTasks;
  Object.assign(actions, {
    async openScheduledTasks() {
      state.dialogs = { type: 'scheduled' };
      const scheduled = store();
      scheduled.editingId = null;
      scheduled.form = null;
      scheduled.confirmDeleteId = null;
      scheduled.error = null;
      app.renderDialogs();
      await actions.refreshScheduledTasks();
    },
    async refreshScheduledTasks() {
      const scheduled = store();
      if (scheduled.loading) {
        scheduled.reload = true;
        return;
      }
      scheduled.loading = true;
      try {
        const result = await api.get('/api/scheduled-tasks');
        scheduled.tasks = result.tasks ?? [];
        scheduled.loaded = true;
        scheduled.error = null;
      } catch (error) {
        scheduled.error = error.message || error.code;
      } finally {
        scheduled.loading = false;
        if (scheduled.reload) {
          scheduled.reload = false;
          void actions.refreshScheduledTasks();
          return;
        }
        if (state.dialogs?.type === 'scheduled') app.renderDialogs();
      }
    },
    openScheduledEditor(taskId = null) {
      const scheduled = store();
      const task = taskId ? scheduled.tasks.find((item) => item.id === taskId) : null;
      scheduled.editingId = task?.id ?? null;
      scheduled.form = task ? scheduledFormFromTask(task) : emptyScheduledForm();
      scheduled.confirmDeleteId = null;
      scheduled.error = null;
      app.renderDialogs();
      requestAnimationFrame(() => {
        const input = app.refs?.dialogRoot?.querySelector?.('[data-scheduled-field="name"]');
        input?.focus();
      });
    },
    closeScheduledEditor() {
      const scheduled = store();
      scheduled.editingId = null;
      scheduled.form = null;
      scheduled.error = null;
      app.renderDialogs();
    },
    setScheduledFormField(field, value) {
      const form = store().form;
      if (form) form[field] = value;
    },
    async saveScheduledTask() {
      const scheduled = store();
      if (!scheduled.form || scheduled.busy) return;
      let body;
      try {
        body = scheduledBodyFromForm(scheduled.form);
      } catch (error) {
        scheduled.error = error.message;
        app.renderDialogs();
        return;
      }
      scheduled.busy = true;
      scheduled.error = null;
      app.renderDialogs();
      try {
        const editing = scheduled.editingId;
        if (editing) {
          await api.patch(`/api/scheduled-tasks/${encodeURIComponent(editing)}`, body);
        } else {
          await api.post('/api/scheduled-tasks', body);
        }
        scheduled.busy = false;
        scheduled.editingId = null;
        scheduled.form = null;
        actions.toast(editing ? 'Scheduled task updated.' : 'Scheduled task created.');
        await actions.refreshScheduledTasks();
      } catch (error) {
        scheduled.busy = false;
        scheduled.error = error.message || error.code;
        app.renderDialogs();
      }
    },
  });
}

function installScheduledRunActions(app, actions) {
  const { state, api } = app;
  const store = () => state.scheduledTasks;
  Object.assign(actions, {
    async toggleScheduledTask(taskId, enabled) {
      try {
        await api.patch(`/api/scheduled-tasks/${encodeURIComponent(taskId)}`, { enabled });
        await actions.refreshScheduledTasks();
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async runScheduledTask(taskId) {
      try {
        const result = await api.post(`/api/scheduled-tasks/${encodeURIComponent(taskId)}/run`, {});
        if (result.task?.lastStatus === 'error') {
          actions.toast(`Run failed: ${result.task.lastError ?? 'unknown error'}`, 'error');
        } else {
          actions.toast(`Ran “${result.task?.name ?? 'scheduled task'}”.`, 'success');
        }
        await Promise.all([actions.refreshScheduledTasks(), actions.refreshSessions()]);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    confirmDeleteScheduledTask(taskId) {
      store().confirmDeleteId = taskId;
      app.renderDialogs();
    },
    cancelDeleteScheduledTask() {
      store().confirmDeleteId = null;
      app.renderDialogs();
    },
    async deleteScheduledTask(taskId) {
      try {
        await api.delete(`/api/scheduled-tasks/${encodeURIComponent(taskId)}`);
        store().confirmDeleteId = null;
        await actions.refreshScheduledTasks();
        actions.toast('Scheduled task deleted.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}
