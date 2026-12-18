// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import { expandRenderedDiff, renderDiffLines } from './transcript.js';
import { renderSourceControlCard } from './source-control.js';
import { activeTurnReview, renderTurnReview } from './turn-review.js';

export function captureChangesPanelState(root) {
  if (!root) return null;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const insideRoot = active && !(typeof root.contains === 'function' && !root.contains(active));
  let focus = null;
  if (insideRoot) {
    const key = active.dataset?.changesFocus;
    if (typeof key === 'string' && key.length > 0) {
      focus = {
        key,
        selectionStart: Number.isInteger(active.selectionStart) ? active.selectionStart : null,
        selectionEnd: Number.isInteger(active.selectionEnd) ? active.selectionEnd : null,
      };
    }
  }
  const scroll = {};
  for (const node of changesNodes(root)) {
    const key = node.dataset?.changesList;
    if (typeof key !== 'string' || key.length === 0) continue;
    if (Number.isFinite(node.scrollTop)) scroll[key] = node.scrollTop;
  }
  return { focus, scroll };
}

export function restoreChangesPanelState(root, captured) {
  if (!root || !captured) return null;
  const nodes = changesNodes(root);
  for (const node of nodes) {
    const key = node.dataset?.changesList;
    if (typeof key !== 'string' || key.length === 0) continue;
    const saved = captured.scroll?.[key];
    if (Number.isFinite(saved)) node.scrollTop = saved;
  }
  const focus = captured.focus;
  if (!focus || typeof focus.key !== 'string') return null;
  const target = resolveChangesFocus(nodes, focus.key);
  if (!target) return null;
  if (typeof target.focus === 'function') target.focus({ preventScroll: true });
  const tagName = String(target.tagName ?? '').toUpperCase();
  const selectable = tagName === 'INPUT' || tagName === 'TEXTAREA';
  if (selectable && Number.isInteger(focus.selectionStart) && Number.isInteger(focus.selectionEnd)
    && typeof target.setSelectionRange === 'function') {
    target.setSelectionRange(focus.selectionStart, focus.selectionEnd);
  }
  return target;
}

function changesNodes(root) {
  const found = [];
  const stack = root ? [root] : [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.dataset?.changesList || node.dataset?.changesFocus) found.push(node);
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return found;
}

function resolveChangesFocus(nodes, key) {
  for (const candidate of changesFocusCandidates(key)) {
    const target = nodes.find((node) => node.dataset?.changesFocus === candidate && node.disabled !== true);
    if (target) return target;
  }
  return null;
}

function changesFocusCandidates(key) {
  const candidates = [key];
  if (key.startsWith('git-stage:')) {
    const path = key.slice('git-stage:'.length);
    candidates.push(`git-unstage:${path}`, `git-row:${path}`, 'refresh');
  } else if (key.startsWith('git-unstage:')) {
    const path = key.slice('git-unstage:'.length);
    candidates.push(`git-stage:${path}`, `git-row:${path}`, 'refresh');
  } else if (key.startsWith('git-row:')) {
    candidates.push('refresh');
  } else if (key.startsWith('recorded-row:')) {
    candidates.push('refresh');
  } else if (key.startsWith('turn-review-file:')) {
    const path = key.slice('turn-review-file:'.length);
    candidates.push(`turn-review-file:${path}`, 'refresh');
  } else if (key.startsWith('turn-review-hunk-prev:')) {
    const path = key.slice('turn-review-hunk-prev:'.length);
    candidates.push(`turn-review-hunk-next:${path}`, `turn-review-mark:${path}`);
  } else if (key.startsWith('turn-review-hunk-next:')) {
    const path = key.slice('turn-review-hunk-next:'.length);
    candidates.push(`turn-review-hunk-prev:${path}`, `turn-review-mark:${path}`);
  } else if (key.startsWith('turn-review-retry:')) {
    const path = key.slice('turn-review-retry:'.length);
    candidates.push(`turn-review-mark:${path}`, `turn-review-file:${path}`);
  } else if (key === 'turn-review-next') {
    candidates.push('turn-review-prev', 'turn-review-next-unreviewed');
  } else if (key === 'turn-review-prev') {
    candidates.push('turn-review-next', 'turn-review-next-unreviewed');
  } else if (key === 'turn-review-next-unreviewed') {
    candidates.push('turn-review-next', 'turn-review-prev');
  } else if (key === 'commit') {
    candidates.push('commit-input');
  } else if (key === 'stage-all') {
    candidates.push('unstage-all', 'refresh');
  } else if (key === 'unstage-all') {
    candidates.push('stage-all', 'refresh');
  } else if (key === 'diff-expand') {
    candidates.push('diff-pre');
  } else if (key === 'diff-close' || key === 'diff-retry') {
    candidates.push('refresh');
  } else if (key === 'retry-changes' || key === 'worktree-remove' || key === 'turn-review-close') {
    candidates.push('refresh');
  }
  return candidates;
}

export function renderChanges(app) {
  const { state } = app;
  const changes = state.right.changes;
  const review = activeTurnReview(state, state.selectedId);
  const loading = state.right.changesLoading === true;
  const changesError = state.right.changesError ?? null;
  if (!changes && !review && !changesError) {
    return h('div', { class: 'changes-panel' }, h('div', { class: 'panel-empty', attrs: { role: 'status' } },
      loading ? h('span', { class: 'spinner small' }) : null, 'Loading changes…'));
  }
  const repository = changes?.repository === true;
  const diffView = !review && state.right.diff ? renderDiffViewer(app, state.right.diff) : null;
  const toolbar = h('div', { class: 'panel-toolbar inline' },
    h('button', {
      class: 'button secondary small', type: 'button', disabled: loading,
      dataset: { changesFocus: 'refresh' },
      attrs: { 'aria-label': 'Refresh changes' },
      on: { click: () => {
        void app.actions.refreshChanges();
      } },
    }, loading ? h('span', { class: 'spinner small' }) : icon('refresh', 13), loading ? 'Refreshing…' : 'Refresh'),
    changes ? (repository
      ? h('span', { class: 'badge' }, `branch ${changes.branch ?? 'detached'}`)
      : h('span', { class: 'badge subtle' }, 'Not a Git repository')) : null);
  const nodes = [toolbar];
  if (changesError) nodes.push(renderChangesError(app, changesError));
  if (review) nodes.push(renderTurnReview(app));
  if (!changes) return h('div', { class: 'changes-panel' }, nodes);
  if (changes.worktree) nodes.push(renderWorktreeBanner(app, changes.worktree));
  nodes.push(renderSourceControlCard(app));
  if (repository) nodes.push(renderGitCommitBox(app, changes));
  if (diffView) nodes.push(diffView);
  if (!repository && !changes.recorded?.length) {
    nodes.push(h('div', { class: 'panel-empty', attrs: { role: 'status' } }, icon('git', 14),
      'No Git repository and no NNA-recorded file changes yet.'));
    return h('div', { class: 'changes-panel' }, nodes);
  }
  const files = changes.files ?? [];
  if (repository) {
    const stagedCount = files.filter((file) => file.staged).length;
    const stagedText = stagedCount > 0 ? ` · ${stagedCount} staged` : '';
    nodes.push(h('div', { class: 'panel-subhead' }, `Working tree vs HEAD · ${files.length} file${files.length === 1 ? '' : 's'}${stagedText}`));
    if (files.length === 0) nodes.push(h('div', { class: 'panel-empty' }, 'Working tree is clean.'));
    else nodes.push(h('div', { class: 'change-list', dataset: { changesList: 'git' } }, files.map((file) => renderChangeRow(app, file))));
  }
  const recorded = changes.recorded ?? [];
  nodes.push(h('div', { class: 'panel-subhead' }, `NNA-recorded changes · ${recorded.length} file${recorded.length === 1 ? '' : 's'}`));
  if (recorded.length === 0) nodes.push(h('div', { class: 'panel-empty' }, 'The model has not changed files yet.'));
  else {
    nodes.push(h('div', { class: 'change-list', dataset: { changesList: 'recorded' } }, recorded.map((entry) => renderRecordedRow(app, entry))));
  }
  return h('div', { class: 'changes-panel' }, nodes);
}

function renderChangesError(app, message) {
  return h('div', { class: 'panel-empty error changes-error', attrs: { role: 'alert' } },
    icon('alert', 13),
    h('span', { class: 'changes-error-text' }, `Changes unavailable: ${message}`),
    h('button', {
      class: 'button secondary small', type: 'button',
      dataset: { changesFocus: 'retry-changes' },
      attrs: { 'aria-label': 'Retry changes' },
      on: { click: () => {
        void app.actions.refreshChanges();
      } },
    }, icon('refresh', 12), 'Retry'));
}

function renderRecordedRow(app, entry) {
  const active = app.state.right.diff?.path === entry.path && app.state.right.diff?.source === 'recorded';
  const operation = (entry.operations ?? []).at(-1)?.replace('fs_', '') ?? 'edit';
  return h('button', {
    class: `change-row ${active ? 'active' : ''}`.trim(), type: 'button',
    dataset: { changesFocus: `recorded-row:${entry.path}` },
    attrs: { 'aria-label': `View NNA-recorded diff for ${entry.path}`, 'aria-current': active ? 'true' : null },
    on: { click: () => {
      void app.actions.openRecordedDiff(entry.path);
    } },
  }, icon('file', 14), h('span', { class: 'change-path', title: entry.path }, entry.path),
  h('span', { class: 'badge subtle' }, operation));
}

function renderWorktreeBanner(app, worktree) {
  return h('div', { class: 'worktree-banner' },
    icon('git', 14),
    h('span', { class: 'worktree-banner-text' },
      h('strong', null, `Worktree · ${worktree.branch}`),
      h('span', { class: 'worktree-banner-path', title: worktree.path }, worktree.path)),
    h('button', {
      class: 'button ghost small', type: 'button',
      dataset: { changesFocus: 'worktree-remove' },
      attrs: { 'aria-label': 'Remove worktree' },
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
    disabled: busy, dataset: { changesFocus: 'commit-input' }, attrs: { 'aria-label': 'Commit message' },
    on: { input: (event) => {
      app.actions.setCommitMessage(event.target.value);
    } },
  });
  const commitButton = h('button', {
    class: 'button primary small', type: 'button', disabled: busy || stagedCount === 0,
    dataset: { changesFocus: 'commit' },
    attrs: { 'aria-label': 'Commit staged changes' },
    on: { click: () => {
      void app.actions.commitChanges();
    } },
  }, icon('check', 13), 'Commit');
  const actionsRow = h('div', { class: 'commit-actions' },
    h('button', {
      class: 'button secondary small', type: 'button', disabled: busy || unstagedCount === 0,
      dataset: { changesFocus: 'stage-all' },
      attrs: { 'aria-label': 'Stage all changes' },
      on: { click: () => {
        void app.actions.stageAll();
      } },
    }, 'Stage all'),
    h('button', {
      class: 'button ghost small', type: 'button', disabled: busy || stagedCount === 0,
      dataset: { changesFocus: 'unstage-all' },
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
  const active = state.right.diff?.path === file.path && state.right.diff?.source !== 'recorded';
  const busy = state.right.gitBusy === true;
  const actionsRow = h('span', { class: 'change-actions' });
  if (file.unstaged) {
    const stage = h('button', {
      class: 'button ghost small change-action', type: 'button', disabled: busy,
      dataset: { changesFocus: `git-stage:${file.path}` },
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
      dataset: { changesFocus: `git-unstage:${file.path}` },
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
      dataset: { changesFocus: `git-row:${file.path}` },
      attrs: { 'aria-label': `Open diff for ${file.path}`, 'aria-current': active ? 'true' : null },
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
  const diffKey = `panel:${app.state.selectedId ?? ''}:${diff.source ?? 'git'}:${diff.path}`;
  return h('div', { class: 'diff-viewer', attrs: { role: 'region', 'aria-label': `Diff for ${diff.path}` } },
    h('div', { class: 'diff-viewer-head' },
      h('span', { class: 'diff-viewer-path', title: diff.path }, diff.path),
      h('span', { class: 'badge subtle' }, diff.source === 'recorded' ? 'NNA recorded' : diff.untracked ? 'untracked' : 'git diff'),
      h('button', {
        class: 'icon-button', type: 'button', title: 'Close diff',
        dataset: { changesFocus: 'diff-close' },
        attrs: { 'aria-label': 'Close diff' },
        on: { click: () => app.actions.closeDiff() },
      }, icon('x', 14))),
    diff.loading ? h('div', { class: 'panel-empty', attrs: { role: 'status' } }, h('span', { class: 'spinner small' }), 'Loading diff…')
      : diff.error ? h('div', { class: 'panel-empty error diff-error', attrs: { role: 'alert' } },
        h('span', { class: 'diff-error-text' }, diff.error),
        h('button', {
          class: 'button secondary small', type: 'button',
          dataset: { changesFocus: 'diff-retry' },
          attrs: { 'aria-label': 'Retry diff' },
          on: { click: () => {
            void (diff.source === 'recorded' ? app.actions.openRecordedDiff(diff.path) : app.actions.openDiff(diff.path));
          } },
        }, icon('refresh', 12), 'Retry'))
        : diff.diff ? renderDiffLines(diff.diff, {
          label: `Diff for ${diff.path}`,
          expanded: app.state.expandedDiffs?.has?.(diffKey) === true,
          expandLabel: `Render full diff for ${diff.path}`,
          changesFocus: 'diff-pre',
          changesExpandFocus: 'diff-expand',
          onExpand: () => expandRenderedDiff(app, diffKey, 'panel'),
        })
          : h('div', { class: 'panel-empty', attrs: { role: 'status' } }, 'No textual diff is available.'));
}

function statusClass(status, conflicted = false) {
  if (conflicted || status.includes('U') || status === 'AA' || status === 'DD') return 'conflict';
  if (status.includes('?')) return 'untracked';
  if (status.includes('D')) return 'deleted';
  if (status.includes('A')) return 'added';
  if (status.includes('R')) return 'renamed';
  return 'modified';
}
