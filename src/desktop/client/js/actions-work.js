// SPDX-License-Identifier: Apache-2.0
import { ensureSessionData, upsertSession } from './state.js';

export function installWorkActions(app, actions) {
  const { state, api } = app;
  const applyWork = (sessionId, work) => {
    const data = ensureSessionData(sessionId);
    if (data.context) data.context.work = work;
    else data.context = { work };
    if (state.selectedId === sessionId && state.view === 'context') app.renderCenterView();
    app.renderTopbar();
    if (state.contextPopoverOpen) app.renderPopover();
  };
  Object.assign(actions, {
    async setGoal(sessionId, objective) {
      try {
        const result = await api.put(`/api/sessions/${encodeURIComponent(sessionId)}/work/goal`, { objective: objective || null });
        applyWork(sessionId, result.work);
        actions.toast(objective ? 'Goal saved.' : 'Goal cleared.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async goalAction(sessionId, action, body = {}) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/work/goal/${action}`, body);
        applyWork(sessionId, result.work);
        actions.toast(`Goal ${action === 'complete' ? 'completed' : action === 'block' ? 'blocked' : 'updated'}.`);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async addTask(sessionId, title) {
      if (!title?.trim()) return;
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/work/tasks`, { title: title.trim() });
        applyWork(sessionId, result.work);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
    async setTaskStatus(sessionId, taskId, status) {
      try {
        const result = await api.patch(`/api/sessions/${encodeURIComponent(sessionId)}/work/tasks/${encodeURIComponent(taskId)}`, { status });
        applyWork(sessionId, result.work);
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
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
