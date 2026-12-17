// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatRelative } from './dom.js';
import { profileFields } from './state.js';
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

export function renderSettingsDialog(app, dialog) {
  const ui = app.state.settingsUi;
  const tab = ui.tab ?? dialog.tab ?? 'providers';
  const body = h('div', { class: 'settings-layout' },
    h('nav', { class: 'settings-nav', attrs: { 'aria-label': 'Settings sections' } },
      SETTINGS_TABS.map(([id, label]) => h('button', {
        class: `settings-nav-button ${tab === id ? 'active' : ''}`, type: 'button',
        on: { click: () => {
          ui.tab = id;
          if (ui.shortcuts?.recordingId) {
            ui.shortcuts.recordingId = null;
            ui.shortcuts.error = null;
          }
          app.actions.rerenderDialogs();
        } },
      }, label))),
    h('div', { class: 'settings-content' }, renderSettingsBody(app, tab)));
  return h('div', {
    class: 'dialog-card wide settings-dialog', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings' },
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

function renderProviders(app) {
  const { state } = app;
  const profiles = state.providers.profiles.map(profileFields);
  const models = state.settingsUi.models ?? {};
  const nodes = [];
  if (state.providers.providerless || profiles.length === 0) {
    nodes.push(h('div', { class: 'callout warning' },
      icon('alert', 15), h('div', null, h('strong', null, 'No provider configured yet'),
        h('p', null, 'Add a local or hosted OpenAI-compatible provider to start conversations. You can test the connection before the first chat.'))));
  }
  nodes.push(h('div', { class: 'provider-list' }, profiles.map((profile) => renderProviderCard(app, profile, models[profile.providerId]))));
  nodes.push(renderProviderForm(app, profiles));
  return h('div', { class: 'settings-section' },
    h('div', { class: 'settings-section-head' }, h('h3', null, 'Provider profiles'), h('p', null, 'Each profile is one endpoint and model. The primary route is the default for new sessions.')),
    nodes);
}

function renderProviderCard(app, profile, discovery) {
  const id = profile.providerId;
  const active = app.state.providers.primary.providerId === id && app.state.providers.primary.model === profile.model;
  return h('div', { class: `provider-card ${active ? 'active' : ''}` },
    h('div', { class: 'provider-card-head' },
      h('div', null, h('strong', null, profile.name), h('span', { class: 'provider-model' }, profile.model)),
      active ? h('span', { class: 'badge success' }, icon('check', 12), 'Primary') : null),
    h('div', { class: 'provider-meta' },
      h('span', null, profile.endpoint),
      h('span', null, profile.credentialEnv ? `credential env: ${profile.credentialEnv}` : 'no credential reference')),
    h('div', { class: 'provider-actions' },
      !active ? h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => {
          void app.actions.setPrimaryProvider(id, profile.model);
        } },
      }, 'Set primary') : null,
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => {
          void app.actions.discoverProvider(id);
        } },
      }, 'Discover models'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => {
          void app.actions.testProvider(id);
        } },
      }, 'Test'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => {
          app.actions.editProvider(profile);
        } },
      }, 'Edit'),
      h('button', {
        class: 'button ghost small danger-text', type: 'button',
        on: { click: () => {
          void app.actions.deleteProvider(id);
        } },
      }, 'Remove')),
    discovery ? h('div', { class: 'discovery-result' },
      discovery.loading ? h('span', { class: 'muted' }, 'Contacting provider…')
        : discovery.error ? h('span', { class: 'error-text' }, discovery.error)
          : h('div', null, h('span', { class: 'muted small' }, discovery.status ? `Status: ${discovery.status}` : 'Available models'),
            h('div', { class: 'model-chips' }, (discovery.models ?? []).map((model) => h('span', { class: 'badge subtle' }, model))))) : null);
}

function renderProviderForm(app, profiles) {
  const editing = app.state.settingsUi.editing;
  const profile = editing ? profiles.find((item) => item.providerId === editing) : null;
  const idInput = h('input', {
    class: 'input', type: 'text', placeholder: 'local-llm', value: profile?.providerId ?? '',
    disabled: Boolean(profile), attrs: { 'aria-label': 'Profile ID' },
  });
  const nameInput = h('input', {
    class: 'input', type: 'text', placeholder: 'Local model', value: profile?.name ?? '', attrs: { 'aria-label': 'Display name' },
  });
  const endpointInput = h('input', {
    class: 'input', type: 'text', placeholder: 'http://127.0.0.1:11434/v1', value: profile?.endpoint ?? '', attrs: { 'aria-label': 'Endpoint' },
  });
  const modelInput = h('input', {
    class: 'input', type: 'text', placeholder: 'model-name', value: profile?.model ?? '', attrs: { 'aria-label': 'Model' },
  });
  const credentialInput = h('input', {
    class: 'input', type: 'text', placeholder: 'PROVIDER_API_KEY (environment variable name)', value: profile?.credentialEnv ?? '',
    attrs: { 'aria-label': 'Credential environment variable' },
  });
  const contextInput = h('input', {
    class: 'input', type: 'number', min: 1, placeholder: 'Optional bytes', value: '', attrs: { 'aria-label': 'Context limit bytes' },
  });
  const outputInput = h('input', {
    class: 'input', type: 'number', min: 1, placeholder: 'Optional tokens', value: '', attrs: { 'aria-label': 'Output limit tokens' },
  });
  const discovery = app.state.settingsUi.models?.[profile?.providerId];
  const submit = () => {
    const body = {
      display_name: nameInput.value.trim() || undefined,
      endpoint: endpointInput.value.trim(),
      model: modelInput.value.trim(),
      credential_env: credentialInput.value.trim() || null,
    };
    if (!profile) body.profile_id = idInput.value.trim();
    if (contextInput.value) body.context_limit_bytes = Number(contextInput.value);
    if (outputInput.value) body.output_limit_tokens = Number(outputInput.value);
    void app.actions.saveProvider(body, profile?.providerId ?? null);
  };
  return h('div', { class: 'provider-form' },
    h('div', { class: 'settings-section-head' }, h('h3', null, profile ? `Edit ${profile.name}` : 'Add provider'),
      profile ? h('button', { class: 'link-button', type: 'button', on: { click: () => app.actions.cancelEditProvider() } }, 'Cancel edit') : null),
    h('div', { class: 'form-grid' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Profile ID'), idInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Display name'), nameInput),
      h('label', { class: 'field span-2' }, h('span', { class: 'field-label' }, 'Endpoint'), endpointInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Model'), modelInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Credential env var'), credentialInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Context limit bytes'), contextInput),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Output limit tokens'), outputInput)),
    discovery?.models?.length > 0 ? h('div', { class: 'form-models' },
      h('span', { class: 'muted small' }, 'Discovered models — click to use:'),
      h('div', { class: 'model-chips' }, discovery.models.slice(0, 32).map((model) => h('button', {
        class: 'badge subtle clickable', type: 'button',
        on: { click: () => {
          modelInput.value = model;
        } },
      }, model)))) : null,
    h('div', { class: 'form-actions' },
      h('button', { class: 'button primary', type: 'button', on: { click: submit } }, profile ? 'Save provider' : 'Add provider')));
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
