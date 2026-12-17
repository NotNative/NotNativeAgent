// SPDX-License-Identifier: Apache-2.0
import { SNIPPET_NAME_PATTERN } from './snippets.js';

const MAX_CONTENT_LENGTH = 8_000;
const MAX_DESCRIPTION_LENGTH = 160;

function snippetUi(state) {
  const settingsUi = state.settingsUi;
  settingsUi.snippets ??= { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false };
  return settingsUi.snippets;
}

function snippetBody(form) {
  const name = String(form?.name ?? '').trim();
  const description = String(form?.description ?? '').trim();
  const content = String(form?.content ?? '').trim();
  if (!SNIPPET_NAME_PATTERN.test(name)) {
    throw new Error('Snippet name must be 1-64 letters, digits, underscores, or hyphens.');
  }
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new Error('Snippet description must be 160 characters or fewer.');
  }
  if (!content) {
    throw new Error('Write snippet content before saving.');
  }
  if (content.length > MAX_CONTENT_LENGTH) {
    throw new Error('Snippet content must be 8000 characters or fewer.');
  }
  return { name, description, content };
}

export function installSnippetActions(app, actions) {
  installSnippetLoadActions(app, actions);
  installSnippetEditActions(app, actions);
}

function installSnippetLoadActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async refreshSnippets() {
      const result = await api.get('/api/snippets');
      state.snippets = result.snippets ?? [];
      if (state.dialogs?.type === 'settings' && snippetUi(state).form) {
        app.renderDialogs();
      }
    },
    openSnippetEditor(snippetId = null) {
      const ui = snippetUi(state);
      const snippet = snippetId ? (state.snippets ?? []).find((item) => item.id === snippetId) : null;
      ui.editingId = snippet?.id ?? null;
      ui.form = snippet
        ? { name: snippet.name, description: snippet.description ?? '', content: snippet.content }
        : { name: '', description: '', content: '' };
      ui.error = null;
      ui.confirmDeleteId = null;
      ui.busy = false;
      app.renderDialogs();
      globalThis.requestAnimationFrame?.(() => {
        app.refs?.dialogRoot?.querySelector?.('[data-snippet-field="name"]')?.focus();
      });
    },
    closeSnippetEditor() {
      const ui = snippetUi(state);
      ui.editingId = null;
      ui.form = null;
      ui.error = null;
      ui.busy = false;
      app.renderDialogs();
    },
    setSnippetFormField(field, value) {
      const ui = snippetUi(state);
      if (!ui.form || !['name', 'description', 'content'].includes(field)) return;
      ui.form[field] = value;
    },
  });
}

function installSnippetEditActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async saveSnippet() {
      const ui = snippetUi(state);
      if (!ui.form || ui.busy) return;
      let body;
      try {
        body = snippetBody(ui.form);
      } catch (error) {
        ui.error = error.message;
        app.renderDialogs();
        return;
      }
      ui.busy = true;
      ui.error = null;
      app.renderDialogs();
      try {
        const editing = ui.editingId;
        const result = editing
          ? await api.patch(`/api/snippets/${encodeURIComponent(editing)}`, body)
          : await api.post('/api/snippets', body);
        state.snippets = result.snippets ?? state.snippets;
        ui.editingId = null;
        ui.form = null;
        ui.busy = false;
        app.renderDialogs();
        actions.toast(editing ? 'Snippet updated.' : 'Snippet created.');
      } catch (error) {
        ui.busy = false;
        ui.error = error.message || error.code;
        app.renderDialogs();
      }
    },
    confirmDeleteSnippet(snippetId) {
      const ui = snippetUi(state);
      ui.confirmDeleteId = snippetId;
      app.renderDialogs();
    },
    cancelDeleteSnippet() {
      const ui = snippetUi(state);
      ui.confirmDeleteId = null;
      app.renderDialogs();
    },
    async deleteSnippet(snippetId) {
      const ui = snippetUi(state);
      try {
        const result = await api.delete(`/api/snippets/${encodeURIComponent(snippetId)}`);
        state.snippets = result.snippets ?? (state.snippets ?? []).filter((item) => item.id !== snippetId);
        if (ui.editingId === snippetId) {
          ui.editingId = null;
          ui.form = null;
          ui.error = null;
        }
        ui.confirmDeleteId = null;
        app.renderDialogs();
        actions.toast('Snippet deleted.');
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
      }
    },
  });
}
