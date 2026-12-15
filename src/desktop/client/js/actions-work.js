// SPDX-License-Identifier: Apache-2.0
import { ensureSessionData } from './state.js';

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
  });
}
