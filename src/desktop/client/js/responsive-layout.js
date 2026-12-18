// SPDX-License-Identifier: Apache-2.0
export const SIDEBAR_DRAWER_MAX_WIDTH = 900;

// Why: CSS moves the sidebar off-canvas at this width, so drawer state, inert
// behavior, focus handoff, and panel mutual exclusion must follow the same breakpoint.
export function isSidebarDrawerViewport(width) {
  return Number.isFinite(width) && width <= SIDEBAR_DRAWER_MAX_WIDTH;
}

export function sidebarDrawerPresentation(width, mobileOpen) {
  const drawer = isSidebarDrawerViewport(width);
  const open = drawer && mobileOpen === true;
  return { drawer, open, hidden: drawer && !open };
}

export function applySidebarDrawerPresentation(elements = {}, presentation = {}) {
  const { layout, sidebar, menuButton } = elements;
  layout?.classList?.toggle?.('sidebar-open', presentation.open === true);
  if (sidebar) {
    if (presentation.hidden === true) {
      sidebar.setAttribute?.('inert', '');
      sidebar.setAttribute?.('aria-hidden', 'true');
    } else {
      sidebar.removeAttribute?.('inert');
      sidebar.removeAttribute?.('aria-hidden');
    }
  }
  if (menuButton) {
    menuButton.setAttribute?.('aria-controls', 'sidebar');
    menuButton.setAttribute?.('aria-expanded', presentation.open === true ? 'true' : 'false');
  }
  return presentation;
}

export function focusSidebarDrawer(sidebar) {
  const target = sidebar?.querySelector?.('.sidebar-search-input')
    ?? sidebar?.querySelector?.('button, input, select, textarea')
    ?? sidebar;
  target?.focus?.({ preventScroll: true });
  return target ?? null;
}
