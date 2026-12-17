// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import { THEME_TOKENS } from './themes.js';

function themeUi(state) {
  const settingsUi = state.settingsUi;
  settingsUi.themes ??= {
    editingId: null, form: null, error: null, confirmDeleteId: null, busy: false,
  };
  return settingsUi.themes;
}

export function renderAppearanceThemes(app) {
  const state = app.state;
  const ui = themeUi(state);
  const themes = state.themes ?? [];
  const activeId = state.preferences.customThemeId ?? null;
  const fileInput = h('input', {
    class: 'theme-import-input hidden', type: 'file', attrs: { accept: '.json,application/json', 'aria-label': 'Import theme file' },
    on: { change: (event) => {
      const file = event?.target?.files?.[0];
      if (file) void app.actions.importThemeFile(file);
      if (event?.target) event.target.value = '';
    } },
  });
  const nodes = [];
  nodes.push(h('div', { class: 'theme-catalog-head' },
    h('div', null,
      h('h4', null, 'Custom themes'),
      h('p', { class: 'muted small' }, 'Theme files store a fixed set of color values as hex colors. Leave a value out to inherit from the base theme.')),
    ui.form ? null : h('div', { class: 'theme-catalog-actions' },
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => app.actions.openThemeEditor(null) },
      }, icon('plus', 13), 'New theme'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => fileInput.click?.() },
      }, icon('download', 13), 'Import theme'),
      fileInput)));
  if (ui.error) {
    nodes.push(h('div', { class: 'callout warning' }, icon('alert', 15), h('div', null, ui.error)));
  }
  if (ui.form) {
    nodes.push(renderThemeForm(app, ui));
  } else if (themes.length === 0) {
    nodes.push(h('div', { class: 'callout' },
      icon('palette', 15),
      h('div', null, h('strong', null, 'No custom themes yet'),
        h('p', null, 'Create a theme or import an exported .nna-theme.json file.'))));
  } else {
    nodes.push(h('div', { class: 'theme-list' },
      themes.map((theme) => renderThemeCard(app, ui, theme, activeId === theme.id))));
  }
  return h('div', { class: 'theme-catalog' }, nodes);
}

function renderThemeForm(app, ui) {
  const form = ui.form;
  const nameInput = h('input', {
    class: 'input', type: 'text', value: form.name ?? '', maxlength: '80',
    placeholder: 'Forest dusk', dataset: { themeField: 'name' },
    attrs: { 'aria-label': 'Theme name', name: 'themeName', autocomplete: 'off' },
    on: { input: (event) => app.actions.setThemeFormField('name', event.target.value) },
  });
  const descriptionInput = h('input', {
    class: 'input', type: 'text', value: form.description ?? '', maxlength: '200',
    placeholder: 'Optional short description',
    attrs: { 'aria-label': 'Theme description', name: 'themeDescription', autocomplete: 'off' },
    on: { input: (event) => app.actions.setThemeFormField('description', event.target.value) },
  });
  const baseSelect = h('select', {
    class: 'input',
    attrs: { 'aria-label': 'Theme base' },
    on: { change: (event) => app.actions.setThemeFormField('base', event.target.value) },
  }, [['system', 'System (follow OS)'], ['light', 'Light'], ['dark', 'Dark']].map(([value, label]) => h('option', {
    value, selected: (form.base ?? 'system') === value,
  }, label)));
  const submit = () => {
    void app.actions.saveTheme();
  };
  return h('form', {
    class: 'theme-form form-stack',
    on: {
      submit: (event) => {
        event.preventDefault();
        submit();
      },
    },
  },
  h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Name'), nameInput),
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Description'), descriptionInput),
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Base theme'), baseSelect)),
  h('div', { class: 'theme-token-grid' }, THEME_TOKENS.map((token) => h('label', { class: 'field theme-token-field' },
    h('span', { class: 'field-label' }, token.label),
    h('input', {
      class: 'input mono', type: 'text', value: form.values?.[token.key] ?? '', maxlength: '9',
      placeholder: 'Default', dataset: { themeToken: token.key },
      attrs: { 'aria-label': `${token.label} color`, autocomplete: 'off', spellcheck: 'false' },
      on: { input: (event) => app.actions.setThemeFormColor(token.key, event.target.value) },
    })))),
  h('span', { class: 'field-hint' }, 'Allowed values: #rgb, #rgba, #rrggbb, or #rrggbbaa. Blank values inherit from the base theme.'),
  h('div', { class: 'form-actions' },
    h('button', {
      class: 'button ghost', type: 'button', disabled: ui.busy,
      on: { click: () => app.actions.closeThemeEditor() },
    }, 'Cancel'),
    h('button', { class: 'button primary', type: 'submit', disabled: ui.busy },
      ui.busy ? 'Saving…' : ui.editingId ? 'Save theme' : 'Create theme')));
}

function themeSwatches(theme) {
  const keys = ['bg', 'surface', 'primary', 'text'];
  return h('div', { class: 'theme-swatches', attrs: { 'aria-hidden': 'true' } },
    keys.map((key) => {
      const color = theme.values?.[key];
      return color
        ? h('span', { class: 'theme-swatch', style: { background: color }, title: `${key}: ${color}` })
        : null;
    }));
}

function renderThemeCard(app, ui, theme, active) {
  const confirming = ui.confirmDeleteId === theme.id;
  const actions = confirming
    ? h('span', { class: 'theme-confirm' },
      h('span', { class: 'small muted' }, 'Delete this theme?'),
      h('button', {
        class: 'button danger small', type: 'button',
        on: { click: () => void app.actions.deleteTheme(theme.id) },
      }, 'Delete'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => app.actions.cancelDeleteTheme() },
      }, 'Cancel'))
    : h('span', { class: 'theme-card-actions' },
      active ? h('span', { class: 'badge success' }, icon('check', 12), 'Active')
        : h('button', {
          class: 'button secondary small', type: 'button',
          on: { click: () => void app.actions.selectCustomTheme(theme.id) },
        }, 'Use'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => app.actions.openThemeEditor(theme.id) },
      }, 'Edit'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => app.actions.exportTheme(theme.id) },
      }, icon('download', 13), 'Export'),
      h('button', {
        class: 'button ghost small danger-text', type: 'button',
        on: { click: () => app.actions.confirmDeleteTheme(theme.id) },
      }, icon('trash', 13), 'Delete'));
  return h('div', { class: `theme-card ${active ? 'active' : ''}` },
    h('div', { class: 'theme-card-main' },
      h('div', { class: 'theme-card-title' },
        themeSwatches(theme),
        h('strong', null, theme.name),
        h('span', { class: 'badge subtle' }, theme.base ?? 'system')),
      theme.description ? h('span', { class: 'muted small' }, theme.description) : null),
    actions);
}
