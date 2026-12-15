// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, attachmentChips } from './dom.js';
import { profileFields } from './state.js';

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
  const active = document.activeElement;
  const restoreFocus = active?.dataset?.role === 'composer-input';
  const selectionStart = restoreFocus ? active.selectionStart : null;
  const draft = state.composer.drafts.get(sessionId) ?? '';
  const attachments = state.composer.attachments.get(sessionId) ?? [];
  const running = ['running', 'waiting'].includes(data?.status ?? session.status);
  const textarea = h('textarea', {
    class: 'composer-input', rows: 1, placeholder: running ? 'Steer the running turn…' : 'Message NNA…',
    dataset: { role: 'composer-input' }, attrs: { 'aria-label': 'Message composer' },
    on: {
      input: (event) => {
        state.composer.drafts.set(sessionId, event.target.value);
        autoGrow(event.target);
        updateSlashMenu(event.target, slashMenu, app, sessionId);
        updateSendState(sendButton, textarea, running);
      },
      keydown: (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          if (slashMenu.dataset.open === 'true') {
            const first = slashMenu.querySelector('button');
            if (first) {
              event.preventDefault();
              first.click();
              return;
            }
          }
          event.preventDefault();
          void submitComposer(app, sessionId, textarea, sendButton);
        } else if (event.key === 'Escape' && slashMenu.dataset.open === 'true') {
          event.preventDefault();
          slashMenu.dataset.open = 'false';
        }
      },
    },
  });
  textarea.value = draft;
  const slashMenu = h('div', { class: 'slash-menu', dataset: { open: 'false' } });
  const fileInput = composerFileInput(app, sessionId, root);
  const sendButton = h('button', {
    class: 'button primary send-button', type: 'button', attrs: { 'aria-label': running ? 'Steer turn' : 'Send message' },
    on: { click: () => {
      void submitComposer(app, sessionId, textarea, sendButton);
    } },
  }, icon('send', 15), h('span', { class: 'send-label' }, running ? 'Steer' : 'Send'));
  const cancelButton = running ? h('button', {
    class: 'button ghost cancel-button', type: 'button', attrs: { 'aria-label': 'Cancel turn' },
    on: { click: () => {
      void app.actions.interrupt(sessionId);
    } },
  }, icon('stop', 14), h('span', null, 'Cancel')) : null;
  const chipNodes = attachmentChips(attachments, (uploadId) => {
    app.actions.removeAttachment(sessionId, uploadId);
    renderComposer(root, app);
  });
  const modelSelect = renderModelSelect(app, session, (value) => {
    void app.actions.setModel(sessionId, value);
  });
  const postureSelect = renderPostureSelect(session.reviewPosture, (value) => {
    void app.actions.setPosture(sessionId, value);
  });
  const footer = h('div', { class: 'composer-footer' },
    h('div', { class: 'composer-tools' },
      h('button', {
        class: 'icon-button', type: 'button', title: 'Attach files', attrs: { 'aria-label': 'Attach files' },
        on: { click: () => fileInput.click() },
      }, icon('paperclip', 16)),
      modelSelect,
      postureSelect,
      h('span', { class: 'composer-hint' }, '/ for skills')),
    h('div', { class: 'composer-actions' },
      cancelButton,
      sendButton));
  mount(root, h('div', { class: 'composer', dataset: { sessionId } },
    chipNodes.length ? h('div', { class: 'attachment-row' }, chipNodes) : null,
    slashMenu,
    textarea,
    footer,
    fileInput));
  autoGrow(textarea);
  updateSendState(sendButton, textarea, running);
  if (restoreFocus) {
    textarea.focus();
    if (selectionStart !== null) textarea.setSelectionRange(selectionStart, selectionStart);
  }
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
  const content = textarea.value.trim();
  if (!content) return;
  sendButton.disabled = true;
  const data = app.state.sessionData.get(sessionId);
  const running = ['running', 'waiting'].includes(data?.status ?? 'idle');
  if (running) await app.actions.steer(sessionId, content);
  else await app.actions.sendPrompt(sessionId, content);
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

export function renderPostureSelect(value, onChange, className = 'composer-select posture-select') {
  const select = h('select', {
    class: className, attrs: { 'aria-label': 'Review posture' },
    on: { change: (event) => onChange(event.target.value) },
  }, [...POSTURE_LABELS.entries()].map(([posture, label]) => h('option', { value: posture }, label)));
  select.value = value || 'auto-review';
  return select;
}

function updateSendState(button, textarea, running) {
  button.disabled = !textarea.value.trim();
  const label = button.querySelector('.send-label');
  if (label) label.textContent = running ? 'Steer' : 'Send';
  button.setAttribute('aria-label', running ? 'Steer turn' : 'Send message');
}

function autoGrow(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
}

function updateSlashMenu(textarea, menu, app, sessionId) {
  const match = /^\/([A-Za-z0-9_-]*)$/u.exec(textarea.value);
  if (!match) {
    menu.dataset.open = 'false';
    mount(menu);
    return;
  }
  const skills = app.state.composer.skills ?? [];
  const query = match[1].toLowerCase();
  const matches = skills.filter((skill) => String(skill.id ?? '').toLowerCase().includes(query)).slice(0, 8);
  if (matches.length === 0) {
    menu.dataset.open = 'false';
    mount(menu);
    return;
  }
  menu.dataset.open = 'true';
  mount(menu, h('div', { class: 'slash-menu-title' }, 'Skills'),
    matches.map((skill) => h('button', {
      class: 'slash-item', type: 'button',
      on: {
        click: () => {
          app.state.composer.drafts.set(sessionId, `/${skill.id} `);
          textarea.value = `/${skill.id} `;
          menu.dataset.open = 'false';
          mount(menu);
          textarea.focus();
        },
      },
    }, h('span', { class: 'slash-item-id' }, `/${skill.id}`),
    h('span', { class: 'slash-item-desc' }, skill.description ?? ''))));
}
