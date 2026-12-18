// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount } from './dom.js';
import { renderSettingsDialog } from './settings.js';
import { renderScheduledDialog } from './scheduled.js';
import { messagePreview } from './message-actions.js';
import { renderDiagnosticsDialog } from './diagnostics.js';
import { renderShortcutsHelpBody } from './shortcuts-settings.js';
import { folderProjectId, folderSelectChoices, folderPath, folderSubtreeIds } from './folders-model.js';
import {
  PROJECT_COLOR_PRESETS, PROJECT_ICON_CHOICES, normalizeProjectColor, normalizeProjectIcon,
} from './project-appearance.js';
import {
  beginDialogRender, captureDialogFocus, finishDialogRender, initialDialogFocusTarget,
  restoreDialogFocus, shouldApplyInitialFocus, trapDialogFocus,
} from './dialog-behavior.js';

export function renderDialogs(root, app) {
  const dialog = app.state.dialogs;
  if (!dialog) {
    finishDialogRender(root);
    mount(root);
    root.classList.add('empty');
    return;
  }
  root.classList.remove('empty');
  let content;
  if (dialog.type === 'addProject') content = renderAddProject(app);
  else if (dialog.type === 'editProject') content = renderEditProjectDialog(app, dialog);
  else if (dialog.type === 'rename') content = renderRename(app, dialog);
  else if (dialog.type === 'deleteSession') content = renderDeleteSession(app, dialog);
  else if (dialog.type === 'bulkDeleteSessions') content = renderBulkDeleteSessions(app, dialog);
  else if (dialog.type === 'revertMessage') content = renderRevertMessageDialog(app, dialog);
  else if (dialog.type === 'discardDraft') content = renderDiscardDraft(app, dialog);
  else if (dialog.type === 'fileDiscard') content = renderFileDiscardDialog(app, dialog);
  else if (dialog.type === 'newFile') content = renderNewFile(app, dialog);
  else if (dialog.type === 'folder') content = renderFolderDialog(app, dialog);
  else if (dialog.type === 'moveFolder') content = renderMoveFolderDialog(app, dialog);
  else if (dialog.type === 'deleteFolder') content = renderDeleteFolder(app, dialog);
  else if (dialog.type === 'createWorktree') content = renderCreateWorktreeDialog(app, dialog);
  else if (dialog.type === 'removeWorktree') content = renderRemoveWorktreeDialog(app, dialog);
  else if (dialog.type === 'settings') content = renderSettingsDialog(app, dialog);
  else if (dialog.type === 'scheduled') content = renderScheduledDialog(app, dialog);
  else if (dialog.type === 'diagnostics') content = renderDiagnosticsDialog(app, dialog);
  else if (dialog.type === 'shortcutHelp') content = renderShortcutHelpDialog(app);
  else content = null;
  if (!content) {
    mount(root);
    return;
  }
  const renderState = beginDialogRender(root, dialog);
  const initialFocus = shouldApplyInitialFocus(renderState, dialog);
  let previousFocus = null;
  if (!initialFocus) {
    previousFocus = captureDialogFocus(root);
    if ((!previousFocus || previousFocus.card === true) && renderState?.lastFocus) {
      previousFocus = renderState.lastFocus;
    } else if (previousFocus && previousFocus.card !== true && renderState) {
      renderState.lastFocus = previousFocus;
    }
  }
  const overlay = h('div', {
    class: 'dialog-overlay', attrs: { role: 'presentation' },
    on: { mousedown: (event) => {
      if (event.target === overlay && !dialog.locked && dialog.busy !== true) app.actions.closeDialog();
    } },
  }, content);
  mount(root, overlay);
  overlay.addEventListener?.('keydown', (event) => trapDialogFocus(event, content));
  if (initialFocus) {
    const target = initialDialogFocusTarget(overlay, dialog);
    target?.focus?.({ preventScroll: true });
  } else if (!restoreDialogFocus(root, previousFocus)) {
    const target = initialDialogFocusTarget(overlay, dialog);
    target?.focus?.({ preventScroll: true });
  }
}

function dialogShell(title, body, footer, options = {}) {
  const busy = options.busy === true;
  return h('div', {
    class: `dialog-card ${options.wide ? 'wide' : ''} ${options.className ?? ''}`.trim(),
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabindex: '-1' },
  },
  h('div', { class: 'dialog-head' },
    h('h2', null, title),
    h('button', {
      class: 'icon-button', type: 'button', disabled: busy, attrs: { 'aria-label': 'Close dialog' },
      on: { click: () => options.onClose?.() },
    }, icon('x', 16))),
  h('div', { class: 'dialog-body' }, body),
  footer ? h('div', { class: 'dialog-footer' }, footer) : null);
}

function renderShortcutHelpDialog(app) {
  return dialogShell('Keyboard shortcuts', renderShortcutsHelpBody(app), [
    h('button', { class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() } }, 'Close'),
    h('button', {
      class: 'button secondary', type: 'button',
      on: { click: () => app.actions.openShortcutSettings() },
    }, icon('keyboard', 14), 'Customize shortcuts'),
  ], { onClose: () => app.actions.closeDialog() });
}

function renderAddProject(app) {
  const directory = h('input', {
    class: 'input', type: 'text', placeholder: 'C:\\path\\to\\project',
    attrs: { 'aria-label': 'Project folder path', name: 'directory', autocomplete: 'off' },
  });
  const name = h('input', {
    class: 'input', type: 'text', placeholder: 'Optional display name',
    attrs: { 'aria-label': 'Project display name', name: 'name', autocomplete: 'off' },
  });
  const form = h('form', {
    class: 'form-stack',
    on: {
      submit: (event) => {
        event.preventDefault();
        void app.actions.addProject(directory.value.trim(), name.value.trim());
      },
    },
  },
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Folder path'),
    directory, h('span', { class: 'field-hint' }, 'A trusted local directory. NNA can read and edit files inside it.')),
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Name'), name),
  h('button', { class: 'visually-hidden', type: 'submit' }, 'Add'));
  return dialogShell('Add project folder', form, [
    h('button', { class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button primary', type: 'button',
      on: { click: () => {
        void app.actions.addProject(directory.value.trim(), name.value.trim());
      } },
    }, 'Trust and add'),
  ], { onClose: () => app.actions.closeDialog() });
}

function renderEditProjectDialog(app, dialog) {
  const project = app.state.projects.find((item) => item.id === dialog.projectId);
  if (!project) return null;
  let selectedIcon = normalizeProjectIcon(dialog.icon);
  let selectedColor = normalizeProjectColor(dialog.color);
  const preview = h('span', { class: 'project-edit-preview-icon' });
  const previewName = h('strong', null, dialog.name ?? project.name);
  const updatePreview = () => {
    const iconElement = icon(selectedIcon ?? 'folder', 22);
    if (selectedColor) {
      iconElement.style.color = selectedColor;
    }
    mount(preview, iconElement);
  };
  const nameInput = h('input', {
    class: 'input', type: 'text', value: dialog.name ?? '', maxlength: '120', placeholder: project.name,
    attrs: { 'aria-label': 'Project display name', name: 'name', autocomplete: 'off' },
    on: {
      input: (event) => {
        previewName.textContent = event.target.value.trim() || project.name;
      },
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.saveProjectDialog(nameInput.value, selectedIcon, selectedColor);
        }
      },
    },
  });
  const colorButtons = [];
  const selectColor = (value) => {
    selectedColor = normalizeProjectColor(value);
    updateChoiceSelection(colorButtons, selectedColor);
    updatePreview();
  };
  for (const option of [{ value: null, label: 'No color' }, ...PROJECT_COLOR_PRESETS]) {
    const button = h('button', {
      class: 'project-swatch project-swatch-none', type: 'button',
      title: option.label, attrs: { 'aria-label': option.label, 'aria-pressed': 'false' },
      on: { click: () => selectColor(option.value) },
    });
    if (option.value) {
      button.classList.remove('project-swatch-none');
      button.style.backgroundColor = option.value;
    }
    colorButtons.push({ value: option.value, button });
  }
  const colorGrid = h('div', { class: 'project-color-grid', attrs: { role: 'group', 'aria-label': 'Project color' } },
    colorButtons.map((entry) => entry.button));
  const iconButtons = [];
  const selectIcon = (value) => {
    selectedIcon = normalizeProjectIcon(value);
    updateChoiceSelection(iconButtons, selectedIcon);
    updatePreview();
  };
  const iconOptions = [{ key: null, label: 'Default folder' }, ...PROJECT_ICON_CHOICES];
  for (const option of iconOptions) {
    const button = h('button', {
      class: 'project-icon-choice', type: 'button', title: option.label,
      attrs: { 'aria-label': `Icon: ${option.label}`, 'aria-pressed': 'false' },
      on: { click: () => selectIcon(option.key) },
    }, icon(option.key ?? 'folder', 16));
    iconButtons.push({ value: option.key, button });
  }
  const iconGrid = h('div', { class: 'project-icon-grid', attrs: { role: 'group', 'aria-label': 'Project icon' } },
    iconButtons.map((entry) => entry.button));
  selectColor(selectedColor);
  selectIcon(selectedIcon);
  return dialogShell('Customize project',
    h('div', { class: 'form-stack' },
      h('div', { class: 'project-edit-preview' }, preview,
        h('div', { class: 'project-edit-preview-text' }, previewName,
          h('span', { class: 'muted small' }, project.directory))),
      h('label', { class: 'field' },
        h('span', { class: 'field-label' }, 'Display name'), nameInput),
      h('div', { class: 'field' },
        h('span', { class: 'field-label' }, 'Color'),
        colorGrid,
        h('span', { class: 'field-hint' }, 'Color tints the project icon in the sidebar and settings.')),
      h('div', { class: 'field' },
        h('span', { class: 'field-label' }, 'Icon'),
        iconGrid,
        h('span', { class: 'field-hint' }, 'Choose a bounded icon key or keep the default folder icon.'))),
    [
      h('button', { class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
      h('button', {
        class: 'button primary', type: 'button',
        on: { click: () => {
          void app.actions.saveProjectDialog(nameInput.value, selectedIcon, selectedColor);
        } },
      }, 'Save changes'),
    ], { onClose: () => app.actions.closeDialog() });
}

function updateChoiceSelection(entries, value) {
  for (const entry of entries) {
    const active = entry.value === value;
    entry.button.classList.toggle('selected', active);
    entry.button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function renderRename(app, dialog) {
  const busy = dialog.busy === true;
  const input = h('input', {
    class: 'input', type: 'text', value: dialog.title ?? '', maxlength: '200', disabled: busy,
    attrs: { 'aria-label': 'Session title', name: 'title', autocomplete: 'off' },
    on: {
      input: (event) => {
        dialog.title = event.target.value;
      },
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.renameSession(dialog.sessionId, input.value.trim());
        }
      },
    },
  });
  return dialogShell('Rename session', h('label', { class: 'field' },
    h('span', { class: 'field-label' }, 'Title'), input), [
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button primary', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.renameSession(dialog.sessionId, input.value.trim());
      } },
    }, 'Rename'),
  ], { onClose: () => app.actions.closeDialog(), busy });
}

function renderNewFile(app, dialog) {
  const input = h('input', {
    class: 'input', type: 'text', placeholder: 'notes.md',
    attrs: { 'aria-label': 'New file name', name: 'name' },
    on: {
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.createNewFile(input.value.trim());
        }
      },
    },
  });
  const prefix = dialog.directory ? `${dialog.directory}/` : '';
  return dialogShell('New file', h('label', { class: 'field' },
    h('span', { class: 'field-label' }, `Path in workspace · ${prefix}`),
    input, h('span', { class: 'field-hint' }, 'Creates an empty text file inside the current folder.')),
  [
    h('button', { class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button primary', type: 'button',
      on: { click: () => {
        void app.actions.createNewFile(input.value.trim());
      } },
    }, 'Create file'),
  ], { onClose: () => app.actions.closeDialog() });
}

function renderFolderDialog(app, dialog) {
  const editing = dialog.mode === 'rename';
  const input = h('input', {
    class: 'input', type: 'text', value: dialog.name ?? '', maxlength: '80',
    placeholder: 'Folder name',
    attrs: { 'aria-label': 'Folder name', name: 'name', autocomplete: 'off' },
    on: {
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.saveFolderDialog(input.value, parentSelect ? parentSelect.value || null : undefined);
        }
      },
    },
  });
  let parentSelect = null;
  let parentField = null;
  const scope = editing ? null : folderProjectId(dialog);
  const project = scope ? (app.state.projects ?? []).find((item) => item.id === scope) : null;
  if (!editing) {
    parentSelect = h('select', {
      class: 'input', attrs: { 'aria-label': 'Parent folder', name: 'parentId' },
    });
    parentSelect.appendChild(h('option', { value: '' }, 'Top level'));
    for (const choice of folderSelectChoices(app.state.folders ?? [], new Set(), scope)) {
      parentSelect.appendChild(h('option', { value: choice.id }, choice.label));
    }
    parentSelect.value = dialog.parentId ?? '';
    parentField = h('label', { class: 'field' },
      h('span', { class: 'field-label' }, 'Parent folder'),
      parentSelect,
      h('span', { class: 'field-hint' }, 'Nested folders appear under their parent in the sidebar.'));
  }
  const submit = () => {
    void app.actions.saveFolderDialog(input.value, parentSelect ? parentSelect.value || null : undefined);
  };
  const title = editing ? 'Rename folder' : (scope ? `New folder in ${project?.name ?? 'project'}` : 'New folder');
  const hint = scope
    ? 'Project folders group sessions from this project in the sidebar.'
    : 'Folders group sessions in the sidebar. Session files and history are not changed.';
  return dialogShell(title,
    h('div', { class: 'form-stack' },
      h('label', { class: 'field' },
        h('span', { class: 'field-label' }, 'Name'),
        input,
        h('span', { class: 'field-hint' }, hint)),
      parentField),
    [
      h('button', { class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
      h('button', { class: 'button primary', type: 'button', on: { click: submit } }, editing ? 'Save name' : 'Create folder'),
    ], { onClose: () => app.actions.closeDialog() });
}

function renderMoveFolderDialog(app, dialog) {
  const folders = app.state.folders ?? [];
  const subtree = folderSubtreeIds(folders, dialog.folderId);
  const folder = folders.find((item) => item.id === dialog.folderId);
  const scope = folderProjectId(folder);
  const select = h('select', {
    class: 'input', attrs: { 'aria-label': 'New parent folder', name: 'parentId' },
  });
  select.appendChild(h('option', { value: '' }, 'Top level'));
  for (const choice of folderSelectChoices(folders, subtree, scope)) {
    select.appendChild(h('option', { value: choice.id }, choice.label));
  }
  select.value = dialog.parentId ?? '';
  const currentPath = folderPath(folders, dialog.folderId);
  const submit = () => {
    void app.actions.saveMoveFolderDialog(select.value || null);
  };
  return dialogShell('Move folder',
    h('div', { class: 'form-stack' },
      h('p', { class: 'muted' }, `“${currentPath || dialog.name}” keeps its sessions and moves under the chosen folder.`),
      h('label', { class: 'field' },
        h('span', { class: 'field-label' }, 'Parent folder'),
        select,
        h('span', { class: 'field-hint' }, 'The folder and its subfolders cannot be chosen as their own parent.')),
    ),
    [
      h('button', { class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
      h('button', { class: 'button primary', type: 'button', on: { click: submit } }, 'Move folder'),
    ], { onClose: () => app.actions.closeDialog() });
}

function renderDeleteFolder(app, dialog) {
  const busy = dialog.busy === true;
  const count = Number.isSafeInteger(dialog.count) ? dialog.count : 0;
  const childCount = Number.isSafeInteger(dialog.childCount) ? dialog.childCount : 0;
  const sessionNote = count === 0
    ? 'The folder is empty.'
    : `${count} ${count === 1 ? 'session returns' : 'sessions return'} to their usual sidebar sections.`;
  const childNote = childCount === 0
    ? null
    : `${childCount} nested ${childCount === 1 ? 'folder is' : 'folders are'} also removed.`;
  return dialogShell('Delete folder?', h('div', { class: 'confirm-body' },
    icon('trash', 22),
    h('p', null, `“${dialog.name}” will be removed from the sidebar. Session files and history are not changed.`),
    h('p', { class: 'muted' }, childNote ? `${sessionNote} ${childNote}` : sessionNote)), [
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button danger', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.deleteFolder(dialog.folderId);
      } },
    }, icon('trash', 14), 'Delete folder'),
  ], { onClose: () => app.actions.closeDialog(), busy });
}

function renderCreateWorktreeDialog(app, dialog) {
  const input = h('input', {
    class: 'input', type: 'text', maxlength: '120', placeholder: 'nna/auto-branch',
    attrs: { 'aria-label': 'Worktree branch name', name: 'branch', autocomplete: 'off' },
    on: {
      keydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void app.actions.createSessionWorktree(dialog.sessionId, input.value.trim());
        }
      },
    },
  });
  return dialogShell('Create Git worktree', h('div', { class: 'form-stack' },
    h('p', { class: 'muted' }, 'Creates a new branch from the repository HEAD in a managed worktree under the NNA data folder. This workspace stays fixed for the session.'),
    h('label', { class: 'field' },
      h('span', { class: 'field-label' }, 'Branch name (optional)'),
      input,
      h('span', { class: 'field-hint' }, 'Leave blank to use nna/<session id>. The branch must not already exist.'))),
  [
    h('button', { class: 'button ghost', type: 'button', on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button primary', type: 'button',
      on: { click: () => {
        void app.actions.createSessionWorktree(dialog.sessionId, input.value.trim());
      } },
    }, icon('git', 14), 'Create worktree'),
  ], { onClose: () => app.actions.closeDialog() });
}

function renderRemoveWorktreeDialog(app, dialog) {
  const worktree = dialog.worktree ?? {};
  const busy = dialog.busy === true;
  const force = h('input', {
    type: 'checkbox', checked: dialog.force === true, disabled: busy,
    attrs: { 'aria-label': 'Discard uncommitted changes' },
    on: {
      change: (event) => {
        dialog.force = event.target.checked === true;
      },
    },
  });
  const deleteBranch = h('input', {
    type: 'checkbox', checked: dialog.deleteBranch === true, disabled: busy,
    attrs: { 'aria-label': 'Delete branch if merged' },
    on: {
      change: (event) => {
        dialog.deleteBranch = event.target.checked === true;
      },
    },
  });
  return dialogShell('Remove worktree?', h('div', { class: 'form-stack' },
    h('p', null, `“${dialog.title ?? 'Session'}” will move back to its project folder.`),
    h('p', { class: 'muted' }, `${worktree.branch ?? 'branch'} · ${worktree.path ?? ''}`),
    h('label', { class: 'check-row' }, force, h('span', null, 'Discard uncommitted changes')),
    h('label', { class: 'check-row' }, deleteBranch, h('span', null, 'Delete NNA-created branch if merged'))),
  [
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button danger', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.removeSessionWorktree(dialog.sessionId, {
          force: force.checked === true, deleteBranch: deleteBranch.checked === true,
        });
      } },
    }, icon('trash', 14), 'Remove worktree'),
  ], { onClose: () => app.actions.closeDialog(), busy });
}

function renderRevertMessageDialog(app, dialog) {
  const busy = dialog.busy === true;
  const data = app.state.sessionData?.get?.(dialog.sessionId);
  const preview = messagePreview(data, dialog.itemIndex);
  return dialogShell('Revert to this message?', h('div', { class: 'confirm-body' },
    icon('undo', 22),
    h('p', null, 'This turn and every later turn will be reverted in this session. The reverted turns stay in the session journal and can be restored afterward.'),
    preview ? h('p', { class: 'muted revert-preview' }, `“${preview}”`) : null), [
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button primary', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.confirmRevertFromMessage(dialog.sessionId, dialog.itemIndex);
      } },
    }, icon('undo', 14), 'Revert to here'),
  ], { onClose: () => app.actions.closeDialog(), busy });
}

function renderBulkDeleteSessions(app, dialog) {
  const busy = dialog.busy === true;
  const count = Number.isSafeInteger(dialog.count) ? dialog.count : 0;
  const noun = count === 1 ? 'session' : 'sessions';
  const pronoun = count === 1 ? 'it' : 'them';
  return dialogShell('Delete sessions?', h('div', { class: 'confirm-body' },
    icon('trash', 22),
    h('p', null, `${count} ${noun} will be moved to Recently deleted. You can restore ${pronoun} later.`),
    h('p', { class: 'muted' }, 'Project folders and files are not changed.')), [
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button danger', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.bulkDelete();
      } },
    }, icon('trash', 14), `Delete ${noun}`),
  ], { onClose: () => app.actions.closeDialog(), busy });
}

function renderDeleteSession(app, dialog) {
  const busy = dialog.busy === true;
  return dialogShell('Delete session?', h('div', { class: 'confirm-body' },
    icon('trash', 22),
    h('p', null, `“${dialog.title}” will be moved to Recently deleted in the sidebar. You can restore it later.`),
    h('p', { class: 'muted' }, 'The project folder and its files are not changed.')), [
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button danger', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.deleteSession(dialog.sessionId);
      } },
    }, icon('trash', 14), 'Delete session'),
  ], { onClose: () => app.actions.closeDialog(), busy });
}

function renderDiscardDraft(app, dialog) {
  const busy = dialog.busy === true;
  return dialogShell('Discard draft?', h('div', { class: 'confirm-body' },
    icon('trash', 22),
    h('p', null, 'The draft prompt, goal, attachments, and references will be removed permanently.'),
    h('p', { class: 'muted' }, 'Unlike deleting a session, a discarded draft is not kept in Recently deleted.')), [
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button danger', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.confirmDiscardDraft();
      } },
    }, icon('trash', 14), 'Discard draft'),
  ], { onClose: () => app.actions.closeDialog(), busy });
}

function renderFileDiscardDialog(app, dialog) {
  const busy = dialog.busy === true;
  const path = typeof dialog.path === 'string' ? dialog.path : 'this file';
  return dialogShell('Discard unsaved changes?', h('div', { class: 'confirm-body' },
    icon('alert', 22),
    h('p', { class: 'file-discard-path', title: path }, `Unsaved edits to ${path} will be lost.`),
    h('p', { class: 'muted' }, 'Save before continuing to keep your changes.')), [
    h('button', { class: 'button ghost', type: 'button', disabled: busy, on: { click: () => app.actions.closeDialog() } }, 'Cancel'),
    h('button', {
      class: 'button danger', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.confirmFileDiscard();
      } },
    }, icon('alert', 14), 'Discard changes'),
    h('button', {
      class: 'button primary', type: 'button', disabled: busy,
      attrs: { 'aria-busy': busy ? 'true' : null },
      on: { click: () => {
        void app.actions.saveAndContinueFile();
      } },
    }, 'Save & continue'),
  ], { onClose: () => app.actions.closeDialog(), busy });
}
