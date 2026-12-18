// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import { readStorage, saveStorage } from './state.js';

const STORAGE_PREFIX = 'nna.desktop.turnReview';
const MAX_REVIEW_FILES = 200;
const MAX_STORED_PATHS = 200;
const MAX_PATH_LENGTH = 4096;
const MAX_OPERATIONS = 8;

const REVIEW_MESSAGES = Object.freeze({
  git_missing: 'Git is not available on this machine, and no NNA-recorded diff is available for this file.',
  git_timeout: 'Git did not answer before the timeout, and no NNA-recorded diff is available for this file.',
  not_repository: 'No Git repository and no NNA-recorded diff is available for this file.',
  no_changes: 'No working-tree or NNA-recorded diff is available for this file.',
});

export function normalizeReviewFiles(files) {
  if (!Array.isArray(files)) return [];
  const result = [];
  const seen = new Set();
  for (const file of files) {
    if (!file || typeof file.path !== 'string') continue;
    const path = file.path.replaceAll('\\', '/');
    if (!path || path.length > MAX_PATH_LENGTH || seen.has(path)) continue;
    seen.add(path);
    result.push({
      path,
      additions: nonNegativeInteger(file.additions),
      deletions: nonNegativeInteger(file.deletions),
      operations: normalizeOperations(file.operations),
    });
    if (result.length >= MAX_REVIEW_FILES) break;
  }
  return result;
}

function nonNegativeInteger(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function normalizeOperations(operations) {
  if (!Array.isArray(operations)) return [];
  const result = [];
  for (const operation of operations) {
    if (typeof operation !== 'string' || !operation) continue;
    result.push(operation.slice(0, 80));
    if (result.length >= MAX_OPERATIONS) break;
  }
  return result;
}

export function parseUnifiedDiff(diff) {
  const text = typeof diff === 'string' ? diff.replace(/\r\n/gu, '\n') : '';
  const lines = text.length > 0 ? text.split('\n') : [];
  if (lines.at(-1) === '') lines.pop();
  const headerLines = [];
  const hunks = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      current = { header: line, lines: [line], additions: 0, deletions: 0 };
      hunks.push(current);
      continue;
    }
    if (!current) {
      headerLines.push(line);
      continue;
    }
    current.lines.push(line);
    if (line.startsWith('+')) current.additions += 1;
    else if (line.startsWith('-')) current.deletions += 1;
  }
  return { headerLines, hunks };
}

export function clampHunkIndex(index, hunkCount) {
  if (!Number.isFinite(hunkCount) || hunkCount <= 0) return 0;
  const value = Number.isFinite(index) ? Math.trunc(index) : 0;
  return Math.min(Math.max(value, 0), hunkCount - 1);
}

export function reviewFileStep(files, activePath, delta) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const index = files.findIndex((file) => file.path === activePath);
  if (index < 0) return files[0].path;
  const next = Math.min(Math.max(index + delta, 0), files.length - 1);
  return files[next]?.path ?? null;
}

export function nextUnreviewedPath(files, activePath, reviewed) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const seen = reviewed instanceof Set ? reviewed : new Set();
  const activeIndex = files.findIndex((file) => file.path === activePath);
  for (let offset = 1; offset <= files.length; offset += 1) {
    const start = activeIndex >= 0 ? activeIndex : -1;
    const index = (start + offset + files.length) % files.length;
    const candidate = files[index];
    if (!seen.has(candidate.path)) return candidate.path;
  }
  return null;
}

export function turnReviewSummary(files, reviewed) {
  const seen = reviewed instanceof Set ? reviewed : new Set();
  const total = Array.isArray(files) ? files.length : 0;
  let reviewedCount = 0;
  for (const file of files ?? []) {
    if (seen.has(file.path)) reviewedCount += 1;
  }
  return { total, reviewedCount, allReviewed: total > 0 && reviewedCount === total };
}

export function turnReviewStorageKey(sessionId, turnId) {
  if (typeof sessionId !== 'string' || !sessionId || typeof turnId !== 'string' || !turnId) return '';
  return `${STORAGE_PREFIX}:${encodeURIComponent(sessionId)}:${encodeURIComponent(turnId)}`;
}

export function readReviewedPaths(sessionId, turnId, allowedPaths = null) {
  const key = turnReviewStorageKey(sessionId, turnId);
  if (!key) return [];
  const raw = readStorage(key, null);
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const parsed = parseReviewedList(raw);
  const allowed = Array.isArray(allowedPaths) ? new Set(allowedPaths) : null;
  const result = [];
  const seen = new Set();
  for (const path of parsed) {
    if (allowed && !allowed.has(path)) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    result.push(path);
    if (result.length >= MAX_STORED_PATHS) break;
  }
  return result;
}

function parseReviewedList(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((path) => typeof path === 'string' && path.length > 0 && path.length <= MAX_PATH_LENGTH);
}

export function writeReviewedPaths(sessionId, turnId, paths, allowedPaths = null) {
  const key = turnReviewStorageKey(sessionId, turnId);
  if (!key) return [];
  const allowed = Array.isArray(allowedPaths) ? new Set(allowedPaths) : null;
  const result = [];
  const seen = new Set();
  for (const path of Array.isArray(paths) ? paths : []) {
    if (typeof path !== 'string' || !path || path.length > MAX_PATH_LENGTH) continue;
    if (allowed && !allowed.has(path)) continue;
    if (seen.has(path)) continue;
    seen.add(path);
    result.push(path);
    if (result.length >= MAX_STORED_PATHS) break;
  }
  // Why: reviewed marks are local presentation state, never session or authority data.
  saveStorage(key, JSON.stringify(result));
  return result;
}

export function activeTurnReview(state, sessionId) {
  const review = state.right?.turnReview;
  if (!review || review.sessionId !== sessionId) return null;
  return review;
}

export function reviewDiffMessage(diff) {
  if (diff?.unavailable && REVIEW_MESSAGES[diff.unavailable]) return REVIEW_MESSAGES[diff.unavailable];
  return 'No textual diff is available for this file.';
}

export function renderTurnReview(app) {
  const { state } = app;
  const review = activeTurnReview(state, state.selectedId);
  if (!review) return null;
  const files = review.files ?? [];
  const reviewed = review.reviewed instanceof Set ? review.reviewed : new Set();
  const summary = turnReviewSummary(files, reviewed);
  const activeIndex = files.findIndex((file) => file.path === review.activePath);
  const currentFile = activeIndex >= 0 ? files[activeIndex] : null;
  const nextUnreviewed = nextUnreviewedPath(files, review.activePath, reviewed);
  const nodes = [
    renderReviewHeader(app, summary),
    renderFileNavigator(app, files, activeIndex, nextUnreviewed),
    renderReviewFileList(app, files, review.activePath, reviewed),
  ];
  if (!currentFile) {
    nodes.push(h('div', { class: 'panel-empty' }, 'Select a changed file to review.'));
    return h('div', { class: 'turn-review', attrs: { role: 'region', 'aria-label': 'Turn changed-files review' } }, nodes);
  }
  const diff = state.right.diff?.path === currentFile.path ? state.right.diff : null;
  const parsed = parseUnifiedDiff(diff?.diff ?? '');
  const hunkIndex = clampHunkIndex(review.hunkIndex, parsed.hunks.length);
  nodes.push(renderDiffToolbar(app, currentFile, diff, parsed, hunkIndex, reviewed.has(currentFile.path)));
  nodes.push(renderDiffBody(app, diff, parsed, hunkIndex, currentFile.path));
  return h('div', { class: 'turn-review', attrs: { role: 'region', 'aria-label': 'Turn changed-files review' } }, nodes);
}

function renderReviewHeader(app, summary) {
  return h('div', { class: 'turn-review-head' },
    h('span', { class: 'turn-review-title' }, icon('shield', 13), 'Turn review'),
    h('span', { class: `badge subtle ${summary.allReviewed ? 'review-complete' : ''}` },
      `${summary.reviewedCount} of ${summary.total} reviewed`),
    h('button', {
      class: 'icon-button', type: 'button', title: 'Close turn review',
      dataset: { changesFocus: 'turn-review-close' },
      attrs: { 'aria-label': 'Close turn review' },
      on: { click: () => app.actions.closeTurnReview() },
    }, icon('x', 14)));
}

function renderFileNavigator(app, files, activeIndex, nextUnreviewed) {
  const previous = reviewFileStep(files, files[activeIndex]?.path ?? '', -1);
  const next = reviewFileStep(files, files[activeIndex]?.path ?? '', 1);
  const previousDisabled = activeIndex <= 0 || !previous;
  const nextDisabled = activeIndex < 0 || activeIndex >= files.length - 1 || !next;
  return h('div', { class: 'turn-review-nav' },
    h('div', { class: 'turn-review-nav-group' },
      h('button', {
        class: 'button ghost small', type: 'button', disabled: previousDisabled,
        dataset: { changesFocus: 'turn-review-prev' },
        attrs: { 'aria-label': 'Previous changed file' },
        on: { click: () => void app.actions.stepTurnReviewFile(-1) },
      }, icon('chevron', 12), 'Previous'),
      h('span', { class: 'turn-review-position' }, files.length > 0 ? `${Math.max(activeIndex, 0) + 1} / ${files.length}` : '0 / 0'),
      h('button', {
        class: 'button ghost small', type: 'button', disabled: nextDisabled,
        dataset: { changesFocus: 'turn-review-next' },
        attrs: { 'aria-label': 'Next changed file' },
        on: { click: () => void app.actions.stepTurnReviewFile(1) },
      }, 'Next', icon('chevron', 12))),
    h('button', {
      class: 'button ghost small', type: 'button', disabled: !nextUnreviewed,
      dataset: { changesFocus: 'turn-review-next-unreviewed' },
      attrs: { 'aria-label': 'Next unreviewed file' },
      on: { click: () => void app.actions.openNextUnreviewedTurnFile() },
    }, nextUnreviewed ? 'Next unreviewed' : 'All reviewed'));
}

function renderReviewFileList(app, files, activePath, reviewed) {
  return h('div', {
    class: 'turn-review-files', dataset: { changesList: 'turn-review-files' },
    attrs: { role: 'list', 'aria-label': 'Turn changed files' },
  },
    files.map((file) => {
      const isReviewed = reviewed.has(file.path);
      const active = file.path === activePath;
      return h('button', {
        class: `turn-review-file ${active ? 'active' : ''} ${isReviewed ? 'reviewed' : ''}`.trim(),
        type: 'button',
        dataset: { changesFocus: `turn-review-file:${file.path}` },
        attrs: {
          role: 'listitem',
          'aria-label': `Review ${file.path}`,
          'aria-current': active ? 'true' : null,
        },
        on: { click: () => void app.actions.selectTurnReviewFile(file.path) },
      },
      icon(isReviewed ? 'check' : 'file', 13),
      h('span', { class: 'turn-review-file-path', title: file.path }, file.path),
      h('span', { class: 'diff-stats' },
        h('span', { class: 'add' }, `+${file.additions}`),
        h('span', { class: 'del' }, `−${file.deletions}`)),
      h('span', { class: `turn-review-file-state ${isReviewed ? 'done' : ''}` }, isReviewed ? 'Reviewed' : 'Unreviewed'));
    }));
}

function renderDiffToolbar(app, file, diff, parsed, hunkIndex, reviewed) {
  const hunkCount = parsed.hunks.length;
  const canPrevHunk = hunkCount > 0 && hunkIndex > 0;
  const canNextHunk = hunkCount > 0 && hunkIndex < hunkCount - 1;
  const sourceLabel = diff?.source === 'recorded' ? 'NNA recorded' : diff?.source === 'git' ? (diff.untracked ? 'untracked' : 'git diff') : null;
  return h('div', { class: 'turn-review-diff-head' },
    h('div', { class: 'turn-review-diff-title' },
      h('span', { class: 'turn-review-diff-path', title: file.path }, file.path),
      sourceLabel ? h('span', { class: 'badge subtle' }, sourceLabel) : null),
    h('div', { class: 'turn-review-hunk-nav' },
      h('button', {
        class: 'button ghost small', type: 'button', disabled: !canPrevHunk,
        dataset: { changesFocus: `turn-review-hunk-prev:${file.path}` },
        attrs: { 'aria-label': 'Previous hunk' },
        on: { click: () => void app.actions.stepTurnReviewHunk(-1) },
      }, 'Prev hunk'),
      h('span', { class: 'turn-review-hunk-position' }, `Hunk ${hunkCount > 0 ? hunkIndex + 1 : 0} of ${hunkCount}`),
      h('button', {
        class: 'button ghost small', type: 'button', disabled: !canNextHunk,
        dataset: { changesFocus: `turn-review-hunk-next:${file.path}` },
        attrs: { 'aria-label': 'Next hunk' },
        on: { click: () => void app.actions.stepTurnReviewHunk(1) },
      }, 'Next hunk')),
    h('button', {
      class: `button small ${reviewed ? 'secondary' : 'primary'} turn-review-mark`,
      type: 'button',
      dataset: { changesFocus: `turn-review-mark:${file.path}` },
      attrs: {
        'aria-label': reviewed ? `Mark ${file.path} unreviewed` : `Mark ${file.path} reviewed`,
        'aria-pressed': reviewed ? 'true' : 'false',
      },
      on: { click: () => app.actions.toggleTurnReviewReviewed(file.path) },
    }, icon(reviewed ? 'undo' : 'check', 12), reviewed ? 'Reviewed' : 'Mark reviewed'));
}

function renderDiffBody(app, diff, parsed, hunkIndex, path) {
  if (!diff || diff.loading) {
    return h('div', { class: 'panel-empty' }, h('span', { class: 'spinner small' }), 'Loading diff…');
  }
  if (diff.error) {
    return h('div', { class: 'turn-review-diff-body', dataset: { changesList: 'turn-review-diff' } },
      h('div', { class: 'panel-empty error', attrs: { role: 'alert' } }, `Diff unavailable: ${diff.error}`),
      renderRetryDiff(app, path));
  }
  if (!diff.diff) {
    return h('div', { class: 'turn-review-diff-body', dataset: { changesList: 'turn-review-diff' } },
      h('div', { class: 'panel-empty' }, reviewDiffMessage(diff)),
      renderRetryDiff(app, path));
  }
  const nodes = [];
  if (parsed.headerLines.length > 0) nodes.push(renderLineBlock(parsed.headerLines));
  if (parsed.hunks.length === 0 && nodes.length === 0) {
    nodes.push(h('div', { class: 'panel-empty' }, 'No textual diff is available for this file.'));
  }
  parsed.hunks.forEach((hunk, index) => {
    const active = index === hunkIndex;
    nodes.push(h('div', {
      class: `review-hunk ${active ? 'active' : ''}`.trim(),
      dataset: { hunkIndex: index },
      attrs: { 'aria-current': active ? 'true' : null },
    }, h('pre', { class: 'diff-pre' }, hunk.lines.map((line) => h('div', { class: diffLineClass(line) }, line || ' ')))));
  });
  return h('div', {
    class: 'turn-review-diff-body review-diff',
    dataset: { changesList: 'turn-review-diff' },
  }, nodes);
}

function renderRetryDiff(app, path) {
  return h('button', {
    class: 'button secondary small turn-review-retry', type: 'button',
    dataset: { changesFocus: `turn-review-retry:${path ?? ''}` },
    attrs: { 'aria-label': 'Retry turn review diff' },
    on: { click: () => void app.actions.reloadTurnReviewDiff() },
  }, icon('refresh', 12), 'Retry diff');
}

function renderLineBlock(lines) {
  return h('pre', { class: 'diff-pre' }, lines.map((line) => h('div', { class: diffLineClass(line) }, line || ' ')));
}

function diffLineClass(line) {
  let cls = 'diff-line';
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls += ' meta';
  else if (line.startsWith('@')) cls += ' hunk';
  else if (line.startsWith('+')) cls += ' add';
  else if (line.startsWith('-')) cls += ' del';
  return cls;
}
