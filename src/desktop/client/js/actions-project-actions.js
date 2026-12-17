// SPDX-License-Identifier: Apache-2.0
import { findSession } from './state.js';

const MAX_ACTION_LOG_CHARS = 65_536;

export function selectedActionProjectId(state) {
  const session = findSession(state.selectedId) ?? state.sessionData.get(state.selectedId)?.session ?? null;
  if (!session || session.destination?.kind !== 'project') return null;
  return typeof session.destination.projectId === 'string' ? session.destination.projectId : null;
}

export function actionStatusLabel(runtime) {
  const status = runtime?.status ?? 'idle';
  if (status === 'running') return runtime?.pid ? `Running · pid ${runtime.pid}` : 'Running';
  if (status === 'exited') return `Exited (${runtime?.exitCode ?? '?'})`;
  if (status === 'stopped') return 'Stopped';
  if (status === 'failed') return 'Failed';
  return 'Idle';
}

export function installProjectActionActions(app, actions) {
  installProjectActionQueries(app, actions);
  installProjectActionEditing(app, actions);
  installProjectActionExecution(app, actions);
  installProjectActionEvents(app, actions);
}

function installProjectActionQueries(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async refreshProjectActions() {
      await Promise.all([actions.loadProjectActions(), actions.loadDevServers()]);
    },
    async loadProjectActions() {
      const projectId = selectedActionProjectId(state);
      if (!projectId) {
        state.right.projectActions = { projectId: null, actions: [], error: null };
        state.right.projectActionLogs = null;
        state.right.projectActionForm = null;
        if (state.right.tab === 'actions') app.renderRightPanel();
        return null;
      }
      try {
        const result = await api.get(`/api/projects/${encodeURIComponent(projectId)}/actions`);
        if (selectedActionProjectId(state) !== projectId) return null;
        state.right.projectActions = { projectId, actions: result.actions ?? [], error: null };
        state.right.projectActionError = null;
        if (state.right.projectActionLogs
          && !state.right.projectActions.actions.some((item) => item.id === state.right.projectActionLogs.actionId)) {
          state.right.projectActionLogs = null;
        }
        if (state.right.tab === 'actions') app.renderRightPanel();
        return state.right.projectActions;
      } catch (error) {
        if (selectedActionProjectId(state) !== projectId) return null;
        state.right.projectActions = {
          projectId, actions: [],
          error: error.message || error.code || 'Could not load project actions.',
        };
        if (state.right.tab === 'actions') app.renderRightPanel();
        return null;
      }
    },
    async loadDevServers() {
      const prior = state.right.devServers ?? { servers: [], truncated: false };
      state.right.devServers = { ...prior, loading: true, error: null };
      if (state.right.tab === 'actions') app.renderRightPanel();
      try {
        const result = await api.get('/api/dev-servers');
        state.right.devServers = {
          servers: result.servers ?? [],
          truncated: result.truncated === true,
          loading: false,
          error: null,
        };
      } catch (error) {
        state.right.devServers = {
          ...prior,
          loading: false,
          error: error.message || error.code || 'Could not list loopback dev servers.',
        };
      }
      if (state.right.tab === 'actions') app.renderRightPanel();
      return state.right.devServers;
    },
  });
}

function installProjectActionEditing(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    beginCreateProjectAction() {
      if (!selectedActionProjectId(state)) return;
      state.right.projectActionForm = { mode: 'create', actionId: null, name: '', command: '' };
      state.right.projectActionError = null;
      app.renderRightPanel();
    },
    beginEditProjectAction(actionId) {
      const action = (state.right.projectActions?.actions ?? []).find((item) => item.id === actionId);
      if (!action) return;
      state.right.projectActionForm = {
        mode: 'edit', actionId, name: action.name, command: action.command,
      };
      state.right.projectActionError = null;
      app.renderRightPanel();
    },
    setProjectActionFormField(field, value) {
      if (!state.right.projectActionForm || !['name', 'command'].includes(field)) return;
      state.right.projectActionForm[field] = typeof value === 'string' ? value : '';
    },
    cancelProjectActionForm() {
      state.right.projectActionForm = null;
      state.right.projectActionError = null;
      app.renderRightPanel();
    },
    async saveProjectActionForm() {
      const projectId = selectedActionProjectId(state);
      const form = state.right.projectActionForm;
      if (!projectId || !form) return null;
      const name = String(form.name ?? '').trim();
      const command = String(form.command ?? '').trim();
      if (!name || !command) {
        state.right.projectActionError = 'Enter an action name and command.';
        app.renderRightPanel();
        return null;
      }
      try {
        const result = form.mode === 'edit'
          ? await api.patch(projectPath(projectId, `/actions/${encodeURIComponent(form.actionId)}`), { name, command })
          : await api.post(projectPath(projectId, '/actions'), { name, command });
        state.right.projectActions = { projectId, actions: result.actions ?? [], error: null };
        state.right.projectActionForm = null;
        state.right.projectActionError = null;
        app.renderRightPanel();
        actions.toast('Action saved.', 'success');
        return result.action;
      } catch (error) {
        state.right.projectActionError = error.message || error.code || 'Could not save action.';
        app.renderRightPanel();
        actions.toast(state.right.projectActionError, 'error');
        return null;
      }
    },
  });
}

function installProjectActionExecution(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async deleteProjectAction(actionId) {
      const projectId = selectedActionProjectId(state);
      if (!projectId) return false;
      try {
        const result = await api.delete(projectPath(projectId, `/actions/${encodeURIComponent(actionId)}`), {});
        state.right.projectActions = { projectId, actions: result.actions ?? [], error: null };
        if (state.right.projectActionForm?.actionId === actionId) state.right.projectActionForm = null;
        if (state.right.projectActionLogs?.actionId === actionId) state.right.projectActionLogs = null;
        state.right.projectActionError = null;
        app.renderRightPanel();
        actions.toast('Action deleted.', 'success');
        return true;
      } catch (error) {
        return projectActionFailure(app, actions, error, 'Could not delete action.');
      }
    },
    async runProjectAction(actionId) {
      const projectId = selectedActionProjectId(state);
      if (!projectId) return null;
      const definition = (state.right.projectActions?.actions ?? []).find((item) => item.id === actionId);
      if (!definition) return null;
      try {
        const result = await api.post(projectPath(projectId, `/actions/${encodeURIComponent(actionId)}/run`), {});
        state.right.projectActions = { projectId, actions: result.actions ?? [], error: null };
        state.right.projectActionError = null;
        state.right.projectActionForm = null;
        state.right.projectActionLogs = {
          actionId,
          action: result.action ?? definition,
          log: { ...(result.state ?? {}), output: '' },
        };
        app.renderRightPanel();
        await actions.loadProjectActionLogs(actionId);
        return result.state;
      } catch (error) {
        projectActionFailure(app, actions, error, 'Could not start action.');
        return null;
      }
    },
    async stopProjectAction(actionId) {
      const projectId = selectedActionProjectId(state);
      if (!projectId) return null;
      try {
        const result = await api.post(projectPath(projectId, `/actions/${encodeURIComponent(actionId)}/stop`), {});
        state.right.projectActions = { projectId, actions: result.actions ?? [], error: null };
        state.right.projectActionError = null;
        if (state.right.projectActionLogs?.actionId === actionId) {
          state.right.projectActionLogs = {
            ...state.right.projectActionLogs,
            log: { ...state.right.projectActionLogs.log, ...(result.state ?? {}) },
          };
        }
        app.renderRightPanel();
        actions.toast('Action stopped.', 'success');
        return result.state;
      } catch (error) {
        projectActionFailure(app, actions, error, 'Could not stop action.');
        return null;
      }
    },
    async loadProjectActionLogs(actionId) {
      const projectId = selectedActionProjectId(state);
      if (!projectId) return null;
      try {
        const result = await api.get(projectPath(projectId, `/actions/${encodeURIComponent(actionId)}/logs`));
        const definition = (state.right.projectActions?.actions ?? []).find((item) => item.id === actionId)
          ?? result.action ?? null;
        state.right.projectActionLogs = { actionId, action: definition, log: result.log ?? null };
        if (state.right.tab === 'actions') app.renderRightPanel();
        return result.log;
      } catch (error) {
        projectActionFailure(app, actions, error, 'Could not load action logs.');
        return null;
      }
    },
    closeProjectActionLogs() {
      state.right.projectActionLogs = null;
      app.renderRightPanel();
    },
  });
}

function installProjectActionEvents(app, actions) {
  const { state } = app;
  Object.assign(actions, {
    appendProjectActionOutput(event) {
      const entry = state.right.projectActionLogs;
      if (!entry || entry.actionId !== event.actionId) return;
      if (selectedActionProjectId(state) !== event.projectId) return;
      const data = typeof event.data === 'string' ? event.data : '';
      const prior = entry.log?.output ?? '';
      const combined = `${prior}${data}`;
      const truncated = combined.length > MAX_ACTION_LOG_CHARS;
      entry.log = {
        ...(entry.log ?? {}),
        status: 'running',
        output: truncated ? combined.slice(-MAX_ACTION_LOG_CHARS) : combined,
        truncated: entry.log?.truncated === true || truncated,
      };
      const output = document.querySelector('.action-log-output');
      if (output) {
        output.textContent = entry.log.output;
        output.scrollTop = output.scrollHeight;
      }
    },
    applyProjectActionsChanged(event) {
      if (selectedActionProjectId(state) !== event.projectId) return;
      state.right.projectActions = { projectId: event.projectId, actions: event.actions ?? [], error: null };
      const logs = state.right.projectActionLogs;
      if (logs && !state.right.projectActions.actions.some((item) => item.id === logs.actionId)) {
        state.right.projectActionLogs = null;
      }
      if (state.right.tab === 'actions') app.renderRightPanel();
    },
    applyProjectActionExit(event) {
      if (selectedActionProjectId(state) !== event.projectId) return;
      const actionsList = state.right.projectActions?.actions;
      if (Array.isArray(actionsList)) {
        const index = actionsList.findIndex((item) => item.id === event.actionId);
        if (index >= 0) {
          const next = [...actionsList];
          next[index] = { ...next[index], state: event.state };
          state.right.projectActions = { ...state.right.projectActions, actions: next };
        }
      }
      const logs = state.right.projectActionLogs;
      if (logs?.actionId === event.actionId) {
        logs.log = { ...(logs.log ?? {}), ...(event.state ?? {}) };
        void actions.loadProjectActionLogs(event.actionId);
      } else if (state.right.tab === 'actions') {
        app.renderRightPanel();
      }
    },
  });
}

function projectPath(projectId, suffix) {
  return `/api/projects/${encodeURIComponent(projectId)}${suffix}`;
}

function projectActionFailure(app, actions, error, fallback) {
  const message = error?.message || error?.code || fallback;
  app.state.right.projectActionError = message;
  actions.toast(message, 'error');
  app.renderRightPanel();
  return false;
}
