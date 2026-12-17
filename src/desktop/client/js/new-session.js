// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, attachmentChips, attachmentFailures, referenceChips } from './dom.js';
import { profileFields, destinationLabel } from './state.js';
import { sessionWorktreeLabel } from './sidebar-model.js';
import { POSTURE_LABELS, autoGrow } from './composer.js';
import { createComposerPicker } from './composer-picker.js';
import { composerAttachmentHandlers, composerList } from './composer-attachments.js';
import { matchesShortcut } from './shortcuts.js';

const LANDING_INPUT_MAX_HEIGHT = 320;

export function renderNewSession(container, app) {
  const { state } = app;
  const draft = state.newSession;
  if (!draft) return;
  const session = draft.session ?? state.sessions.find((item) => item.id === draft.id);
  if (!session) return;
  const destinationValue = session.destination?.kind === 'project' ? session.destination.projectId : '';
  const destinationSelect = h('select', {
    class: 'landing-select', attrs: { 'aria-label': 'Destination' },
    on: { change: (event) => {
      void app.actions.setDraftDestination(event.target.value);
    } },
  },
  h('option', { value: '' }, 'Chats — no project'),
  state.projects.map((project) => h('option', { value: project.id }, project.name)));
  destinationSelect.value = destinationValue;
  destinationSelect.disabled = Boolean(session.worktree);
  const attachments = composerList(state, 'attachments', draft.id);
  const failures = composerList(state, 'failedAttachments', draft.id);
  const references = composerList(state, 'references', draft.id);
  const active = document.activeElement;
  const wasFocused = active?.dataset?.role === 'landing-input';
  const selectionStart = wasFocused ? active.selectionStart : null;
  const selectionEnd = wasFocused ? active.selectionEnd : null;
  const selectionDirection = wasFocused ? active.selectionDirection : null;
  const transfer = composerAttachmentHandlers(app, draft.id, () => renderNewSession(container, app));
  const sendButton = landingSendButton(app, draft, state);
  const syncInput = (value, input) => {
    autoGrow(input, LANDING_INPUT_MAX_HEIGHT);
    sendButton.disabled = draft.sending === true || !value.trim();
  };
  const { menu, textarea } = createLandingComposerInput(app, state, draft, container, transfer, syncInput);
  const fileInput = landingFileInput(draft, app, container);
  const modelSelect = newSessionModelSelect(app, session, draft);
  const roleSelect = newSessionRoleSelect(app, session);
  const postureSelect = renderPostureControl(session.reviewPosture, (value) => {
    void app.actions.setDraftPosture(value);
  });
  const goalOpen = draft.goalOpen === true || Boolean(draft.goal);
  const goalInput = goalOpen ? h('input', {
    class: 'input goal-input', type: 'text', placeholder: 'What does done look like? (durable goal)',
    attrs: { 'aria-label': 'Durable goal' },
    on: { input: (event) => {
      app.state.newSession.goal = event.target.value;
    } },
  }) : null;
  if (goalInput) goalInput.value = draft.goal ?? '';
  const attachmentNodes = landingAttachmentNodes(container, app, draft.id, {
    attachments, references, failures,
  });
  mount(container, h('div', { class: 'landing' },
    h('div', { class: 'landing-top' },
      h('div', { class: 'landing-kicker' }, icon('spark', 15), 'New session'),
      h('button', { class: 'link-button', type: 'button', on: { click: () => {
        void app.actions.discardDraft();
      } } }, 'Discard draft')),
    h('h1', { class: 'landing-title' }, 'What should we work on?'),
    h('p', { class: 'landing-subtitle' }, 'Start in a trusted project, or keep it in a projectless chat. Your draft is saved as you go.'),
    landingDestination(app, state, session, destinationSelect, roleSelect),
    h('div', {
      class: 'landing-composer',
      on: { dragover: transfer.dragover, dragleave: transfer.dragleave, drop: transfer.drop },
    },
    goalInput ? h('div', { class: 'landing-goal' }, icon('target', 15), goalInput) : null,
    attachmentNodes.failureDock,
    attachmentNodes.allChips.length ? h('div', { class: 'attachment-row' }, attachmentNodes.allChips) : null,
    menu,
    textarea,
    landingFooter(container, app, draft, goalOpen, fileInput, modelSelect, postureSelect, sendButton)),
    h('div', { class: 'landing-notes' },
      h('span', null, icon('shield', 13), 'Review posture applies to every tool call in this session.'),
      h('span', null, icon('target', 13), 'A goal and task plan are tracked as durable conversation work.')),
    fileInput));
  autoGrow(textarea, LANDING_INPUT_MAX_HEIGHT);
  if (wasFocused) {
    textarea.focus();
    if (selectionStart !== null && typeof textarea.setSelectionRange === 'function') {
      const end = selectionEnd ?? textarea.value.length;
      textarea.setSelectionRange(selectionStart, end, selectionDirection ?? 'none');
    }
  }
}

function landingAttachmentNodes(container, app, scopeId, { attachments, references, failures }) {
  const rerender = () => renderNewSession(container, app);
  const chipNodes = attachmentChips(attachments, (uploadId) => {
    void app.actions.removeAttachment(scopeId, uploadId);
    rerender();
  });
  const referenceNodes = referenceChips(references, (path) => {
    app.actions.removeReference(scopeId, path);
    rerender();
  });
  const failureDock = attachmentFailures(failures,
    (failureId) => {
      void app.actions.retryAttachment(scopeId, failureId).then(rerender);
    },
    (failureId) => {
      app.actions.removeFailedAttachment(scopeId, failureId);
      rerender();
    });
  return { failureDock, allChips: [...chipNodes, ...referenceNodes] };
}

function landingDestination(app, state, session, destinationSelect, roleSelect) {
  return h('div', { class: 'landing-destination' },
    h('span', { class: 'landing-label' }, icon('folder', 14), 'Destination'),
    destinationSelect,
    state.projects.length === 0 ? h('button', {
      class: 'link-button', type: 'button', on: { click: () => app.actions.openAddProjectDialog() },
    }, '+ Add project folder') : null,
    session.destination?.kind === 'project'
      ? (session.worktree
        ? h('span', { class: 'badge worktree-badge', title: session.worktree.path },
          sessionWorktreeLabel(session) ?? destinationLabel(session))
        : h('button', {
          class: 'link-button', type: 'button',
          on: { click: () => app.actions.openCreateWorktreeDialog(session.id) },
        }, 'Create worktree…'))
      : null,
    h('span', { class: 'landing-label' }, icon('spark', 14), 'Role'),
    roleSelect);
}

function landingFooter(container, app, draft, goalOpen, fileInput, modelSelect, postureSelect, sendButton) {
  return h('div', { class: 'landing-footer' },
    h('div', { class: 'composer-tools' },
      h('button', {
        class: 'icon-button', type: 'button', title: 'Attach files', attrs: { 'aria-label': 'Attach files' },
        on: { click: () => fileInput.click() },
      }, icon('paperclip', 16)),
      h('button', {
        class: `tool-toggle ${goalOpen ? 'active' : ''}`, type: 'button', title: 'Durable goal',
        on: { click: () => {
          draft.goalOpen = !goalOpen;
          renderNewSession(container, app);
        } },
      }, icon('target', 15), h('span', null, 'Goal')),
      modelSelect,
      postureSelect,
      h('span', { class: 'composer-hint' }, '/ skills · # snippets')),
    sendButton);
}

function createLandingComposerInput(app, state, draft, container, transfer, onTextChange) {
  const menu = h('div', { class: 'slash-menu', dataset: { open: 'false' } });
  let picker = null;
  const textarea = h('textarea', {
    class: 'landing-input', rows: 3, placeholder: 'Describe the outcome you want…',
    dataset: { role: 'landing-input' }, attrs: { 'aria-label': 'New session prompt' },
    on: {
      input: (event) => {
        state.composer.drafts.set(draft.id, event.target.value);
        picker?.update();
        onTextChange(event.target.value, event.target);
      },
      keydown: (event) => {
        if (picker?.keydown(event) === true) return;
        if (matchesShortcut('send', event, app.state.preferences)) {
          event.preventDefault();
          void app.actions.sendNewSession();
        }
      },
      paste: transfer.paste,
    },
  });
  textarea.value = state.composer.drafts.get(draft.id) ?? '';
  picker = createComposerPicker(app, menu, textarea, (value) => {
    state.composer.drafts.set(draft.id, value);
    onTextChange(value, textarea);
  }, {
    scopeId: draft.id,
    onReference: (path) => {
      if (app.actions.addReference(draft.id, path) === false) {
        app.actions.toast?.('At most 8 file references per prompt.', 'warning');
      }
      renderNewSession(container, app);
    },
  });
  return { menu, textarea };
}

function landingSendButton(app, draft, state) {
  const button = h('button', {
    class: 'button primary landing-send', type: 'button', attrs: { 'aria-label': 'Start session' },
    on: { click: () => void app.actions.sendNewSession() },
  }, icon('send', 15), h('span', null, 'Send'));
  button.disabled = draft.sending === true || !(state.composer.drafts.get(draft.id) ?? '').trim();
  return button;
}

function landingFileInput(draft, app, container) {
  return h('input', {
    type: 'file', class: 'visually-hidden', multiple: true,
    accept: 'image/png,image/jpeg,image/gif,image/webp,text/plain,.txt,.md,.json,.js,.ts,.css,.html',
    attrs: { 'aria-label': 'Attach files' },
    on: {
      change: async (event) => {
        const files = [...event.target.files ?? []];
        event.target.value = '';
        if (files.length === 0) return;
        await app.actions.uploadFiles(draft.id, files);
        renderNewSession(container, app);
      },
    },
  });
}

function newSessionModelSelect(app, session, draft) {
  const profiles = app.state.providers.profiles.map(profileFields);
  const options = [h('option', { value: '' }, profiles.length ? 'Default model' : 'No provider configured')];
  for (const profile of profiles) {
    options.push(h('option', { value: `${profile.providerId}::${profile.model}` }, `${profile.name} · ${profile.model}`));
  }
  const current = session.model;
  if (current && !profiles.some((profile) => profile.providerId === current.providerId && profile.model === current.model)) {
    options.push(h('option', { value: `${current.providerId}::${current.model}` }, `${current.providerId} · ${current.model}`));
  }
  const select = h('select', {
    class: 'landing-select model-select', attrs: { 'aria-label': 'Provider and model' },
    on: {
      change: (event) => {
        const value = event.target.value;
        if (!value) {
          void app.actions.setDraftModel(null);
          return;
        }
        const [providerId, ...modelParts] = value.split('::');
        void app.actions.setDraftModel({ providerId, model: modelParts.join('::') });
      },
    },
  }, options);
  select.value = current ? `${current.providerId}::${current.model}` : '';
  return select;
}

function newSessionRoleSelect(app, session) {
  const select = h('select', {
    class: 'landing-select role-select', attrs: { 'aria-label': 'Session role' },
    on: { change: (event) => {
      void app.actions.setDraftRole(event.target.value);
    } },
  },
  h('option', { value: 'session' }, 'Session'),
  h('option', { value: 'lead' }, 'Lead'));
  select.value = session.role === 'lead' ? 'lead' : 'session';
  return select;
}

function renderPostureControl(value, onChange) {
  const select = h('select', {
    class: 'landing-select posture-select', attrs: { 'aria-label': 'Review posture' },
    on: { change: (event) => onChange(event.target.value) },
  }, [...POSTURE_LABELS.entries()].map(([posture, label]) => h('option', { value: posture }, label)));
  select.value = value || 'auto-review';
  return select;
}
