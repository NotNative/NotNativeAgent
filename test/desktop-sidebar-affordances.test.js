// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderSidebar } from '../src/desktop/client/js/sidebar.js';
import { installSessionConfigActions } from '../src/desktop/client/js/actions-session.js';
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
      this.value = '';
      this.innerHTML = '';
      this.style = { setProperty() {} };
      this._firstChild = null;
    }

    appendChild(child) {
      this.children.push(child);
      this._firstChild = this.children[0] ?? null;
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      this._firstChild = this.children[0] ?? null;
      return child;
    }

    get firstChild() {
      return this._firstChild;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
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

test('sidebar row affordances expose proper actions, labels, and tooltips', async () => {
  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, projects: state.projects,
    folders: state.folders, trash: state.trash, sidebar: state.sidebar,
    preferences: state.preferences, themes: state.themes, connection: state.connection,
  };
  try {
    const longTitle = 'A very long project conversation title that truncates in the sidebar';
    const project = { id: 'project_1', name: 'Alpha', directory: '/workspace/alpha', icon: null, color: null };
    state.selectedId = 'ses_proj_open';
    state.projects = [project];
    state.folders = [{ id: 'folder_1', name: 'Research notes', parentId: null, projectId: null }];
    state.trash = [{ id: 'trash_1', deletedAt: 600, session: { title: 'Deleted chat' } }];
    state.themes = [];
    state.preferences = { theme: 'system', density: 'comfortable', reduceMotion: false, browserNotifications: false };
    state.connection = 'connected';
    state.sidebar = {
      ...state.sidebar, mobileOpen: false, searchQuery: '', selectionMode: false,
      selectedSessionIds: new Set(), collapsedSections: new Set(), collapsedProjects: new Set(),
      showArchive: true,
    };
    state.sessions = [
      session('ses_proj_open', {
        title: longTitle, destination: { kind: 'project', projectId: 'project_1' },
      }),
      session('ses_proj_done', {
        title: 'Finished project chat', workState: 'done',
        destination: { kind: 'project', projectId: 'project_1' },
      }),
      session('ses_chat_done', { title: 'Finished chat', workState: 'done' }),
      session('ses_running', { title: 'Running chat', status: 'running' }),
      session('ses_waiting', { title: 'Waiting chat', status: 'waiting' }),
      session('ses_pinned', {
        title: 'Pinned chat', pinnedAt: 123, role: 'lead',
        worktree: { branch: 'feature/sidebar', path: '/workspace/worktrees/ses_pinned' },
      }),
      session('ses_archived', { title: 'Archived chat with a long title', archivedAt: 500 }),
    ];
    const calls = { select: [], pinned: [], done: [], tracked: [], menu: [] };
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, {
      state,
      actions: {
        selectSession: (id) => calls.select.push(id),
        setPinned: (id, value) => calls.pinned.push([id, value]),
        setDone: (id, value) => calls.done.push([id, value]),
        trackSession: (id) => calls.tracked.push(id),
        openSessionMenu: (id, anchor) => calls.menu.push([id, anchor]),
        toggleSection() {},
        toggleProjectCollapsed() {},
      },
    });

    const row = (id) => findAll(sidebarRoot, (node) => node.dataset?.sessionId === id)[0];
    const openItem = row('ses_proj_open');
    assert.ok(openItem);
    const openMain = findAll(openItem, (node) => node.className === 'session-main')[0];
    assert.equal(openMain.attributes['aria-current'], 'page');
    assert.equal(findAll(openItem, (node) => node.className === 'session-title')[0].attributes.title, longTitle);
    const subline = findAll(openItem, (node) => node.className === 'session-sub-text')[0];
    assert.equal(subline.attributes.title, 'Alpha');
    const status = findAll(openItem, (node) => String(node.className).startsWith('session-status '))[0];
    assert.equal(status.attributes.role, 'img');
    assert.equal(status.attributes['aria-label'], 'Idle');
    assert.equal(status.attributes.title, 'Idle');
    const markDone = findAll(openItem, (node) => node.className.includes('check-button'))[0];
    assert.equal(markDone.attributes['aria-label'], 'Mark done');
    assert.equal(markDone.attributes['aria-pressed'], 'false');
    markDone.listeners.get('click')({ stopPropagation() {}, currentTarget: markDone });
    assert.deepEqual(calls.done, [['ses_proj_open', true]]);
    const moreButton = findAll(openItem, (node) => node.className.includes('more-button'))[0];
    assert.ok(moreButton);
    assert.equal(moreButton.attributes['aria-haspopup'], 'menu');
    assert.equal(moreButton.attributes['aria-expanded'], 'false');
    moreButton.listeners.get('click')({ stopPropagation() {}, currentTarget: moreButton });
    assert.deepEqual(calls.menu, [['ses_proj_open', moreButton]]);

    const doneItem = row('ses_proj_done');
    const doneStatus = findAll(doneItem, (node) => String(node.className).startsWith('session-status '))[0];
    assert.equal(doneStatus.className, 'session-status done');
    assert.equal(doneStatus.attributes['aria-label'], 'Done');
    assert.equal(doneStatus.attributes.title, 'Done');
    assert.equal(findAll(doneItem, (node) => node.className.includes('check-button')).length, 0);
    const track = findAll(doneItem, (node) => node.className.includes('track-button'))[0];
    assert.ok(track);
    assert.equal(track.attributes['aria-label'], 'Track as in work');
    track.listeners.get('click')({ stopPropagation() {}, currentTarget: track });
    assert.deepEqual(calls.tracked, ['ses_proj_done']);

    const chatDone = row('ses_chat_done');
    const reopen = findAll(chatDone, (node) => node.className.includes('check-button'))[0];
    assert.equal(reopen.attributes['aria-label'], 'Mark not done');
    assert.equal(reopen.attributes['aria-pressed'], 'true');
    reopen.listeners.get('click')({ stopPropagation() {}, currentTarget: reopen });
    assert.deepEqual(calls.done.at(-1), ['ses_chat_done', false]);
    const statusOf = (id) => findAll(row(id), (node) => String(node.className).startsWith('session-status '))[0];
    assert.equal(statusOf('ses_running').attributes['aria-label'], 'Running');
    assert.equal(statusOf('ses_waiting').attributes['aria-label'], 'Waiting on you');

    const pinnedItem = row('ses_pinned');
    const pinButton = findAll(pinnedItem, (node) => node.className.includes('pin-button'))[0];
    assert.equal(pinButton.attributes['aria-label'], 'Unpin session');
    assert.equal(pinButton.attributes['aria-pressed'], 'true');
    pinButton.listeners.get('click')({ stopPropagation() {}, currentTarget: pinButton });
    assert.deepEqual(calls.pinned, [['ses_pinned', false]]);
    const pinMark = findAll(pinnedItem, (node) => node.className === 'session-pin-mark')[0];
    assert.equal(pinMark.attributes.title, 'Pinned');
    assert.equal(pinMark.attributes.role, 'img');
    assert.equal(pinMark.attributes['aria-label'], 'Pinned');
    const leadMark = findAll(pinnedItem, (node) => node.className === 'session-lead-mark')[0];
    assert.equal(leadMark.attributes.role, 'img');
    assert.equal(leadMark.attributes['aria-label'], 'Lead session');
    const worktreeMark = findAll(pinnedItem, (node) => node.className === 'session-worktree-mark')[0];
    assert.equal(worktreeMark.attributes.role, 'img');
    assert.equal(worktreeMark.attributes['aria-label'], 'Worktree feature/sidebar');
    assert.equal(worktreeMark.attributes.title, '/workspace/worktrees/ses_pinned');
    assert.equal(findAll(pinnedItem, (node) => node.className.includes('more-button')).length, 1);

    const projectHead = findAll(sidebarRoot, (node) => node.className === 'project-head')[0];
    assert.equal(projectHead.attributes.title, 'Alpha · /workspace/alpha');
    const folderHead = findAll(sidebarRoot, (node) => node.tagName === 'button' && node.className.includes('folder-head'))[0];
    assert.equal(folderHead.attributes.title, 'Research notes');
    const archivedTitle = findAll(sidebarRoot, (node) => node.className === 'archive-title')[0];
    assert.equal(archivedTitle.attributes.title, 'Archived chat with a long title');
    const restoreButtons = findAll(sidebarRoot, (node) => node.className === 'button ghost small');
    assert.deepEqual(restoreButtons.map((button) => button.attributes['aria-label']), [
      'Restore archived session Archived chat with a long title',
      'Restore deleted session Deleted chat',
    ]);

    const css = await readFile(new URL('../src/desktop/client/styles.css', import.meta.url), 'utf8');
    assert.match(css, /@media \(hover: none\), \(pointer: coarse\)/u);
    assert.match(css, /\.session-item:has\(\.more-button\[aria-expanded="true"\]\) \.session-actions \{ opacity: 1; \}/u);
    const hoverNoneStart = css.indexOf('@media (hover: none)');
    assert.equal(hoverNoneStart >= 0, true);
    const hoverNoneBlock = css.slice(hoverNoneStart, css.indexOf('}', css.indexOf('.session-actions', hoverNoneStart)) + 1);
    assert.match(hoverNoneBlock, /\.session-actions \{ opacity: 1; \}/u);
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});

test('session row keyboard context menu opens the anchored session actions menu', () => {
  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, projects: state.projects,
    folders: state.folders, trash: state.trash, sidebar: state.sidebar,
    preferences: state.preferences, themes: state.themes, connection: state.connection,
  };
  try {
    state.selectedId = null;
    state.projects = [];
    state.folders = [];
    state.trash = [];
    state.themes = [];
    state.preferences = { theme: 'system', density: 'comfortable', reduceMotion: false, browserNotifications: false };
    state.connection = 'connected';
    state.sidebar = {
      ...state.sidebar, mobileOpen: false, searchQuery: '', selectionMode: false,
      selectedSessionIds: new Set(), collapsedSections: new Set(), collapsedProjects: new Set(),
      showArchive: false,
    };
    state.sessions = [session('ses_keys', { title: 'Keyboard row' })];
    const calls = { menu: [] };
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, {
      state,
      actions: {
        selectSession() {},
        setPinned() {},
        setDone() {},
        trackSession() {},
        openSessionMenu: (id, anchor) => calls.menu.push([id, anchor]),
        toggleSection() {},
        toggleProjectCollapsed() {},
      },
    });
    const row = findAll(sidebarRoot, (node) => node.dataset?.sessionId === 'ses_keys')[0];
    const main = findAll(row, (node) => node.className === 'session-main')[0];
    const moreButton = findAll(row, (node) => node.className.includes('more-button'))[0];
    const keydown = main.listeners.get('keydown');
    const fire = (key, extra = {}) => {
      const event = {
        key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false,
        prevented: false, stopped: false,
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
        ...extra,
      };
      keydown(event);
      return event;
    };
    const noShift = fire('F10');
    assert.equal(noShift.prevented, false);
    assert.equal(calls.menu.length, 0);
    const ctrlShift = fire('F10', { shiftKey: true, ctrlKey: true });
    assert.equal(ctrlShift.prevented, false);
    assert.equal(calls.menu.length, 0);
    const composed = fire('ContextMenu', { isComposing: true });
    assert.equal(composed.prevented, false);
    assert.equal(calls.menu.length, 0);
    const shiftF10 = fire('F10', { shiftKey: true });
    assert.equal(shiftF10.prevented, true);
    assert.equal(shiftF10.stopped, true);
    assert.deepEqual(calls.menu.at(-1), ['ses_keys', moreButton]);
    const contextKey = fire('ContextMenu');
    assert.equal(contextKey.prevented, true);
    assert.equal(calls.menu.length, 2);
    assert.deepEqual(calls.menu.at(-1), ['ses_keys', moreButton]);
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});

test('right-click opens session, folder, and project menus at the pointer', () => {
  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, projects: state.projects,
    folders: state.folders, trash: state.trash, sidebar: state.sidebar,
    preferences: state.preferences, themes: state.themes, connection: state.connection,
  };
  try {
    state.selectedId = null;
    state.projects = [{ id: 'project_ctx', name: 'Alpha', directory: '/workspace/alpha', icon: null, color: null }];
    state.folders = [{ id: 'folder_ctx', name: 'Research', parentId: null, projectId: null }];
    state.trash = [];
    state.themes = [];
    state.preferences = { theme: 'system', density: 'comfortable', reduceMotion: false, browserNotifications: false };
    state.connection = 'connected';
    state.sidebar = {
      ...state.sidebar, mobileOpen: false, searchQuery: '', selectionMode: false,
      selectedSessionIds: new Set(), collapsedSections: new Set(), collapsedProjects: new Set(),
      showArchive: false,
    };
    state.sessions = [session('ses_ctx', {
      title: 'Context menu row', destination: { kind: 'project', projectId: 'project_ctx' },
    })];
    const calls = { session: [], folder: [], project: [] };
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, {
      state,
      actions: {
        selectSession() {},
        setPinned() {},
        setDone() {},
        trackSession() {},
        openSessionMenu: (id, anchor, options) => calls.session.push([id, anchor, options]),
        toggleSection() {},
        toggleProjectCollapsed() {},
      },
      openFolderMenu: (id, anchor, point) => calls.folder.push([id, anchor, point]),
      openProjectMenu: (id, anchor, point) => calls.project.push([id, anchor, point]),
    });
    const fireContextMenu = (node, x, y) => {
      const event = {
        clientX: x, clientY: y, prevented: false, stopped: false,
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
      };
      node.listeners.get('contextmenu')(event);
      return event;
    };

    const row = findAll(sidebarRoot, (node) => node.dataset?.sessionId === 'ses_ctx')[0];
    const moreButton = findAll(row, (node) => node.className.includes('more-button'))[0];
    const sessionEvent = fireContextMenu(row, 140, 220);
    assert.equal(sessionEvent.prevented, true);
    assert.equal(sessionEvent.stopped, true);
    assert.deepEqual(calls.session, [['ses_ctx', moreButton, { point: { x: 140, y: 220 } }]]);

    const folderRow = findAll(sidebarRoot, (node) => node.className === 'folder-head-row')[0];
    const folderButton = findAll(folderRow, (node) => node.className.includes('folder-menu-button'))[0];
    const folderEvent = fireContextMenu(folderRow, 64, 96);
    assert.equal(folderEvent.prevented, true);
    assert.equal(folderEvent.stopped, true);
    assert.deepEqual(calls.folder, [['folder_ctx', folderButton, { x: 64, y: 96 }]]);

    const projectRow = findAll(sidebarRoot, (node) => node.className === 'project-head-row')[0];
    const projectButton = findAll(projectRow, (node) => node.className.includes('project-menu-button'))[0];
    const projectEvent = fireContextMenu(projectRow, 88, 120);
    assert.equal(projectEvent.prevented, true);
    assert.equal(projectEvent.stopped, true);
    assert.deepEqual(calls.project, [['project_ctx', projectButton, { x: 88, y: 120 }]]);
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});

test('done, reopen, and track actions map to endpoints and report failures', async () => {
  const priorSessions = state.sessions;
  const calls = [];
  const toasts = [];
  const base = session('ses_work', { title: 'Work chat' });
  state.sessions = [base];
  const app = {
    state,
    api: {
      async post(path) {
        calls.push(path);
        if (path.includes('/fail/') || path.includes('/ses_fail/')) throw new Error('work state failed');
        const workState = path.endsWith('/done') ? 'done' : 'open';
        return { session: { ...base, workState } };
      },
    },
    renderAll() {},
  };
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  installSessionConfigActions(app, actions);
  try {
    await actions.setDone('ses_work', true);
    assert.equal(calls.at(-1), '/api/sessions/ses_work/done');
    assert.equal(state.sessions[0].workState, 'done');
    assert.deepEqual(toasts.at(-1), { message: 'Marked done.', tone: 'neutral' });
    await actions.setDone('ses_work', false);
    assert.equal(calls.at(-1), '/api/sessions/ses_work/reopen');
    assert.equal(state.sessions[0].workState, 'open');
    assert.deepEqual(toasts.at(-1), { message: 'Marked not done.', tone: 'neutral' });
    await actions.trackSession('ses_work');
    assert.equal(calls.at(-1), '/api/sessions/ses_work/track');
    assert.deepEqual(toasts.at(-1), { message: 'Tracking in Active.', tone: 'neutral' });
    state.sessions = [...state.sessions, session('ses_fail', { title: 'Fail chat' })];
    await actions.setDone('ses_fail', true);
    assert.deepEqual(toasts.at(-1), { message: 'work state failed', tone: 'error' });
  } finally {
    state.sessions = priorSessions;
  }
});
