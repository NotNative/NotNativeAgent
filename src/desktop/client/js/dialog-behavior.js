// SPDX-License-Identifier: Apache-2.0
const CONFIRM_DIALOG_TYPES = new Set([
  'deleteSession', 'bulkDeleteSessions', 'deleteFolder', 'removeWorktree', 'revertMessage',
]);

const renderStates = new WeakMap();

export function dialogIdentity(dialog) {
  if (!dialog || typeof dialog !== 'object') return '';
  const parts = [
    dialog.type, dialog.mode, dialog.sessionId, dialog.folderId,
    dialog.projectId, dialog.itemIndex, dialog.boundaryId,
  ];
  return parts.filter((part) => part !== undefined && part !== null).join(':');
}

export function beginDialogRender(root, dialog) {
  if (!dialog) return null;
  const existing = renderStates.get(root);
  if (existing) return existing;
  const active = globalThis.document?.activeElement ?? null;
  const inside = Boolean(root && active && root.contains?.(active));
  const state = {
    returnFocus: active && !inside ? active : null,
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
  return true;
}

export function finishDialogRender(root) {
  const state = renderStates.get(root);
  if (!state) return false;
  renderStates.delete(root);
  const target = state.returnFocus;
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
  const field = overlay.querySelector?.('input, textarea, select');
  if (field) return field;
  return overlay.querySelector?.('.dialog-footer .button.ghost')
    ?? overlay.querySelector?.('.dialog-footer button')
    ?? overlay.querySelector?.('.dialog-head button');
}

export function captureDialogFocus() {
  const active = globalThis.document?.activeElement ?? null;
  const key = active?.dataset?.dialogFocus ?? null;
  if (!key) return null;
  return {
    key,
    selectionStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    selectionEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

export function restoreDialogFocus(root, state) {
  if (!root || !state?.key) return false;
  const target = root.querySelector?.(`[data-dialog-focus="${state.key}"]`);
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
    return item.disabled !== true
      && (disabled === null || disabled === undefined)
      && (hidden === null || hidden === undefined)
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
