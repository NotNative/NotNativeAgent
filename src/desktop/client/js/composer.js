// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, attachmentChips, attachmentFailures, referenceChips } from './dom.js';
import { profileFields } from './state.js';
import { createComposerPicker } from './composer-picker.js';
import { expandSnippets } from './snippets.js';
import { composerAttachmentHandlers, composerList } from './composer-attachments.js';
import { matchesSendShortcut } from './shortcuts.js';

export const POSTURE_LABELS = new Map([
  ['prompt', 'Prompt'],
  ['auto-review', 'Auto-review'],
  ['unattended', 'Unattended'],
]);

export function renderComposer(root, app) {
  const { state } = app;
  const sessionId = state.selectedId;
  if (!sessionId) return;
  const data = state.sessionData.get(sessionId);
  const session = data?.session ?? state.sessions.find((item) => item.id === sessionId);
  if (!session) return;
  const focus = captureComposerFocus();
  const draft = state.composer.drafts.get(sessionId) ?? '';
  const attachments = composerList(state, 'attachments', sessionId);
  const failures = composerList(state, 'failedAttachments', sessionId);
  const references = composerList(state, 'references', sessionId);
  const running = ['running', 'waiting'].includes(data?.status ?? session.status);
  const mode = state.composer.modes.get(sessionId) ?? 'steer';
  const action = composerAction(running, mode);
  const placeholder = composerPlaceholder(action);
  const slashMenu = h('div', { class: 'slash-menu', dataset: { open: 'false' } });
  const transfer = composerAttachmentHandlers(app, sessionId, () => renderComposer(root, app));
  let picker = null;
  let composing = false;
  const textarea = h('textarea', {
    class: 'composer-input', rows: 1, placeholder,
    dataset: { role: 'composer-input', composerFocus: 'input' }, attrs: { 'aria-label': 'Message composer' },
    on: {
      compositionstart: () => {
        composing = true;
      },
      compositionend: () => {
        composing = false;
      },
      input: (event) => {
        state.composer.drafts.set(sessionId, event.target.value);
        autoGrow(event.target);
        picker?.update();
        updateSendState(sendButton, textarea, running, mode);
      },
      keydown: (event) => {
        if (composing) return;
        if (picker?.keydown(event) === true) return;
        if (matchesSendShortcut(event, app.state.preferences)) {
          event.preventDefault();
          void submitComposer(app, sessionId, textarea, sendButton);
        }
      },
      paste: transfer.paste,
    },
  });
  textarea.value = draft;
  picker = createComposerPicker(app, slashMenu, textarea, (value) => {
    state.composer.drafts.set(sessionId, value);
    autoGrow(textarea);
    updateSendState(sendButton, textarea, running, mode);
  }, {
    scopeId: sessionId,
    onReference: (path) => {
      if (app.actions.addReference(sessionId, path) === false) {
        app.actions.toast?.('At most 8 file references per prompt.', 'warning');
      }
      renderComposer(root, app);
    },
  });
  const fileInput = composerFileInput(app, sessionId, root);
  const sendButton = h('button', {
    class: 'button primary send-button', type: 'button', attrs: { 'aria-label': sendLabel(running, mode) },
    dataset: { composerFocus: 'send' },
    on: { click: () => {
      void submitComposer(app, sessionId, textarea, sendButton);
    } },
  }, icon('send', 15), h('span', { class: 'send-label' }, sendShortLabel(running, mode)));
  const modeToggle = action === 'send' ? null : renderModeToggle(app, root, sessionId, action);
  const cancelButton = running ? h('button', {
    class: 'button ghost cancel-button', type: 'button', attrs: { 'aria-label': 'Cancel turn' },
    dataset: { composerFocus: 'cancel' },
    on: { click: () => {
      void app.actions.interrupt(sessionId);
    } },
  }, icon('stop', 14), h('span', null, 'Cancel')) : null;
  const attachmentNodes = composerAttachmentNodes(root, app, sessionId, { attachments, references, failures });
  const footer = renderComposerFooter(app, session, sessionId, fileInput, modeToggle, cancelButton, sendButton);
  const queueDock = renderQueueDock(data?.queue ?? [], app, sessionId);
  mount(root, h('div', {
    class: 'composer', dataset: { sessionId },
    on: { dragover: transfer.dragover, dragleave: transfer.dragleave, drop: transfer.drop },
  },
  queueDock,
  attachmentNodes.failureDock,
  attachmentNodes.allChips.length ? h('div', { class: 'attachment-row' }, attachmentNodes.allChips) : null,
  slashMenu,
  textarea,
  footer,
  fileInput));
  autoGrow(textarea);
  updateSendState(sendButton, textarea, running, mode);
  if (focus) applyComposerFocus(root, textarea, focus);
}

function captureComposerFocus() {
  const active = globalThis.document?.activeElement ?? null;
  const key = active?.dataset?.composerFocus;
  if (!key) return null;
  const focus = { key };
  if (key !== 'input') return focus;
  focus.selectionStart = active.selectionStart ?? null;
  focus.selectionEnd = active.selectionEnd ?? null;
  focus.selectionDirection = active.selectionDirection ?? null;
  focus.scrollTop = Number.isFinite(active.scrollTop) ? active.scrollTop : null;
  return focus;
}

function findComposerFocusTarget(container, key) {
  const stack = [container];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.dataset?.composerFocus === key) return node;
    if (node.children?.length > 0) stack.push(...Array.from(node.children));
  }
  return null;
}

function applyComposerFocus(root, textarea, focus) {
  if (focus.key === 'input') {
    restoreComposerInputFocus(textarea, focus);
    return;
  }
  const target = findComposerFocusTarget(root, focus.key);
  if (target && target.disabled !== true) {
    target.focus?.();
    return;
  }
  textarea.focus();
}

function restoreComposerInputFocus(textarea, focus) {
  textarea.focus();
  if (focus.selectionStart !== null && typeof textarea.setSelectionRange === 'function') {
    const end = focus.selectionEnd ?? focus.selectionStart;
    textarea.setSelectionRange(focus.selectionStart, end, focus.selectionDirection ?? 'none');
  }
  if (typeof focus.scrollTop === 'number') textarea.scrollTop = focus.scrollTop;
}

function composerAttachmentNodes(root, app, sessionId, { attachments, references, failures }) {
  const rerender = () => renderComposer(root, app);
  const chipNodes = attachmentChips(attachments, (uploadId) => {
    void app.actions.removeAttachment(sessionId, uploadId);
    rerender();
  });
  const referenceNodes = referenceChips(references, (path) => {
    app.actions.removeReference(sessionId, path);
    rerender();
  });
  const failureDock = attachmentFailures(failures,
    (failureId) => {
      void app.actions.retryAttachment(sessionId, failureId).then(rerender);
    },
    (failureId) => {
      app.actions.removeFailedAttachment(sessionId, failureId);
      rerender();
    });
  return { failureDock, allChips: [...chipNodes, ...referenceNodes] };
}

function renderComposerFooter(app, session, sessionId, fileInput, modeToggle, cancelButton, sendButton) {
  const modelSelect = renderModelSelect(app, session, (value) => {
    void app.actions.setModel(sessionId, value);
  });
  const postureSelect = renderPostureSelect(session.reviewPosture, (value) => {
    void app.actions.setPosture(sessionId, value);
  }, undefined, 'posture');
  return h('div', { class: 'composer-footer' },
    h('div', { class: 'composer-tools' },
      h('button', {
        class: 'icon-button', type: 'button', title: 'Attach files', attrs: { 'aria-label': 'Attach files' },
        dataset: { composerFocus: 'attach' },
        on: { click: () => fileInput.click() },
      }, icon('paperclip', 16)),
      modelSelect,
      postureSelect,
      h('span', { class: 'composer-hint' }, '/ skills · # snippets')),
    h('div', { class: 'composer-actions' },
      modeToggle,
      cancelButton,
      sendButton));
}

function composerFileInput(app, sessionId, root) {
  return h('input', {
    type: 'file', class: 'visually-hidden', multiple: true,
    accept: 'image/png,image/jpeg,image/gif,image/webp,text/plain,.txt,.md,.json,.js,.ts,.css,.html',
    attrs: { 'aria-label': 'Attach files' },
    on: {
      change: async (event) => {
        const files = [...event.target.files ?? []];
        event.target.value = '';
        if (files.length === 0) return;
        await app.actions.uploadFiles(sessionId, files);
        renderComposer(root, app);
      },
    },
  });
}

export async function submitComposer(app, sessionId, textarea, sendButton) {
  if (sendButton?.disabled === true) return;
  let content = expandSnippets(textarea.value.trim(), app.state.snippets);
  if (!content) return;
  sendButton.disabled = true;
  if (typeof app.actions.preparePromptContent === 'function') {
    try {
      content = await app.actions.preparePromptContent(sessionId, content);
    } catch (error) {
      sendButton.disabled = false;
      app.actions.toast?.(error.message || error.code, 'error');
      return;
    }
  }
  const data = app.state.sessionData.get(sessionId);
  const running = ['running', 'waiting'].includes(data?.status ?? 'idle');
  const mode = app.state.composer.modes.get(sessionId) ?? 'steer';
  const action = composerAction(running, mode);
  if (action === 'queue') await app.actions.queuePrompt(sessionId, content);
  else if (action === 'steer') await app.actions.steer(sessionId, content);
  else await app.actions.sendPrompt(sessionId, content);
}

export function composerAction(running, mode) {
  if (!running) return 'send';
  return mode === 'queue' ? 'queue' : 'steer';
}

function composerPlaceholder(action) {
  if (action === 'queue') return 'Queue a follow-up…';
  if (action === 'steer') return 'Steer the running turn…';
  return 'Message NNA…';
}

function renderModeToggle(app, root, sessionId, action) {
  const option = (value, label, title) => h('button', {
    class: `composer-mode-option ${action === value ? 'active' : ''}`, type: 'button',
    title, dataset: { composerFocus: `mode-${value}` },
    attrs: { 'aria-pressed': action === value ? 'true' : 'false' },
    on: {
      click: () => {
        app.state.composer.modes.set(sessionId, value);
        renderComposer(root, app);
        root.querySelector('.composer-input')?.focus();
      },
    },
  }, label);
  return h('div', { class: 'composer-mode-toggle', attrs: { role: 'group', 'aria-label': 'Send while running' } },
    option('steer', 'Steer', 'Steer the running turn'),
    option('queue', 'Queue', 'Queue a follow-up for after this turn'));
}

function renderQueueDock(items, app, sessionId) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const rows = items.map((item, index) => {
    const attachmentCount = item.attachments?.length ?? 0;
    return h('div', { class: `queue-item ${item.status === 'failed' ? 'failed' : ''}` },
      h('span', { class: 'queue-index' }, String(index + 1)),
      h('div', { class: 'queue-body' },
        h('div', { class: 'queue-text', title: item.content }, item.content),
        item.status === 'failed'
          ? h('div', { class: 'queue-error' }, item.lastError ?? 'Dispatch failed')
          : null,
        attachmentCount > 0
          ? h('div', { class: 'queue-meta' }, `${attachmentCount} attachment${attachmentCount === 1 ? '' : 's'}`)
          : null),
      h('button', {
        class: 'icon-button queue-remove', type: 'button',
        dataset: { composerFocus: `queue-remove-${item.id}` },
        attrs: { 'aria-label': `Remove queued message ${index + 1}`, title: 'Remove queued message' },
        on: {
          click: () => {
            void app.actions.removeQueued(sessionId, item.id);
          },
        },
      }, icon('x', 13)));
  });
  return h('div', { class: 'queue-dock', attrs: { 'aria-label': 'Queued messages' } },
    h('div', { class: 'queue-head' },
      icon('clock', 13),
      h('span', null, `Queued ${items.length}`),
      h('span', { class: 'queue-hint' }, 'Sends after this turn finishes'),
      items.length > 1 ? h('button', {
        class: 'link-button queue-clear', type: 'button',
        dataset: { composerFocus: 'queue-clear' },
        on: {
          click: () => {
            void app.actions.clearQueued(sessionId);
          },
        },
      }, 'Clear all') : null),
    h('div', { class: 'queue-list' }, rows));
}

function sendShortLabel(running, mode) {
  const action = composerAction(running, mode);
  if (action === 'send') return 'Send';
  return action === 'queue' ? 'Queue' : 'Steer';
}

function sendLabel(running, mode) {
  const action = composerAction(running, mode);
  if (action === 'send') return 'Send message';
  return action === 'queue' ? 'Queue follow-up' : 'Steer turn';
}

function renderModelSelect(app, session, onChange) {
  const profiles = app.state.providers.profiles.map(profileFields);
  const current = session.model;
  const options = [h('option', { value: '' }, profiles.length ? 'Default model' : 'No provider configured')];
  for (const profile of profiles) {
    const value = `${profile.providerId}::${profile.model}`;
    options.push(h('option', { value }, `${profile.name} · ${profile.model}`));
  }
  if (current && !profiles.some((profile) => profile.providerId === current.providerId && profile.model === current.model)) {
    options.push(h('option', { value: `${current.providerId}::${current.model}` }, `${current.providerId} · ${current.model}`));
  }
  const select = h('select', {
    class: 'composer-select model-select', attrs: { 'aria-label': 'Provider and model' },
    dataset: { composerFocus: 'model' },
    on: {
      change: (event) => {
        const value = event.target.value;
        if (!value) {
          void onChange(null);
          return;
        }
        const [providerId, ...modelParts] = value.split('::');
        void onChange({ providerId, model: modelParts.join('::') });
      },
    },
  }, options);
  select.value = current ? `${current.providerId}::${current.model}` : '';
  return select;
}

export function renderPostureSelect(value, onChange, className = 'composer-select posture-select', focusKey = null) {
  const select = h('select', {
    class: className, attrs: { 'aria-label': 'Review posture' },
    dataset: focusKey ? { composerFocus: focusKey } : {},
    on: { change: (event) => onChange(event.target.value) },
  }, [...POSTURE_LABELS.entries()].map(([posture, label]) => h('option', { value: posture }, label)));
  select.value = value || 'auto-review';
  return select;
}

function updateSendState(button, textarea, running, mode = 'steer') {
  button.disabled = !textarea.value.trim();
  const label = button.querySelector('.send-label');
  if (label) label.textContent = sendShortLabel(running, mode);
  button.setAttribute('aria-label', sendLabel(running, mode));
}

export function autoGrow(textarea, maxHeight = 220) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`;
}
