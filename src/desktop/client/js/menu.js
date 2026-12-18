// SPDX-License-Identifier: Apache-2.0
import { mount } from './dom.js';
import { isComposingKeyEvent } from './shortcuts.js';

export function menuPointFromEvent(event) {
  const x = event?.clientX;
  const y = event?.clientY;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

export function handleRowContextMenu(event, openMenu) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  openMenu(menuPointFromEvent(event));
}

export function positionMenuElement(menu, anchor, fallbackHeight, point = null) {
  const width = Math.min(menu.offsetWidth || 224, Math.max(0, window.innerWidth - 16));
  const height = Math.min(menu.offsetHeight || fallbackHeight, Math.max(0, window.innerHeight - 16));
  const rect = anchor?.getBoundingClientRect?.() ?? { left: 8, top: 8, bottom: 8 };
  const position = menuPosition({
    anchorRect: rect,
    point,
    width,
    height,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  });
  menu.style.left = `${position.left}px`;
  menu.style.top = `${position.top}px`;
}

export function menuPosition(options = {}) {
  const margin = 8;
  const gap = 6;
  const viewportWidth = Number.isFinite(options.viewportWidth) ? options.viewportWidth : 0;
  const viewportHeight = Number.isFinite(options.viewportHeight) ? options.viewportHeight : 0;
  const width = Number.isFinite(options.width) && options.width > 0 ? options.width : 224;
  const height = Number.isFinite(options.height) && options.height > 0 ? options.height : 0;
  const maxLeft = Math.max(margin, viewportWidth - width - margin);
  const maxTop = Math.max(margin, viewportHeight - height - margin);
  const point = options.point ?? null;
  if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
    const left = clampMenuValue(point.x, margin, maxLeft);
    const below = point.y + gap;
    const top = below + height + margin > viewportHeight
      ? clampMenuValue(point.y - height - gap, margin, maxTop)
      : clampMenuValue(below, margin, maxTop);
    return { left, top };
  }
  const anchor = options.anchorRect ?? {};
  const anchorLeft = Number.isFinite(anchor.left) ? anchor.left : margin;
  const anchorTop = Number.isFinite(anchor.top) ? anchor.top : margin;
  const anchorBottom = Number.isFinite(anchor.bottom) ? anchor.bottom : anchorTop;
  const left = clampMenuValue(anchorLeft, margin, maxLeft);
  const below = anchorBottom + gap;
  const top = below + height + margin > viewportHeight
    ? clampMenuValue(anchorTop - height - gap, margin, maxTop)
    : clampMenuValue(below, margin, maxTop);
  return { left, top };
}

function clampMenuValue(value, minimum, maximum) {
  return Math.min(Math.max(minimum, value), maximum);
}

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
