// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderRightPanel } from '../src/desktop/client/js/panels.js';
import { state } from '../src/desktop/client/js/state.js';

function findAll(node, predicate) {
  const found = [];
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.tagName && predicate(current)) found.push(current);
    const children = current.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return found;
}

function createFakeDom() {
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
      this.value = '';
      this.placeholder = '';
      this.disabled = false;
      this.innerHTML = '';
      this.scrollTop = 0;
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.style = { setProperty() {} };
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    focus() {
      if (globalThis.document) globalThis.document.activeElement = this;
    }

    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }

    querySelector() {
      return null;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
    querySelector: () => null,
  };
  return {
    element(tag = 'div') {
      return new FakeElement(tag);
    },
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function snapshotChangesState() {
  const fields = [
    'changes', 'changesLoading', 'changesError', 'diff', 'turnReview', 'commitMessage',
    'gitBusy', 'gitError', 'sourceControl', 'sourceControlLoading', 'sourceControlError',
  ];
  const right = {};
  for (const field of fields) right[field] = state.right[field];
  return {
    selectedId: state.selectedId,
    newSession: state.newSession,
    tab: state.right.tab,
    expandedDiffs: state.expandedDiffs,
    right,
  };
}

function restoreChangesState(previous) {
  state.selectedId = previous.selectedId;
  state.newSession = previous.newSession;
  state.right.tab = previous.tab;
  state.expandedDiffs = previous.expandedDiffs;
  for (const [field, value] of Object.entries(previous.right)) state.right[field] = value;
}

function setupChangesPanel() {
  state.selectedId = 'ses_changes';
  state.newSession = null;
  state.right.tab = 'changes';
  state.right.turnReview = null;
  state.right.changesLoading = false;
  state.right.changesError = null;
  state.right.gitBusy = false;
  state.right.gitError = null;
  state.right.commitMessage = 'Initial message';
  state.right.diff = null;
  state.right.sourceControl = {
    repository: true, branch: 'main', detached: false, unborn: false,
    remotes: [], changeRequest: { status: 'empty', reason: 'no_branch' },
  };
  state.right.sourceControlLoading = false;
  state.right.sourceControlError = null;
  state.right.changes = {
    repository: true,
    branch: 'main',
    files: [
      { path: 'a.txt', status: 'M', staged: false, unstaged: true, additions: 1, deletions: 0 },
      { path: 'src/b.js', status: 'M', staged: false, unstaged: true, additions: 3, deletions: 1 },
    ],
    recorded: [{ path: 'notes.md', operations: ['fs_edit_text'] }],
  };
}

function byLabel(root, label) {
  return findAll(root, (node) => node.attributes?.['aria-label'] === label)[0];
}

function renderApp(dom) {
  const root = dom.element('aside');
  const app = {
    state,
    refs: { rightPanel: root },
    actions: {
      refreshChanges() {}, openDiff() {}, openRecordedDiff() {}, closeDiff() {},
      stageFile() {}, unstageFile() {}, stageAll() {}, unstageAll() {},
      commitChanges() {}, setCommitMessage() {}, loadSourceControlStatus() {},
      openRemoveWorktreeDialog() {}, selectRightTab() {}, toggleRightPanel() {},
    },
  };
  return { root, app };
}

test('Changes panel re-render keeps list scroll and row selection focus with fallbacks', (t) => {
  const previous = snapshotChangesState();
  const dom = createFakeDom();
  t.after(() => {
    dom.restore();
    restoreChangesState(previous);
  });
  setupChangesPanel();
  const { root, app } = renderApp(dom);
  renderRightPanel(root, app);
  const gitList = findAll(root, (node) => node.dataset?.changesList === 'git')[0];
  const recordedList = findAll(root, (node) => node.dataset?.changesList === 'recorded')[0];
  assert.ok(gitList);
  assert.ok(recordedList);
  gitList.scrollTop = 240;
  recordedList.scrollTop = 72;

  const row = byLabel(root, 'Open diff for src/b.js');
  row.focus();
  state.right.diff = { path: 'src/b.js', loading: true, diff: '', source: 'git' };
  renderRightPanel(root, app);
  const nextGitList = findAll(root, (node) => node.dataset?.changesList === 'git')[0];
  const nextRecordedList = findAll(root, (node) => node.dataset?.changesList === 'recorded')[0];
  assert.equal(nextGitList.scrollTop, 240);
  assert.equal(nextRecordedList.scrollTop, 72);
  assert.equal(globalThis.document.activeElement.dataset.changesFocus, 'git-row:src/b.js');
  assert.equal(globalThis.document.activeElement.attributes['aria-current'], 'true');

  const recordedRow = byLabel(root, 'View NNA-recorded diff for notes.md');
  recordedRow.focus();
  state.right.diff = { path: 'notes.md', loading: true, diff: '', source: 'recorded' };
  renderRightPanel(root, app);
  assert.equal(globalThis.document.activeElement.dataset.changesFocus, 'recorded-row:notes.md');
  assert.equal(globalThis.document.activeElement.attributes['aria-current'], 'true');

  const input = byLabel(root, 'Commit message');
  input.focus();
  input.selectionStart = 4;
  input.selectionEnd = 11;
  renderRightPanel(root, app);
  const nextInput = byLabel(root, 'Commit message');
  assert.equal(globalThis.document.activeElement, nextInput);
  assert.equal(nextInput.value, 'Initial message');
  assert.equal(nextInput.selectionStart, 4);
  assert.equal(nextInput.selectionEnd, 11);

  byLabel(root, 'Stage src/b.js').focus();
  state.right.changes.files[1] = {
    path: 'src/b.js', status: 'M', staged: true, unstaged: false, additions: 3, deletions: 1,
  };
  renderRightPanel(root, app);
  assert.equal(globalThis.document.activeElement.dataset.changesFocus, 'git-unstage:src/b.js');

  byLabel(root, 'Stage a.txt').focus();
  state.right.gitBusy = true;
  renderRightPanel(root, app);
  assert.equal(globalThis.document.activeElement.dataset.changesFocus, 'git-row:a.txt');
});

test('Changes re-render keeps turn review selection, hunk fallback, and scroll', (t) => {
  const previous = snapshotChangesState();
  const dom = createFakeDom();
  t.after(() => {
    dom.restore();
    restoreChangesState(previous);
  });
  setupChangesPanel();
  const files = [
    { path: 'src/a.js', additions: 2, deletions: 1, operations: ['fs_edit_text'] },
    { path: 'src/b.js', additions: 1, deletions: 1, operations: ['fs_write_text'] },
  ];
  state.right.changes = { repository: true, branch: 'main', files: [], recorded: [] };
  state.right.turnReview = {
    sessionId: 'ses_changes', turnId: 'turn_1', files,
    activePath: 'src/a.js', hunkIndex: 0, reviewed: new Set(),
  };
  state.right.diff = {
    path: 'src/a.js', loading: false, source: 'git', repository: true, untracked: false,
    diff: '@@ -1 +1 @@\n-a\n+b\n@@ -4 +4 @@\n-c\n+d',
  };
  const { root, app } = renderApp(dom);
  renderRightPanel(root, app);
  const fileList = findAll(root, (node) => node.dataset?.changesList === 'turn-review-files')[0];
  const diffBody = findAll(root, (node) => node.dataset?.changesList === 'turn-review-diff')[0];
  assert.ok(fileList);
  assert.ok(diffBody);
  fileList.scrollTop = 48;
  diffBody.scrollTop = 90;

  byLabel(root, 'Review src/b.js').focus();
  state.right.turnReview.activePath = 'src/b.js';
  state.right.diff = {
    path: 'src/b.js', loading: false, source: 'git', repository: true, untracked: false,
    diff: '@@ -1 +1 @@\n-a\n+b\n@@ -4 +4 @@\n-c\n+d',
  };
  renderRightPanel(root, app);
  assert.equal(globalThis.document.activeElement.dataset.changesFocus, 'turn-review-file:src/b.js');
  assert.equal(globalThis.document.activeElement.attributes['aria-current'], 'true');
  assert.equal(findAll(root, (node) => node.dataset?.changesList === 'turn-review-files')[0].scrollTop, 48);
  assert.equal(findAll(root, (node) => node.dataset?.changesList === 'turn-review-diff')[0].scrollTop, 90);

  byLabel(root, 'Next hunk').focus();
  state.right.turnReview.hunkIndex = 1;
  renderRightPanel(root, app);
  assert.equal(globalThis.document.activeElement.dataset.changesFocus, 'turn-review-hunk-prev:src/b.js');
  assert.equal(byLabel(root, 'Next hunk').disabled, true);
  assert.equal(byLabel(root, 'Previous hunk').disabled, false);
});

test('Changes full-diff expansion keeps focus on the rendered diff', (t) => {
  const previous = snapshotChangesState();
  const dom = createFakeDom();
  t.after(() => {
    dom.restore();
    restoreChangesState(previous);
  });
  setupChangesPanel();
  state.right.changes = { repository: true, branch: 'main', files: [], recorded: [] };
  const lines = ['@@ -1 +1 @@', '-old'];
  for (let index = 0; index < 900; index += 1) lines.push(`+line ${index}`);
  state.expandedDiffs = new Set();
  state.right.diff = {
    path: 'big.txt', loading: false, source: 'git', repository: true, untracked: false,
    diff: lines.join('\n'),
  };
  const { root, app } = renderApp(dom);
  renderRightPanel(root, app);
  const expand = byLabel(root, 'Render full diff for big.txt');
  assert.ok(expand);
  assert.equal(expand.dataset.changesFocus, 'diff-expand');
  expand.focus();
  state.expandedDiffs.add('panel:ses_changes:git:big.txt');
  renderRightPanel(root, app);
  assert.equal(globalThis.document.activeElement.dataset.changesFocus, 'diff-pre');
  assert.equal(globalThis.document.activeElement.attributes['aria-label'], 'Diff for big.txt');
});
