// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, prettyJson } from './dom.js';

const CHOICE_LABELS = new Map([
  ['allow_once', 'Allow once'],
  ['allow_session', 'Allow for session'],
  ['allow_workspace', 'Allow for workspace'],
  ['deny', 'Deny'],
  ['cancel', 'Cancel turn'],
]);

export function renderWaitingDock(container, app) {
  const data = app.state.selectedId ? app.state.sessionData.get(app.state.selectedId) : null;
  const waiting = data?.waiting ?? [];
  const notice = app.state.composer.attachmentNotice;
  if (waiting.length === 0 && !notice) {
    mount(container);
    container.classList.add('empty');
    return;
  }
  container.classList.remove('empty');
  const nodes = [];
  if (waiting.length > 0) {
    const item = waiting[0];
    nodes.push(item.kind === 'permission' ? renderPermission(item, app, waiting.length) : renderQuestion(item, app, waiting.length));
  } else if (notice) {
    nodes.push(h('div', { class: 'waiting-card notice' },
      icon('paperclip', 16),
      h('div', { class: 'waiting-main' }, h('div', { class: 'waiting-title' }, notice)),
      h('button', { class: 'icon-button', type: 'button', attrs: { 'aria-label': 'Dismiss attachment notice' },
        on: { click: () => app.actions.dismissAttachmentNotice() } }, icon('x', 15))));
  }
  mount(container, nodes);
}

function renderPermission(item, app, total) {
  const argumentsText = prettyJson(item.arguments);
  const choices = Array.isArray(item.choices) && item.choices.length > 0 ? item.choices : ['allow_once', 'deny'];
  return h('div', { class: 'waiting-card permission' },
    h('div', { class: 'waiting-head' },
      icon('shield', 16),
      h('strong', null, 'Approval needed'),
      h('span', { class: 'badge' }, item.tool),
      total > 1 ? h('span', { class: 'badge subtle' }, `1 of ${total} waiting`) : null,
      h('span', { class: 'waiting-note' }, 'Waits for you — no timeout')),
    h('div', { class: 'waiting-meta' },
      item.action ? h('span', null, item.action) : null,
      item.scope ? h('span', { class: 'badge subtle' }, item.scope) : null,
      item.effect ? h('span', { class: 'badge subtle' }, String(item.effect).replaceAll('_', ' ')) : null,
      item.reasonCode ? h('span', { class: 'badge subtle' }, item.reasonCode) : null),
    item.guidance ? h('p', { class: 'waiting-guidance' }, item.guidance) : null,
    h('pre', { class: 'waiting-args' }, argumentsText.length > 1600 ? `${argumentsText.slice(0, 1600)}…` : argumentsText),
    h('div', { class: 'waiting-actions' }, choices.map((choice) => h('button', {
      class: `button ${choice === 'allow_once' ? 'primary' : choice === 'deny' || choice === 'cancel' ? 'ghost' : 'secondary'}`,
      type: 'button',
      on: {
        click: () => app.actions.decidePermission(item.id, choice, item.toolRequestId),
      },
    }, CHOICE_LABELS.get(choice) ?? choice))));
}

function renderQuestion(item, app, total) {
  const questions = item.questions ?? [];
  const selected = questions.map(() => new Set());
  const custom = questions.map(() => '');
  const rows = questions.map((question, questionIndex) => {
    const options = question.options ?? [];
    const optionNodes = options.map((option) => h('label', { class: 'question-option' },
      h('input', {
        type: question.multiple ? 'checkbox' : 'radio',
        name: `question-${item.id}-${questionIndex}`,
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
    return h('div', { class: 'question-block' },
      options.length > 0 ? h('div', { class: 'question-header' }, question.header || 'Question') : null,
      h('div', { class: 'question-text' }, question.question),
      question.multiple ? h('div', { class: 'question-hint' }, 'Select one or more') : null,
      h('div', { class: 'question-options' }, optionNodes),
      question.custom ? h('input', {
        class: 'input question-custom',
        type: 'text',
        placeholder: 'Or type your own answer…',
        attrs: { 'aria-label': 'Custom answer' },
        on: { input: (event) => {
          custom[questionIndex] = event.target.value.trim();
        } },
      }) : null);
  });
  const submit = () => {
    const answers = rows.map((_, index) => {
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
  return h('div', { class: 'waiting-card question' },
    h('div', { class: 'waiting-head' },
      icon('chat', 16),
      h('strong', null, `Question${questions.length > 1 ? 's' : ''} for you`),
      total > 1 ? h('span', { class: 'badge subtle' }, `1 of ${total} waiting`) : null,
      h('span', { class: 'waiting-note' }, 'Waits for you — no timeout')),
    item.narrative && questions.length > 1 ? h('p', { class: 'waiting-guidance' }, item.narrative) : null,
    h('div', { class: 'question-list' }, rows),
    h('div', { class: 'waiting-actions' },
      h('button', { class: 'button primary', type: 'button', on: { click: submit } }, 'Send answer'),
      h('button', { class: 'button ghost', type: 'button', on: { click: () => {
        void app.actions.declineQuestion(item.id);
      } } }, 'Decline')));
}
