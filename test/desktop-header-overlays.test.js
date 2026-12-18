// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeContextPopoverLayout, isPanelOverlayViewport, isRightPanelTab, nextTabIndex, nextViewTab,
  renderSessionViewTabs, resolveEscapeAction, RIGHT_PANEL_OVERLAY_MAX_WIDTH,
} from '../src/desktop/client/js/header-controls.js';
import { renderRightPanel } from '../src/desktop/client/js/panels.js';
import { renderContextPopover } from '../src/desktop/client/js/views.js';
import { installPanelActions } from '../src/desktop/client/js/actions-workspace.js';
import { newSessionData, state } from '../src/desktop/client/js/state.js';

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function keyEvent(key, options = {}) {
  return {
    key,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...options,
  };
}

function createFakeDom() {
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super();
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.innerHTML = '';
      this.style = {
        setProperty(name, value) {
          this[name] = value;
        },
      };
      const classes = () => new Set(String(this.className).split(/\s+/u).filter(Boolean));
      this.classList = {
        add: (...names) => {
          const current = classes();
          for (const name of names) current.add(name);
          this.className = [...current].join(' ');
        },
        remove: (...names) => {
          const current = classes();
          for (const name of names) current.delete(name);
          this.className = [...current].join(' ');
        },
        toggle: (name, force) => {
          const current = classes();
          const active = force === undefined ? !current.has(name) : Boolean(force);
          if (active) current.add(name);
          else current.delete(name);
          this.className = [...current].join(' ');
          return active;
        },
        contains: (name) => classes().has(name),
      };
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    focus() {
      this.focused = true;
      if (globalThis.document) globalThis.document.activeElement = this;
    }

    querySelector(selector) {
      const match = /^\[data-([a-z-]+)="([^"]+)"\]$/u.exec(selector);
      if (!match) return null;
      const key = match[1].replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());
      return findAll(this, (node) => node.dataset?.[key] === match[2])[0] ?? null;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    element(tag = 'div') {
      return new FakeElement(tag);
    },
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

test('header helpers clamp popover placement and resolve overlay escape order', () => {
  assert.equal(RIGHT_PANEL_OVERLAY_MAX_WIDTH, 1180);
  assert.equal(isRightPanelTab('changes'), true);
  assert.equal(isRightPanelTab('files'), true);
  assert.equal(isRightPanelTab('bogus'), false);
  assert.equal(isRightPanelTab(null), false);
  assert.equal(isPanelOverlayViewport(1180), true);
  assert.equal(isPanelOverlayViewport(1181), false);
  assert.equal(isPanelOverlayViewport(Number.NaN), false);
  assert.equal(nextTabIndex(0, 3, 'ArrowRight'), 1);
  assert.equal(nextTabIndex(0, 3, 'ArrowLeft'), 2);
  assert.equal(nextTabIndex(2, 3, 'Home'), 0);
  assert.equal(nextTabIndex(0, 3, 'End'), 2);
  assert.equal(nextTabIndex(0, 3, 'Enter'), -1);
  assert.equal(nextViewTab('context', 'ArrowRight'), 'chat');
  assert.equal(nextViewTab('trajectory', 'Home'), 'chat');
  assert.equal(nextViewTab('unknown', 'ArrowRight'), null);

  const anchored = computeContextPopoverLayout({
    chipRect: { left: 1120, right: 1210, top: 12, bottom: 40 },
    viewport: { width: 1280, height: 720 },
    panelOpen: true,
    panelWidth: 380,
    overlay: false,
  });
  assert.equal(anchored.left, 880);
  assert.equal(anchored.top, 48);
  assert.equal(anchored.width, 330);
  assert.equal(anchored.maxHeight, 660);

  const clampedRight = computeContextPopoverLayout({
    chipRect: { left: 1200, right: 1275, top: 12, bottom: 40 },
    viewport: { width: 1280, height: 720 },
  });
  assert.equal(clampedRight.left, 938);

  const narrow = computeContextPopoverLayout({
    chipRect: { left: 265, right: 312, top: 40, bottom: 66 },
    viewport: { width: 320, height: 560 },
  });
  assert.equal(narrow.left, 12);
  assert.equal(narrow.width, 296);
  assert.equal(narrow.top, 74);
  assert.equal(narrow.maxHeight, 474);

  const dockedFallback = computeContextPopoverLayout({
    chipRect: null,
    viewport: { width: 1440, height: 900 },
    panelOpen: true,
    panelWidth: 380,
    overlay: false,
  });
  assert.equal(dockedFallback.left, 712);
  const overlayFallback = computeContextPopoverLayout({
    chipRect: null,
    viewport: { width: 1000, height: 700 },
    panelOpen: true,
    panelWidth: 380,
    overlay: true,
  });
  assert.equal(overlayFallback.left, 658);

  assert.equal(resolveEscapeAction({
    paletteOpen: true, dialogOpen: true, menuOpen: true, contextPopoverOpen: true,
    panelOverlayOpen: true, sidebarOpen: true,
  }), 'palette');
  assert.equal(resolveEscapeAction({
    dialogOpen: true, menuOpen: true, contextPopoverOpen: true,
    panelOverlayOpen: true, sidebarOpen: true,
  }), 'dialog');
  assert.equal(resolveEscapeAction({
    menuOpen: true, contextPopoverOpen: true, panelOverlayOpen: true, sidebarOpen: true,
  }), 'session-menu');
  assert.equal(resolveEscapeAction({ contextPopoverOpen: true, panelOverlayOpen: true }), 'context-popover');
  assert.equal(resolveEscapeAction({ dialogOpen: true, panelOverlayOpen: true }), 'dialog');
  assert.equal(resolveEscapeAction({ panelOverlayOpen: true, sidebarOpen: true }), 'right-panel');
  assert.equal(resolveEscapeAction({ sidebarOpen: true }), 'sidebar');
  assert.equal(resolveEscapeAction({}), null);
});

test('session view tabs expose tab semantics and keyboard navigation', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const previousView = state.view;
  t.after(() => {
    state.view = previousView;
  });
  const viewed = [];
  const focused = [];
  const app = {
    state,
    actions: {
      setView(view) {
        viewed.push(view);
        state.view = view;
      },
    },
    focusViewTab(view) {
      focused.push(view);
    },
  };
  state.view = 'chat';
  const nav = renderSessionViewTabs(app);
  assert.equal(nav.attributes.role, 'tablist');
  assert.equal(nav.attributes['aria-label'], 'Session views');
  const tabs = findAll(nav, (node) => node.attributes?.role === 'tab');
  assert.equal(tabs.length, 3);
  assert.deepEqual(tabs.map(textOf), ['Chat', 'Trajectory', 'Context']);
  assert.equal(tabs[0].attributes['aria-selected'], 'true');
  assert.equal(tabs[0].attributes.tabindex, '0');
  assert.equal(tabs[0].attributes['aria-controls'], 'transcript-view');
  assert.equal(tabs[1].attributes['aria-selected'], 'false');
  assert.equal(tabs[1].attributes.tabindex, '-1');
  assert.equal(tabs[1].attributes['aria-controls'], 'view-panel');

  tabs[1].listeners.get('click')();
  assert.equal(state.view, 'trajectory');
  const arrow = keyEvent('ArrowRight');
  tabs[0].listeners.get('keydown')(arrow);
  assert.equal(arrow.defaultPrevented, true);
  assert.equal(state.view, 'trajectory');
  assert.equal(focused.at(-1), 'trajectory');

  state.view = 'context';
  const rendered = renderSessionViewTabs(app);
  const contextTab = findAll(rendered, (node) => node.attributes?.role === 'tab')[2];
  const home = keyEvent('Home');
  contextTab.listeners.get('keydown')(home);
  assert.equal(state.view, 'chat');
  assert.equal(focused.at(-1), 'chat');
  assert.deepEqual(viewed, ['trajectory', 'trajectory', 'chat']);
});

test('workspace panel tabs keep ARIA state and arrow focus across re-render', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const previous = {
    selectedId: state.selectedId, newSession: state.newSession, tab: state.right.tab,
    files: state.right.files, openFile: state.right.openFile,
    searchResults: state.right.searchResults, fileError: state.right.fileError,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.newSession = previous.newSession;
    state.right.tab = previous.tab;
    state.right.files = previous.files;
    state.right.openFile = previous.openFile;
    state.right.searchResults = previous.searchResults;
    state.right.fileError = previous.fileError;
  });
  state.selectedId = 'ses_panel';
  state.newSession = null;
  state.right.tab = 'files';
  state.right.files = { entries: [] };
  state.right.openFile = null;
  state.right.searchResults = null;
  state.right.fileError = null;
  const root = dom.element('aside');
  const toggles = [];
  const app = {
    state,
    refs: { rightPanel: root },
    actions: {
      selectRightTab(tab) {
        state.right.tab = tab;
        renderRightPanel(root, app);
        return Promise.resolve();
      },
      toggleRightPanel(open, options) {
        toggles.push({ open, options });
      },
    },
  };
  renderRightPanel(root, app);
  const tabs = findAll(root, (node) => node.attributes?.role === 'tab');
  assert.equal(tabs.length, 5);
  assert.equal(tabs[0].attributes.id, 'panel-tab-files');
  assert.equal(tabs[0].attributes['aria-selected'], 'true');
  assert.equal(tabs[0].attributes.tabindex, '0');
  assert.equal(tabs[1].attributes.id, 'panel-tab-changes');
  assert.equal(tabs[1].attributes['aria-selected'], 'false');
  assert.equal(tabs[1].attributes.tabindex, '-1');
  assert.equal(tabs[1].attributes['aria-controls'], 'panel-body');
  const body = findAll(root, (node) => node.attributes?.role === 'tabpanel')[0];
  assert.equal(body.attributes.id, 'panel-body');
  assert.equal(body.attributes['aria-labelledby'], 'panel-tab-files');
  tabs[0].listeners.get('keydown')(keyEvent('ArrowRight'));
  assert.equal(state.right.tab, 'changes');
  assert.equal(globalThis.document.activeElement?.dataset?.panelTab, 'changes');
  const filesTab = findAll(root, (node) => node.dataset?.panelTab === 'files')[0];
  globalThis.document.activeElement = filesTab;
  filesTab.listeners.get('click')();
  assert.equal(state.right.tab, 'files');
  assert.equal(globalThis.document.activeElement?.dataset?.panelTab, 'files');
  const close = findAll(root, (node) => node.attributes?.['aria-label'] === 'Close workspace panel')[0];
  close.listeners.get('click')();
  assert.deepEqual(toggles, [{ open: false, options: { restoreFocus: true } }]);
});

test('right panel toggle restores focus on close and repositions the popover', () => {
  const previous = {
    open: state.right.open, tab: state.right.tab, width: state.right.width,
    selectedId: state.selectedId, contextPopoverOpen: state.contextPopoverOpen,
  };
  const savedWindow = globalThis.window;
  globalThis.window = { localStorage: { setItem() {}, getItem() { return null; } } };
  const focused = [];
  const renders = [];
  const actions = {};
  const app = {
    state,
    api: {},
    refs: { panelToggleButton: { focus() { focused.push('toggle'); } } },
    actions,
    renderLayout() {
      renders.push('layout');
    },
    renderTopbar() {
      renders.push('topbar');
    },
    renderPopover() {
      renders.push('popover');
    },
  };
  try {
    state.right.open = true;
    state.right.width = 380;
    state.right.tab = 'files';
    state.selectedId = null;
    state.contextPopoverOpen = true;
    installPanelActions(app, actions);
    actions.toggleRightPanel(false, { restoreFocus: true });
    assert.equal(state.right.open, false);
    assert.deepEqual(focused, ['toggle']);
    assert.deepEqual(renders, ['layout', 'topbar', 'popover']);
    actions.toggleRightPanel(true);
    assert.equal(state.right.open, true);
    assert.deepEqual(focused, ['toggle']);
    actions.toggleRightPanel(false);
    assert.equal(focused.length, 1);
  } finally {
    state.right.open = previous.open;
    state.right.tab = previous.tab;
    state.right.width = previous.width;
    state.selectedId = previous.selectedId;
    state.contextPopoverOpen = previous.contextPopoverOpen;
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  }
});

test('right panel toggle switches tab without reloading and keeps overlay focus on scrim close', () => {
  const previous = {
    open: state.right.open, tab: state.right.tab, selectedId: state.selectedId,
    mobileOpen: state.sidebar.mobileOpen,
  };
  const savedWindow = typeof globalThis.window === 'undefined' ? undefined : globalThis.window;
  globalThis.window = { innerWidth: 900, localStorage: { setItem() {}, getItem() { return null; } } };
  const focused = [];
  const renders = [];
  const loads = [];
  const activeTab = { focus(options) { focused.push(options ?? null); } };
  const app = {
    state,
    api: {},
    refs: {
      rightPanel: { querySelector: (selector) => (selector === '.panel-tab.active' ? activeTab : null) },
      panelToggleButton: { focus() { focused.push('toggle'); } },
    },
    renderRightPanel() {
      renders.push('panel');
    },
    renderLayout() {
      renders.push('layout');
    },
    renderTopbar() {
      renders.push('topbar');
    },
    renderPopover() {
      renders.push('popover');
    },
  };
  const actions = { loadRightTab() { loads.push('load'); } };
  try {
    state.selectedId = 'ses_toggle';
    state.sidebar.mobileOpen = true;
    state.right.open = false;
    state.right.tab = 'files';
    state.contextPopoverOpen = false;
    installPanelActions(app, actions);
    actions.toggleRightPanel(true, { tab: 'changes', load: false });
    assert.equal(state.right.open, true);
    assert.equal(state.right.tab, 'changes');
    assert.equal(state.sidebar.mobileOpen, false);
    assert.deepEqual(loads, []);
    assert.deepEqual(renders, ['panel', 'layout', 'topbar']);
    assert.deepEqual(focused, [{ preventScroll: true }]);
    actions.toggleRightPanel(true, { tab: 'bogus', load: false });
    assert.equal(state.right.tab, 'changes');
    actions.toggleRightPanel(false, { restoreFocus: true });
    assert.equal(state.right.open, false);
    assert.deepEqual(focused.at(-1), 'toggle');
  } finally {
    state.right.open = previous.open;
    state.right.tab = previous.tab;
    state.selectedId = previous.selectedId;
    state.sidebar.mobileOpen = previous.mobileOpen;
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  }
});

test('context popover dialog exposes its label and close restores trigger focus', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const session = {
    id: 'ses_ctx', title: 'Header review', destination: { kind: 'chats' },
    directory: 'D:/work/header', model: null, reviewPosture: 'auto-review',
    lastActivityAt: 1_000, updatedAt: 1_000,
  };
  const context = {
    pins: [], warnings: [], work: { tasks: [] }, measurement: { tokens: 250, windowTokens: 2_000 },
    session, model: null, route: null, transcriptItems: 2,
  };
  const data = {
    ...newSessionData(session),
    contextLoaded: true,
    context,
    status: 'idle',
  };
  const previous = {
    selectedId: state.selectedId, sessions: state.sessions, sessionData: state.sessionData,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.sessions = previous.sessions;
    state.sessionData = previous.sessionData;
  });
  state.selectedId = session.id;
  state.sessions = [session];
  state.sessionData = new Map([[session.id, data]]);
  const closed = [];
  const app = {
    state,
    actions: {
      closeContextPopover(options) {
        closed.push(options);
      },
    },
  };
  const container = dom.element('div');
  renderContextPopover(container, app);
  const card = container.children[0];
  assert.equal(card.attributes.role, 'dialog');
  assert.match(card.attributes['aria-label'], /Session context summary for Header review/u);
  const close = findAll(card, (node) => node.attributes?.['aria-label'] === 'Close context summary')[0];
  close.listeners.get('click')();
  assert.deepEqual(closed, [{ restoreFocus: true }]);
});
