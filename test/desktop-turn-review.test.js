// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createScratch, disposeScratch } from './scratch.js';
import { gitDiff } from '../src/desktop/service/workspace-git.js';
import { installDiffActions } from '../src/desktop/client/js/actions-workspace.js';
import { installTranscriptActions } from '../src/desktop/client/js/actions-session.js';
import { buildTurnReviewDiff, installTurnReviewActions } from '../src/desktop/client/js/actions-review.js';
import { renderChanges } from '../src/desktop/client/js/panels.js';
import { state } from '../src/desktop/client/js/state.js';
import { renderTranscript } from '../src/desktop/client/js/transcript.js';
import {
  clampHunkIndex, nextUnreviewedPath, normalizeReviewFiles, parseUnifiedDiff,
  readReviewedPaths, reviewDiffMessage, reviewFileStep, turnReviewStorageKey,
  turnReviewSummary, writeReviewedPaths,
} from '../src/desktop/client/js/turn-review.js';

const TWO_HUNK_DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1,2 +1,2 @@',
  '-const oldValue = 1;',
  '+const newValue = 2;',
  '@@ -10,2 +10,3 @@',
  ' keep();',
  '+added();',
].join('\n');

const RECORDED_DIFF = [
  '--- a/src/b.txt',
  '+++ b/src/b.txt',
  '@@ -1,1 +1,1 @@',
  '-before',
  '+after',
].join('\n');

function gitPath(path, sessionId = 'ses_review') {
  return `/api/sessions/${sessionId}/git/diff?path=${encodeURIComponent(path)}`;
}

function recordedPath(path, sessionId = 'ses_review') {
  return `/api/sessions/${sessionId}/recorded/diff?path=${encodeURIComponent(path)}`;
}

function installMemoryStorage(t) {
  const data = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const control = {
    failGet: false,
    failSet: false,
    data,
    raw(key) {
      return data.get(key);
    },
    setRaw(key, value) {
      data.set(key, value);
    },
  };
  const localStorage = {
    getItem(key) {
      if (control.failGet) throw new Error('storage denied');
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      if (control.failSet) throw new Error('quota exceeded');
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { localStorage },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else delete globalThis.window;
  });
  return control;
}

test('turn review helpers parse hunks, step files, and bound normalized files', async (t) => {
  const parsed = parseUnifiedDiff(TWO_HUNK_DIFF);
  assert.equal(parsed.headerLines.length, 3);
  assert.equal(parsed.hunks.length, 2);
  assert.equal(parsed.hunks[0].header, '@@ -1,2 +1,2 @@');
  assert.equal(parsed.hunks[0].additions, 1);
  assert.equal(parsed.hunks[0].deletions, 1);
  assert.equal(parsed.hunks[1].additions, 1);
  assert.equal(parsed.hunks[1].deletions, 0);
  assert.deepEqual(parseUnifiedDiff('Binary files differ').hunks, []);
  assert.deepEqual(parseUnifiedDiff('').hunks, []);
  assert.equal(clampHunkIndex(5, 2), 1);
  assert.equal(clampHunkIndex(-3, 2), 0);
  assert.equal(clampHunkIndex(Number.NaN, 2), 0);
  assert.equal(clampHunkIndex(1, 0), 0);
  const files = [{ path: 'a.js' }, { path: 'b.js' }, { path: 'c.js' }];
  assert.equal(reviewFileStep(files, 'a.js', -1), 'a.js');
  assert.equal(reviewFileStep(files, 'a.js', 1), 'b.js');
  assert.equal(reviewFileStep(files, 'c.js', 1), 'c.js');
  assert.equal(reviewFileStep(files, 'missing.js', 1), 'a.js');
  assert.equal(reviewFileStep([], 'a.js', 1), null);
  assert.equal(nextUnreviewedPath(files, 'a.js', new Set()), 'b.js');
  assert.equal(nextUnreviewedPath(files, 'a.js', new Set(['b.js'])), 'c.js');
  assert.equal(nextUnreviewedPath(files, 'a.js', new Set(['a.js', 'b.js', 'c.js'])), null);
  assert.equal(nextUnreviewedPath(files, null, new Set()), 'a.js');
  assert.deepEqual(turnReviewSummary(files, new Set(['a.js', 'c.js'])), {
    total: 3, reviewedCount: 2, allReviewed: false,
  });
  assert.deepEqual(turnReviewSummary(files, new Set(['a.js', 'b.js', 'c.js'])), {
    total: 3, reviewedCount: 3, allReviewed: true,
  });
  assert.deepEqual(turnReviewSummary([], new Set()), { total: 0, reviewedCount: 0, allReviewed: false });
  const normalized = normalizeReviewFiles([
    { path: 'src\\a.js', additions: 2.9, deletions: -4, operations: ['fs_edit_text', 7, 'x'.repeat(100)] },
    { path: 'src/a.js', additions: 9, deletions: 9 },
    { path: '', additions: 1 },
    'bad',
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].path, 'src/a.js');
  assert.equal(normalized[0].additions, 2);
  assert.equal(normalized[0].deletions, 0);
  assert.equal(normalized[0].operations.length, 2);
  assert.equal(normalized[0].operations[0], 'fs_edit_text');
  assert.equal(normalized[0].operations[1].length, 80);
  const many = normalizeReviewFiles(Array.from({ length: 230 }, (_, index) => ({ path: `file-${index}.txt` })));
  assert.equal(many.length, 200);
  assert.match(reviewDiffMessage({ unavailable: 'not_repository' }), /No Git repository/u);
  assert.match(reviewDiffMessage({ unavailable: 'no_changes' }), /No working-tree/u);
  assert.match(reviewDiffMessage({ unavailable: 'git_missing' }), /Git is not available/u);
  assert.match(reviewDiffMessage({ unavailable: 'git_timeout' }), /did not answer/u);
  assert.equal(reviewDiffMessage({}), 'No textual diff is available for this file.');
  const gitState = buildTurnReviewDiff({ repository: true, diff: TWO_HUNK_DIFF }, null, null, null);
  assert.equal(gitState.source, 'git');
  assert.equal(gitState.diff, TWO_HUNK_DIFF);
  const recordedState = buildTurnReviewDiff(
    { repository: false, unavailableReason: 'git_missing', diff: '' }, null, { diff: RECORDED_DIFF }, null,
  );
  assert.equal(recordedState.source, 'recorded');
  assert.equal(recordedState.unavailable, 'git_missing');
  const errorState = buildTurnReviewDiff(null, new Error('offline'), null, null);
  assert.equal(errorState.error, 'offline');
  const nonRepo = buildTurnReviewDiff({ repository: false, unavailableReason: null, diff: '' }, null, { diff: '' }, null);
  assert.equal(nonRepo.unavailable, 'not_repository');
  const noChanges = buildTurnReviewDiff({ repository: true, diff: '', untracked: false }, null, { diff: '' }, null);
  assert.equal(noChanges.unavailable, 'no_changes');
  const root = await createScratch('nna-turn-review-');
  t.after(() => disposeScratch(root));
  const probe = await gitDiff(root, 'missing.txt');
  assert.equal(probe.repository, false);
  assert.equal(probe.unavailableReason, null);
});

test('turn review local marks stay bounded, isolated, and resilient', (t) => {
  const storage = installMemoryStorage(t);
  assert.equal(turnReviewStorageKey('ses 1', 'turn/2'), 'nna.desktop.turnReview:ses%201:turn%2F2');
  assert.equal(turnReviewStorageKey('', 'turn'), '');
  const written = writeReviewedPaths('ses_1', 'turn_1', ['a.js', 'b.js', 'a.js', '', 'x'.repeat(5000)], ['a.js', 'b.js']);
  assert.deepEqual(written, ['a.js', 'b.js']);
  assert.deepEqual(readReviewedPaths('ses_1', 'turn_1', ['a.js', 'b.js']), ['a.js', 'b.js']);
  assert.deepEqual(readReviewedPaths('ses_1', 'turn_1', ['a.js']), ['a.js']);
  assert.deepEqual(readReviewedPaths('ses_1', 'turn_2', ['a.js', 'b.js']), []);
  assert.deepEqual(readReviewedPaths('ses_2', 'turn_1', ['a.js', 'b.js']), []);
  writeReviewedPaths('ses_1', 'turn_1', ['c.js'], ['a.js', 'b.js']);
  assert.deepEqual(readReviewedPaths('ses_1', 'turn_1', ['a.js', 'b.js']), []);
  const key = turnReviewStorageKey('ses_1', 'turn_1');
  storage.setRaw(key, '{not json');
  assert.deepEqual(readReviewedPaths('ses_1', 'turn_1'), []);
  storage.setRaw(key, JSON.stringify('not-a-list'));
  assert.deepEqual(readReviewedPaths('ses_1', 'turn_1'), []);
  storage.setRaw(key, JSON.stringify(['ok', 5, null, 'ok']));
  assert.deepEqual(readReviewedPaths('ses_1', 'turn_1'), ['ok']);
  const many = Array.from({ length: 220 }, (_, index) => `file-${index}.txt`);
  writeReviewedPaths('ses_1', 'turn_1', many);
  assert.equal(readReviewedPaths('ses_1', 'turn_1').length, 200);
  assert.equal(storage.raw(key).includes('file-219.txt'), false);
  storage.failGet = true;
  assert.deepEqual(readReviewedPaths('ses_1', 'turn_1'), []);
  storage.failGet = false;
  storage.failSet = true;
  assert.deepEqual(writeReviewedPaths('ses_1', 'turn_1', ['a.js']), ['a.js']);
});

function installReviewActionHarness() {
  const calls = [];
  let renderCount = 0;
  const responses = new Map([
    [gitPath('src/a.js'), { repository: true, diff: TWO_HUNK_DIFF, untracked: false }],
    [gitPath('src/b.txt'), { repository: false, unavailableReason: 'not_repository', diff: '' }],
    [recordedPath('src/b.txt'), { path: 'src/b.txt', diff: RECORDED_DIFF }],
    [gitPath('src/c.css'), { repository: false, unavailableReason: 'git_missing', diff: '' }],
    [recordedPath('src/c.css'), { path: 'src/c.css', diff: '' }],
    [gitPath('src/d.md'), { repository: true, diff: '', untracked: false }],
    [recordedPath('src/d.md'), { path: 'src/d.md', diff: '' }],
    [gitPath('src/e.js'), new Error('Git endpoint offline')],
    [recordedPath('src/e.js'), new Error('Recorded endpoint offline')],
  ]);
  const app = {
    state,
    api: {
      async get(path) {
        calls.push(path);
        let value = responses.get(path);
        if (typeof value === 'function') value = await value();
        if (value instanceof Error) throw value;
        return value;
      },
    },
    renderLayout() {},
    renderRightPanel() {
      renderCount += 1;
    },
  };
  const actions = { toast() {} };
  Object.assign(state.right, {
    open: false, tab: 'files', changes: { repository: true, branch: 'main', files: [], recorded: [] },
    sourceControl: { repository: true }, sourceControlLoading: false, sourceControlError: null,
    diff: null, turnReview: null, commitMessage: '', gitBusy: false, gitError: null,
  });
  state.selectedId = 'ses_review';
  state.newSession = null;
  installDiffActions(app, actions);
  installTurnReviewActions(app, actions);
  return { app, actions, calls, responses, rendered: () => renderCount };
}

test('turn review actions navigate files and hunks, persist marks, and surface unavailable diffs', async (t) => {
  const storage = installMemoryStorage(t);
  const harness = installReviewActionHarness();
  const { actions, calls, responses } = harness;
  const files = [
    { path: 'src\\a.js', additions: 3, deletions: 1, operations: ['fs_edit_text'] },
    { path: 'src/b.txt', additions: 1, deletions: 1, operations: ['fs_write_text'] },
    { path: 'src/c.css', additions: 0, deletions: 1, operations: ['fs_delete_file'] },
    { path: 'src/d.md', additions: 0, deletions: 0, operations: ['fs_write_text'] },
    { path: 'src/e.js', additions: 2, deletions: 0, operations: ['fs_edit_lines'] },
  ];
  assert.equal(await actions.openTurnReview('ses_other', 'turn_1', files), false);
  assert.equal(await actions.openTurnReview('ses_review', 'turn_1', []), false);
  assert.equal(await actions.openTurnReview('ses_review', 'turn_1', files, 'src/b.txt'), true);
  assert.equal(state.right.open, true);
  assert.equal(state.right.tab, 'changes');
  assert.equal(state.right.turnReview.activePath, 'src/b.txt');
  assert.equal(state.right.turnReview.files[0].path, 'src/a.js');
  assert.equal(state.right.diff.source, 'recorded');
  assert.equal(state.right.diff.diff, RECORDED_DIFF);
  assert.deepEqual(calls.slice(0, 2), [gitPath('src/b.txt'), recordedPath('src/b.txt')]);

  assert.equal(actions.toggleTurnReviewReviewed('src/b.txt'), true);
  assert.equal(actions.toggleTurnReviewReviewed('missing.txt'), false);
  assert.equal(state.right.turnReview.reviewed.has('src/b.txt'), true);
  const stored = JSON.parse(storage.raw(turnReviewStorageKey('ses_review', 'turn_1')));
  assert.deepEqual(stored, ['src/b.txt']);
  assert.equal(await actions.openNextUnreviewedTurnFile(), true);
  assert.equal(state.right.turnReview.activePath, 'src/c.css');
  assert.equal(state.right.diff.unavailable, 'git_missing');
  assert.equal(state.right.diff.loading, false);
  assert.equal(await actions.stepTurnReviewFile(-1), true);
  assert.equal(state.right.turnReview.activePath, 'src/b.txt');
  assert.equal(await actions.stepTurnReviewFile(1), true);
  assert.equal(state.right.turnReview.activePath, 'src/c.css');
  assert.equal(await actions.stepTurnReviewFile(1), true);
  assert.equal(state.right.turnReview.activePath, 'src/d.md');
  assert.equal(state.right.diff.unavailable, 'no_changes');
  assert.equal(await actions.stepTurnReviewFile(1), true);
  assert.equal(state.right.turnReview.activePath, 'src/e.js');
  assert.equal(state.right.diff.error, 'Git endpoint offline');
  responses.set(gitPath('src/e.js'), { repository: true, diff: TWO_HUNK_DIFF, untracked: false });
  assert.equal(await actions.reloadTurnReviewDiff(), true);
  assert.equal(state.right.diff.source, 'git');
  assert.equal(state.right.diff.error, null);
  assert.equal(await actions.stepTurnReviewFile(1), false);

  assert.equal(await actions.selectTurnReviewFile('src/a.js'), true);
  assert.equal(state.right.turnReview.hunkIndex, 0);
  assert.equal(actions.stepTurnReviewHunk(-1), false);
  assert.equal(actions.stepTurnReviewHunk(1), true);
  assert.equal(state.right.turnReview.hunkIndex, 1);
  assert.equal(actions.stepTurnReviewHunk(1), false);
  assert.equal(actions.stepTurnReviewHunk(-1), true);
  assert.equal(state.right.turnReview.hunkIndex, 0);
  assert.equal(await actions.selectTurnReviewFile('missing.txt'), false);

  assert.equal(actions.closeTurnReview(), true);
  assert.equal(state.right.turnReview, null);
  assert.equal(state.right.diff, null);
  assert.equal(await actions.openTurnReview('ses_review', 'turn_2', [{ path: 'src/a.js' }], null), true);
  assert.equal(state.right.turnReview.reviewed.size, 0);
  assert.equal(state.right.turnReview.activePath, 'src/a.js');
  assert.equal(actions.closeTurnReview(), true);

  let resolveDeferred;
  responses.set(gitPath('src/a.js'), () => new Promise((resolve) => {
    resolveDeferred = () => resolve({ repository: true, diff: TWO_HUNK_DIFF, untracked: false });
  }));
  const pending = actions.openTurnReview('ses_review', 'turn_3', files, 'src/a.js');
  await actions.selectTurnReviewFile('src/b.txt');
  resolveDeferred();
  await pending;
  assert.equal(state.right.turnReview.activePath, 'src/b.txt');
  assert.equal(state.right.diff.path, 'src/b.txt');
  assert.equal(state.right.diff.source, 'recorded');

  responses.set(gitPath('src/a.js'), { repository: true, diff: TWO_HUNK_DIFF, untracked: false });
  await actions.openTurnReview('ses_review', 'turn_3', files, 'src/a.js');
  await actions.openDiff('src/a.js');
  assert.equal(state.right.turnReview, null);
});

function createFakeDom(t) {
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super();
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.innerHTML = '';
      this.value = '';
      this.disabled = false;
      this.style = { setProperty() {} };
      this.parent = null;
      this.classList = { add: (name) => this.addClass(name), remove: (name) => this.removeClass(name) };
    }

    addClass(name) {
      const names = new Set(this.className.split(/\s+/u).filter(Boolean));
      names.add(name);
      this.className = [...names].join(' ');
    }

    removeClass(name) {
      this.className = this.className.split(/\s+/u).filter((item) => item && item !== name).join(' ');
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      child.parent = this;
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parent = null;
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    querySelector(selector) {
      return findOne(this, (node) => matchesSelector(node, selector));
    }
  }
  function matchesSelector(node, selector) {
    if (!node?.className) return false;
    if (selector.startsWith('.')) return node.className.split(/\s+/u).includes(selector.slice(1));
    return node.tagName === selector;
  }
  function findOne(root, predicate) {
    for (const child of root.children ?? []) {
      if (predicate(child)) return child;
      const nested = findOne(child, predicate);
      if (nested) return nested;
    }
    return null;
  }
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
    querySelector: (selector) => null,
  };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousNode === undefined) delete globalThis.Node;
    else globalThis.Node = previousNode;
  });
  return { createElement: (tag) => new FakeElement(tag) };
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function byLabel(root, label) {
  return findAll(root, (node) => node.attributes?.['aria-label'] === label)[0];
}

function reviewActionsSpy() {
  const calls = [];
  const actions = {};
  const record = (name) => (...args) => {
    calls.push([name, ...args]);
    return Promise.resolve(true);
  };
  for (const name of [
    'refreshChanges', 'loadSourceControlStatus', 'closeTurnReview', 'stepTurnReviewFile',
    'stepTurnReviewHunk', 'openNextUnreviewedTurnFile', 'selectTurnReviewFile',
    'toggleTurnReviewReviewed', 'reloadTurnReviewDiff', 'openChanges', 'openTurnReview',
  ]) {
    actions[name] = record(name);
  }
  return { actions, calls };
}

test('Changes panel renders turn review files, hunks, marks, and diff states', (t) => {
  const dom = createFakeDom(t);
  const { actions, calls } = reviewActionsSpy();
  const app = { state, actions };
  Object.assign(state.right, {
    open: true, tab: 'changes', changes: null, diff: null, turnReview: null,
    sourceControl: null, sourceControlLoading: false, sourceControlError: null,
  });
  state.selectedId = 'ses_render';
  const files = [
    { path: 'src/a.js', additions: 2, deletions: 1, operations: ['fs_edit_text'] },
    { path: 'src/b.txt', additions: 1, deletions: 1, operations: ['fs_write_text'] },
    { path: 'src/c.css', additions: 0, deletions: 1, operations: ['fs_delete_file'] },
  ];
  state.right.turnReview = {
    sessionId: 'ses_render', turnId: 'turn_1', files,
    activePath: 'src/a.js', hunkIndex: 1, reviewed: new Set(['src/a.js']),
  };
  state.right.diff = {
    path: 'src/a.js', loading: false, diff: TWO_HUNK_DIFF, source: 'git',
    repository: true, untracked: false,
  };
  const root = renderChanges(app);
  const text = textOf(root);
  assert.match(text, /Turn review/u);
  assert.match(text, /1 of 3 reviewed/u);
  assert.match(text, /git diff/u);
  assert.match(text, /Hunk 2 of 2/u);
  assert.match(text, /Reviewed/u);
  assert.match(text, /Unreviewed/u);
  assert.match(text, /src\/c\.css/u);
  const hunks = findAll(root, (node) => node.className.split(/\s+/u).includes('review-hunk'));
  assert.equal(hunks.length, 2);
  assert.match(hunks[1].className, /active/u);
  assert.equal(hunks[1].dataset.hunkIndex, '1');
  assert.equal(hunks[1].attributes['aria-current'], 'true');
  assert.equal(byLabel(root, 'Previous changed file').disabled, true);
  assert.equal(byLabel(root, 'Next changed file').disabled, false);
  assert.equal(byLabel(root, 'Next unreviewed file').disabled, false);
  assert.equal(byLabel(root, 'Previous hunk').disabled, false);
  assert.equal(byLabel(root, 'Next hunk').disabled, true);
  const mark = byLabel(root, 'Mark src/a.js unreviewed');
  assert.equal(mark.attributes['aria-pressed'], 'true');
  mark.listeners.get('click')();
  assert.deepEqual(calls.at(-1), ['toggleTurnReviewReviewed', 'src/a.js']);
  byLabel(root, 'Next changed file').listeners.get('click')();
  assert.deepEqual(calls.at(-1), ['stepTurnReviewFile', 1]);
  byLabel(root, 'Previous hunk').listeners.get('click')();
  assert.deepEqual(calls.at(-1), ['stepTurnReviewHunk', -1]);
  byLabel(root, 'Next unreviewed file').listeners.get('click')();
  assert.deepEqual(calls.at(-1), ['openNextUnreviewedTurnFile']);
  byLabel(root, 'Close turn review').listeners.get('click')();
  assert.deepEqual(calls.at(-1), ['closeTurnReview']);
  findAll(root, (node) => node.attributes?.['aria-label'] === 'Review src/b.txt')[0].listeners.get('click')();
  assert.deepEqual(calls.at(-1), ['selectTurnReviewFile', 'src/b.txt']);

  state.right.turnReview.hunkIndex = 0;
  state.right.turnReview.reviewed = new Set();
  state.right.diff = { path: 'src/a.js', loading: true, diff: '', source: null, repository: null };
  const loading = renderChanges(app);
  assert.match(textOf(loading), /Loading diff…/u);
  assert.match(textOf(loading), /Hunk 0 of 0/u);
  assert.equal(byLabel(loading, 'Previous hunk').disabled, true);
  assert.equal(byLabel(loading, 'Next hunk').disabled, true);
  assert.equal(byLabel(loading, 'Mark src/a.js reviewed').attributes['aria-pressed'], 'false');

  state.right.diff = { path: 'src/a.js', loading: false, diff: '', error: 'desktop_offline' };
  const errored = renderChanges(app);
  assert.match(textOf(errored), /Diff unavailable: desktop_offline/u);
  byLabel(errored, 'Retry turn review diff').listeners.get('click')();
  assert.deepEqual(calls.at(-1), ['reloadTurnReviewDiff']);

  state.right.diff = { path: 'src/a.js', loading: false, diff: '', unavailable: 'not_repository' };
  assert.match(textOf(renderChanges(app)), /No Git repository and no NNA-recorded diff/u);
  state.right.diff = { path: 'src/a.js', loading: false, diff: '', unavailable: 'git_missing' };
  assert.match(textOf(renderChanges(app)), /Git is not available/u);
  state.right.diff = { path: 'src/a.js', loading: false, diff: '', unavailable: 'no_changes' };
  assert.match(textOf(renderChanges(app)), /No working-tree or NNA-recorded diff/u);
  state.right.diff = { path: 'src/a.js', loading: false, diff: '--- a/a\n+++ b/a\nBinary files differ', source: 'git' };
  const binary = renderChanges(app);
  assert.match(textOf(binary), /Binary files differ/u);
  assert.match(textOf(binary), /Hunk 0 of 0/u);

  state.right.turnReview.activePath = 'src/b.txt';
  state.right.turnReview.reviewed = new Set(files.map((file) => file.path));
  state.right.diff = { path: 'src/b.txt', loading: false, diff: '', unavailable: 'no_changes' };
  const allReviewed = renderChanges(app);
  assert.equal(byLabel(allReviewed, 'Next unreviewed file').disabled, true);
  assert.match(textOf(allReviewed), /All reviewed/u);
  assert.equal(byLabel(allReviewed, 'Mark src/b.txt unreviewed').attributes['aria-pressed'], 'true');
  assert.equal(dom.createElement('div').tagName, 'div');
});

test('transcript changed-file pills and Review open turn-scoped review actions', (t) => {
  const dom = createFakeDom(t);
  const { actions, calls } = reviewActionsSpy();
  const session = { id: 'ses_tr', title: 'Review turn', status: 'idle' };
  const changedFiles = [
    { path: 'src/a.js', additions: 4, deletions: 2, operations: ['fs_edit_text'] },
    { path: 'src/b.txt', additions: 1, deletions: 0, operations: ['fs_write_text'] },
  ];
  const data = {
    session, status: 'idle', loading: false, loaded: true, error: null,
    turns: [{
      id: 'turn_1', index: 0, prompt: { content: 'Edit the files', itemIndex: 0 },
      blocks: [], calls: [], changedFiles, finalAnswer: { content: 'Done', itemIndex: 1 },
      state: 'closed', outcome: null,
    }],
    live: null, optimisticPrompt: null, steeringEcho: [], scrollToBottom: false,
    context: { pins: [] }, work: null,
  };
  state.sessions = [session];
  state.selectedId = 'ses_tr';
  state.sessionData = new Map([['ses_tr', data]]);
  state.newSession = null;
  state.expandedTurns = new Set();
  state.openGroups = new Set();
  state.collapsedGroups = new Set();
  state.expandedCalls = new Set();
  state.diffCache = new Map();
  const container = dom.createElement('div');
  renderTranscript(container, { state, actions });
  const reviewButton = findAll(container, (node) => node.className.includes('turn-review-open'))[0];
  assert.ok(reviewButton);
  reviewButton.listeners.get('click')();
  assert.equal(calls.at(-1)[0], 'openTurnReview');
  assert.equal(calls.at(-1)[1], 'ses_tr');
  assert.equal(calls.at(-1)[2], 'turn_1');
  assert.equal(calls.at(-1)[3].length, 2);
  assert.equal(calls.at(-1)[4], null);
  const pill = findAll(container, (node) => node.className.includes('file-pill'))[0];
  assert.equal(pill.attributes.title, 'Review src/a.js from this turn');
  assert.equal(pill.attributes['aria-label'], 'Review src/a.js from this turn');
  pill.listeners.get('click')();
  assert.equal(calls.at(-1)[0], 'openTurnReview');
  assert.equal(calls.at(-1)[4], 'src/a.js');
  const reviewAll = findAll(container, (node) => node.className.includes('turn-review-open'))[0];
  assert.equal(reviewAll.attributes['aria-label'], 'Review this turn\'s changed files');
  const openChanges = findAll(container, (node) => node.tagName === 'button' && textOf(node) === 'Open Changes')[0];
  openChanges.listeners.get('click')();
  assert.deepEqual(calls.at(-1), ['openChanges', null]);
});

test('Open Changes clears a stale turn review before refreshing', async (t) => {
  installMemoryStorage(t);
  const dom = createFakeDom(t);
  const calls = [];
  const app = {
    state,
    api: { get: async () => ({ repository: true, branch: 'main', files: [], recorded: [] }) },
    renderLayout() {},
  };
  const actions = {
    async refreshChanges() {
      calls.push(['refreshChanges']);
    },
    openDiff(path) {
      calls.push(['openDiff', path]);
    },
  };
  installTranscriptActions(app, actions);
  state.selectedId = 'ses_open';
  state.newSession = null;
  Object.assign(state.right, {
    open: false, tab: 'files', changes: null, diff: null, sourceControl: null,
    turnReview: { sessionId: 'ses_open', turnId: 'turn_1', files: [{ path: 'a.js' }], activePath: 'a.js', hunkIndex: 0, reviewed: new Set() },
  });
  actions.openChanges(null);
  assert.equal(state.right.turnReview, null);
  assert.equal(state.right.open, true);
  assert.equal(state.right.tab, 'changes');
  await Promise.resolve();
  assert.deepEqual(calls, [['refreshChanges']]);
  state.right.turnReview = { sessionId: 'ses_open', turnId: 'turn_1', files: [{ path: 'a.js' }], activePath: 'a.js', hunkIndex: 0, reviewed: new Set() };
  actions.openChanges('a.js');
  assert.equal(state.right.turnReview, null);
  await Promise.resolve();
  assert.deepEqual(calls, [['refreshChanges'], ['refreshChanges'], ['openDiff', 'a.js']]);
  assert.equal(dom.createElement('div').tagName, 'div');
});

test('Open Changes and turn review route panel opening through the header toggle', async (t) => {
  installMemoryStorage(t);
  createFakeDom(t);
  const calls = [];
  const app = {
    state,
    api: { get: async () => ({ repository: true, branch: 'main', files: [], recorded: [] }) },
    renderLayout() {},
    renderRightPanel() {},
  };
  const actions = {
    toggleRightPanel(open, options) {
      calls.push(['toggleRightPanel', open, options]);
      state.right.open = open;
      if (options?.tab) state.right.tab = options.tab;
    },
    async refreshChanges() {
      calls.push(['refreshChanges']);
    },
    openDiff(path) {
      calls.push(['openDiff', path]);
    },
  };
  installTranscriptActions(app, actions);
  installTurnReviewActions(app, actions);
  actions.loadTurnReviewDiff = async (sessionId, path) => {
    calls.push(['loadTurnReviewDiff', path]);
  };
  state.selectedId = 'ses_route';
  state.newSession = null;
  Object.assign(state.right, {
    open: false, tab: 'files', changes: { repository: true, files: [], recorded: [] },
    diff: null, turnReview: null, sourceControl: { repository: true }, sourceControlLoading: false,
    sourceControlError: null, commitMessage: '', gitBusy: false, gitError: null,
  });
  actions.openChanges('a.js');
  assert.deepEqual(calls[0], ['toggleRightPanel', true, { tab: 'changes', load: false }]);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls.slice(1), [['refreshChanges'], ['openDiff', 'a.js']]);
  calls.length = 0;
  const opened = await actions.openTurnReview('ses_route', 'turn_route', [{ path: 'a.js' }], 'a.js');
  assert.equal(opened, true);
  assert.deepEqual(calls[0], ['toggleRightPanel', true, { tab: 'changes', load: false }]);
  assert.deepEqual(calls[1], ['loadTurnReviewDiff', 'a.js']);
  assert.equal(state.right.open, true);
  assert.equal(state.right.tab, 'changes');
});
