// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatNumber } from './dom.js';
import { renderDiffLines } from './transcript.js';

const TABS = [
  { id: 'files', label: 'Files', icon: 'file' },
  { id: 'changes', label: 'Changes', icon: 'git' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' },
];

export function renderRightPanel(root, app) {
  const { state } = app;
  if (!state.selectedId || state.newSession) {
    mount(root);
    return;
  }
  const tab = state.right.tab;
  const header = h('div', { class: 'panel-tabs', attrs: { role: 'tablist', 'aria-label': 'Workspace panel' } },
    TABS.map((item) => h('button', {
      class: `panel-tab ${tab === item.id ? 'active' : ''}`, type: 'button',
      attrs: { role: 'tab', 'aria-selected': tab === item.id ? 'true' : 'false' },
      on: { click: () => {
        void app.actions.selectRightTab(item.id);
      } },
    }, icon(item.icon, 14), h('span', null, item.label))),
    h('button', {
      class: 'icon-button panel-close', type: 'button', title: 'Close panel', attrs: { 'aria-label': 'Close workspace panel' },
      on: { click: () => app.actions.toggleRightPanel(false) },
    }, icon('x', 15)));
  let body;
  if (tab === 'files') body = renderFiles(app);
  else if (tab === 'changes') body = renderChanges(app);
  else body = renderTerminal(app);
  mount(root, header, h('div', { class: 'panel-body', attrs: { role: 'tabpanel' } }, body));
}

function renderFiles(app) {
  const { state } = app;
  const files = state.right.files;
  const openFile = state.right.openFile;
  const searchBox = h('input', {
    class: 'input panel-search', type: 'search', placeholder: 'Search files and content…', attrs: { 'aria-label': 'Search workspace files' },
    on: {
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.searchFiles(event.target.value);
        }
      },
    },
  });
  const toolbar = h('div', { class: 'panel-toolbar' },
    h('div', { class: 'panel-search-row' }, searchBox, h('button', {
      class: 'icon-button', type: 'button', title: 'Search', attrs: { 'aria-label': 'Search workspace' },
      on: { click: () => {
        void app.actions.searchFiles(searchBox.value);
      } },
    }, icon('search', 15))),
    toolbarRow(app, files?.path ?? '', openFile, state));
  if (state.right.searchResults) {
    return h('div', { class: 'files-panel' }, toolbar, renderSearchResults(app, state.right.searchResults));
  }
  if (openFile) return h('div', { class: 'files-panel' }, toolbar, renderOpenFile(app, openFile, state));
  if (!files) return h('div', { class: 'files-panel' }, toolbar, h('div', { class: 'panel-empty' }, 'Loading files…'));
  if (state.right.fileError) {
    return h('div', { class: 'files-panel' }, toolbar, h('div', { class: 'panel-empty error' }, state.right.fileError));
  }
  const entries = files.entries ?? [];
  const list = entries.length === 0
    ? h('div', { class: 'panel-empty' }, 'This folder is empty.')
    : h('div', { class: 'file-list' }, entries.map((entry) => h('button', {
      class: `file-row ${entry.type}`, type: 'button',
      on: {
        click: () => {
          if (entry.type === 'dir') void app.actions.browseFiles(entry.path);
          else void app.actions.openFile(entry.path);
        },
      },
    }, icon(entry.type === 'dir' ? 'folder' : 'file', 15), h('span', { class: 'file-row-name' }, entry.name))));
  return h('div', { class: 'files-panel' }, toolbar, list);
}

function toolbarRow(app, path, openFile, state) {
  const parent = openFile ? parentPath(openFile.path) : parentPath(path);
  return h('div', { class: 'file-breadcrumb-row' },
    h('button', {
      class: 'icon-button', type: 'button', title: 'Up one folder', attrs: { 'aria-label': 'Up one folder' },
      on: { click: () => {
        void app.actions.browseFiles(parent);
      } },
    }, icon('chevron', 15)),
    h('span', { class: 'breadcrumb-path', title: path }, openFile ? openFile.path : (path || 'Workspace root')),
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
  if (payload.error) return h('div', { class: 'panel-empty error' }, payload.error);
  const results = payload.results ?? [];
  if (results.length === 0) return h('div', { class: 'panel-empty' }, `No matches for “${payload.query}”.`);
  return h('div', { class: 'search-results' },
    h('div', { class: 'panel-subhead' }, `${results.length} match${results.length === 1 ? '' : 'es'}${payload.truncated ? ' (bounded)' : ''}`),
    results.map((result) => h('button', {
      class: 'search-row', type: 'button',
      on: {
        click: () => {
          if (result.kind === 'content') void app.actions.openFile(result.path);
          else void app.actions.browseFiles(result.path).catch(() => app.actions.openFile(result.path));
        },
      },
    }, icon('file', 14),
    h('span', { class: 'search-row-body' },
      h('span', { class: 'search-row-path' }, result.path),
      result.kind === 'content' ? h('span', { class: 'search-row-preview' }, `L${result.line}: ${result.preview}`) : null))));
}

function renderOpenFile(app, file, state) {
  if (file.kind === 'image') {
    return h('div', { class: 'file-viewer' },
      h('div', { class: 'file-viewer-meta' }, h('span', null, `${file.path} · ${formatNumber(file.size)} bytes`),
        h('button', { class: 'button ghost small', type: 'button', on: { click: () => app.actions.closeFile() } }, 'Back')),
      h('div', { class: 'image-preview' }, h('img', { src: `data:${file.mime};base64,${file.base64}`, alt: file.path })));
  }
  if (file.kind === 'binary') {
    return h('div', { class: 'file-viewer' },
      h('div', { class: 'file-viewer-meta' }, h('span', null, `${file.path} · binary · ${formatNumber(file.size)} bytes`),
        h('button', { class: 'button ghost small', type: 'button', on: { click: () => app.actions.closeFile() } }, 'Back')),
      h('div', { class: 'panel-empty' }, 'Binary preview is not available.'));
  }
  const textarea = h('textarea', {
    class: 'file-editor', spellcheck: false, attrs: { 'aria-label': `Edit ${file.path}` },
    on: { input: (event) => {
      state.right.editContent = event.target.value;
      state.right.editDirty = true;
    } },
  });
  textarea.value = state.right.editContent ?? file.content ?? '';
  return h('div', { class: 'file-viewer' },
    h('div', { class: 'file-viewer-meta' },
      h('button', { class: 'button ghost small', type: 'button', on: { click: () => app.actions.closeFile() } }, 'Back'),
      h('span', { class: 'file-viewer-path', title: file.path }, file.path),
      state.right.editDirty ? h('span', { class: 'badge' }, 'Modified') : null,
      h('button', {
        class: 'button primary small', type: 'button',
        on: { click: () => {
          void app.actions.saveFile(file.path, textarea.value);
        } },
      }, 'Save')),
    h('pre', { class: 'file-meta-line' }, `${formatNumber(file.size)} bytes · ${file.mime}`),
    textarea);
}

function renderChanges(app) {
  const { state } = app;
  const changes = state.right.changes;
  if (!changes) return h('div', { class: 'changes-panel' }, h('div', { class: 'panel-empty' }, 'Loading changes…'));
  const diffView = state.right.diff ? renderDiffViewer(app, state.right.diff) : null;
  const toolbar = h('div', { class: 'panel-toolbar inline' },
    h('button', { class: 'button secondary small', type: 'button', on: { click: () => {
      void app.actions.refreshChanges();
    } } },
      icon('refresh', 13), 'Refresh'),
    changes.repository ? h('span', { class: 'badge' }, `branch ${changes.branch ?? 'detached'}`) : h('span', { class: 'badge subtle' }, 'Not a Git repository'));
  const nodes = [toolbar];
  if (diffView) nodes.push(diffView);
  if (!changes.repository && !changes.recorded?.length) {
    nodes.push(h('div', { class: 'panel-empty' }, 'No Git repository and no NNA-recorded file changes yet.'));
    return h('div', { class: 'changes-panel' }, nodes);
  }
  const files = changes.files ?? [];
  if (changes.repository) {
    nodes.push(h('div', { class: 'panel-subhead' }, `Working tree vs HEAD · ${files.length} file${files.length === 1 ? '' : 's'}`));
    if (files.length === 0) nodes.push(h('div', { class: 'panel-empty' }, 'Working tree is clean.'));
    else {
      nodes.push(h('div', { class: 'change-list' }, files.map((file) => h('button', {
        class: `change-row ${state.right.diff?.path === file.path ? 'active' : ''}`, type: 'button',
        on: { click: () => {
          void app.actions.openDiff(file.path);
        } },
      }, h('span', { class: `status-letter status-${statusClass(file.status)}` }, file.status),
      h('span', { class: 'change-path', title: file.path }, file.path),
      h('span', { class: 'diff-stats' },
        h('span', { class: 'add' }, `+${file.additions}`), h('span', { class: 'del' }, `−${file.deletions}`))))));
    }
  }
  const recorded = changes.recorded ?? [];
  nodes.push(h('div', { class: 'panel-subhead' }, `NNA-recorded changes · ${recorded.length} file${recorded.length === 1 ? '' : 's'}`));
  if (recorded.length === 0) nodes.push(h('div', { class: 'panel-empty' }, 'The model has not changed files yet.'));
  else {
    nodes.push(h('div', { class: 'change-list' }, recorded.map((entry) => h('button', {
      class: 'change-row', type: 'button',
      on: { click: () => {
        void app.actions.openRecordedDiff(entry.path);
      } },
    }, icon('file', 14), h('span', { class: 'change-path', title: entry.path }, entry.path),
    h('span', { class: 'badge subtle' }, (entry.operations ?? []).at(-1)?.replace('fs_', '') ?? 'edit')))));
  }
  return h('div', { class: 'changes-panel' }, nodes);
}

function renderDiffViewer(app, diff) {
  return h('div', { class: 'diff-viewer' },
    h('div', { class: 'diff-viewer-head' },
      h('span', { class: 'diff-viewer-path', title: diff.path }, diff.path),
      h('span', { class: 'badge subtle' }, diff.source === 'recorded' ? 'NNA recorded' : diff.untracked ? 'untracked' : 'git diff'),
      h('button', {
        class: 'icon-button', type: 'button', title: 'Close diff', attrs: { 'aria-label': 'Close diff' },
        on: { click: () => app.actions.closeDiff() },
      }, icon('x', 14))),
    diff.loading ? h('div', { class: 'panel-empty' }, h('span', { class: 'spinner small' }), 'Loading diff…')
      : diff.error ? h('div', { class: 'panel-empty error' }, diff.error)
        : diff.diff ? renderDiffLines(diff.diff) : h('div', { class: 'panel-empty' }, 'No textual diff is available.'));
}

function renderTerminal(app) {
  const { state } = app;
  const terminals = state.right.terminals ?? [];
  const activeId = state.terminal.activeId;
  const active = terminals.find((item) => item.id === activeId);
  const output = h('pre', { class: 'terminal-output', attrs: { 'aria-live': 'polite' } });
  output.textContent = state.terminal.output || '';
  const input = h('input', {
    class: 'input terminal-input', type: 'text', placeholder: active ? 'Type a command and press Enter…' : 'Start a terminal first',
    disabled: !active, attrs: { 'aria-label': 'Terminal input' },
    on: {
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.terminalInput(event.target.value).then(() => {
            event.target.value = '';
          });
        }
      },
    },
  });
  const toolbar = h('div', { class: 'panel-toolbar inline' },
    h('button', {
      class: 'button secondary small', type: 'button',
      on: { click: () => {
        void app.actions.createTerminal();
      } },
    }, icon('plus', 13), 'New terminal'),
    h('span', { class: 'badge subtle' }, active ? `${active.status}${active.exitCode !== null ? ` (${active.exitCode})` : ''}` : 'no terminal'),
    active ? h('button', {
      class: 'button ghost small', type: 'button', on: { click: () => {
        void app.actions.stopTerminal();
      } },
    }, icon('stop', 12), 'Stop') : null);
  const tabs = terminals.length > 1 ? h('div', { class: 'terminal-list' }, terminals.map((terminal) => h('button', {
    class: `terminal-pill ${terminal.id === activeId ? 'active' : ''}`, type: 'button',
    on: { click: () => {
      void app.actions.selectTerminal(terminal.id);
    } },
  }, terminal.status))) : null;
  const body = active
    ? h('div', { class: 'terminal-body' }, output, h('div', { class: 'terminal-input-row' },
      h('span', { class: 'terminal-prompt' }, '›'), input))
    : h('div', { class: 'panel-empty' }, 'Start a streaming shell console in this workspace. Commands run through child_process in the session directory.');
  return h('div', { class: 'terminal-panel' }, toolbar, tabs, body);
}

function statusClass(status) {
  if (status.includes('?')) return 'untracked';
  if (status.includes('D')) return 'deleted';
  if (status.includes('A')) return 'added';
  if (status.includes('R')) return 'renamed';
  return 'modified';
}

function parentPath(path) {
  if (!path) return '';
  const parts = path.split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}
