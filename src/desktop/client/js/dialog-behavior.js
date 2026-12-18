// SPDX-License-Identifier: Apache-2.0
const CONFIRM_DIALOG_TYPES = new Set([
  'deleteSession', 'bulkDeleteSessions', 'deleteFolder', 'removeWorktree', 'revertMessage',
  'discardDraft', 'fileDiscard',
]);

const renderStates = new WeakMap();

export function dialogIdentity(dialog) {
  if (!dialog || typeof dialog !== 'object') return '';
  const parts = [
    dialog.type, dialog.mode, dialog.sessionId, dialog.folderId,
    dialog.projectId, dialog.itemIndex, dialog.boundaryId, dialog.draftId, dialog.path,
  ];
  return parts.filter((part) => part !== undefined && part !== null).join(':');
}

function attributeSelector(name, value) {
  const escaped = String(value).replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
  return `[${name}="${escaped}"]`;
}

function dialogFocusDescriptor(element) {
  if (!element) return null;
  const id = element.id || element.getAttribute?.('id');
  if (id) return { id };
  const focusKey = element.dataset?.focusKey ?? element.getAttribute?.('data-focus-key');
  if (focusKey) return { focusKey };
  const ariaLabel = element.getAttribute?.('aria-label');
  if (ariaLabel) return { ariaLabel };
  const title = element.getAttribute?.('title');
  if (title) return { title };
  const className = typeof element.className === 'string' ? element.className.trim() : '';
  if (!className) return null;
  const text = String(element.textContent ?? '').trim().slice(0, 120);
  return { className, text };
}

function findDialogReturnFocus(descriptor) {
  const doc = globalThis.document;
  if (!doc || !descriptor) return null;
  let selector = null;
  if (descriptor.id) selector = attributeSelector('id', descriptor.id);
  else if (descriptor.focusKey) selector = attributeSelector('data-focus-key', descriptor.focusKey);
  else if (descriptor.ariaLabel) selector = attributeSelector('aria-label', descriptor.ariaLabel);
  else if (descriptor.title) selector = attributeSelector('title', descriptor.title);
  if (selector) return doc.querySelector?.(selector) ?? null;
  if (!descriptor.className || typeof doc.querySelectorAll !== 'function') return null;
  const classSelector = descriptor.className.split(/\s+/u).filter(Boolean)
    .map((name) => `.${name.replace(/[^A-Za-z0-9_-]/gu, '\\$&')}`).join('');
  if (!classSelector) return null;
  const candidates = Array.from(doc.querySelectorAll(classSelector));
  return candidates.find((candidate) => String(candidate.textContent ?? '').trim() === descriptor.text) ?? null;
}

export function beginDialogRender(root, dialog) {
  if (!dialog) return null;
  const existing = renderStates.get(root);
  if (existing) return existing;
  const active = globalThis.document?.activeElement ?? null;
  const inside = Boolean(root && active && root.contains?.(active));
  const state = {
    returnFocus: active && !inside ? active : null,
    returnDescriptor: active && !inside ? dialogFocusDescriptor(active) : null,
    identity: null,
  };
  renderStates.set(root, state);
  return state;
}

export function shouldApplyInitialFocus(state, dialog) {
  if (!state) return false;
  const identity = dialogIdentity(dialog);
  if (state.identity === identity) return false;
  state.identity = identity;
  state.lastFocus = null;
  return true;
}

export function finishDialogRender(root) {
  const state = renderStates.get(root);
  if (!state) return false;
  renderStates.delete(root);
  let target = state.returnFocus;
  if (!target || target.isConnected === false) target = findDialogReturnFocus(state.returnDescriptor);
  if (!target || target.isConnected === false) return false;
  target.focus?.({ preventScroll: true });
  return true;
}

export function initialDialogFocusTarget(overlay, dialog) {
  if (!overlay) return null;
  if (dialog?.type && CONFIRM_DIALOG_TYPES.has(dialog.type)) {
    return overlay.querySelector?.('.dialog-footer .button.ghost')
      ?? overlay.querySelector?.('.dialog-footer button');
  }
  if (dialog?.type === 'settings' || dialog?.type === 'scheduled') {
    return overlay.querySelector?.('.dialog-head button');
  }
  const field = dialogFocusableItems(overlay)
    .find((item) => ['INPUT', 'TEXTAREA', 'SELECT'].includes(String(item.tagName).toUpperCase()));
  if (field) return field;
  return overlay.querySelector?.('.dialog-footer .button.ghost')
    ?? overlay.querySelector?.('.dialog-footer button')
    ?? overlay.querySelector?.('.dialog-head button');
}

function dialogSelection(active) {
  return {
    selectionStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    selectionEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

export function captureDialogFocus(root = null) {
  const active = globalThis.document?.activeElement ?? null;
  if (!active) return null;
  const key = active?.dataset?.dialogFocus ?? null;
  if (key) return { key, ...dialogSelection(active) };
  if (!root || typeof root.contains !== 'function' || !root.contains(active)) return null;
  if (active.classList?.contains?.('dialog-card')) return { card: true };
  const card = root.querySelector?.('.dialog-card') ?? root;
  const index = dialogFocusableItems(card).indexOf(active);
  if (index < 0) return { card: true };
  return { ordinal: index, ...dialogSelection(active) };
}

export function restoreDialogFocus(root, state) {
  if (!root || !state) return false;
  let target = null;
  if (state.key) {
    target = root.querySelector?.(`[data-dialog-focus="${state.key}"]`);
    if (!target || target.disabled === true) return false;
  } else if (Number.isInteger(state.ordinal)) {
    const card = root.querySelector?.('.dialog-card') ?? root;
    const items = dialogFocusableItems(card);
    target = items.length === 0 ? card : items[Math.min(state.ordinal, items.length - 1)] ?? null;
  } else if (state.card === true) {
    target = root.querySelector?.('.dialog-card') ?? null;
  } else {
    return false;
  }
  if (!target || target.disabled === true) return false;
  target.focus?.({ preventScroll: true });
  if (state.selectionStart !== null && typeof target.setSelectionRange === 'function') {
    target.setSelectionRange(state.selectionStart, state.selectionEnd ?? state.selectionStart);
  }
  return true;
}

export function dialogFocusableItems(card) {
  const items = card?.querySelectorAll?.('button, input, select, textarea, a, [tabindex]') ?? [];
  return Array.from(items).filter((item) => {
    const disabled = item.getAttribute?.('disabled');
    const hidden = item.getAttribute?.('hidden');
    const type = item.getAttribute?.('type');
    return item.disabled !== true
      && (disabled === null || disabled === undefined)
      && (hidden === null || hidden === undefined)
      && type !== 'hidden'
      && item.getAttribute?.('aria-hidden') !== 'true'
      && item.tabIndex !== -1;
  });
}

export function trapDialogFocus(event, card) {
  if (!event || event.key !== 'Tab') return false;
  const items = dialogFocusableItems(card);
  if (items.length === 0) {
    event.preventDefault?.();
    card?.focus?.();
    return true;
  }
  const active = globalThis.document?.activeElement ?? null;
  const index = items.indexOf(active);
  if (event.shiftKey === true) {
    if (index <= 0) {
      event.preventDefault?.();
      items[items.length - 1]?.focus?.({ preventScroll: true });
      return true;
    }
    return false;
  }
  if (index === -1 || index === items.length - 1) {
    event.preventDefault?.();
    items[0]?.focus?.({ preventScroll: true });
    return true;
  }
  return false;
}

// Why: the command palette can open above a dialog. Tab must stay in the topmost
// modal card so keyboard focus never escapes behind the dimmed layer.
export function trapTopModalFocus(event, options = {}) {
  if (!event || event.key !== 'Tab') return false;
  if (options.paletteCard) return trapDialogFocus(event, options.paletteCard);
  if (options.dialogCard) return trapDialogFocus(event, options.dialogCard);
  return false;
}

export function startDialogBusy(app, dialog) {
  if (dialog?.busy === true) return false;
  if (dialog) {
    dialog.busy = true;
    app.renderDialogs?.();
  }
  return true;
}

export function finishDialogBusy(app, dialog) {
  if (!dialog || dialog.busy !== true) return;
  dialog.busy = false;
  app.renderDialogs?.();
}
