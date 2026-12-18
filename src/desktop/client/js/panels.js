// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount } from './dom.js';
import { renderFiles } from './files-panel.js';
import {
  captureChangesPanelState, renderChanges, restoreChangesPanelState,
} from './changes-panel.js';
import { actionStatusLabel } from './actions-project-actions.js';
import { renderBrowserPanel } from './browser-panel.js';
import { nextTabIndex } from './header-controls.js';
import {
  captureTerminalPanelState, renderTerminal, restoreTerminalPanelState, terminalStatusLabel,
} from './terminal-panel.js';

export { renderChanges, renderTerminal, terminalStatusLabel };

const TABS = [
  { id: 'files', label: 'Files' },
  { id: 'changes', label: 'Changes' },
  { id: 'actions', label: 'Actions' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'browser', label: 'Browser' },
];

export function renderRightPanel(root, app) {
  const { state } = app;
  if (!state.selectedId || state.newSession) {
    mount(root);
    return;
  }
  const tab = state.right.tab;
  const focusedTab = document.activeElement?.dataset?.panelTab ?? null;
  const changesView = tab === 'changes' ? captureChangesPanelState(root) : null;
  const terminalView = tab === 'terminal' ? captureTerminalPanelState(root) : null;
  const tabScrollLeft = Number(root.querySelector?.('.panel-tab-list')?.scrollLeft) || 0;
  const tabButtons = TABS.map((item, index) => {
    const active = tab === item.id;
    return h('button', {
      class: `panel-tab ${active ? 'active' : ''}`,
      type: 'button',
      dataset: { panelTab: item.id },
      attrs: {
        role: 'tab',
        id: `panel-tab-${item.id}`,
        'aria-selected': active ? 'true' : 'false',
        'aria-controls': 'panel-body',
        tabindex: active ? '0' : '-1',
      },
      on: {
        click: () => {
          void app.actions.selectRightTab(item.id);
        },
        keydown: (event) => handlePanelTabKeydown(app, index, event),
      },
    }, h('span', null, item.label));
  });
  const header = h('div', { class: 'panel-tabs' },
    h('div', { class: 'panel-tab-list', attrs: { role: 'tablist', 'aria-label': 'Workspace panel' } }, tabButtons),
    h('button', {
      class: 'icon-button panel-close', type: 'button', title: 'Close panel',
      attrs: { 'aria-label': 'Close workspace panel' },
      on: { click: () => app.actions.toggleRightPanel(false, { restoreFocus: true }) },
    }, icon('x', 15)));
  let body;
  if (tab === 'files') body = renderFiles(app);
  else if (tab === 'changes') body = renderChanges(app);
  else if (tab === 'actions') body = renderActions(app);
  else if (tab === 'browser') body = renderBrowserPanel(app);
  else body = renderTerminal(app);
  mount(root, header, h('div', {
    class: 'panel-body', id: 'panel-body',
    attrs: { role: 'tabpanel', 'aria-labelledby': `panel-tab-${tab}` },
  }, body));
  const tabList = root.querySelector?.('.panel-tab-list');
  if (tabList) tabList.scrollLeft = tabScrollLeft;
  ensureActivePanelTabVisible(root);
  if (changesView) {
    const restored = restoreChangesPanelState(root, changesView);
    if (!focusedTab && changesView.focus && !restored) root.querySelector?.('.panel-tab.active')?.focus?.();
  }
  if (focusedTab) root.querySelector?.(`[data-panel-tab="${focusedTab}"]`)?.focus?.();
  if (terminalView) restoreTerminalPanelState(root, state, terminalView);
}

export function ensureActivePanelTabVisible(root) {
  const active = root?.querySelector?.('.panel-tab.active');
  if (typeof active?.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return active ?? null;
}

function handlePanelTabKeydown(app, index, event) {
  const next = nextTabIndex(index, TABS.length, event?.key);
  if (next < 0) return false;
  event.preventDefault?.();
  const item = TABS[next];
  void app.actions.selectRightTab(item.id);
  const root = app.refs?.rightPanel ?? document.getElementById?.('right-panel');
  root?.querySelector?.(`[data-panel-tab="${item.id}"]`)?.focus?.();
  return true;
}

export function renderActions(app) {
  const { state } = app;
  const panel = state.right.projectActions;
  const toolbar = h('div', { class: 'panel-toolbar inline' },
    h('span', { class: 'panel-title' }, icon('play', 13), 'Actions'),
    h('div', { class: 'panel-toolbar-actions' },
      h('button', {
        class: 'button ghost small', type: 'button', attrs: { 'aria-label': 'Refresh actions and dev servers' },
        on: { click: () => {
          void app.actions.refreshProjectActions();
        } },
      }, icon('refresh', 13), 'Refresh'),
      h('button', {
        class: 'button secondary small', type: 'button', disabled: !panel?.projectId,
        attrs: { 'aria-label': 'New project action' },
        on: { click: () => app.actions.beginCreateProjectAction() },
      }, icon('plus', 13), 'New action')));
  const nodes = [toolbar];
  if (state.right.projectActionError) {
    nodes.push(h('div', { class: 'panel-empty error action-error', attrs: { role: 'alert' } }, state.right.projectActionError));
  }
  if (!panel) {
    nodes.push(h('div', { class: 'panel-empty' }, 'Loading project actions…'));
  } else if (panel.error) {
    nodes.push(h('div', { class: 'panel-empty error', attrs: { role: 'alert' } }, panel.error));
  } else if (!panel.projectId) {
    nodes.push(h('div', { class: 'panel-empty' }, 'Project actions belong to project sessions. Open a project session to save and run workspace commands.'));
  } else {
    if (state.right.projectActionForm) nodes.push(renderActionForm(app, state.right.projectActionForm));
    const actions = panel.actions ?? [];
    nodes.push(h('div', { class: 'panel-subhead' }, `Saved actions · ${actions.length}`));
    if (actions.length === 0) nodes.push(h('div', { class: 'panel-empty' }, 'No saved actions yet.'));
    else nodes.push(h('div', { class: 'action-list' }, actions.map((action) => renderActionRow(app, action))));
    if (state.right.projectActionLogs) nodes.push(renderActionLog(app, state.right.projectActionLogs));
  }
  nodes.push(renderDevServers(app));
  return h('div', { class: 'actions-panel' }, nodes);
}

function renderActionForm(app, form) {
  const { state } = app;
  const nameInput = h('input', {
    class: 'input action-input', type: 'text', placeholder: 'Action name', value: form.name ?? '',
    attrs: { 'aria-label': 'Action name' },
    on: { input: (event) => app.actions.setProjectActionFormField('name', event.target.value) },
  });
  const commandInput = h('input', {
    class: 'input action-input action-command-input', type: 'text', placeholder: 'Command to run in the project folder',
    value: form.command ?? '', attrs: { 'aria-label': 'Action command' },
    on: { input: (event) => app.actions.setProjectActionFormField('command', event.target.value) },
  });
  const submitLabel = form.mode === 'edit' ? 'Save action' : 'Create action';
  return h('div', { class: 'action-form' },
    h('div', { class: 'panel-subhead' }, form.mode === 'edit' ? 'Edit action' : 'New action'),
    nameInput,
    commandInput,
    h('div', { class: 'action-form-buttons' },
      h('button', {
        class: 'button primary small', type: 'button', attrs: { 'aria-label': submitLabel },
        on: { click: () => {
          void app.actions.saveProjectActionForm();
        } },
      }, icon('check', 13), submitLabel),
      h('button', {
        class: 'button ghost small', type: 'button', attrs: { 'aria-label': 'Cancel action form' },
        on: { click: () => app.actions.cancelProjectActionForm() },
      }, 'Cancel')),
    state.right.projectActionError ? h('div', { class: 'action-form-error', attrs: { role: 'alert' } }, state.right.projectActionError) : null);
}

function renderActionRow(app, action) {
  const runtime = action.state ?? { status: 'idle' };
  const running = runtime.status === 'running';
  const buttons = h('div', { class: 'action-buttons' });
  if (running) {
    buttons.appendChild(h('button', {
      class: 'button ghost small', type: 'button', attrs: { 'aria-label': `Stop ${action.name}` },
      on: { click: () => {
        void app.actions.stopProjectAction(action.id);
      } },
    }, icon('stop', 12), 'Stop'));
  } else {
    buttons.appendChild(h('button', {
      class: 'button secondary small', type: 'button', attrs: { 'aria-label': `Run ${action.name}` },
      on: { click: () => {
        void app.actions.runProjectAction(action.id);
      } },
    }, icon('play', 12), 'Run'));
  }
  if (runtime.status !== 'idle') {
    buttons.appendChild(h('button', {
      class: 'button ghost small', type: 'button', attrs: { 'aria-label': `Show logs for ${action.name}` },
      on: { click: () => {
        void app.actions.loadProjectActionLogs(action.id);
      } },
    }, 'Logs'));
  }
  buttons.appendChild(h('button', {
    class: 'button ghost small', type: 'button', disabled: running,
    attrs: { 'aria-label': `Edit ${action.name}` },
    on: { click: () => app.actions.beginEditProjectAction(action.id) },
  }, icon('edit', 12)));
  buttons.appendChild(h('button', {
    class: 'button ghost small', type: 'button', attrs: { 'aria-label': `Delete ${action.name}` },
    on: { click: () => {
      void app.actions.deleteProjectAction(action.id);
    } },
  }, icon('trash', 12)));
  const error = runtime.error ? (runtime.error.message || runtime.error.code) : null;
  return h('div', { class: 'action-row' },
    h('div', { class: 'action-main' },
      h('div', { class: 'action-title' },
        h('span', { class: 'action-name', title: action.name }, action.name),
        h('span', { class: `badge action-status status-${runtime.status}` }, actionStatusLabel(runtime))),
      h('div', { class: 'action-command', title: action.command }, action.command),
      error ? h('div', { class: 'action-row-error' }, error) : null),
    buttons);
}

function renderActionLog(app, entry) {
  const log = entry.log ?? {};
  const output = h('pre', {
    class: 'action-log-output', attrs: { 'aria-label': 'Action output', 'aria-live': 'polite' },
    dataset: { actionId: entry.actionId },
  });
  output.textContent = log.output || 'No output yet.';
  const title = entry.action?.name ?? entry.actionId;
  const error = log.error ? (log.error.message || log.error.code) : null;
  return h('div', { class: 'action-log' },
    h('div', { class: 'action-log-head' },
      h('span', { class: 'action-log-title' }, `Output · ${title}`),
      h('span', { class: `badge subtle action-status status-${log.status ?? 'idle'}` }, actionStatusLabel(log)),
      log.truncated ? h('span', { class: 'badge subtle' }, 'bounded tail') : null,
      h('button', {
        class: 'icon-button', type: 'button', attrs: { 'aria-label': 'Close action output' },
        on: { click: () => app.actions.closeProjectActionLogs() },
      }, icon('x', 13))),
    error ? h('div', { class: 'action-row-error' }, error) : null,
    output);
}

function renderDevServers(app) {
  const servers = app.state.right.devServers;
  const nodes = [h('div', { class: 'panel-subhead' }, `Loopback dev servers${servers?.loading ? ' · checking' : ''}`)];
  if (!servers) {
    nodes.push(h('div', { class: 'panel-empty' }, 'Loading dev servers…'));
    return h('div', { class: 'dev-servers' }, nodes);
  }
  if (servers.error) {
    nodes.push(h('div', { class: 'panel-empty error', attrs: { role: 'alert' } }, servers.error));
    return h('div', { class: 'dev-servers' }, nodes);
  }
  const list = servers.servers ?? [];
  if (list.length === 0) {
    nodes.push(h('div', { class: 'panel-empty' }, servers.loading ? 'Checking loopback ports…' : 'No loopback dev servers are listening.'));
    return h('div', { class: 'dev-servers' }, nodes);
  }
  nodes.push(h('div', { class: 'dev-server-list' }, list.map((server) => h('div', { class: 'dev-server-row' },
    h('span', { class: `badge dev-server-state ${server.ready ? 'ready' : 'not-ready'}` }, server.ready ? 'ready' : 'not ready'),
    h('div', { class: 'dev-server-main' },
      h('a', {
        class: 'dev-server-url', href: server.url, target: '_blank', rel: 'noopener noreferrer',
        title: server.url,
      }, server.url),
      h('span', { class: 'dev-server-detail' }, server.title || (server.statusCode ? `HTTP ${server.statusCode}` : 'No HTTP response')))))));
  if (servers.truncated) nodes.push(h('div', { class: 'panel-empty' }, 'Additional ports were omitted at the list bound.'));
  return h('div', { class: 'dev-servers' }, nodes);
}

function statusClass(status, conflicted = false) {
  if (conflicted || status.includes('U') || status === 'AA' || status === 'DD') return 'conflict';
  if (status.includes('?')) return 'untracked';
  if (status.includes('D')) return 'deleted';
  if (status.includes('A')) return 'added';
  if (status.includes('R')) return 'renamed';
  return 'modified';
}
