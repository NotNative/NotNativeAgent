// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatRelative } from './dom.js';
import { renderProviders } from './provider-settings.js';
import { renderSnippetsSettings } from './snippets-settings.js';
import { renderAppearanceThemes } from './themes-settings.js';
import { renderShortcutsSettings } from './shortcuts-settings.js';
import { notificationPermissionStatus } from './notifications.js';
import { projectColorValue, projectIconName } from './project-appearance.js';

const SETTINGS_TABS = [
  ['providers', 'Providers'],
  ['snippets', 'Snippets'],
  ['appearance', 'Appearance'],
  ['keyboard', 'Keyboard'],
  ['notifications', 'Notifications'],
  ['workspace', 'Projects'],
  ['status', 'Status & MCP'],
];

function focusSettingsControl(app, key) {
  const selector = `[data-dialog-focus="${key}"]`;
  const root = app.refs?.dialogRoot ?? null;
  const target = root?.querySelector?.(selector)
    ?? globalThis.document?.querySelector?.(`.settings-dialog ${selector}`);
  target?.focus?.({ preventScroll: true });
}

function selectSettingsTab(app, id) {
  const ui = app.state.settingsUi;
  ui.tab = id;
  if (ui.shortcuts?.recordingId) {
    ui.shortcuts.recordingId = null;
    ui.shortcuts.error = null;
  }
  app.actions.rerenderDialogs();
  focusSettingsControl(app, `tab-${id}`);
}

function handleSettingsTabKey(event, app, currentId) {
  if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const order = SETTINGS_TABS.map(([id]) => id);
  const index = Math.max(0, order.indexOf(currentId));
  let nextIndex = index;
  if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = order.length - 1;
  else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % order.length;
  else nextIndex = (index - 1 + order.length) % order.length;
  selectSettingsTab(app, order[nextIndex]);
}

export function renderSettingsDialog(app, dialog) {
  const ui = app.state.settingsUi;
  const tab = ui.tab ?? dialog.tab ?? 'providers';
  const body = h('div', { class: 'settings-layout' },
    h('nav', {
      class: 'settings-nav',
      attrs: { role: 'tablist', 'aria-label': 'Settings sections', 'aria-orientation': 'vertical' },
    },
    SETTINGS_TABS.map(([id, label]) => h('button', {
      class: `settings-nav-button ${tab === id ? 'active' : ''}`, type: 'button',
      role: 'tab', id: `settings-tab-${id}`,
      dataset: { dialogFocus: `tab-${id}` },
      attrs: {
        'aria-selected': tab === id ? 'true' : 'false',
        'aria-controls': `settings-panel-${id}`, tabindex: tab === id ? '0' : '-1',
      },
      on: {
        click: () => selectSettingsTab(app, id),
        keydown: (event) => handleSettingsTabKey(event, app, id),
      },
    }, label))),
    h('div', {
      class: 'settings-content', role: 'tabpanel', id: `settings-panel-${tab}`,
      attrs: { 'aria-labelledby': `settings-tab-${tab}`, tabindex: '0' },
    }, renderSettingsBody(app, tab)));
  return h('div', {
    class: 'dialog-card wide settings-dialog',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings', tabindex: '-1' },
  },
  h('div', { class: 'dialog-head' },
    h('h2', null, 'Settings'),
    h('button', {
      class: 'icon-button', type: 'button', attrs: { 'aria-label': 'Close settings' },
      on: { click: () => app.actions.closeDialog() },
    }, icon('x', 16))),
  h('div', { class: 'dialog-body' }, body),
  h('div', { class: 'dialog-footer' },
    h('span', { class: 'muted small' }, 'Shared with the NNA Console · saved under ~/.nna'),
    h('button', { class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() } }, 'Done')));
}

function renderSettingsBody(app, tab) {
  if (tab === 'providers') return renderProviders(app);
  if (tab === 'snippets') return renderSnippetsSettings(app);
  if (tab === 'appearance') return renderAppearance(app);
  if (tab === 'keyboard') return renderShortcutsSettings(app);
  if (tab === 'notifications') return renderNotifications(app);
  if (tab === 'workspace') return renderProjects(app);
  return renderStatus(app);
}

function renderAppearance(app) {
  const prefs = app.state.preferences;
  return h('div', { class: 'settings-section' },
    h('div', { class: 'settings-section-head' }, h('h3', null, 'Appearance'), h('p', null, 'Theme values drive every surface token. Built-in themes are always available as fallback.')),
    h('div', { class: 'form-stack' },
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Built-in theme'),
        h('div', { class: 'segmented' }, ['system', 'light', 'dark'].map((theme) => h('button', {
          class: `segment ${prefs.theme === theme ? 'active' : ''}`, type: 'button',
          attrs: { 'aria-pressed': prefs.theme === theme ? 'true' : 'false' },
          on: { click: () => void app.actions.selectBuiltInTheme(theme) },
        }, theme[0].toUpperCase() + theme.slice(1))))),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Density'),
        h('select', {
          class: 'input', on: { change: (event) => void app.actions.updatePreferences({ density: event.target.value }) },
        }, h('option', { value: 'comfortable', selected: prefs.density === 'comfortable' }, 'Comfortable'),
        h('option', { value: 'compact', selected: prefs.density === 'compact' }, 'Compact'))),
      h('label', { class: 'switch-field' },
        h('input', {
          type: 'checkbox', checked: prefs.reduceMotion === true,
          on: { change: (event) => void app.actions.updatePreferences({ reduceMotion: event.target.checked }) },
        }),
        h('span', null, 'Reduce motion')),
      renderAppearanceThemes(app)));
}

const NOTIFICATION_PERMISSION_LABELS = {
  granted: 'Allowed',
  denied: 'Blocked in browser settings',
  default: 'Not requested',
  unsupported: 'Unsupported in this browser',
};

function renderNotifications(app) {
  const prefs = app.state.preferences;
  const permission = notificationPermissionStatus();
  const supported = permission !== 'unsupported';
  const enabled = prefs.browserNotifications === true;
  return h('div', { class: 'settings-section' },
    h('div', { class: 'settings-section-head' }, h('h3', null, 'Notifications'),
      h('p', null, 'Browser notifications fire for background sessions that finish or wait on you. Unread markers, tab title, and favicon cues are always shown.')),
    h('div', { class: 'form-stack' },
      h('label', { class: 'switch-field' },
        h('input', {
          type: 'checkbox', checked: enabled, disabled: !supported,
          attrs: { 'aria-label': 'Browser notifications' },
          on: { change: (event) => void app.actions.setBrowserNotifications(event.target.checked) },
        }),
        h('span', null, 'Browser notifications')),
      h('div', { class: 'key-values notification-status' },
        h('div', { class: 'key-value' }, h('span', { class: 'key' }, 'Permission'),
          h('span', { class: 'value' }, notificationPermissionLabel(permission))),
        h('div', { class: 'key-value' }, h('span', { class: 'key' }, 'Preference'),
          h('span', { class: 'value' }, enabled ? 'On' : 'Off')))),
    !supported ? h('div', { class: 'callout' }, icon('alert', 15),
      h('div', null, 'This browser does not support system notifications. Unread markers still show in the sidebar.')) : null,
    permission === 'denied' ? h('div', { class: 'callout warning' }, icon('alert', 15),
      h('div', null, 'Allow notifications for this site in browser settings, then reopen Settings.')) : null,
    permission === 'default' && supported ? h('div', { class: 'callout' }, icon('alert', 15),
      h('div', null, 'Turn on browser notifications to ask this browser for permission.')) : null);
}

function renderProjects(app) {
  const projects = app.state.projects;
  return h('div', { class: 'settings-section' },
    h('div', { class: 'settings-section-head' }, h('h3', null, 'Projects and trust'),
      h('button', { class: 'button secondary small', type: 'button', on: { click: () => {
        app.actions.closeDialog();
        app.actions.openAddProjectDialog();
      } } },
        icon('plus', 13), 'Add project folder')),
    projects.length === 0 ? h('div', { class: 'callout' }, icon('folder', 15), h('div', null, 'No projects registered yet. Add a local folder to trust it.'))
      : h('div', { class: 'project-settings-list' }, projects.map((project) => {
        const projectIcon = icon(projectIconName(project), 16);
        const projectColor = projectColorValue(project);
        if (projectColor) {
          projectIcon.style.color = projectColor;
        }
        return h('div', { class: 'project-settings-row' },
          projectIcon,
          h('div', { class: 'project-settings-info' }, h('strong', null, project.name),
            h('span', { class: 'muted small' }, project.directory)),
          h('span', { class: 'badge success' }, 'Trusted'),
          h('button', {
            class: 'button ghost small', type: 'button', title: 'Customize project',
            on: { click: () => app.actions.openEditProjectDialog(project.id) },
          }, icon('edit', 13), 'Customize'),
          h('button', {
            class: 'button ghost small danger-text', type: 'button',
            on: { click: () => {
              void app.actions.removeProject(project.id);
            } },
          }, 'Remove'));
      })));
}

function notificationPermissionLabel(permission) {
  return NOTIFICATION_PERMISSION_LABELS[permission] ?? permission;
}

function renderStatus(app) {
  const info = app.state.info;
  const settings = app.state.configSettings;
  const mcp = settings?.mcpServers ?? [];
  return h('div', { class: 'settings-section' },
    h('div', { class: 'settings-section-head' },
      h('div', null, h('h3', null, 'Service status'), h('p', null, 'NNA Desktop runs as a loopback HTTP + SSE service on the shared ~/.nna data root.')),
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.openDiagnostics() },
      }, icon('alert', 13), 'Open diagnostics')),
    h('div', { class: 'key-values' },
      h('div', { class: 'key-value' }, h('span', { class: 'key' }, 'Service'), h('span', { class: 'value' }, `${info?.name ?? 'NNA Desktop'} ${info?.version ?? ''}`)),
      h('div', { class: 'key-value' }, h('span', { class: 'key' }, 'Instance'), h('span', { class: 'value mono' }, info?.instanceId ?? '—')),
      h('div', { class: 'key-value' }, h('span', { class: 'key' }, 'Started'), h('span', { class: 'value' }, info?.startedAt ? formatRelative(info.startedAt) : '—')),
      h('div', { class: 'key-value' }, h('span', { class: 'key' }, 'Connection'), h('span', { class: 'value' }, app.state.connection)),
      h('div', { class: 'key-value' }, h('span', { class: 'key' }, 'Persistence'), h('span', { class: 'value' }, settings?.persistence ?? 'durable')),
      h('div', { class: 'key-value' }, h('span', { class: 'key' }, 'Limits'), h('span', { class: 'value' }, settings ? `provider ${settings.limits.providerConcurrency} · queue ${settings.limits.providerQueueLimit} · tools ${settings.limits.toolConcurrency}` : '—'))),
    h('div', { class: 'settings-section-head spaced' }, h('h3', null, 'MCP servers'), h('p', null, 'Configured MCP servers are shared with the NNA Console.')),
    mcp.length === 0 ? h('div', { class: 'callout' }, 'No MCP servers configured.')
      : h('div', { class: 'project-settings-list' }, mcp.map((server) => h('div', { class: 'project-settings-row' },
        icon('bot', 16), h('div', { class: 'project-settings-info' }, h('strong', null, server.id),
          h('span', { class: 'muted small' }, server.transport)),
        h('span', { class: `badge ${server.enabled ? 'success' : 'subtle'}` }, server.enabled ? 'Enabled' : 'Disabled')))),
    h('div', { class: 'settings-section-head spaced' }, h('h3', null, 'Capabilities')),
    h('div', { class: 'model-chips' }, (info?.capabilities ? Object.entries(info.capabilities) : []).map(([key, value]) => (
      h('span', { class: 'badge subtle' }, `${key}: ${Array.isArray(value) ? value.join('/') : String(value)}`)
    ))));
}
