// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import { snippetPreview } from './snippets.js';

export function renderSnippetsSettings(app) {
  const state = app.state;
  const ui = state.settingsUi.snippets ?? { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false };
  const nodes = [];
  nodes.push(h('div', { class: 'settings-section-head' },
    h('div', null,
      h('h3', null, 'Prompt snippets'),
      h('p', null, 'Reusable prompts. Type #name in a composer to insert one; sending expands it before the prompt is accepted.')),
    ui.form ? null : h('button', {
      class: 'button primary small', type: 'button',
      on: { click: () => app.actions.openSnippetEditor(null) },
    }, icon('plus', 13), 'New snippet')));
  if (ui.form) {
    nodes.push(renderSnippetForm(app, ui));
  } else if ((state.snippets ?? []).length === 0) {
    nodes.push(h('div', { class: 'callout' },
      icon('file', 15),
      h('div', null, h('strong', null, 'No snippets yet'),
        h('p', null, 'Create a snippet for prompts you reuse, then type #name in any composer.'))));
  } else {
    nodes.push(h('div', { class: 'snippet-list' }, state.snippets.map((snippet) => renderSnippetCard(app, ui, snippet))));
  }
  return h('div', { class: 'settings-section' }, nodes);
}

function renderSnippetForm(app, ui) {
  const form = ui.form;
  const nameInput = h('input', {
    class: 'input', type: 'text', value: form.name ?? '', maxlength: '64',
    placeholder: 'review', dataset: { snippetField: 'name' },
    attrs: { 'aria-label': 'Snippet name', name: 'snippetName', autocomplete: 'off', spellcheck: 'false' },
    on: { input: (event) => app.actions.setSnippetFormField('name', event.target.value) },
  });
  const descriptionInput = h('input', {
    class: 'input', type: 'text', value: form.description ?? '', maxlength: '160',
    placeholder: 'Optional short description',
    attrs: { 'aria-label': 'Snippet description', name: 'snippetDescription', autocomplete: 'off' },
    on: { input: (event) => app.actions.setSnippetFormField('description', event.target.value) },
  });
  const contentInput = h('textarea', {
    class: 'input snippet-content-input', rows: 6, value: form.content ?? '', maxlength: '8000',
    placeholder: 'Prompt text inserted when you send #name',
    attrs: { 'aria-label': 'Snippet content', name: 'snippetContent' },
    on: { input: (event) => app.actions.setSnippetFormField('content', event.target.value) },
  });
  const submit = () => {
    void app.actions.saveSnippet();
  };
  return h('form', {
    class: 'snippet-form form-stack',
    on: {
      submit: (event) => {
        event.preventDefault();
        submit();
      },
    },
  },
  h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Name'),
      h('div', { class: 'snippet-name-field' }, h('span', { class: 'snippet-hash' }, '#'), nameInput),
      h('span', { class: 'field-hint' }, '64 letters, digits, underscores, or hyphens.')),
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Description'), descriptionInput)),
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Prompt content'),
    contentInput, h('span', { class: 'field-hint' }, 'Inserted as written at each #name trigger; up to 8000 characters.')),
  ui.error ? h('div', { class: 'callout warning' }, icon('alert', 15), h('div', null, ui.error)) : null,
  h('div', { class: 'form-actions' },
    h('button', {
      class: 'button ghost', type: 'button', disabled: ui.busy,
      on: { click: () => app.actions.closeSnippetEditor() },
    }, 'Cancel'),
    h('button', {
      class: 'button primary', type: 'submit', disabled: ui.busy,
    }, ui.busy ? 'Saving…' : ui.editingId ? 'Save snippet' : 'Create snippet')));
}

function renderSnippetCard(app, ui, snippet) {
  const confirming = ui.confirmDeleteId === snippet.id;
  const actions = confirming
    ? h('span', { class: 'snippet-confirm' },
      h('span', { class: 'small muted' }, 'Delete this snippet?'),
      h('button', {
        class: 'button danger small', type: 'button',
        on: { click: () => void app.actions.deleteSnippet(snippet.id) },
      }, 'Delete'),
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => app.actions.cancelDeleteSnippet() },
      }, 'Cancel'))
    : h('span', { class: 'snippet-card-actions' },
      h('button', {
        class: 'button ghost small', type: 'button',
        on: { click: () => app.actions.openSnippetEditor(snippet.id) },
      }, 'Edit'),
      h('button', {
        class: 'button ghost small danger-text', type: 'button',
        on: { click: () => app.actions.confirmDeleteSnippet(snippet.id) },
      }, icon('trash', 13), 'Delete'));
  return h('div', { class: 'snippet-card' },
    h('div', { class: 'snippet-card-head' },
      h('div', { class: 'snippet-card-title' },
        h('code', { class: 'snippet-trigger' }, `#${snippet.name}`),
        snippet.description ? h('span', { class: 'muted small' }, snippet.description) : null),
      actions),
    h('p', { class: 'snippet-card-preview' }, snippetPreview(snippet.content)));
}
