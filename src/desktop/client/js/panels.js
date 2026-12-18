// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatNumber } from './dom.js';
import { renderDiffLines } from './transcript.js';
import { actionStatusLabel } from './actions-project-actions.js';
import { renderBrowserPanel } from './browser-panel.js';
import { renderSourceControlCard } from './source-control.js';
import { activeTurnReview, renderTurnReview } from './turn-review.js';
import { nextTabIndex } from './header-controls.js';

const TABS = [
  { id: 'files', label: 'Files', icon: 'file' },
  { id: 'changes', label: 'Changes', icon: 'git' },
  { id: 'actions', label: 'Actions', icon: 'play' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' },
  { id: 'browser', label: 'Browser', icon: 'globe' },
];

export function renderRightPanel(root, app) {
  const { state } = app;
  if (!state.selectedId || state.newSession) {
    mount(root);
    return;
  }
  const tab = state.right.tab;
  const header = h('div', { class: 'panel-tabs', attrs: { role: 'tablist', 'aria-label': 'Workspace panel' } },
    TABS.map((item, index) => {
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
      }, icon(item.icon, 14), h('span', null, item.label));
    }),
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

export function renderChanges(app) {
  const { state } = app;
  const changes = state.right.changes;
  const review = activeTurnReview(state, state.selectedId);
  if (!changes && !review) {
    return h('div', { class: 'changes-panel' }, h('div', { class: 'panel-empty' }, 'Loading changes…'));
  }
  const repository = changes?.repository === true;
  const diffView = !review && state.right.diff ? renderDiffViewer(app, state.right.diff) : null;
  const toolbar = h('div', { class: 'panel-toolbar inline' },
    h('button', { class: 'button secondary small', type: 'button', on: { click: () => {
      void app.actions.refreshChanges();
    } } },
      icon('refresh', 13), 'Refresh'),
    changes ? (repository
      ? h('span', { class: 'badge' }, `branch ${changes.branch ?? 'detached'}`)
      : h('span', { class: 'badge subtle' }, 'Not a Git repository')) : null);
  const nodes = [toolbar];
  if (review) nodes.push(renderTurnReview(app));
  if (!changes) return h('div', { class: 'changes-panel' }, nodes);
  if (changes.worktree) nodes.push(renderWorktreeBanner(app, changes.worktree));
  nodes.push(renderSourceControlCard(app));
  if (repository) nodes.push(renderGitCommitBox(app, changes));
  if (diffView) nodes.push(diffView);
  if (!repository && !changes.recorded?.length) {
    nodes.push(h('div', { class: 'panel-empty' }, 'No Git repository and no NNA-recorded file changes yet.'));
    return h('div', { class: 'changes-panel' }, nodes);
  }
  const files = changes.files ?? [];
  if (repository) {
    const stagedCount = files.filter((file) => file.staged).length;
    const stagedText = stagedCount > 0 ? ` · ${stagedCount} staged` : '';
    nodes.push(h('div', { class: 'panel-subhead' }, `Working tree vs HEAD · ${files.length} file${files.length === 1 ? '' : 's'}${stagedText}`));
    if (files.length === 0) nodes.push(h('div', { class: 'panel-empty' }, 'Working tree is clean.'));
    else nodes.push(h('div', { class: 'change-list' }, files.map((file) => renderChangeRow(app, file))));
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

function renderWorktreeBanner(app, worktree) {
  return h('div', { class: 'worktree-banner' },
    icon('git', 14),
    h('span', { class: 'worktree-banner-text' },
      h('strong', null, `Worktree · ${worktree.branch}`),
      h('span', { class: 'worktree-banner-path', title: worktree.path }, worktree.path)),
    h('button', {
      class: 'button ghost small', type: 'button', attrs: { 'aria-label': 'Remove worktree' },
      on: { click: () => app.actions.openRemoveWorktreeDialog(app.state.selectedId) },
    }, 'Remove'));
}

function renderGitCommitBox(app, changes) {
  const { state } = app;
  const files = changes.files ?? [];
  const busy = state.right.gitBusy === true;
  const stagedCount = files.filter((file) => file.staged).length;
  const unstagedCount = files.filter((file) => file.unstaged).length;
  const input = h('input', {
    class: 'input commit-message', type: 'text', placeholder: 'Commit message', value: state.right.commitMessage ?? '',
    disabled: busy, attrs: { 'aria-label': 'Commit message' },
    on: { input: (event) => {
      app.actions.setCommitMessage(event.target.value);
    } },
  });
  const commitButton = h('button', {
    class: 'button primary small', type: 'button', disabled: busy || stagedCount === 0,
    attrs: { 'aria-label': 'Commit staged changes' },
    on: { click: () => {
      void app.actions.commitChanges();
    } },
  }, icon('check', 13), 'Commit');
  const actionsRow = h('div', { class: 'commit-actions' },
    h('button', {
      class: 'button secondary small', type: 'button', disabled: busy || unstagedCount === 0,
      attrs: { 'aria-label': 'Stage all changes' },
      on: { click: () => {
        void app.actions.stageAll();
      } },
    }, 'Stage all'),
    h('button', {
      class: 'button ghost small', type: 'button', disabled: busy || stagedCount === 0,
      attrs: { 'aria-label': 'Unstage all changes' },
      on: { click: () => {
        void app.actions.unstageAll();
      } },
    }, 'Unstage all'));
  const metaText = busy ? 'Updating Git…' : `${stagedCount} staged · ${unstagedCount} unstaged`;
  return h('div', { class: 'commit-box' },
    h('div', { class: 'commit-row' }, input, commitButton),
    h('div', { class: 'commit-meta' }, h('span', { class: 'commit-summary' }, metaText), actionsRow),
    state.right.gitError ? h('div', { class: 'panel-empty error git-error', attrs: { role: 'alert' } }, state.right.gitError) : null);
}

function renderChangeRow(app, file) {
  const { state } = app;
  const active = state.right.diff?.path === file.path;
  const busy = state.right.gitBusy === true;
  const actionsRow = h('span', { class: 'change-actions' });
  if (file.unstaged) {
    const stage = h('button', {
      class: 'button ghost small change-action', type: 'button', disabled: busy,
      attrs: { 'aria-label': `Stage ${file.path}` },
      on: { click: () => {
        void app.actions.stageFile(file.path);
      } },
    }, 'Stage');
    actionsRow.appendChild(stage);
  }
  if (file.staged) {
    const unstage = h('button', {
      class: 'button ghost small change-action', type: 'button', disabled: busy,
      attrs: { 'aria-label': `Unstage ${file.path}` },
      on: { click: () => {
        void app.actions.unstageFile(file.path);
      } },
    }, 'Unstage');
    actionsRow.appendChild(unstage);
  }
  return h('div', { class: `change-row ${active ? 'active' : ''}` },
    h('button', {
      class: 'change-main', type: 'button',
      on: { click: () => {
        void app.actions.openDiff(file.path);
      } },
    }, h('span', { class: `status-letter status-${statusClass(file.status, file.conflicted)}` }, file.status),
    h('span', { class: 'change-path', title: file.path }, file.path),
    h('span', { class: 'diff-stats' },
      h('span', { class: 'add' }, `+${file.additions}`), h('span', { class: 'del' }, `−${file.deletions}`))),
    actionsRow);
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

export function terminalStatusLabel(terminal) {
  if (!terminal) return 'no terminal';
  if (terminal.status === 'exited') return `exit ${terminal.exitCode ?? '?'}`;
  if (terminal.status === 'stopped') return 'stopped';
  if (terminal.status === 'failed') return 'failed';
  if (terminal.status === 'running') return 'running';
  return terminal.status || 'idle';
}

export function renderTerminal(app) {
  const { state } = app;
  const terminals = state.right.terminals ?? [];
  const activeId = state.terminal.activeId;
  const active = terminals.find((item) => item.id === activeId);
  const output = h('pre', { class: 'terminal-output', attrs: { 'aria-live': 'polite' } });
  output.textContent = state.terminal.output || '';
  const input = terminalInput(app, active);
  const toolbar = renderTerminalToolbar(app, active);
  const tabs = renderTerminalTabs(app, terminals, activeId);
  const renameRow = active && state.terminal.renamingId === active.id ? renderTerminalRename(app, active) : null;
  const body = active
    ? h('div', { class: 'terminal-body' }, output, h('div', { class: 'terminal-input-row' },
      h('span', { class: 'terminal-prompt' }, '›'), input))
    : h('div', { class: 'panel-empty' }, 'Start a shell console in this workspace. Multiple tabs, shell selection, and bounded output run through child_process in the session directory.');
  return h('div', { class: 'terminal-panel' }, toolbar, tabs, renameRow, body);
}

function terminalInput(app, active) {
  const running = active?.status === 'running';
  const placeholder = !active ? 'Start a terminal first' : running ? 'Type a command and press Enter…' : 'Terminal is not running';
  return h('input', {
    class: 'input terminal-input', type: 'text', placeholder,
    disabled: !running, attrs: { 'aria-label': 'Terminal input' },
    on: {
      keydown: (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        void app.actions.terminalInput(event.target.value).then(() => {
          event.target.value = '';
        });
      },
    },
  });
}

function renderTerminalToolbar(app, active) {
  const { state } = app;
  const available = (state.terminal.shells ?? []).filter((shell) => shell.id === 'auto' || shell.available === true);
  const shellSelect = h('select', {
    class: 'input terminal-shell-select', attrs: { 'aria-label': 'Terminal shell for new tabs' },
    on: { change: (event) => app.actions.setTerminalShell(event.target.value) },
  }, (available.length > 0 ? available : [{ id: 'auto', name: 'Auto' }]).map((shell) => h('option', {
    value: shell.id,
    selected: shell.id === state.terminal.shell ? true : null,
  }, shell.name || shell.id)));
  const actions = active ? [
    h('button', {
      class: 'button ghost small', type: 'button', title: 'Rename terminal tab',
      on: { click: () => app.actions.beginRenameTerminal(active.id) },
    }, 'Rename'),
    h('button', {
      class: 'button ghost small', type: 'button', title: 'Clear terminal output',
      on: { click: () => void app.actions.clearTerminal(active.id) },
    }, 'Clear'),
    h('button', {
      class: 'button ghost small', type: 'button', title: 'Copy terminal output',
      on: { click: () => void app.actions.copyTerminalOutput() },
    }, 'Copy'),
    h('button', {
      class: 'button ghost small', type: 'button', disabled: active.status !== 'running', title: 'Stop terminal process',
      on: { click: () => void app.actions.stopTerminal(active.id) },
    }, icon('stop', 12), 'Stop'),
    h('button', {
      class: 'button ghost small', type: 'button', title: 'Close terminal tab and stop its process',
      on: { click: () => void app.actions.closeTerminal(active.id) },
    }, icon('x', 12), 'Close'),
  ] : [];
  return h('div', { class: 'terminal-toolbar' },
    h('div', { class: 'terminal-toolbar-row' },
      shellSelect,
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.createTerminal() },
      }, icon('plus', 13), 'New terminal'),
      h('span', { class: `badge subtle terminal-status terminal-status-${active?.status ?? 'none'}` },
        terminalStatusLabel(active))),
    actions.length > 0 ? h('div', { class: 'terminal-toolbar-actions' }, actions) : null);
}

function renderTerminalTabs(app, terminals, activeId) {
  if (terminals.length === 0) return null;
  return h('div', { class: 'terminal-list', attrs: { role: 'tablist', 'aria-label': 'Terminal tabs' } },
    terminals.map((terminal) => h('button', {
      class: `terminal-pill ${terminal.id === activeId ? 'active' : ''}`, type: 'button',
      attrs: {
        role: 'tab',
        'aria-selected': terminal.id === activeId ? 'true' : 'false',
        title: `${terminal.title || 'Terminal'} · ${terminal.shell || 'auto'} · ${terminalStatusLabel(terminal)}`,
      },
      on: { click: () => void app.actions.selectTerminal(terminal.id) },
    }, h('span', { class: 'terminal-tab-title' }, terminal.title || 'Terminal'),
    h('span', { class: `terminal-tab-state ${terminal.status}` }, terminalStatusLabel(terminal)))));
}

function renderTerminalRename(app, active) {
  const input = h('input', {
    class: 'input terminal-rename-input', type: 'text', value: app.state.terminal.renameDraft ?? active.title ?? '',
    placeholder: 'Terminal title', attrs: { 'aria-label': 'Terminal title', maxlength: 80 },
    on: {
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.renameTerminal(active.id, event.target.value);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          app.actions.cancelRenameTerminal();
        }
      },
      input: (event) => app.actions.setTerminalRenameDraft(event.target.value),
    },
  });
  return h('div', { class: 'terminal-rename-row' },
    input,
    h('button', {
      class: 'button secondary small', type: 'button',
      on: { click: () => void app.actions.renameTerminal(active.id, input.value) },
    }, 'Save'),
    h('button', {
      class: 'button ghost small', type: 'button',
      on: { click: () => app.actions.cancelRenameTerminal() },
    }, 'Cancel'));
}

function statusClass(status, conflicted = false) {
  if (conflicted || status.includes('U') || status === 'AA' || status === 'DD') return 'conflict';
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
