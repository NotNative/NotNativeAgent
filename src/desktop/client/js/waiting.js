// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, prettyJson } from './dom.js';
import { isComposingKeyEvent } from './shortcuts.js';

const CHOICE_LABELS = new Map([
  ['allow_once', 'Allow once'],
  ['allow_session', 'Allow for session'],
  ['allow_workspace', 'Allow for workspace'],
  ['deny', 'Deny'],
  ['cancel', 'Cancel turn'],
]);

const WAITING_PRIORITY = new Map([
  ['permission', 0],
  ['question', 1],
]);

export const WAITING_NOTE = 'No timeout — waits until you respond';

export function orderedWaiting(waiting) {
  if (!Array.isArray(waiting)) return [];
  return waiting
    .map((item, index) => ({ item, index, priority: WAITING_PRIORITY.get(item?.kind) ?? 2 }))
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
    .map((entry) => entry.item);
}

export function activeWaitingRequest(waiting, selectedId) {
  const items = orderedWaiting(waiting);
  const matched = items.findIndex((item) => item?.id === selectedId);
  const index = matched >= 0 ? matched : 0;
  return { items, index, item: items[index] ?? null };
}

export function waitingProgressText(queue) {
  return `${queue.index + 1} of ${queue.items.length} waiting`;
}

export function waitingRequestLabel(item) {
  if (item?.kind === 'permission') return `Approval needed: ${item.tool ?? 'tool'}`;
  const questions = Array.isArray(item?.questions) ? item.questions : [];
  return questions.length > 1 ? 'Questions for you' : 'Question for you';
}

export function waitingQueueLabel(item) {
  if (item?.kind === 'permission') return `Approval · ${item.tool ?? 'tool'}`;
  return 'Question';
}

export function waitingQuestionTextId(item, questionIndex) {
  const safeId = String(item?.id ?? 'request').replace(/[^A-Za-z0-9_-]/gu, '_');
  return `waiting-question-${safeId}-${questionIndex}`;
}

function customAnswerLabel(question, questionIndex) {
  if (question?.header) return `Custom answer for ${question.header}`;
  return `Custom answer for question ${questionIndex + 1}`;
}

function waitingDockState(app) {
  if (!app.state.waitingDock) {
    app.state.waitingDock = { selectedId: null, busyId: null, busyAction: null };
  }
  const dock = app.state.waitingDock;
  if (typeof dock.collapsed !== 'boolean') dock.collapsed = false;
  if (!(dock.questionDrafts instanceof Map)) dock.questionDrafts = new Map();
  return dock;
}

function captureWaitingFocus(container) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (!active || !container) return null;
  if (typeof container.contains === 'function' && !container.contains(active)) return null;
  const key = active.dataset?.waitingFocus;
  if (typeof key !== 'string' || key.length === 0) return null;
  const focus = { key };
  if (typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
    focus.selectionStart = active.selectionStart;
    focus.selectionEnd = active.selectionEnd;
  }
  return focus;
}

export function restoreWaitingFocus(container, focus) {
  if (!container || typeof focus?.key !== 'string' || focus.key.length === 0) return null;
  const nodes = container.querySelectorAll?.('[data-waiting-focus]') ?? [];
  for (const node of nodes) {
    if (node?.dataset?.waitingFocus !== focus.key) continue;
    if (typeof node.focus === 'function') node.focus();
    if (typeof focus.selectionStart === 'number' && typeof focus.selectionEnd === 'number'
      && typeof node.setSelectionRange === 'function') {
      try {
        node.setSelectionRange(focus.selectionStart, focus.selectionEnd);
      } catch {
        // Non-text inputs reject selection restoration; focus is enough.
      }
    }
    return node;
  }
  return null;
}

const MAX_QUESTION_DRAFTS = 20;

function pruneQuestionDrafts(state, dock) {
  const activeIds = new Set();
  const sessionData = state.sessionData;
  if (sessionData && typeof sessionData.values === 'function') {
    for (const data of sessionData.values()) {
      for (const item of Array.isArray(data?.waiting) ? data.waiting : []) {
        if (item?.kind === 'question' && item.id) activeIds.add(item.id);
      }
    }
  }
  for (const key of dock.questionDrafts.keys()) {
    if (!activeIds.has(key)) dock.questionDrafts.delete(key);
  }
  while (dock.questionDrafts.size > MAX_QUESTION_DRAFTS) {
    dock.questionDrafts.delete(dock.questionDrafts.keys().next().value);
  }
}

function questionDraft(dock, item, questions) {
  const key = String(item?.id ?? 'request');
  let draft = dock.questionDrafts.get(key);
  const valid = draft
    && Array.isArray(draft.selected)
    && Array.isArray(draft.custom)
    && draft.selected.length === questions.length
    && draft.custom.length === questions.length
    && draft.selected.every((entry) => entry instanceof Set);
  if (!valid) {
    draft = {
      selected: questions.map(() => new Set()),
      custom: questions.map(() => ''),
    };
    dock.questionDrafts.set(key, draft);
  }
  return draft;
}

export function renderWaitingDock(container, app) {
  const data = app.state.selectedId ? app.state.sessionData.get(app.state.selectedId) : null;
  const waiting = data?.waiting ?? [];
  const notice = app.state.composer.attachmentNotice;
  const dock = waitingDockState(app);
  const queue = activeWaitingRequest(waiting, dock.selectedId);
  if (dock.selectedId && !queue.items.some((item) => item?.id === dock.selectedId)) {
    dock.selectedId = null;
  }
  if (!queue.item) dock.collapsed = false;
  pruneQuestionDrafts(app.state, dock);
  if (queue.items.length === 0 && !notice) {
    mount(container);
    container.classList.add('empty');
    return;
  }
  container.classList.remove('empty');
  const nodes = [];
  if (queue.item) {
    nodes.push(queue.item.kind === 'permission'
      ? renderPermission(queue.item, app, queue, dock)
      : renderQuestion(queue.item, app, queue, dock));
  } else if (notice) {
    nodes.push(h('div', { class: 'waiting-card notice' },
      icon('paperclip', 16),
      h('div', { class: 'waiting-main' }, h('div', { class: 'waiting-title' }, notice)),
      h('button', { class: 'icon-button', type: 'button', attrs: { 'aria-label': 'Dismiss attachment notice' },
        on: { click: () => app.actions.dismissAttachmentNotice() } }, icon('x', 15))));
  }
  const focus = captureWaitingFocus(container);
  mount(container, nodes);
  if (focus) restoreWaitingFocus(container, focus);
}

function renderWaitingQueue(queue, app, dock) {
  if (queue.items.length <= 1) return null;
  return h('div', { class: 'waiting-queue', attrs: { role: 'tablist', 'aria-label': 'Waiting requests' } },
    queue.items.map((entry, index) => h('button', {
      class: `waiting-queue-item${index === queue.index ? ' active' : ''}`,
      type: 'button',
      attrs: {
        role: 'tab',
        'aria-selected': index === queue.index ? 'true' : 'false',
        'aria-label': `Request ${index + 1} of ${queue.items.length}: ${waitingRequestLabel(entry)}`,
        title: waitingRequestLabel(entry),
      },
      on: {
        click: () => {
          dock.selectedId = entry.id;
          app.renderWaitingDock();
        },
      },
    }, h('span', { class: 'waiting-queue-index' }, String(index + 1)),
    h('span', { class: 'waiting-queue-label' }, waitingQueueLabel(entry)))));
}

function renderWaitingHead(item, iconName, title, queue, app, dock) {
  const collapsed = dock.collapsed === true;
  const toggleLabel = collapsed ? 'Expand waiting request' : 'Collapse waiting request';
  return h('div', { class: 'waiting-head' },
    h('button', {
      class: 'waiting-head-toggle',
      type: 'button',
      dataset: { waitingFocus: 'toggle' },
      attrs: { 'aria-expanded': collapsed ? 'false' : 'true', 'aria-label': toggleLabel, title: toggleLabel },
      on: {
        click: () => {
          dock.collapsed = !collapsed;
          app.renderWaitingDock();
        },
      },
    }, icon(collapsed ? 'chevronUp' : 'chevronDown', 14), icon(iconName, 16),
    h('strong', null, title),
    item.kind === 'permission' ? h('span', { class: 'badge' }, item.tool) : null,
    queue.items.length > 1 ? h('span', { class: 'badge subtle' }, waitingProgressText(queue)) : null),
    h('span', { class: 'waiting-note' }, WAITING_NOTE));
}

function renderPermission(item, app, queue, dock) {
  const argumentsText = prettyJson(item.arguments);
  const choices = Array.isArray(item.choices) && item.choices.length > 0 ? item.choices : ['allow_once', 'deny'];
  const busy = dock.busyId === item.id;
  const collapsed = dock.collapsed === true;
  const body = collapsed ? [] : [
    renderWaitingQueue(queue, app, dock),
    h('div', { class: 'waiting-meta' },
      item.action ? h('span', null, item.action) : null,
      item.scope ? h('span', { class: 'badge subtle' }, item.scope) : null,
      item.effect ? h('span', { class: 'badge subtle' }, String(item.effect).replaceAll('_', ' ')) : null,
      item.reasonCode ? h('span', { class: 'badge subtle' }, item.reasonCode) : null),
    item.guidance ? h('p', { class: 'waiting-guidance' }, item.guidance) : null,
    h('pre', { class: 'waiting-args', attrs: { tabindex: '0', 'aria-label': 'Request arguments' } },
      argumentsText.length > 1600 ? `${argumentsText.slice(0, 1600)}…` : argumentsText),
    h('div', { class: 'waiting-actions' },
      busy ? h('span', { class: 'waiting-sending' }, 'Sending…') : null,
      choices.map((choice) => h('button', {
        class: `button ${choice === 'allow_once' ? 'primary' : choice === 'deny' || choice === 'cancel' ? 'ghost' : 'secondary'}`,
        type: 'button',
        disabled: busy,
        on: {
          click: () => {
            if (!busy) void app.actions.decidePermission(item.id, choice, item.toolRequestId);
          },
        },
      }, CHOICE_LABELS.get(choice) ?? choice))),
  ];
  return h('div', { class: `waiting-card permission${collapsed ? ' collapsed' : ''}`, attrs: {
    role: 'group',
    'aria-label': 'Approval needed',
    'aria-busy': busy ? 'true' : null,
  } },
  renderWaitingHead(item, 'shield', 'Approval needed', queue, app, dock),
  ...body);
}

function renderQuestionRow(item, question, questionIndex, draft, busy, submit, singleQuestion) {
  const options = Array.isArray(question?.options) ? question.options : [];
  const selected = draft.selected[questionIndex];
  const textId = waitingQuestionTextId(item, questionIndex);
  const optionNodes = options.map((option, optionIndex) => h('label', { class: 'question-option' },
    h('input', {
      type: question.multiple ? 'checkbox' : 'radio',
      name: `question-${item.id}-${questionIndex}`,
      checked: selected.has(option.label),
      disabled: busy,
      dataset: { waitingFocus: `option:${item.id}:${questionIndex}:${optionIndex}` },
      on: {
        change: (event) => {
          if (question.multiple) {
            if (event.target.checked) selected.add(option.label);
            else selected.delete(option.label);
          } else {
            selected.clear();
            selected.add(option.label);
          }
        },
      },
    }),
    h('span', { class: 'question-option-body' },
      h('span', { class: 'question-option-label' }, option.label),
      option.description ? h('span', { class: 'question-option-desc' }, option.description) : null)));
  const customInput = question?.custom ? h('input', {
    class: 'input question-custom',
    type: 'text',
    placeholder: 'Or type your own answer…',
    value: draft.custom[questionIndex] ?? '',
    disabled: busy,
    dataset: { waitingFocus: `custom:${item.id}:${questionIndex}` },
    attrs: { 'aria-label': customAnswerLabel(question, questionIndex) },
    on: {
      input: (event) => {
        draft.custom[questionIndex] = event.target.value;
      },
      keydown: (event) => {
        if (!singleQuestion || busy || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
        if (isComposingKeyEvent(event) || event.key !== 'Enter') return;
        event.preventDefault?.();
        submit();
      },
    },
  }) : null;
  return h('div', { class: 'question-block', attrs: { role: 'group', 'aria-labelledby': textId } },
    options.length > 0 ? h('div', { class: 'question-header' }, question.header || 'Question') : null,
    h('div', { class: 'question-text', attrs: { id: textId } }, question.question),
    question.multiple ? h('div', { class: 'question-hint' }, 'Select one or more') : null,
    h('div', { class: 'question-options' }, optionNodes),
    customInput);
}

function renderQuestion(item, app, queue, dock) {
  const questions = Array.isArray(item.questions) ? item.questions : [];
  const draft = questionDraft(dock, item, questions);
  const busy = dock.busyId === item.id;
  const collapsed = dock.collapsed === true;
  const submit = () => {
    if (busy) return;
    const answers = questions.map((_, index) => {
      const labels = [...draft.selected[index]];
      const customAnswer = String(draft.custom[index] ?? '').trim();
      if (customAnswer) labels.push(customAnswer);
      return labels;
    });
    if (answers.some((row) => row.length === 0)) {
      app.actions.toast('Answer each question before sending.', 'error');
      return;
    }
    void app.actions.answerQuestion(item.id, answers);
  };
  const singleQuestion = questions.length === 1;
  const rows = questions.map((question, questionIndex) => (
    renderQuestionRow(item, question, questionIndex, draft, busy, submit, singleQuestion)
  ));
  const handleKeydown = (event) => {
    if (isComposingKeyEvent(event)) return;
    if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return;
    event.preventDefault?.();
    submit();
  };
  const body = collapsed ? [] : [
    renderWaitingQueue(queue, app, dock),
    item.narrative && questions.length > 1 ? h('p', { class: 'waiting-guidance' }, item.narrative) : null,
    h('div', { class: 'question-list' }, rows),
    h('div', { class: 'waiting-actions' },
      h('button', { class: 'button primary', type: 'button', disabled: busy, on: { click: submit } },
        busy ? 'Sending…' : 'Send answer'),
      h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => {
        if (!busy) void app.actions.declineQuestion(item.id);
      } } }, 'Decline')),
  ];
  return h('div', { class: `waiting-card question${collapsed ? ' collapsed' : ''}`, attrs: {
    role: 'group',
    'aria-label': `Question${questions.length > 1 ? 's' : ''} for you`,
    'aria-busy': busy ? 'true' : null,
  }, on: { keydown: handleKeydown } },
  renderWaitingHead(item, 'chat', `Question${questions.length > 1 ? 's' : ''} for you`, queue, app, dock),
  ...body);
}
