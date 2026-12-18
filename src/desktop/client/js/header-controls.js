// SPDX-License-Identifier: Apache-2.0
import { h } from './dom.js';

export const RIGHT_PANEL_OVERLAY_MAX_WIDTH = 1180;
export const SESSION_VIEW_TABS = Object.freeze([
  Object.freeze({ id: 'chat', label: 'Chat' }),
  Object.freeze({ id: 'trajectory', label: 'Trajectory' }),
  Object.freeze({ id: 'context', label: 'Context' }),
]);
const RIGHT_PANEL_TABS = new Set(['files', 'changes', 'actions', 'terminal', 'browser']);

export function isRightPanelTab(tab) {
  return typeof tab === 'string' && RIGHT_PANEL_TABS.has(tab);
}

const POPOVER_WIDTH = 330;
const POPOVER_MARGIN = 12;
const POPOVER_GAP = 8;

// Why: CSS changes the right panel to an overlay at this width. Escape and the scrim
// must follow the same breakpoint so a docked panel does not close by accident.
export function isPanelOverlayViewport(width) {
  return Number.isFinite(width) && width <= RIGHT_PANEL_OVERLAY_MAX_WIDTH;
}

export function nextTabIndex(index, count, key) {
  if (!Number.isInteger(count) || count <= 0) return -1;
  if (!Number.isInteger(index) || index < 0 || index >= count) return -1;
  if (key === 'ArrowRight') return (index + 1) % count;
  if (key === 'ArrowLeft') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return -1;
}

export function nextViewTab(currentView, key) {
  const index = SESSION_VIEW_TABS.findIndex((tab) => tab.id === currentView);
  const next = nextTabIndex(index, SESSION_VIEW_TABS.length, key);
  if (next < 0) return null;
  return SESSION_VIEW_TABS[next].id;
}

export function handleViewTabKeydown(app, currentView, event) {
  const next = nextViewTab(currentView, event?.key);
  if (!next) return false;
  event.preventDefault?.();
  app.actions.setView(next);
  app.focusViewTab?.(next);
  return true;
}

export function renderSessionViewTabs(app) {
  const activeView = app.state.view;
  return h('nav', {
    class: 'view-tabs',
    attrs: { role: 'tablist', 'aria-label': 'Session views' },
  }, SESSION_VIEW_TABS.map((tab) => {
    const active = activeView === tab.id;
    return h('button', {
      class: `view-tab ${active ? 'active' : ''}`,
      type: 'button',
      dataset: { viewTab: tab.id },
      attrs: {
        role: 'tab',
        id: `view-tab-${tab.id}`,
        'aria-selected': active ? 'true' : 'false',
        'aria-controls': tab.id === 'chat' ? 'transcript-view' : 'view-panel',
        tabindex: active ? '0' : '-1',
      },
      on: {
        click: () => app.actions.setView(tab.id),
        keydown: (event) => handleViewTabKeydown(app, tab.id, event),
      },
    }, tab.label);
  }));
}

export function computeContextPopoverLayout(options = {}) {
  const viewport = options.viewport ?? {};
  const viewportWidth = Math.max(0, Math.round(Number(viewport.width) || 0));
  const viewportHeight = Math.max(0, Math.round(Number(viewport.height) || 0));
  const width = Math.max(0, Math.min(POPOVER_WIDTH, viewportWidth - POPOVER_MARGIN * 2));
  const chip = normaliseRect(options.chipRect);
  const panelWidth = Math.max(0, Number(options.panelWidth) || 0);
  let left = viewportWidth - POPOVER_MARGIN - width;
  let top = 66;
  if (chip) {
    left = chip.right - width;
    top = chip.bottom + POPOVER_GAP;
  } else if (options.panelOpen && !options.overlay) {
    left = viewportWidth - panelWidth - 18 - width;
  }
  const maxLeft = Math.max(POPOVER_MARGIN, viewportWidth - width - POPOVER_MARGIN);
  left = Math.min(Math.max(left, POPOVER_MARGIN), maxLeft);
  const maxTop = Math.max(POPOVER_MARGIN, viewportHeight - POPOVER_MARGIN - 120);
  top = Math.min(Math.max(top, POPOVER_MARGIN), maxTop);
  const maxHeight = Math.max(80, viewportHeight - top - POPOVER_MARGIN);
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
  };
}

function normaliseRect(rect) {
  if (!rect) return null;
  const left = Number(rect.left);
  const right = Number(rect.right);
  const top = Number(rect.top);
  const bottom = Number(rect.bottom);
  if (![left, right, top, bottom].every(Number.isFinite)) return null;
  if (right <= left || bottom <= top) return null;
  return { left, right, top, bottom };
}

// Why: Escape closes the topmost dismissible layer, matching CSS z-index order
// (palette > dialog > menu > context popover > panel overlay > sidebar).
export function resolveEscapeAction(context = {}) {
  if (context.paletteOpen) return 'palette';
  if (context.dialogOpen) return 'dialog';
  if (context.menuOpen) return 'session-menu';
  if (context.contextPopoverOpen) return 'context-popover';
  if (context.panelOverlayOpen) return 'right-panel';
  if (context.sidebarOpen) return 'sidebar';
  return null;
}
