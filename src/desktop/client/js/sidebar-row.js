// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import { attentionLabel } from './notifications.js';
import { pinToggleLabel } from './sidebar-model.js';
import { handleRowContextMenu } from './menu.js';
import { isComposingKeyEvent } from './shortcuts.js';

export function sessionStatusLabel(session, done) {
  if (session.unread === true) return attentionLabel(session.attention?.kind ?? null);
  if (done) return 'Done';
  const status = session.status ?? 'idle';
  if (status === 'running') return 'Running';
  if (status === 'waiting') return 'Waiting on you';
  if (status === 'idle') return 'Idle';
  return status;
}

export function renderSessionMenuButton(session, app) {
  return h('button', {
    class: 'icon-button more-button', type: 'button', title: 'Session actions',
    attrs: { 'aria-label': 'Session actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    on: { click: (event) => {
      event.stopPropagation();
      app.actions.openSessionMenu(session.id, event.currentTarget);
    } },
  }, icon('more', 15));
}

export function handleSessionContextMenu(event, session, app, moreButton) {
  if (!event) return;
  handleRowContextMenu(event, (point) => {
    app.actions.openSessionMenu(session.id, moreButton, point ? { point } : undefined);
  });
}

export function handleSessionMainKeydown(event, session, app, moreButton) {
  if (isComposingKeyEvent(event)) return;
  const contextKey = event.key === 'ContextMenu';
  const shiftF10 = event.key === 'F10' && event.shiftKey === true
    && event.altKey !== true && event.ctrlKey !== true && event.metaKey !== true;
  if (!contextKey && !shiftF10) return;
  event.preventDefault?.();
  event.stopPropagation?.();
  app.actions.openSessionMenu(session.id, moreButton);
}

export function renderSessionActions(session, app, options) {
  const { done, pinned, projectSession, moreButton } = options;
  return h('div', { class: 'session-actions' },
    h('button', {
      class: `icon-button pin-button ${pinned ? 'active' : ''}`, type: 'button',
      title: pinToggleLabel(session), attrs: { 'aria-label': pinToggleLabel(session), 'aria-pressed': pinned ? 'true' : 'false' },
      on: { click: (event) => {
        event.stopPropagation();
        void app.actions.setPinned(session.id, !pinned);
      } },
    }, icon('pin', 13)),
    projectSession && done ? h('button', {
      class: 'icon-button track-button', type: 'button',
      title: 'Track as in work', attrs: { 'aria-label': 'Track as in work' },
      on: { click: (event) => {
        event.stopPropagation();
        void app.actions.trackSession(session.id);
      } },
    }, icon('eye', 14)) : h('button', {
      class: `icon-button check-button ${done ? 'checked' : ''}`, type: 'button',
      title: done ? 'Mark not done' : 'Mark done',
      attrs: { 'aria-label': done ? 'Mark not done' : 'Mark done', 'aria-pressed': done ? 'true' : 'false' },
      on: { click: (event) => {
        event.stopPropagation();
        void app.actions.setDone(session.id, !done);
      } },
    }, icon('check', 13)),
    moreButton);
}
