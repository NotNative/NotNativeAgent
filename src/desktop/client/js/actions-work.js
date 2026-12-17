// SPDX-License-Identifier: Apache-2.0
import { ensureSessionData, upsertSession } from './state.js';

const TASK_DETAIL_DEFAULTS = Object.freeze({
  completed: 'Completed from the desktop work panel.',
  blocked: 'Blocked from the desktop work panel.',
});

export function taskUpdateDetail(status, detail) {
  if (typeof detail === 'string' && detail.trim()) return detail.trim();
  return TASK_DETAIL_DEFAULTS[status] ?? null;
}

export function applyWorkSnapshot(app, sessionId, work) {
  const data = ensureSessionData(sessionId);
  data.work = work;
  if (data.context) data.context = { ...data.context, work };
  if (app.state.selectedId !== sessionId || app.state.newSession) return data;
  if (app.state.view === 'context') app.renderCenterView?.();
  else if (app.state.view === 'chat') app.renderWorkPanel?.();
  app.renderTopbar?.();
  if (app.state.contextPopoverOpen) app.renderPopover?.();
  return data;
}

export function installWorkActions(app, actions) {
  const { state, api } = app;
  const applyWork = (sessionId, work) => applyWorkSnapshot(app, sessionId, work);
  const pathFor = (sessionId, suffix) => `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`;
  Object.assign(actions, {
    async setGoal(sessionId, objective) {
      const text = typeof objective === 'string' ? objective.trim() : '';
      try {
        const result = await api.put(pathFor(sessionId, '/work/goal'), { objective: text || null });
        applyWork(sessionId, result.work);
        actions.toast(text ? 'Goal saved.' : 'Goal cleared.');
        return result.work;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async goalAction(sessionId, action, body = {}) {
      try {
        const result = await api.post(pathFor(sessionId, `/work/goal/${action}`), body);
        applyWork(sessionId, result.work);
        actions.toast(`Goal ${action === 'complete' ? 'completed' : action === 'block' ? 'blocked' : 'updated'}.`);
        return result.work;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async addTask(sessionId, title) {
      const text = typeof title === 'string' ? title.trim() : '';
      if (!text) return null;
      try {
        const result = await api.post(pathFor(sessionId, '/work/tasks'), { title: text });
        applyWork(sessionId, result.work);
        return result.work;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async setTaskStatus(sessionId, taskId, status, detail = null) {
      try {
        const body = { status };
        const normalizedDetail = taskUpdateDetail(status, detail);
        if (normalizedDetail !== null) body.detail = normalizedDetail;
        const result = await api.patch(pathFor(sessionId, `/work/tasks/${encodeURIComponent(taskId)}`), body);
        applyWork(sessionId, result.work);
        return result.work;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async clearWork(sessionId) {
      try {
        const result = await api.delete(pathFor(sessionId, '/work'));
        applyWork(sessionId, result.work);
        actions.toast('Work cleared.');
        return result.work;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async setGoalLoop(sessionId, changes = {}) {
      const priorEnabled = state.sessions.find((item) => item.id === sessionId)?.goalLoop?.enabled === true;
      const body = {};
      if (Object.hasOwn(changes, 'enabled')) body.enabled = changes.enabled === true;
      if (Object.hasOwn(changes, 'maxTurns')) body.maxTurns = changes.maxTurns;
      try {
        const result = await api.put(`/api/sessions/${encodeURIComponent(sessionId)}/goal-loop`, body);
        if (result.session) upsertSession(result.session);
        else if (result.goalLoop) {
          const session = state.sessions.find((item) => item.id === sessionId);
          if (session) session.goalLoop = result.goalLoop;
        }
        if (state.selectedId === sessionId && !state.newSession) {
          if (state.view === 'context') app.renderCenterView();
          app.renderTopbar();
          if (state.contextPopoverOpen) app.renderPopover();
        }
        if (result.goalLoop?.enabled === true && !priorEnabled) actions.toast('Goal loop enabled.');
        else if (result.goalLoop?.enabled === false) actions.toast('Goal loop stopped.');
        else actions.toast('Goal loop updated.');
        return result.goalLoop ?? null;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async stopGoalLoop(sessionId) {
      return actions.setGoalLoop(sessionId, { enabled: false });
    },
  });
}
