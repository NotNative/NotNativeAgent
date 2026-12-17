// SPDX-License-Identifier: Apache-2.0
import { mount } from './dom.js';
import { isComposingKeyEvent } from './shortcuts.js';

export function enabledMenuItems(menu) {
  const items = menu?.querySelectorAll?.('.session-menu-item') ?? [];
  return Array.from(items).filter((item) => (
    item.disabled !== true && item.getAttribute?.('aria-disabled') !== 'true'
  ));
}

export function menuFocusIndex(count, current, move) {
  if (count <= 0) return -1;
  if (move === 'first') return 0;
  if (move === 'last') return count - 1;
  if (move === 'next') return current < 0 || current >= count - 1 ? 0 : current + 1;
  if (move === 'previous') return current <= 0 ? count - 1 : current - 1;
  return current;
}

export function handleMenuKeydown(event, menu, closeMenu) {
  if (!event || isComposingKeyEvent(event)) return false;
  if (event.key === 'Escape') {
    event.preventDefault?.();
    event.stopPropagation?.();
    closeMenu?.();
    return true;
  }
  const move = menuNavigationMove(event);
  if (!move) return false;
  const items = enabledMenuItems(menu);
  if (items.length === 0) return false;
  event.preventDefault?.();
  const active = globalThis.document?.activeElement ?? null;
  const index = menuFocusIndex(items.length, items.indexOf(active), move);
  items[index]?.focus?.({ preventScroll: true });
  return true;
}

export function createMenuController(options = {}) {
  const getRoot = options.root ?? (() => null);
  const getDocument = options.document ?? (() => globalThis.document);
  let trigger = null;
  let returnFocus = null;

  function close(closeOptions = {}) {
    const root = getRoot();
    const hadMenu = Boolean(root?.firstChild);
    if (hadMenu) mount(root);
    const previousTrigger = trigger;
    const target = returnFocus;
    trigger = null;
    returnFocus = null;
    if (previousTrigger?.setAttribute) previousTrigger.setAttribute('aria-expanded', 'false');
    if (hadMenu && closeOptions.restoreFocus !== false && target?.isConnected !== false) {
      target?.focus?.({ preventScroll: true });
    }
    return hadMenu;
  }

  function open(menu, anchor) {
    const root = getRoot();
    if (!root) return [];
    close({ restoreFocus: false });
    mount(root, menu);
    if (anchor?.setAttribute) {
      anchor.setAttribute('aria-haspopup', 'menu');
      anchor.setAttribute('aria-expanded', 'true');
    }
    trigger = anchor ?? null;
    returnFocus = trigger ?? getDocument()?.activeElement ?? null;
    menu.addEventListener?.('keydown', (event) => {
      handleMenuKeydown(event, menu, () => close());
    });
    const items = enabledMenuItems(menu);
    items[0]?.focus?.({ preventScroll: true });
    return items;
  }

  function isOpen() {
    return Boolean(getRoot()?.firstChild);
  }

  return { open, close, isOpen };
}

function menuNavigationMove(event) {
  if (event.key === 'ArrowDown') return 'next';
  if (event.key === 'ArrowUp') return 'previous';
  if (event.key === 'Home') return 'first';
  if (event.key === 'End') return 'last';
  if (event.ctrlKey !== true || event.metaKey === true || event.altKey === true || event.shiftKey === true) {
    return null;
  }
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
  if (key === 'n') return 'next';
  if (key === 'p') return 'previous';
  return null;
}
