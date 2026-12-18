// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WAITING_NOTE, activeWaitingRequest, orderedWaiting, renderWaitingDock,
  waitingProgressText, waitingQuestionTextId, waitingRequestLabel,
} from '../src/desktop/client/js/waiting.js';
import { installWaitingActions } from '../src/desktop/client/js/actions-session.js';
import { state } from '../src/desktop/client/js/state.js';

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function hasClass(node, name) {
  return String(node?.className ?? '').split(/\s+/u).includes(name);
}

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function findOne(node, predicate) {
  return findAll(node, predicate)[0] ?? null;
}

function attr(node, name) {
  if (!node) return undefined;
  return node.attributes?.[name] ?? node[name];
}

function keyEvent(key, options = {}) {
  return {
    key,
    isComposing: false,
    keyCode: 0,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...options,
  };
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
      this.innerHTML = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.selectionStart = null;
      this.selectionEnd = null;
      this.style = {
        setProperty(name, value) {
          this[name] = value;
        },
      };
      this.classList = {
        add: (name) => {
          if (!hasClass(this, name)) this.className = `${this.className} ${name}`.trim();
        },
        remove: (name) => {
          this.className = this.className.split(/\s+/u).filter((item) => item && item !== name).join(' ');
        },
        contains: (name) => hasClass(this, name),
      };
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

    contains(target) {
      if (target === this) return true;
      return this.children.some((child) => child === target || child.contains?.(target) === true);
    }

    querySelectorAll(selector) {
      if (selector !== '[data-waiting-focus]') return [];
      return findAll(this, (node) => typeof node.dataset?.waitingFocus === 'string');
    }

    focus() {
      globalThis.document.activeElement = this;
    }

    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    container() {
      return new FakeElement('div');
    },
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function permission(id, tool) {
  return {
    kind: 'permission',
    id,
    tool,
    toolRequestId: `req_${id}`,
    action: 'run tool',
    scope: 'workspace',
    choices: ['allow_once', 'deny'],
    guidance: `Approve ${tool}.`,
    arguments: { path: '.' },
  };
}

function question(id, questions, narrative = null) {
  return { kind: 'question', id, questions, narrative };
}

function patchState(overrides) {
  const prior = {};
  for (const key of Object.keys(overrides)) prior[key] = state[key];
  Object.assign(state, overrides);
  return () => {
    for (const key of Object.keys(prior)) state[key] = prior[key];
  };
}

test('waiting request helpers order permissions first and keep progress labels stable', () => {
  const ask = question('q1', [{ question: 'Pick one?', options: [] }]);
  const first = permission('p1', 'fs_write');
  const second = permission('p2', 'fs_delete_file');
  const other = { kind: 'notice', id: 'n1' };
  assert.deepEqual(orderedWaiting([ask, first, second, other]), [first, second, ask, other]);
  assert.deepEqual(orderedWaiting(null), []);
  assert.deepEqual(activeWaitingRequest([ask, first, second], null), { items: [first, second, ask], index: 0, item: first });
  assert.deepEqual(activeWaitingRequest([ask, first, second], 'q1'), { items: [first, second, ask], index: 2, item: ask });
  assert.deepEqual(activeWaitingRequest([ask, first], 'missing'), { items: [first, ask], index: 0, item: first });
  assert.equal(activeWaitingRequest([], null).item, null);
  assert.equal(waitingProgressText({ index: 1, items: [1, 2, 3] }), '2 of 3 waiting');
  assert.equal(waitingRequestLabel(first), 'Approval needed: fs_write');
  assert.equal(waitingRequestLabel(ask), 'Question for you');
  assert.equal(waitingRequestLabel(question('q2', [{}, {}])), 'Questions for you');
  assert.equal(waitingQuestionTextId({ id: 'a/b c' }, 1), 'waiting-question-a_b_c-1');
  assert.match(WAITING_NOTE, /No timeout/u);
  assert.match(WAITING_NOTE, /respond/u);
});

test('waiting dock shows one prioritized request and switches through queued requests', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const ask = question('q1', [{ question: 'Which branch?', options: [{ label: 'main' }] }]);
  const first = permission('p1', 'fs_write');
  const second = permission('p2', 'fs_delete_file');
  const restore = patchState({
    selectedId: 'ses_dock',
    sessionData: new Map([['ses_dock', { waiting: [ask, first, second] }]]),
    composer: { attachmentNotice: null, drafts: new Map(), attachments: new Map() },
    waitingDock: { selectedId: null, busyId: null, busyAction: null },
  });
  t.after(restore);
  const decisions = [];
  const container = dom.container();
  const app = {
    state,
    actions: {
      toast() {},
      dismissAttachmentNotice() {},
      decidePermission(...args) {
        decisions.push(args);
        return Promise.resolve();
      },
      answerQuestion() {
        return Promise.resolve();
      },
      declineQuestion() {
        return Promise.resolve();
      },
    },
  };
  app.renderWaitingDock = () => renderWaitingDock(container, app);
  renderWaitingDock(container, app);
  assert.equal(container.classList.contains('empty'), false);
  const card = findOne(container, (node) => hasClass(node, 'waiting-card'));
  assert.equal(hasClass(card, 'permission'), true);
  assert.equal(attr(card, 'role'), 'group');
  assert.equal(attr(card, 'aria-label'), 'Approval needed');
  const text = textOf(card);
  assert.match(text, /Approval needed/u);
  assert.match(text, /fs_write/u);
  assert.match(text, /1 of 3 waiting/u);
  assert.ok(text.includes(WAITING_NOTE));
  const argsPane = findOne(card, (node) => node.tagName === 'pre');
  assert.equal(attr(argsPane, 'tabindex'), '0');
  assert.equal(attr(argsPane, 'aria-label'), 'Request arguments');
  const tabs = findAll(container, (node) => attr(node, 'role') === 'tab');
  assert.equal(tabs.length, 3);
  assert.equal(attr(tabs[0], 'aria-selected'), 'true');
  assert.equal(attr(tabs[1], 'aria-selected'), 'false');
  assert.match(attr(tabs[0], 'aria-label'), /Request 1 of 3: Approval needed: fs_write/u);
  assert.match(attr(tabs[2], 'aria-label'), /Request 3 of 3: Question for you/u);
  const allow = findOne(card, (node) => node.tagName === 'button' && textOf(node) === 'Allow once');
  allow.listeners.get('click')();
  assert.deepEqual(decisions[0], ['p1', 'allow_once', 'req_p1']);
  tabs[1].listeners.get('click')();
  const secondCard = findOne(container, (node) => hasClass(node, 'waiting-card'));
  assert.equal(hasClass(secondCard, 'permission'), true);
  assert.match(textOf(secondCard), /fs_delete_file/u);
  assert.match(textOf(secondCard), /2 of 3 waiting/u);
  const secondTabs = findAll(container, (node) => attr(node, 'role') === 'tab');
  assert.equal(attr(secondTabs[1], 'aria-selected'), 'true');
  secondTabs[2].listeners.get('click')();
  const questionCard = findOne(container, (node) => hasClass(node, 'waiting-card'));
  assert.equal(hasClass(questionCard, 'question'), true);
  assert.match(textOf(questionCard), /3 of 3 waiting/u);
  assert.match(textOf(questionCard), /Question for you/u);
  state.sessionData.get('ses_dock').waiting = [second];
  app.renderWaitingDock();
  const fallbackCard = findOne(container, (node) => hasClass(node, 'waiting-card'));
  assert.match(textOf(fallbackCard), /fs_delete_file/u);
  assert.equal(state.waitingDock.selectedId, null);
  assert.equal(findAll(container, (node) => attr(node, 'role') === 'tab').length, 0);
});

test('waiting dock collapses, restores focus, and preserves question drafts across rerenders', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const ask = question('q_single', [{
    header: 'Choice',
    question: 'Which target?',
    multiple: false,
    custom: true,
    options: [{ label: 'Stable', description: 'Use stable' }],
  }]);
  const first = permission('p1', 'fs_write');
  const second = permission('p2', 'fs_delete_file');
  const restore = patchState({
    selectedId: 'ses_dock',
    sessionData: new Map([['ses_dock', { waiting: [ask, first, second] }]]),
    composer: { attachmentNotice: null, drafts: new Map(), attachments: new Map() },
    waitingDock: { selectedId: null, busyId: null, busyAction: null },
  });
  t.after(restore);
  const answers = [];
  const container = dom.container();
  const app = {
    state,
    actions: {
      toast() {},
      decidePermission() {
        return Promise.resolve();
      },
      answerQuestion(...args) {
        answers.push(args);
        return Promise.resolve();
      },
      declineQuestion() {
        return Promise.resolve();
      },
    },
  };
  app.renderWaitingDock = () => renderWaitingDock(container, app);
  renderWaitingDock(container, app);
  let toggle = findOne(container, (node) => hasClass(node, 'waiting-head-toggle'));
  assert.equal(attr(toggle, 'aria-expanded'), 'true');
  assert.equal(attr(toggle, 'aria-label'), 'Collapse waiting request');
  assert.ok(findOne(container, (node) => node.tagName === 'pre'));
  assert.equal(findAll(container, (node) => attr(node, 'role') === 'tab').length, 3);
  toggle.focus();
  toggle.listeners.get('click')();
  toggle = findOne(container, (node) => hasClass(node, 'waiting-head-toggle'));
  assert.equal(attr(toggle, 'aria-expanded'), 'false');
  assert.equal(attr(toggle, 'aria-label'), 'Expand waiting request');
  assert.equal(globalThis.document.activeElement, toggle);
  const collapsedCard = findOne(container, (node) => hasClass(node, 'waiting-card'));
  assert.equal(hasClass(collapsedCard, 'collapsed'), true);
  assert.match(textOf(collapsedCard), /fs_write/u);
  assert.match(textOf(collapsedCard), /1 of 3 waiting/u);
  assert.equal(findOne(container, (node) => node.tagName === 'pre'), null);
  assert.equal(findAll(container, (node) => attr(node, 'role') === 'tab').length, 0);
  assert.equal(findOne(container, (node) => node.tagName === 'button' && textOf(node) === 'Allow once'), null);
  toggle.focus();
  toggle.listeners.get('click')();
  toggle = findOne(container, (node) => hasClass(node, 'waiting-head-toggle'));
  assert.equal(attr(toggle, 'aria-expanded'), 'true');
  assert.equal(globalThis.document.activeElement, toggle);
  assert.ok(findOne(container, (node) => node.tagName === 'pre'));

  const tabs = findAll(container, (node) => attr(node, 'role') === 'tab');
  tabs[2].listeners.get('click')();
  assert.equal(hasClass(findOne(container, (node) => hasClass(node, 'waiting-card')), 'question'), true);
  let radio = findOne(container, (node) => attr(node, 'type') === 'radio');
  let custom = findOne(container, (node) => hasClass(node, 'question-custom'));
  radio.listeners.get('change')({ target: { checked: true } });
  custom.listeners.get('input')({ target: { value: '  and a note  ' } });
  custom.focus();
  custom.selectionStart = 4;
  custom.selectionEnd = 8;
  app.renderWaitingDock();
  radio = findOne(container, (node) => attr(node, 'type') === 'radio');
  custom = findOne(container, (node) => hasClass(node, 'question-custom'));
  assert.equal(radio.checked, true);
  assert.equal(custom.value, '  and a note  ');
  assert.equal(globalThis.document.activeElement, custom);
  assert.equal(custom.selectionStart, 4);
  assert.equal(custom.selectionEnd, 8);
  const enter = keyEvent('Enter');
  custom.listeners.get('keydown')(enter);
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(answers[0], ['q_single', [['Stable', 'and a note']]]);

  state.waitingDock.collapsed = true;
  app.renderWaitingDock();
  assert.equal(hasClass(findOne(container, (node) => hasClass(node, 'waiting-card')), 'collapsed'), true);
  state.sessionData.get('ses_dock').waiting = [];
  app.renderWaitingDock();
  assert.equal(container.classList.contains('empty'), true);
  assert.equal(state.waitingDock.collapsed, false);
  state.sessionData.get('ses_dock').waiting = [first];
  app.renderWaitingDock();
  const reopened = findOne(container, (node) => hasClass(node, 'waiting-head-toggle'));
  assert.equal(attr(reopened, 'aria-expanded'), 'true');
  assert.ok(findOne(container, (node) => node.tagName === 'pre'));
  assert.equal(state.waitingDock.questionDrafts.has('q_single'), false);
});

test('waiting dock supports keyboard question answers, validation, and busy guards', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const single = question('q_single', [{
    header: 'Choice',
    question: 'Which target?',
    multiple: false,
    custom: true,
    options: [{ label: 'Stable', description: 'Use stable' }],
  }]);
  const multi = question('q_multi', [
    { header: 'First', question: 'Pick first?', multiple: false, custom: true, options: [{ label: 'One' }] },
    { header: 'Second', question: 'Pick second?', multiple: false, custom: false, options: [{ label: 'Two' }] },
  ], 'Both answers are required.');
  const restore = patchState({
    selectedId: 'ses_dock',
    sessionData: new Map([['ses_dock', { waiting: [single] }]]),
    composer: { attachmentNotice: null, drafts: new Map(), attachments: new Map() },
    waitingDock: { selectedId: null, busyId: null, busyAction: null },
  });
  t.after(restore);
  const answers = [];
  const declines = [];
  const toasts = [];
  const container = dom.container();
  const app = {
    state,
    actions: {
      toast(message, tone) {
        toasts.push({ message, tone });
      },
      decidePermission() {
        return Promise.resolve();
      },
      answerQuestion(...args) {
        answers.push(args);
        return Promise.resolve();
      },
      declineQuestion(...args) {
        declines.push(args);
        return Promise.resolve();
      },
    },
  };
  app.renderWaitingDock = () => renderWaitingDock(container, app);
  renderWaitingDock(container, app);
  const singleCard = findOne(container, (node) => hasClass(node, 'waiting-card'));
  const questionText = findOne(singleCard, (node) => hasClass(node, 'question-text'));
  const block = findOne(singleCard, (node) => hasClass(node, 'question-block'));
  const textId = waitingQuestionTextId(single, 0);
  assert.equal(attr(questionText, 'id'), textId);
  assert.equal(attr(block, 'role'), 'group');
  assert.equal(attr(block, 'aria-labelledby'), textId);
  const customInput = findOne(singleCard, (node) => hasClass(node, 'question-custom'));
  assert.equal(attr(customInput, 'aria-label'), 'Custom answer for Choice');
  const radio = findOne(singleCard, (node) => attr(node, 'type') === 'radio');
  radio.listeners.get('change')({ target: { checked: true } });
  customInput.listeners.get('input')({ target: { value: '  and a note  ' } });
  const enter = keyEvent('Enter');
  customInput.listeners.get('keydown')(enter);
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(answers[0], ['q_single', [['Stable', 'and a note']]]);
  const ime = keyEvent('Enter', { isComposing: true });
  customInput.listeners.get('keydown')(ime);
  assert.equal(answers.length, 1);
  state.sessionData.get('ses_dock').waiting = [multi];
  app.renderWaitingDock();
  const multiCard = findOne(container, (node) => hasClass(node, 'waiting-card'));
  assert.equal(attr(multiCard, 'aria-label'), 'Questions for you');
  assert.match(textOf(multiCard), /Both answers are required\./u);
  const send = findOne(multiCard, (node) => node.tagName === 'button' && textOf(node) === 'Send answer');
  send.listeners.get('click')();
  assert.deepEqual(toasts.at(-1), { message: 'Answer each question before sending.', tone: 'error' });
  assert.equal(answers.length, 1);
  const radios = findAll(multiCard, (node) => attr(node, 'type') === 'radio');
  assert.equal(radios.length, 2);
  radios[0].listeners.get('change')({ target: { checked: true } });
  radios[1].listeners.get('change')({ target: { checked: true } });
  const submitKey = keyEvent('Enter', { ctrlKey: true });
  multiCard.listeners.get('keydown')(submitKey);
  assert.equal(submitKey.defaultPrevented, true);
  assert.deepEqual(answers.at(-1), ['q_multi', [['One'], ['Two']]]);
  const beforeIme = answers.length;
  multiCard.listeners.get('keydown')(keyEvent('Enter', { ctrlKey: true, keyCode: 229 }));
  assert.equal(answers.length, beforeIme);
  state.waitingDock.busyId = 'q_multi';
  app.renderWaitingDock();
  const busyCard = findOne(container, (node) => hasClass(node, 'waiting-card'));
  assert.equal(attr(busyCard, 'aria-busy'), 'true');
  const busySend = findOne(busyCard, (node) => node.tagName === 'button' && textOf(node) === 'Sending…');
  assert.equal(busySend.disabled, true);
  const decline = findOne(busyCard, (node) => node.tagName === 'button' && textOf(node) === 'Decline');
  assert.equal(decline.disabled, true);
  for (const input of findAll(busyCard, (node) => node.tagName === 'input')) assert.equal(input.disabled, true);
  const toastsBefore = toasts.length;
  busyCard.listeners.get('keydown')(keyEvent('Enter', { ctrlKey: true }));
  busySend.listeners.get('click')();
  assert.equal(answers.length, beforeIme);
  assert.equal(toasts.length, toastsBefore);
  state.waitingDock.busyId = null;
  app.renderWaitingDock();
  const readyCard = findOne(container, (node) => hasClass(node, 'waiting-card'));
  const readyDecline = findOne(readyCard, (node) => node.tagName === 'button' && textOf(node) === 'Decline');
  readyDecline.listeners.get('click')();
  assert.deepEqual(declines[0], ['q_multi']);
});

test('waiting actions guard duplicates, clear busy on failure, and keep endpoint bodies', async () => {
  const restore = patchState({
    selectedId: 'ses_1',
    waitingDock: { selectedId: null, busyId: null, busyAction: null },
  });
  try {
    const posts = [];
    const toasts = [];
    let renders = 0;
    let rejectNext = false;
    let resolvePending = null;
    const app = {
      state,
      api: {
        post(path, body) {
          posts.push({ path, body });
          if (rejectNext) {
            rejectNext = false;
            return Promise.reject(new Error('offline'));
          }
          if (path.endsWith('/decision')) {
            return new Promise((resolve) => {
              resolvePending = resolve;
            });
          }
          return Promise.resolve({});
        },
      },
      renderWaitingDock() {
        renders += 1;
      },
    };
    app.actions = {
      toast(message, tone = 'neutral') {
        toasts.push({ message, tone });
      },
    };
    installWaitingActions(app, app.actions);
    const first = app.actions.decidePermission('w1', 'allow_once', 'req1');
    assert.equal(state.waitingDock.busyId, 'w1');
    assert.equal(state.waitingDock.busyAction, 'decision');
    assert.equal(renders, 1);
    await app.actions.decidePermission('w1', 'allow_once', 'req1');
    assert.equal(posts.length, 1);
    resolvePending({});
    await first;
    assert.equal(state.waitingDock.busyId, null);
    assert.equal(state.waitingDock.busyAction, null);
    assert.equal(renders, 2);
    assert.equal(posts[0].path, '/api/sessions/ses_1/waiting/w1/decision');
    assert.deepEqual(posts[0].body, { choice: 'allow_once', tool_request_id: 'req1' });
    rejectNext = true;
    await app.actions.answerQuestion('w2', [['Yes']]);
    assert.equal(toasts.at(-1).message, 'offline');
    assert.equal(toasts.at(-1).tone, 'error');
    assert.equal(state.waitingDock.busyId, null);
    assert.equal(posts.at(-1).path, '/api/sessions/ses_1/waiting/w2/question');
    assert.deepEqual(posts.at(-1).body, { answers: [['Yes']] });
    await app.actions.declineQuestion('w3');
    assert.equal(posts.at(-1).path, '/api/sessions/ses_1/waiting/w3/decline');
    assert.deepEqual(posts.at(-1).body, { reason: 'dismissed' });
    state.selectedId = null;
    await app.actions.decidePermission('w4', 'deny', 'req4');
    assert.equal(posts.length, 3);
  } finally {
    restore();
  }
});
