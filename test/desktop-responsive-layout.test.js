// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySidebarDrawerPresentation, focusSidebarDrawer, isSidebarDrawerViewport,
  sidebarDrawerPresentation, SIDEBAR_DRAWER_MAX_WIDTH,
} from '../src/desktop/client/js/responsive-layout.js';
import { installActionUtilities } from '../src/desktop/client/js/actions-core.js';
import { installPanelActions } from '../src/desktop/client/js/actions-workspace.js';
import { ensureActivePanelTabVisible, renderRightPanel } from '../src/desktop/client/js/panels.js';
import { state } from '../src/desktop/client/js/state.js';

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
      this.scrollLeft = 0;
      this.scrollCalls = [];
      this.focused = 0;
      this.focusOptions = null;
      this.style = { setProperty(name, value) { this[name] = value; } };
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

    removeAttribute(name) {
      delete this.attributes[name];
    }

    getAttribute(name) {
      return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    focus(options) {
      this.focused += 1;
      this.focusOptions = options ?? null;
      if (globalThis.document) globalThis.document.activeElement = this;
    }

    scrollIntoView(options) {
      this.scrollCalls.push(options);
    }

    querySelector(selector) {
      return findAll(this, (node) => matchesSelector(node, selector))[0] ?? null;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  const previousWindow = globalThis.window;
  const storage = new Map();
  globalThis.Node = FakeNode;
  globalThis.window = {
    innerWidth: 1440,
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
  };
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    element(tag = 'div') {
      return new FakeElement(tag);
    },
    storage,
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    },
  };
}

function matchesSelector(node, selector) {
  if (!selector.startsWith('.')) return false;
  const classes = new Set(String(node.className ?? '').split(/\s+/u).filter(Boolean));
  return selector.slice(1).split('.').filter(Boolean).every((name) => classes.has(name));
}

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function fakeElement(tag = 'div') {
  let className = '';
  const attributes = {};
  const classes = () => new Set(className.split(/\s+/u).filter(Boolean));
  return {
    attributes,
    classList: {
      toggle(name, force) {
        const current = classes();
        if (force) current.add(name);
        else current.delete(name);
        className = [...current].join(' ');
        return force;
      },
      contains: (name) => classes().has(name),
    },
    setAttribute(name, value) { attributes[name] = String(value); },
    removeAttribute(name) { delete attributes[name]; },
    getAttribute(name) { return Object.hasOwn(attributes, name) ? attributes[name] : null; },
  };
}

test('sidebar drawer breakpoint and presentation follow the CSS off-canvas width', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  assert.equal(SIDEBAR_DRAWER_MAX_WIDTH, 900);
  assert.equal(isSidebarDrawerViewport(1440), false);
  assert.equal(isSidebarDrawerViewport(1200), false);
  assert.equal(isSidebarDrawerViewport(901), false);
  assert.equal(isSidebarDrawerViewport(900), true);
  assert.equal(isSidebarDrawerViewport(390), true);
  assert.equal(isSidebarDrawerViewport(Number.NaN), false);
  assert.deepEqual(sidebarDrawerPresentation(900, true), { drawer: true, open: true, hidden: false });
  assert.deepEqual(sidebarDrawerPresentation(900, false), { drawer: true, open: false, hidden: true });
  assert.deepEqual(sidebarDrawerPresentation(1440, true), { drawer: false, open: false, hidden: false });
  assert.deepEqual(sidebarDrawerPresentation(1440, false), { drawer: false, open: false, hidden: false });
});

test('closed drawer sidebar is inert and aria-hidden while open or desktop sidebar is available', () => {
  const layout = fakeElement();
  const sidebar = fakeElement('aside');
  const menuButton = fakeElement('button');
  const elements = { layout, sidebar, menuButton };
  applySidebarDrawerPresentation(elements, sidebarDrawerPresentation(900, false));
  assert.equal(layout.classList.contains('sidebar-open'), false);
  assert.equal(sidebar.getAttribute('inert'), '');
  assert.equal(sidebar.getAttribute('aria-hidden'), 'true');
  assert.equal(menuButton.getAttribute('aria-controls'), 'sidebar');
  assert.equal(menuButton.getAttribute('aria-expanded'), 'false');
  applySidebarDrawerPresentation(elements, sidebarDrawerPresentation(900, true));
  assert.equal(layout.classList.contains('sidebar-open'), true);
  assert.equal(sidebar.getAttribute('inert'), null);
  assert.equal(sidebar.getAttribute('aria-hidden'), null);
  assert.equal(menuButton.getAttribute('aria-expanded'), 'true');
  applySidebarDrawerPresentation(elements, sidebarDrawerPresentation(1440, false));
  assert.equal(layout.classList.contains('sidebar-open'), false);
  assert.equal(sidebar.getAttribute('inert'), null);
  assert.equal(sidebar.getAttribute('aria-hidden'), null);
  assert.equal(menuButton.getAttribute('aria-expanded'), 'false');
});

test('drawer opening focuses search, closes overlay panel, and restore closes back to toggle', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const prior = {
    mobileOpen: state.sidebar.mobileOpen, rightOpen: state.right.open,
    contextPopoverOpen: state.contextPopoverOpen,
  };
  t.after(() => {
    state.sidebar.mobileOpen = prior.mobileOpen;
    state.right.open = prior.rightOpen;
    state.contextPopoverOpen = prior.contextPopoverOpen;
  });
  const layout = fakeElement();
  const sidebarEl = fakeElement('aside');
  const menuButton = fakeElement('button');
  const searchInput = {
    focused: 0,
    focusOptions: null,
    focus(options) {
      this.focused += 1;
      this.focusOptions = options ?? null;
    },
  };
  sidebarEl.querySelector = (selector) => (selector === '.sidebar-search-input' ? searchInput : null);
  menuButton.focus = function focus(options) {
    this.focused = (this.focused ?? 0) + 1;
    this.focusOptions = options ?? null;
  };
  const renders = [];
  const app = {
    state,
    api: {},
    refs: { layout, sidebar: sidebarEl, topbarMenuButton: menuButton },
    renderLayout() {
      renders.push('layout');
      applySidebarDrawerPresentation(
        { layout, sidebar: sidebarEl, menuButton },
        sidebarDrawerPresentation(globalThis.window.innerWidth, state.sidebar.mobileOpen),
      );
    },
    renderTopbar() { renders.push('topbar'); },
    renderPopover() { renders.push('popover'); },
  };
  const actions = {};
  installActionUtilities(app, actions);
  globalThis.window.innerWidth = 900;
  state.sidebar.mobileOpen = false;
  state.right.open = true;
  state.contextPopoverOpen = true;
  actions.toggleSidebar();
  assert.equal(state.sidebar.mobileOpen, true);
  assert.equal(state.right.open, false);
  assert.equal(layout.classList.contains('sidebar-open'), true);
  assert.equal(sidebarEl.getAttribute('inert'), null);
  assert.equal(menuButton.getAttribute('aria-expanded'), 'true');
  assert.equal(searchInput.focused, 1);
  assert.equal(searchInput.focusOptions.preventScroll, true);
  assert.deepEqual(renders, ['topbar', 'popover', 'layout']);
  actions.toggleSidebar(false, { restoreFocus: true });
  assert.equal(state.sidebar.mobileOpen, false);
  assert.equal(layout.classList.contains('sidebar-open'), false);
  assert.equal(sidebarEl.getAttribute('inert'), '');
  assert.equal(menuButton.getAttribute('aria-expanded'), 'false');
  assert.equal(menuButton.focused, 1);
  state.right.open = true;
  globalThis.window.innerWidth = 1440;
  actions.toggleSidebar();
  assert.equal(state.right.open, true);
  assert.equal(searchInput.focused, 1);
  state.sidebar.mobileOpen = false;
});

test('overlay workspace panel opening closes the sidebar drawer and focuses its active tab', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const prior = {
    mobileOpen: state.sidebar.mobileOpen, rightOpen: state.right.open, rightTab: state.right.tab,
  };
  t.after(() => {
    state.sidebar.mobileOpen = prior.mobileOpen;
    state.right.open = prior.rightOpen;
    state.right.tab = prior.rightTab;
  });
  const activeTab = {
    focused: 0,
    focusOptions: null,
    focus(options) {
      this.focused += 1;
      this.focusOptions = options ?? null;
    },
  };
  const app = {
    state,
    api: {},
    refs: {
      rightPanel: { querySelector: (selector) => (selector === '.panel-tab.active' ? activeTab : null) },
    },
    renderLayout() {},
    renderTopbar() {},
    renderPopover() {},
  };
  const actions = {};
  installPanelActions(app, actions);
  state.sidebar.mobileOpen = true;
  state.right.open = false;
  state.right.tab = 'files';
  globalThis.window.innerWidth = 900;
  actions.toggleRightPanel(true);
  assert.equal(state.sidebar.mobileOpen, false);
  assert.equal(state.right.open, true);
  assert.equal(activeTab.focused, 1);
  assert.equal(activeTab.focusOptions.preventScroll, true);
  state.sidebar.mobileOpen = true;
  state.right.open = false;
  globalThis.window.innerWidth = 1440;
  actions.toggleRightPanel(true);
  assert.equal(state.sidebar.mobileOpen, true);
  assert.equal(state.right.open, true);
});

test('workspace panel tabs scroll in their own track while close stays pinned and visible', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, tab: state.right.tab,
    files: state.right.files, openFile: state.right.openFile,
    searchResults: state.right.searchResults, fileError: state.right.fileError,
  };
  t.after(() => {
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.right.tab = prior.tab;
    state.right.files = prior.files;
    state.right.openFile = prior.openFile;
    state.right.searchResults = prior.searchResults;
    state.right.fileError = prior.fileError;
  });
  state.selectedId = 'ses_panel';
  state.newSession = null;
  state.right.tab = 'files';
  state.right.files = { entries: [] };
  state.right.openFile = null;
  state.right.searchResults = null;
  state.right.fileError = null;
  const root = dom.element('aside');
  const app = {
    state,
    actions: {
      selectRightTab: () => Promise.resolve(),
      toggleRightPanel() {},
    },
  };
  renderRightPanel(root, app);
  const header = root.children[0];
  assert.equal(header.className, 'panel-tabs');
  assert.equal(header.children.length, 2);
  const tabList = header.children[0];
  assert.equal(tabList.className, 'panel-tab-list');
  assert.equal(tabList.attributes.role, 'tablist');
  assert.equal(tabList.children.length, 5);
  assert.equal(header.children[1].className, 'icon-button panel-close');
  const active = tabList.children.find((tab) => tab.className.includes('active'));
  assert.equal(active.dataset.panelTab, 'files');
  assert.deepEqual(active.scrollCalls, [{ block: 'nearest', inline: 'nearest' }]);
  assert.equal(active.scrollCalls.length, 1);
  tabList.scrollLeft = 42;
  renderRightPanel(root, app);
  const nextTabList = root.children[0].children[0];
  assert.equal(nextTabList.scrollLeft, 42);
  const direct = dom.element('div');
  const directActive = dom.element('button');
  directActive.className = 'panel-tab active';
  direct.children.push(directActive);
  assert.equal(ensureActivePanelTabVisible(direct), directActive);
  assert.equal(directActive.scrollCalls.length, 1);
});
