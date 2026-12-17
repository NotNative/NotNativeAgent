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
  return app.state.waitingDock;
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
  mount(container, nodes);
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

function renderWaitingHead(item, iconName, title, queue) {
  return h('div', { class: 'waiting-head' },
    icon(iconName, 16),
    h('strong', null, title),
    item.kind === 'permission' ? h('span', { class: 'badge' }, item.tool) : null,
    queue.items.length > 1 ? h('span', { class: 'badge subtle' }, waitingProgressText(queue)) : null,
    h('span', { class: 'waiting-note' }, WAITING_NOTE));
}

function renderPermission(item, app, queue, dock) {
  const argumentsText = prettyJson(item.arguments);
  const choices = Array.isArray(item.choices) && item.choices.length > 0 ? item.choices : ['allow_once', 'deny'];
  const busy = dock.busyId === item.id;
  return h('div', { class: 'waiting-card permission', attrs: {
    role: 'group',
    'aria-label': 'Approval needed',
    'aria-busy': busy ? 'true' : null,
  } },
  renderWaitingHead(item, 'shield', 'Approval needed', queue),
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
    }, CHOICE_LABELS.get(choice) ?? choice))));
}

function renderQuestionRow(item, question, questionIndex, selected, custom, busy, submit, singleQuestion) {
  const options = Array.isArray(question?.options) ? question.options : [];
  const textId = waitingQuestionTextId(item, questionIndex);
  const optionNodes = options.map((option) => h('label', { class: 'question-option' },
    h('input', {
      type: question.multiple ? 'checkbox' : 'radio',
      name: `question-${item.id}-${questionIndex}`,
      disabled: busy,
      on: {
        change: (event) => {
          if (question.multiple) {
            if (event.target.checked) selected[questionIndex].add(option.label);
            else selected[questionIndex].delete(option.label);
          } else {
            selected[questionIndex].clear();
            selected[questionIndex].add(option.label);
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
    disabled: busy,
    attrs: { 'aria-label': customAnswerLabel(question, questionIndex) },
    on: {
      input: (event) => {
        custom[questionIndex] = event.target.value.trim();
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
  const selected = questions.map(() => new Set());
  const custom = questions.map(() => '');
  const busy = dock.busyId === item.id;
  const submit = () => {
    if (busy) return;
    const answers = questions.map((_, index) => {
      const labels = [...selected[index]];
      if (custom[index]) labels.push(custom[index]);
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
    renderQuestionRow(item, question, questionIndex, selected, custom, busy, submit, singleQuestion)
  ));
  const handleKeydown = (event) => {
    if (isComposingKeyEvent(event)) return;
    if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return;
    event.preventDefault?.();
    submit();
  };
  return h('div', { class: 'waiting-card question', attrs: {
    role: 'group',
    'aria-label': `Question${questions.length > 1 ? 's' : ''} for you`,
    'aria-busy': busy ? 'true' : null,
  }, on: { keydown: handleKeydown } },
  renderWaitingHead(item, 'chat', `Question${questions.length > 1 ? 's' : ''} for you`, queue),
  renderWaitingQueue(queue, app, dock),
  item.narrative && questions.length > 1 ? h('p', { class: 'waiting-guidance' }, item.narrative) : null,
  h('div', { class: 'question-list' }, rows),
  h('div', { class: 'waiting-actions' },
    h('button', { class: 'button primary', type: 'button', disabled: busy, on: { click: submit } },
      busy ? 'Sending…' : 'Send answer'),
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => {
      if (!busy) void app.actions.declineQuestion(item.id);
    } } }, 'Decline')));
}
