// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCollapsedKeys, readSidebarCollapseState, saveArchiveExpanded,
  saveCollapsedProjects, saveCollapsedSections, serializeCollapsedKeys,
} from '../src/desktop/client/js/sidebar-collapse.js';
import { installActionUtilities, installProjectDialogActions } from '../src/desktop/client/js/actions-core.js';
import {
  folderGroupSessionCount, projectGroupSessionCount, summarizeSidebarActivity,
} from '../src/desktop/client/js/sidebar-model.js';
import { renderSidebar } from '../src/desktop/client/js/sidebar.js';
import { state } from '../src/desktop/client/js/state.js';

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function createFakeDom() {
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
      this.parentNode = null;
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
      this._textContent = '';
      this.value = '';
      this.innerHTML = '';
      this.parentNode = null;
      this.scrollTop = 0;
      this.focused = false;
      this.style = { setProperty() {} };
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map((child) => child.textContent ?? '').join('');
    }

    set textContent(value) {
      this._textContent = String(value);
      this.children = [];
    }

    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      child.parentNode = null;
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    contains(node) {
      let cursor = node;
      while (cursor) {
        if (cursor === this) return true;
        cursor = cursor.parentNode ?? null;
      }
      return false;
    }

    matches(selector) {
      if (selector.startsWith('.')) {
        return String(this.className).split(/\s+/).includes(selector.slice(1));
      }
      if (selector === '[data-focus-key]') return Boolean(this.dataset?.focusKey);
      return false;
    }

    querySelectorAll(selector) {
      const found = [];
      const visit = (node) => {
        for (const child of node.children ?? []) {
          if (child.tagName && child.matches(selector)) found.push(child);
          visit(child);
        }
      };
      visit(this);
      return found;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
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
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function session(id, extra = {}) {
  return {
    id,
    title: id,
    destination: { kind: 'chats' },
    workState: 'open',
    status: 'idle',
    archivedAt: null,
    pinnedAt: null,
    folderId: null,
    lastActivityAt: 100,
    updatedAt: 100,
    ...extra,
  };
}

function sidebarFixture() {
  const projects = [
    { id: 'project_alpha', name: 'Alpha', directory: '/workspace/alpha', icon: null, color: null },
    { id: 'project_beta', name: 'Beta', directory: '/workspace/beta', icon: null, color: null },
  ];
  const folders = [
    { id: 'fld_global', name: 'Global notes', parentId: null, projectId: null },
    { id: 'fld_child', name: 'Child notes', parentId: 'fld_global', projectId: null },
    { id: 'fld_proj', name: 'Alpha scoped', parentId: null, projectId: 'project_alpha' },
  ];
  const sessions = [
    session('ses_pinned', { title: 'Pinned chat', pinnedAt: 100 }),
    session('ses_chat_open', { title: 'Open chat' }),
    session('ses_global_root', { title: 'Global root', folderId: 'fld_global' }),
    session('ses_global_child', { title: 'Global child', folderId: 'fld_child' }),
    session('ses_alpha_active', {
      title: 'Alpha active', destination: { kind: 'project', projectId: 'project_alpha' },
    }),
    session('ses_alpha_done', {
      title: 'Alpha done', workState: 'done', destination: { kind: 'project', projectId: 'project_alpha' },
    }),
    session('ses_alpha_filed', {
      title: 'Alpha filed', workState: 'done', folderId: 'fld_proj',
      destination: { kind: 'project', projectId: 'project_alpha' },
    }),
    session('ses_beta_done', {
      title: 'Beta done', workState: 'done', destination: { kind: 'project', projectId: 'project_beta' },
    }),
    session('ses_archived', { title: 'Archived chat', archivedAt: 900 }),
  ];
  return { projects, folders, sessions };
}

function renderApp() {
  return {
    state,
    actions: {
      selectSession() {},
      setPinned() {},
      setDone() {},
      trackSession() {},
      openSessionMenu() {},
      toggleSection() {},
      toggleProjectCollapsed() {},
      toggleArchiveSection() {},
      openCreateFolderDialog() {},
      openAddProjectDialog() {},
      openNewSession() {},
      openCommandPalette() {},
      openOverview() {},
      openShortcutHelp() {},
      openSettings() {},
      openScheduledTasks() {},
      cycleTheme() {},
      toggleSessionSelectionMode() {},
    },
  };
}

test('sidebar collapse persistence validates bounds and tolerates storage failures', () => {
  assert.deepEqual([...parseCollapsedKeys('["pinned","folder:fld_a"]')], ['pinned', 'folder:fld_a']);
  assert.deepEqual([...parseCollapsedKeys('{"bad":1}')], []);
  assert.deepEqual([...parseCollapsedKeys('not json')], []);
  assert.deepEqual([...parseCollapsedKeys(JSON.stringify(['', 'ok', 7, 'z'.repeat(161)]))], ['ok']);
  const many = JSON.stringify(Array.from({ length: 250 }, (_, index) => `folder:${index}`));
  assert.equal(parseCollapsedKeys(many).size, 200);
  assert.equal(parseCollapsedKeys('x'.repeat(70000)).size, 0);
  assert.equal(serializeCollapsedKeys(new Set(['a', 'b'])), '["a","b"]');
  const longSet = new Set(Array.from({ length: 230 }, (_, index) => `folder:${index}`));
  assert.equal(parseCollapsedKeys(serializeCollapsedKeys(longSet)).size, 200);
  const map = new Map();
  const storage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
  saveCollapsedSections(new Set(['projects', 'folder:fld_a']), storage);
  saveCollapsedProjects(new Set(['project_alpha']), storage);
  saveArchiveExpanded(true, storage);
  const loaded = readSidebarCollapseState(storage);
  assert.deepEqual([...loaded.collapsedSections], ['projects', 'folder:fld_a']);
  assert.deepEqual([...loaded.collapsedProjects], ['project_alpha']);
  assert.equal(loaded.archiveExpanded, true);
  saveArchiveExpanded(false, storage);
  assert.equal(readSidebarCollapseState(storage).archiveExpanded, false);
  const throwing = {
    getItem() {
      throw new Error('storage blocked');
    },
    setItem() {
      throw new Error('storage blocked');
    },
  };
  const fallback = readSidebarCollapseState(throwing);
  assert.equal(fallback.collapsedSections.size, 0);
  assert.equal(fallback.collapsedProjects.size, 0);
  assert.equal(fallback.archiveExpanded, false);
  assert.doesNotThrow(() => saveCollapsedSections(new Set(['x']), throwing));
});

test('sidebar collapse toggles persist independently across reload', () => {
  const priorSidebar = state.sidebar;
  const priorWindow = globalThis.window;
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
    },
  };
  let renders = 0;
  const app = { state, actions: {}, renderSidebar() { renders += 1; } };
  installProjectDialogActions(app, app.actions);
  installActionUtilities(app, app.actions);
  state.sidebar = {
    ...state.sidebar,
    showArchive: false,
    collapsedProjects: new Set(),
    collapsedSections: new Set(),
  };
  try {
    app.actions.toggleSection('pinned');
    app.actions.toggleSection('folder:fld_a');
    app.actions.toggleProjectCollapsed('project_alpha');
    app.actions.toggleProjectCollapsed('project_beta');
    app.actions.toggleProjectCollapsed('project_alpha');
    app.actions.toggleSection('pinned');
    app.actions.toggleArchiveSection();
    const loaded = readSidebarCollapseState();
    assert.deepEqual([...loaded.collapsedSections], ['folder:fld_a']);
    assert.deepEqual([...loaded.collapsedProjects], ['project_beta']);
    assert.equal(loaded.archiveExpanded, true);
    assert.equal(renders, 7);
    state.sidebar = {
      ...state.sidebar,
      showArchive: loaded.archiveExpanded,
      collapsedSections: loaded.collapsedSections,
      collapsedProjects: loaded.collapsedProjects,
    };
    assert.equal(state.sidebar.collapsedSections.has('folder:fld_a'), true);
    assert.equal(state.sidebar.collapsedSections.has('pinned'), false);
    assert.equal(state.sidebar.collapsedProjects.has('project_beta'), true);
    assert.equal(state.sidebar.showArchive, true);
  } finally {
    state.sidebar = priorSidebar;
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  }
});

test('sidebar sections collapse independently with accessible labels, accurate counts, and no duplicates', () => {
  const dom = createFakeDom();
  const fixture = sidebarFixture();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, projects: state.projects,
    folders: state.folders, trash: state.trash, sidebar: state.sidebar,
    preferences: state.preferences, themes: state.themes, connection: state.connection,
  };
  try {
    state.selectedId = 'ses_global_root';
    state.projects = fixture.projects;
    state.folders = fixture.folders;
    state.sessions = fixture.sessions;
    state.trash = [];
    state.themes = [];
    state.preferences = { theme: 'system', density: 'comfortable', reduceMotion: false, browserNotifications: false };
    state.connection = 'connected';
    state.sidebar = {
      ...state.sidebar, mobileOpen: false, searchQuery: '', selectionMode: false,
      selectedSessionIds: new Set(), showArchive: false,
      collapsedSections: new Set(['pinned', 'folder:fld_global']),
      collapsedProjects: new Set(['project_alpha']),
    };
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, renderApp());
    const rowIds = () => findAll(sidebarRoot, (node) => node.dataset?.sessionId).map((node) => node.dataset.sessionId);
    const visible = rowIds();
    assert.equal(visible.includes('ses_pinned'), false);
    assert.equal(visible.includes('ses_alpha_active'), true);
    assert.equal(visible.includes('ses_alpha_done'), false);
    assert.equal(visible.includes('ses_alpha_filed'), false);
    assert.equal(visible.includes('ses_global_root'), false);
    assert.equal(visible.includes('ses_global_child'), false);
    assert.equal(visible.includes('ses_beta_done'), true);
    assert.equal(visible.includes('ses_chat_open'), true);
    assert.equal(visible.includes('ses_archived'), false);
    assert.equal(new Set(visible).size, visible.length);

    const pinnedToggle = findAll(sidebarRoot, (node) => node.dataset?.focusKey === 'section:pinned')[0];
    assert.equal(pinnedToggle.attributes['aria-expanded'], 'false');
    assert.equal(pinnedToggle.attributes['aria-label'], 'Expand Pinned section, 1 item');
    const projectsToggle = findAll(sidebarRoot, (node) => node.dataset?.focusKey === 'section:projects')[0];
    assert.equal(projectsToggle.attributes['aria-expanded'], 'true');
    assert.equal(projectsToggle.attributes['aria-label'], 'Collapse Projects section, 2 items');
    const alphaHead = findAll(sidebarRoot, (node) => node.dataset?.focusKey === 'project:project_alpha')[0];
    assert.equal(alphaHead.attributes['aria-expanded'], 'false');
    assert.equal(alphaHead.attributes['aria-label'], 'Expand project Alpha, 2 sessions');
    assert.equal(findAll(alphaHead, (node) => node.className === 'section-count')[0].textContent, '2');
    const betaHead = findAll(sidebarRoot, (node) => node.dataset?.focusKey === 'project:project_beta')[0];
    assert.equal(betaHead.attributes['aria-expanded'], 'true');
    assert.equal(betaHead.attributes['aria-label'], 'Collapse project Beta, 1 session');
    const folderHead = findAll(sidebarRoot, (node) => node.dataset?.focusKey === 'folder:fld_global')[0];
    assert.equal(folderHead.attributes['aria-expanded'], 'false');
    assert.equal(folderHead.attributes['aria-label'], 'Expand folder Global notes, 2 sessions');
    assert.equal(findAll(folderHead, (node) => node.className === 'section-count')[0].textContent, '2');

    state.sidebar.searchQuery = 'beta';
    renderSidebar(sidebarRoot, renderApp());
    const projectsSection = findAll(sidebarRoot, (node) => node.className === 'sidebar-section section-projects')[0];
    const projectCount = findAll(projectsSection, (node) => node.className === 'section-count')[0];
    assert.equal(projectCount.textContent, '1');
    const searchIds = rowIds();
    assert.equal(searchIds.includes('ses_beta_done'), true);
    assert.equal(searchIds.includes('ses_chat_open'), false);
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});

test('sidebar re-render preserves scroll position and keyboard focus on collapse controls', () => {
  const dom = createFakeDom();
  const fixture = sidebarFixture();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, projects: state.projects,
    folders: state.folders, trash: state.trash, sidebar: state.sidebar,
    preferences: state.preferences, themes: state.themes, connection: state.connection,
  };
  try {
    state.selectedId = 'ses_global_root';
    state.projects = fixture.projects;
    state.folders = fixture.folders;
    state.sessions = fixture.sessions;
    state.trash = [];
    state.themes = [];
    state.preferences = { theme: 'system', density: 'comfortable', reduceMotion: false, browserNotifications: false };
    state.connection = 'connected';
    state.sidebar = {
      ...state.sidebar, mobileOpen: false, searchQuery: '', selectionMode: false,
      selectedSessionIds: new Set(), showArchive: false,
      collapsedSections: new Set(), collapsedProjects: new Set(),
    };
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, renderApp());
    const scrollNode = findAll(sidebarRoot, (node) => node.className === 'sidebar-scroll')[0];
    scrollNode.scrollTop = 120;
    const betaHead = findAll(sidebarRoot, (node) => node.dataset?.focusKey === 'project:project_beta')[0];
    globalThis.document.activeElement = betaHead;
    state.sidebar.collapsedProjects.add('project_beta');
    renderSidebar(sidebarRoot, renderApp());
    const nextScroll = findAll(sidebarRoot, (node) => node.className === 'sidebar-scroll')[0];
    assert.equal(nextScroll.scrollTop, 120);
    const nextBetaHead = findAll(sidebarRoot, (node) => node.dataset?.focusKey === 'project:project_beta')[0];
    assert.equal(nextBetaHead.attributes['aria-expanded'], 'false');
    assert.equal(nextBetaHead.focused, true);
    assert.equal(globalThis.document.activeElement, nextBetaHead);
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});

test('collapsed headers summarize hidden activity by priority and count nested sessions', () => {
  const idle = session('idle');
  const running = session('running', { status: 'running' });
  const waiting = session('waiting', { status: 'waiting' });
  const unread = session('unread', { unread: true, attention: { kind: 'ready' } });
  const failed = session('failed', { unread: true, attention: { kind: 'error' } });
  assert.equal(summarizeSidebarActivity([]), null);
  assert.equal(summarizeSidebarActivity([idle]), null);
  assert.deepEqual(summarizeSidebarActivity([unread, running]), {
    kind: 'running', label: 'Running', description: 'contains a running session',
  });
  assert.equal(summarizeSidebarActivity([running, waiting]).kind, 'waiting');
  assert.deepEqual(summarizeSidebarActivity([unread, idle]), {
    kind: 'unread', label: 'Turn completed', description: 'contains an unread session',
  });
  assert.deepEqual(summarizeSidebarActivity([failed]), {
    kind: 'unread', label: 'Turn needs attention', description: 'contains a session that needs attention',
  });
  assert.equal(summarizeSidebarActivity([{ unread: true, attention: { kind: 'waiting' } }]).kind, 'waiting');
  const folderGroup = {
    folder: { id: 'fld_root' }, sessions: [idle],
    children: [{ folder: { id: 'fld_child' }, sessions: [running, waiting], children: [] }],
  };
  assert.equal(folderGroupSessionCount(folderGroup), 3);
  assert.equal(projectGroupSessionCount({ sessions: [idle], folderGroups: [folderGroup] }), 4);

  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, projects: state.projects,
    folders: state.folders, trash: state.trash, sidebar: state.sidebar,
    preferences: state.preferences, themes: state.themes, connection: state.connection,
  };
  try {
    state.selectedId = 'ses_global_root';
    state.projects = [
      { id: 'project_alpha', name: 'Alpha', directory: '/workspace/alpha', icon: null, color: null },
      { id: 'project_beta', name: 'Beta', directory: '/workspace/beta', icon: null, color: null },
    ];
    state.folders = [
      { id: 'fld_global', name: 'Global notes', parentId: null, projectId: null },
      { id: 'fld_child', name: 'Child notes', parentId: 'fld_global', projectId: null },
      { id: 'fld_proj', name: 'Alpha scoped', parentId: null, projectId: 'project_alpha' },
    ];
    state.sessions = [
      session('ses_pinned', { title: 'Pinned chat', pinnedAt: 100, status: 'waiting' }),
      session('ses_chat_unread', { title: 'Unread chat', unread: true, attention: { kind: 'ready' } }),
      session('ses_global_root', { title: 'Global root', folderId: 'fld_global', status: 'running' }),
      session('ses_global_child', { title: 'Global child', folderId: 'fld_child', status: 'waiting' }),
      session('ses_alpha_done', {
        title: 'Alpha done', workState: 'done', destination: { kind: 'project', projectId: 'project_alpha' },
      }),
      session('ses_alpha_filed', {
        title: 'Alpha filed', workState: 'done', folderId: 'fld_proj', unread: true, attention: { kind: 'ready' },
        destination: { kind: 'project', projectId: 'project_alpha' },
      }),
      session('ses_beta_done', {
        title: 'Beta done', workState: 'done', status: 'running',
        destination: { kind: 'project', projectId: 'project_beta' },
      }),
      session('ses_archived', { title: 'Archived chat', archivedAt: 900 }),
    ];
    state.trash = [];
    state.themes = [];
    state.preferences = { theme: 'system', density: 'comfortable', reduceMotion: false, browserNotifications: false };
    state.connection = 'connected';
    state.sidebar = {
      ...state.sidebar, mobileOpen: false, searchQuery: '', selectionMode: false,
      selectedSessionIds: new Set(), showArchive: false,
      collapsedSections: new Set(['pinned', 'folders', 'chats', 'projects', 'active']),
      collapsedProjects: new Set(['project_alpha']),
    };
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, renderApp());
    const byFocus = (key) => findAll(sidebarRoot, (node) => node.dataset?.focusKey === key)[0];
    const pinnedToggle = byFocus('section:pinned');
    assert.equal(pinnedToggle.attributes['aria-label'],
      'Expand Pinned section, 1 item, contains a session waiting on you');
    const pinnedBadge = findAll(pinnedToggle, (node) => String(node.className).startsWith('collapsed-activity '))[0];
    assert.equal(pinnedBadge.className, 'collapsed-activity waiting');
    assert.equal(pinnedBadge.attributes['aria-hidden'], 'true');
    assert.equal(pinnedBadge.attributes.title, 'Waiting on you');
    const foldersToggle = byFocus('section:folders');
    assert.equal(foldersToggle.attributes['aria-label'],
      'Expand Folders section, 1 item, contains a session waiting on you');
    const chatsToggle = byFocus('section:chats');
    assert.equal(chatsToggle.attributes['aria-label'],
      'Expand Chats section, 1 item, contains an unread session');
    const projectsToggle = byFocus('section:projects');
    assert.equal(projectsToggle.attributes['aria-label'],
      'Expand Projects section, 2 items, contains a running session');

    state.sidebar.collapsedSections = new Set(['folder:fld_global', 'active']);
    renderSidebar(sidebarRoot, renderApp());
    const folderHead = byFocus('folder:fld_global');
    assert.equal(folderHead.attributes['aria-label'],
      'Expand folder Global notes, 2 sessions, contains a session waiting on you');
    assert.equal(findAll(folderHead, (node) => node.className === 'section-count')[0].textContent, '2');
    const folderBadge = findAll(folderHead, (node) => String(node.className).startsWith('collapsed-activity '))[0];
    assert.equal(folderBadge.className, 'collapsed-activity waiting');
    assert.equal(findAll(byFocus('section:folders'), (node) => node.className.startsWith('collapsed-activity ')).length, 0);
    const alphaHead = byFocus('project:project_alpha');
    assert.equal(alphaHead.attributes['aria-label'],
      'Expand project Alpha, 2 sessions, contains an unread session');
    assert.equal(findAll(alphaHead, (node) => node.className === 'section-count')[0].textContent, '2');
    const alphaBadge = findAll(alphaHead, (node) => String(node.className).startsWith('collapsed-activity '))[0];
    assert.equal(alphaBadge.className, 'collapsed-activity unread');
    assert.equal(alphaBadge.attributes.title, 'Turn completed');
    const betaHead = byFocus('project:project_beta');
    assert.equal(betaHead.attributes['aria-label'], 'Collapse project Beta, 1 session');
    assert.equal(findAll(betaHead, (node) => node.className.startsWith('collapsed-activity ')).length, 0);
    const activeToggle = byFocus('section:active');
    assert.equal(activeToggle.attributes['aria-label'], 'Expand Active section');
    assert.equal(findAll(activeToggle, (node) => node.className.startsWith('collapsed-activity ')).length, 0);

    state.sidebar.collapsedProjects = new Set();
    renderSidebar(sidebarRoot, renderApp());
    const alphaExpanded = byFocus('project:project_alpha');
    assert.equal(alphaExpanded.attributes['aria-label'], 'Collapse project Alpha, 2 sessions');
    assert.equal(findAll(alphaExpanded, (node) => node.className.startsWith('collapsed-activity ')).length, 0);
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});
