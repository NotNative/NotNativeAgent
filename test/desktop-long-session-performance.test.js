// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  captureTranscriptAnchor, expandRenderedDiff, LARGE_DIFF_LINE_LIMIT, renderDiffLines,
  renderTranscript, restoreTranscriptAnchor,
} from '../src/desktop/client/js/transcript.js';
import { renderChanges } from '../src/desktop/client/js/panels.js';
import {
  clearMarkdownCache, MARKDOWN_CACHE_LIMIT, markdownCacheSize, renderMarkdown, saveCodeWrapState,
} from '../src/desktop/client/js/markdown.js';
import { newSessionData, state } from '../src/desktop/client/js/state.js';

const TURN_HEIGHT = 400;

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
      this.parent = null;
      this.clientHeight = 0;
      this.scrollTop = 0;
      this.style = { setProperty() {} };
      const self = this;
      this.classList = {
        contains(name) {
          return self.className.split(/\s+/u).filter(Boolean).includes(name);
        },
        add(name) {
          if (this.contains(name)) return;
          self.className = [...self.className.split(/\s+/u).filter(Boolean), name].join(' ');
        },
        remove(name) {
          self.className = self.className.split(/\s+/u).filter((item) => item && item !== name).join(' ');
        },
      };
    }

    get scrollHeight() {
      if (!this.classList.contains('transcript-view')) return 0;
      return findAll(this, (node) => node.classList?.contains?.('turn')).length * TURN_HEIGHT;
    }

    getBoundingClientRect() {
      if (this.classList.contains('transcript-view')) {
        return { top: 0, bottom: this.clientHeight, left: 0, right: 0, width: 0, height: this.clientHeight };
      }
      if (this.classList.contains('turn')) {
        const scroller = findAncestor(this, (node) => node.classList?.contains?.('transcript-view'));
        if (!scroller) return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
        const turns = (this.parent?.children ?? []).filter((node) => node.classList?.contains?.('turn'));
        const top = turns.indexOf(this) * TURN_HEIGHT - (Number(scroller.scrollTop) || 0);
        return { top, bottom: top + TURN_HEIGHT, left: 0, right: 0, width: 0, height: TURN_HEIGHT };
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    }

    querySelectorAll(selector) {
      if (selector === '.turn') return findAll(this, (node) => node.classList?.contains?.('turn'));
      return [];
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
  }
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousNode === undefined) delete globalThis.Node;
    else globalThis.Node = previousNode;
  });
  return { createElement: (tag) => new FakeElement(tag) };
}

function findAncestor(node, predicate) {
  let current = node?.parent ?? null;
  while (current) {
    if (predicate(current)) return current;
    current = current.parent;
  }
  return null;
}

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function hasClass(node, name) {
  return String(node?.className ?? '').split(/\s+/u).includes(name);
}

function makeTurn(id, prompt = `Prompt ${id}`) {
  return {
    id, index: 0, state: 'closed', outcome: null, changedFiles: [],
    prompt: { content: prompt, attachments: [], itemIndex: 0 },
    blocks: [],
    finalAnswer: { content: `Answer ${id}`, itemIndex: 1 },
  };
}

function snapshotState() {
  return {
    selectedId: state.selectedId, newSession: state.newSession, sessionData: state.sessionData,
    expandedTurns: state.expandedTurns, openGroups: state.openGroups,
    collapsedGroups: state.collapsedGroups, expandedCalls: state.expandedCalls,
    expandedDiffs: state.expandedDiffs, view: state.view,
  };
}

function restoreState(prior) {
  Object.assign(state, prior);
}

function diffLines(count) {
  return Array.from({ length: count }, (_, index) => (
    index === 0 ? '--- a/big.txt' : index === 1 ? '+++ b/big.txt' : `+line ${index}`
  )).join('\n');
}

function memoryStorage() {
  const values = new Map();
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

function withWindowStorage(t, storage) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: storage ? { localStorage: storage } : undefined,
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
    else delete globalThis.window;
  });
}

test('transcript anchors the visible turn while scrolled up and follows the bottom', (t) => {
  const dom = createFakeDom(t);
  const prior = snapshotState();
  try {
    const session = { id: 'ses_long', title: 'Long', status: 'idle' };
    const data = newSessionData(session);
    Object.assign(data, {
      loaded: true, loading: false, status: 'idle', live: null, optimisticPrompt: null,
      steeringEcho: [], context: { pins: [] },
      turns: [makeTurn('t1'), makeTurn('t2'), makeTurn('t3'), makeTurn('t4')],
    });
    state.selectedId = 'ses_long';
    state.newSession = null;
    state.sessionData = new Map([['ses_long', data]]);
    state.expandedTurns = new Set();
    state.openGroups = new Set();
    state.collapsedGroups = new Set();
    state.expandedCalls = new Set();
    state.expandedDiffs = new Set();
    state.view = 'chat';
    const app = { state, actions: {} };
    const container = dom.createElement('div');
    container.className = 'transcript-view';
    container.clientHeight = 500;

    renderTranscript(container, app);
    assert.equal(container.scrollTop, container.scrollHeight);

    container.scrollTop = 430;
    renderTranscript(container, app);
    assert.equal(container.scrollTop, 430);

    data.turns = [makeTurn('t0'), ...data.turns];
    renderTranscript(container, app);
    assert.equal(container.scrollTop, 830);

    container.scrollTop = container.scrollHeight - container.clientHeight;
    data.turns = [...data.turns, makeTurn('t5')];
    renderTranscript(container, app);
    assert.equal(container.scrollTop, container.scrollHeight);

    container.scrollTop = 0;
    data.scrollToBottom = true;
    data.turns = [...data.turns, makeTurn('t6')];
    renderTranscript(container, app);
    assert.equal(data.scrollToBottom, false);
    assert.equal(container.scrollTop, container.scrollHeight);

    const capture = captureTranscriptAnchor(container);
    assert.equal(Number.isFinite(capture.scrollTop), true);
    container.scrollTop = 120;
    assert.equal(restoreTranscriptAnchor(container, { turnId: 'missing', offsetTop: 0, scrollTop: 120 }), true);
    assert.equal(container.scrollTop, 120);
  } finally {
    restoreState(prior);
  }
});

test('markdown cache is bounded and keyed by code wrap state', (t) => {
  const storage = memoryStorage();
  withWindowStorage(t, storage);
  clearMarkdownCache();
  const first = renderMarkdown('**same** and *text*');
  assert.equal(renderMarkdown('**same** and *text*'), first);
  assert.equal(markdownCacheSize(), 1);

  const plain = renderMarkdown('```js\nconst long = 1;\n```');
  saveCodeWrapState(true, storage);
  const wrapped = renderMarkdown('```js\nconst long = 1;\n```');
  assert.notEqual(wrapped, plain);
  assert.match(wrapped, /md-code-block wrapped/u);

  clearMarkdownCache();
  for (let index = 0; index < MARKDOWN_CACHE_LIMIT + 25; index += 1) {
    renderMarkdown(`Unique **message** ${index}`);
  }
  assert.equal(markdownCacheSize(), MARKDOWN_CACHE_LIMIT);
  renderMarkdown('x'.repeat(64001));
  assert.equal(markdownCacheSize(), MARKDOWN_CACHE_LIMIT);
  clearMarkdownCache();
  assert.equal(markdownCacheSize(), 0);
});

test('large diffs render a bounded preview with an explicit full-diff control', (t) => {
  createFakeDom(t);
  const total = LARGE_DIFF_LINE_LIMIT + 24;
  const diff = diffLines(total);
  const calls = [];
  const preview = renderDiffLines(diff, {
    label: 'big.txt', expandLabel: 'Render full diff for big.txt', onExpand: () => calls.push('expand'),
  });
  assert.equal(findAll(preview, (node) => hasClass(node, 'diff-line')).length, LARGE_DIFF_LINE_LIMIT);
  assert.match(textOf(preview), new RegExp(`Large diff .* showing ${LARGE_DIFF_LINE_LIMIT} of ${total} lines`, 'u'));
  const button = findAll(preview, (node) => node.attributes['aria-label'] === 'Render full diff for big.txt')[0];
  assert.ok(button);
  button.listeners.get('click')();
  assert.deepEqual(calls, ['expand']);

  const expanded = renderDiffLines(diff, { label: 'big.txt', expanded: true });
  assert.equal(findAll(expanded, (node) => hasClass(node, 'diff-line')).length, total);
  assert.equal(findAll(expanded, (node) => hasClass(node, 'diff-large-note')).length, 0);

  const small = renderDiffLines('+one\n-two', { label: 'small.txt' });
  assert.equal(findAll(small, (node) => hasClass(node, 'diff-line')).length, 2);
  assert.equal(findAll(small, (node) => hasClass(node, 'diff-large-note')).length, 0);
});

test('Changes diff viewer expands a large diff through shared state and rerenders', (t) => {
  createFakeDom(t);
  const total = LARGE_DIFF_LINE_LIMIT + 12;
  const localState = {
    selectedId: 'ses_x',
    expandedDiffs: new Set(),
    right: {
      changes: {
        repository: true, branch: 'main', recorded: [],
        files: [{ path: 'big.txt', status: 'M', staged: false, unstaged: true, additions: total - 2, deletions: 0 }],
      },
      changesLoading: false, changesError: null,
      diff: { path: 'big.txt', loading: false, diff: diffLines(total), source: 'git' },
      turnReview: null, gitBusy: false, gitError: null, commitMessage: '',
      sourceControl: null, sourceControlLoading: false, sourceControlError: null,
    },
  };
  const app = {
    state: localState,
    renderRightPanelCalls: 0,
    renderRightPanel() {
      this.renderRightPanelCalls += 1;
    },
    actions: {
      refreshChanges() {}, openDiff() {}, openRecordedDiff() {}, closeDiff() {}, stageFile() {},
      unstageFile() {}, stageAll() {}, unstageAll() {}, commitChanges() {}, setCommitMessage() {},
      loadSourceControlStatus() {},
    },
  };
  const panel = renderChanges(app);
  assert.equal(findAll(panel, (node) => hasClass(node, 'diff-line')).length, LARGE_DIFF_LINE_LIMIT);
  const button = findAll(panel, (node) => node.attributes['aria-label'] === 'Render full diff for big.txt')[0];
  assert.ok(button);
  button.listeners.get('click')();
  assert.equal(localState.expandedDiffs.has('panel:ses_x:git:big.txt'), true);
  assert.equal(app.renderRightPanelCalls, 1);
  const rerendered = renderChanges(app);
  assert.equal(findAll(rerendered, (node) => hasClass(node, 'diff-line')).length, total);

  const bounded = { state: { expandedDiffs: new Set() }, calls: 0, renderTranscript() { this.calls += 1; } };
  for (let index = 0; index < 105; index += 1) expandRenderedDiff(bounded, `inline:${index}`, 'transcript');
  assert.equal(bounded.state.expandedDiffs.size, 100);
  assert.equal(bounded.state.expandedDiffs.has('inline:0'), false);
  assert.equal(bounded.calls, 105);
});
