// SPDX-License-Identifier: Apache-2.0
import { h, icon, formatNumber } from './dom.js';

export function renderFiles(app) {
  const { state } = app;
  const files = state.right.files;
  const openFile = state.right.openFile;
  const searchBox = h('input', {
    class: 'input panel-search', type: 'search', placeholder: 'Search files and content…',
    value: state.right.searchResults?.query ?? '',
    attrs: { 'aria-label': 'Search workspace files' },
    on: {
      keydown: (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        void app.actions.searchFiles(event.target.value);
      },
    },
  });
  const toolbar = h('div', { class: 'panel-toolbar' },
    h('div', { class: 'panel-search-row' }, searchBox, h('button', {
      class: 'icon-button', type: 'button', title: 'Search',
      attrs: { 'aria-label': 'Search workspace' },
      on: { click: () => {
        void app.actions.searchFiles(searchBox.value);
      } },
    }, icon('search', 15))),
    toolbarRow(app, files?.path ?? '', openFile));
  if (state.right.searchResults) {
    return h('div', { class: 'files-panel' }, toolbar, renderSearchResults(app, state.right.searchResults));
  }
  if (state.right.fileError) {
    return h('div', { class: 'files-panel' }, toolbar,
      h('div', { class: 'panel-empty error', attrs: { role: 'alert' } }, state.right.fileError));
  }
  if (openFile) return h('div', { class: 'files-panel' }, toolbar, renderOpenFile(app, openFile, state));
  if (!files) return h('div', { class: 'files-panel' }, toolbar, h('div', { class: 'panel-empty' }, 'Loading files…'));
  const entries = files.entries ?? [];
  const list = entries.length === 0
    ? h('div', { class: 'panel-empty' }, 'This folder is empty.')
    : h('div', { class: 'file-list' }, entries.map((entry) => h('button', {
      class: `file-row ${entry.type}`, type: 'button', title: entry.path,
      attrs: { 'aria-label': `${entry.type === 'dir' ? 'Open folder' : 'Open file'} ${entry.path}` },
      on: {
        click: () => {
          if (entry.type === 'dir') void app.actions.browseFiles(entry.path);
          else void app.actions.openFile(entry.path);
        },
      },
    }, icon(entry.type === 'dir' ? 'folder' : 'file', 15), h('span', { class: 'file-row-name' }, entry.name))));
  return h('div', { class: 'files-panel' }, toolbar, list);
}

function toolbarRow(app, path, openFile) {
  const parent = openFile ? parentPath(openFile.path) : parentPath(path);
  return h('div', { class: 'file-breadcrumb-row' },
    h('button', {
      class: 'icon-button', type: 'button', title: 'Up one folder', attrs: { 'aria-label': 'Up one folder' },
      on: { click: () => {
        void app.actions.browseFiles(parent);
      } },
    }, icon('chevron', 15)),
    h('span', { class: 'breadcrumb-path', title: openFile ? openFile.path : path },
      openFile ? openFile.path : (path || 'Workspace root')),
    h('button', {
      class: 'icon-button', type: 'button', title: 'Refresh files', attrs: { 'aria-label': 'Refresh files' },
      on: { click: () => {
        void app.actions.refreshFiles();
      } },
    }, icon('refresh', 15)),
    h('button', {
      class: 'icon-button', type: 'button', title: 'New file', attrs: { 'aria-label': 'New file' },
      on: { click: () => app.actions.promptNewFile() },
    }, icon('plus', 15)));
}

function renderSearchResults(app, payload) {
  if (payload.loading) return h('div', { class: 'panel-empty' }, 'Searching…');
  if (payload.error) return h('div', { class: 'panel-empty error', attrs: { role: 'alert' } }, payload.error);
  const results = payload.results ?? [];
  if (results.length === 0) return h('div', { class: 'panel-empty' }, `No matches for “${payload.query}”.`);
  return h('div', { class: 'search-results' },
    h('div', { class: 'panel-subhead' }, `${results.length} match${results.length === 1 ? '' : 'es'}${payload.truncated ? ' (bounded)' : ''}`),
    results.map((result) => h('button', {
      class: 'search-row', type: 'button', title: result.path,
      attrs: { 'aria-label': `Open ${result.type === 'dir' ? 'folder' : 'file'} ${result.path}` },
      on: {
        click: () => {
          void app.actions.openSearchResult(result);
        },
      },
    }, icon(result.type === 'dir' ? 'folder' : 'file', 14),
    h('span', { class: 'search-row-body' },
      h('span', { class: 'search-row-path' }, result.path),
      result.kind === 'content' ? h('span', { class: 'search-row-preview' }, `L${result.line}: ${result.preview}`) : null))));
}

function renderOpenFile(app, file, state) {
  if (file.kind === 'image') {
    return h('div', { class: 'file-viewer' },
      h('div', { class: 'file-viewer-meta' }, h('span', { title: file.path }, `${file.path} · ${formatNumber(file.size)} bytes`),
        h('button', { class: 'button ghost small', type: 'button', on: { click: () => app.actions.closeFile() } }, 'Back')),
      h('div', { class: 'image-preview' }, h('img', { src: `data:${file.mime};base64,${file.base64}`, alt: file.path })));
  }
  if (file.kind === 'binary') {
    return h('div', { class: 'file-viewer' },
      h('div', { class: 'file-viewer-meta' }, h('span', { title: file.path }, `${file.path} · binary · ${formatNumber(file.size)} bytes`),
        h('button', { class: 'button ghost small', type: 'button', on: { click: () => app.actions.closeFile() } }, 'Back')),
      h('div', { class: 'panel-empty' }, 'Binary preview is not available.'));
  }
  const status = h('span', { class: 'file-save-status', attrs: { role: 'status', 'aria-live': 'polite' } });
  const errorBox = h('div', { class: 'panel-empty error file-save-error', attrs: { role: 'alert' } });
  const saveButton = h('button', {
    class: 'button primary small', type: 'button',
    on: { click: () => {
      void app.actions.saveFile(file.path, textarea.value);
    } },
  }, 'Save');
  const textarea = h('textarea', {
    class: 'file-editor', spellcheck: false,
    attrs: { 'aria-label': `Edit ${file.path}` },
    on: {
      input: (event) => {
        state.right.editContent = event.target.value;
        state.right.editDirty = true;
        state.right.fileSaved = false;
        state.right.fileSaveError = null;
        syncFileEditorChrome(state, { status, errorBox, saveButton });
      },
      keydown: (event) => {
        if (!(event.ctrlKey || event.metaKey) || String(event.key).toLowerCase() !== 's') return;
        event.preventDefault();
        void app.actions.saveFile(file.path, textarea.value);
      },
    },
  });
  textarea.value = state.right.editContent ?? file.content ?? '';
  syncFileEditorChrome(state, { status, errorBox, saveButton });
  return h('div', { class: 'file-viewer' },
    h('div', { class: 'file-viewer-meta' },
      h('button', { class: 'button ghost small', type: 'button', on: { click: () => app.actions.closeFile() } }, 'Back'),
      h('span', { class: 'file-viewer-path', title: file.path }, file.path),
      status,
      saveButton),
    errorBox,
    h('pre', { class: 'file-meta-line' }, `${formatNumber(file.size)} bytes · ${file.mime}`),
    textarea);
}

export function syncFileEditorChrome(state, nodes) {
  const saving = state.right.fileSaving === true;
  const dirty = state.right.editDirty === true;
  const saved = state.right.fileSaved === true && !dirty && !saving;
  if (nodes.status) {
    if (saving) {
      nodes.status.textContent = 'Saving…';
      nodes.status.className = 'badge info file-save-status';
    } else if (dirty) {
      nodes.status.textContent = 'Modified';
      nodes.status.className = 'badge warning file-save-status';
    } else if (saved) {
      nodes.status.textContent = 'Saved';
      nodes.status.className = 'badge success file-save-status';
    } else {
      nodes.status.textContent = '';
      nodes.status.className = 'file-save-status';
    }
  }
  if (nodes.errorBox) {
    nodes.errorBox.textContent = state.right.fileSaveError ? `Save failed: ${state.right.fileSaveError}` : '';
  }
  if (nodes.saveButton) {
    nodes.saveButton.disabled = !dirty || saving;
  }
}

function parentPath(path) {
  if (!path) return '';
  const parts = path.split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}
