// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatRelative } from './dom.js';
import { destinationLabel } from './state.js';
import { filterSidebarSessions, isLeadSession, isPinnedSession, pinToggleLabel, sessionRoleLabel, sessionWorktreeLabel, sidebarModel } from './sidebar-model.js';
import { attentionLabel } from './notifications.js';
import { projectColorValue, projectIconName } from './project-appearance.js';
import { effectiveShortcuts, formatChord } from './shortcuts.js';
import { folderAppliesToSession, folderProjectId } from './folders-model.js';
import {
  folderDropPlacement, readDragData, resolveFolderDrop, resolveFolderRootDrop, writeDragData,
} from './sidebar-dnd.js';

export function renderSidebar(root, app) {
  const { state } = app;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const searchFocused = active?.dataset?.role === 'sidebar-search';
  const selectionStart = searchFocused ? active.selectionStart : null;
  const focusKey = !searchFocused && active && root.contains?.(active) ? active.dataset?.focusKey ?? null : null;
  const scrollTop = root.querySelector?.('.sidebar-scroll')?.scrollTop ?? 0;
  const query = state.sidebar.searchQuery ?? '';
  const shortcuts = effectiveShortcuts(state.preferences);
  const scroll = renderSidebarScroll(state, app);
  const searchInput = h('input', {
    class: 'sidebar-search-input', type: 'text', value: query, maxlength: '200',
    placeholder: 'Filter sessions…', dataset: { role: 'sidebar-search' },
    attrs: { 'aria-label': 'Filter sessions', autocomplete: 'off', spellcheck: 'false' },
    on: {
      input: (event) => {
        state.sidebar.searchQuery = event.target.value.slice(0, 200);
        applySidebarFilter(root, app);
      },
      keydown: (event) => {
        if (event.key !== 'Escape' || !state.sidebar.searchQuery) return;
        event.preventDefault();
        clearSidebarFilter(root, app);
      },
    },
  });
  const searchRow = h('div', { class: 'sidebar-search-row' },
    icon('search', 14),
    searchInput,
    h('button', {
      class: `icon-button sidebar-search-clear ${query ? '' : 'hidden'}`, type: 'button', title: 'Clear filter',
      attrs: { 'aria-label': 'Clear session filter' },
      on: { click: () => clearSidebarFilter(root, app) },
    }, icon('x', 12)),
    h('button', {
      class: `icon-button sidebar-select-toggle ${state.sidebar.selectionMode ? 'active' : ''}`, type: 'button',
      title: 'Select sessions', attrs: {
        'aria-label': 'Select sessions', 'aria-pressed': state.sidebar.selectionMode ? 'true' : 'false',
      },
      on: { click: () => app.actions.toggleSessionSelectionMode() },
    }, icon('check', 13)),
    h('button', {
      class: 'palette-kbd sidebar-palette-button', type: 'button',
      title: `Command palette (${formatChord(shortcuts.commandPalette)})`,
      attrs: { 'aria-label': 'Open command palette' },
      on: { click: () => app.actions.openCommandPalette() },
    }, formatChord(shortcuts.commandPalette)));
  mount(root, h('div', { class: 'sidebar-inner' },
    h('div', { class: 'brand-row' },
      h('div', { class: 'brand' },
        h('span', { class: 'brand-mark' }, 'N'),
        h('div', { class: 'brand-text' }, h('strong', null, 'NNA'), h('span', null, 'Desktop'))),
      h('button', {
        class: 'button primary new-session-button', type: 'button',
        title: `New session (${formatChord(shortcuts.newSession)})`,
        attrs: { 'aria-label': 'New session' },
        on: { click: () => {
          void app.actions.openNewSession(null);
        } },
      }, icon('plus', 16), h('span', null, 'New session'))),
    searchRow,
    renderBulkBar(state, app),
    scroll,
    renderSidebarFooter(state, app)));
  restoreSidebarScroll(root, scrollTop);
  if (searchFocused) {
    const input = root.querySelector('.sidebar-search-input');
    if (input) {
      input.focus();
      if (selectionStart !== null) input.setSelectionRange(selectionStart, selectionStart);
    }
  } else if (focusKey) {
    restoreSidebarFocus(root, focusKey);
  }
}

function renderSidebarFooter(state, app) {
  const connectionLabel = state.connection === 'connected'
    ? 'Service connected'
    : state.connection === 'reconnecting' ? 'Reconnecting…' : 'Connecting…';
  return h('div', { class: 'sidebar-footer' },
    h('div', { class: `connection-row ${state.connection}` },
      h('span', { class: 'connection-dot' }), h('span', null, connectionLabel)),
    h('div', { class: 'footer-buttons' },
      h('button', {
        class: 'footer-button', type: 'button', title: 'Workspace overview',
        on: { click: () => void app.actions.openOverview() },
      }, icon('grid', 15), h('span', null, 'Overview')),
      h('button', {
        class: 'footer-button', type: 'button', title: 'Keyboard shortcuts (?)',
        attrs: { 'aria-label': 'Keyboard shortcuts' },
        on: { click: () => app.actions.openShortcutHelp() },
      }, icon('keyboard', 15), h('span', null, 'Shortcuts')),
      h('button', {
        class: 'footer-button', type: 'button', on: { click: () => app.actions.openSettings() },
      }, icon('settings', 15), h('span', null, 'Settings')),
      h('button', {
        class: 'footer-button', type: 'button', title: 'Scheduled tasks',
        on: {
          click: () => {
            void app.actions.openScheduledTasks();
          },
        },
      }, icon('clock', 15), h('span', null, 'Scheduled')),
      h('button', {
        class: 'footer-button footer-theme', type: 'button', title: 'Cycle theme',
        on: {
          click: () => {
            void app.actions.cycleTheme();
          },
        },
      }, icon(activeThemeIcon(state), 15), h('span', null, themeLabel(state)))));
}

function restoreSidebarScroll(root, scrollTop) {
  if (!Number.isFinite(scrollTop) || scrollTop <= 0) return;
  const scroll = root.querySelector?.('.sidebar-scroll');
  if (scroll) scroll.scrollTop = scrollTop;
}

function restoreSidebarFocus(root, focusKey) {
  const nodes = root.querySelectorAll?.('[data-focus-key]') ?? [];
  for (const node of nodes) {
    if (node.dataset?.focusKey !== focusKey) continue;
    node.focus?.();
    return;
  }
}

function renderSidebarScroll(state, app) {
  const query = state.sidebar.searchQuery ?? '';
  const searchActive = query.trim().length > 0;
  const filteredSessions = filterSidebarSessions(state.sessions, state.projects, query);
  const model = sidebarModel(filteredSessions, state.projects, state.folders);
  return h('div', { class: 'sidebar-scroll' },
    searchActive && filteredSessions.length === 0
      ? h('div', { class: 'section-empty sidebar-search-empty' }, `No sessions match “${query.trim()}”.`) : null,
    renderPinnedSection(model.pinned, state, app),
    renderFoldersSection(model.folderGroups, state, app, searchActive),
    renderActiveSection(model.active, state, app),
    renderChatsSection(model.chats, state, app),
    renderProjectsSection(state.projects, model.projectGroups, state, app, searchActive),
    renderArchiveSection(model.archived, state.trash, state, app));
}

function applySidebarFilter(root, app) {
  const scroll = root.querySelector('.sidebar-scroll');
  if (scroll) mount(scroll, renderSidebarScroll(app.state, app));
  const clear = root.querySelector('.sidebar-search-clear');
  if (clear) clear.classList.toggle('hidden', !app.state.sidebar.searchQuery);
}

function clearSidebarFilter(root, app) {
  app.state.sidebar.searchQuery = '';
  const input = root.querySelector('.sidebar-search-input');
  if (input) {
    input.value = '';
    input.focus();
  }
  applySidebarFilter(root, app);
}

function sectionOpen(state, key) {
  return state.sidebar.collapsedSections?.has(key) !== true;
}

function countSuffix(count, singular) {
  if (!Number.isFinite(count) || count <= 0) return '';
  return `, ${count} ${count === 1 ? singular : `${singular}s`}`;
}

function sectionHeader(app, state, key, title, count, options = {}) {
  const open = key === 'archive' ? state.sidebar.showArchive === true : sectionOpen(state, key);
  const toggle = () => {
    if (key === 'archive') app.actions.toggleArchiveSection();
    else app.actions.toggleSection(key);
  };
  const label = `${open ? 'Collapse' : 'Expand'} ${title} section${countSuffix(count, 'item')}`;
  return h('div', { class: 'section-header' },
    h('button', {
      class: 'section-toggle', type: 'button',
      dataset: { focusKey: `section:${key}` },
      attrs: { 'aria-expanded': open ? 'true' : 'false', 'aria-label': label },
      on: { click: toggle },
    }, icon(open ? 'chevronDown' : 'chevron', 13),
    h('span', { class: 'section-title' }, title, count ? h('span', { class: 'section-count' }, count) : null)),
    options.action ?? null);
}

function renderBulkBar(state, app) {
  if (state.sidebar.selectionMode !== true) return null;
  const selected = state.sidebar.selectedSessionIds instanceof Set ? state.sidebar.selectedSessionIds : new Set();
  const count = selected.size;
  const disabled = count === 0;
  return h('div', {
    class: 'bulk-action-bar', attrs: { role: 'region', 'aria-label': 'Session selection actions' },
  },
  h('span', { class: 'bulk-selected-count' }, count === 0 ? 'Select sessions' : `${count} selected`),
  h('button', {
    class: 'bulk-text-button', type: 'button', title: 'Select all visible sessions',
    attrs: { 'aria-label': 'Select all visible sessions' },
    on: { click: () => app.actions.selectAllVisibleSessions() },
  }, 'All'),
  h('button', {
    class: 'icon-button bulk-folder-button', type: 'button', title: 'Move selected sessions to folder',
    attrs: { 'aria-label': 'Move selected sessions to folder', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, disabled,
    on: { click: (event) => app.openBulkFolderMenu(event.currentTarget) },
  }, icon('folder', 14)),
  h('button', {
    class: 'icon-button bulk-action-button', type: 'button', title: 'Mark selected sessions done',
    attrs: { 'aria-label': 'Mark selected sessions done' }, disabled,
    on: { click: () => void app.actions.bulkSetDone() },
  }, icon('check', 14)),
  h('button', {
    class: 'icon-button bulk-action-button', type: 'button', title: 'Archive selected sessions',
    attrs: { 'aria-label': 'Archive selected sessions' }, disabled,
    on: { click: () => void app.actions.bulkArchive() },
  }, icon('archive', 14)),
  h('button', {
    class: 'icon-button bulk-action-button danger', type: 'button', title: 'Delete selected sessions',
    attrs: { 'aria-label': 'Delete selected sessions' }, disabled,
    on: { click: () => app.actions.openBulkDeleteDialog() },
  }, icon('trash', 14)),
  h('button', {
    class: 'icon-button bulk-action-button', type: 'button', title: 'Exit session selection',
    attrs: { 'aria-label': 'Exit session selection' },
    on: { click: () => app.actions.exitSessionSelectionMode() },
  }, icon('x', 14)));
}

function renderPinnedSection(sessions, state, app) {
  if (sessions.length === 0) return null;
  const open = sectionOpen(state, 'pinned');
  const header = sectionHeader(app, state, 'pinned', 'Pinned', sessions.length);
  const body = !open ? null
    : h('div', { class: 'session-list' }, sessions.map((session) => renderSessionItem(session, app, { showDestination: true })));
  return h('section', { class: 'sidebar-section section-pinned', attrs: { 'aria-label': 'Pinned' } }, header, body);
}

function renderFoldersSection(folderGroups, state, app, searchActive) {
  const open = sectionOpen(state, 'folders');
  const visibleGroups = searchActive ? filterFolderGroups(folderGroups) : folderGroups;
  const header = sectionHeader(app, state, 'folders', 'Folders', visibleGroups.length, {
    action: h('button', {
      class: 'icon-button section-add', type: 'button', title: 'New folder',
      attrs: { 'aria-label': 'New folder' },
      on: { click: () => app.actions.openCreateFolderDialog() },
    }, icon('plus', 15)),
  });
  const rootDrop = folderRootDropHandlers(state, app);
  if (!open) {
    return h('section', {
      class: 'sidebar-section section-folders', attrs: { 'aria-label': 'Folders' }, on: rootDrop,
    }, header);
  }
  let body;
  if (folderGroups.length === 0) {
    body = h('div', { class: 'section-empty' }, 'Create a folder to group sessions.');
  } else {
    body = visibleGroups.map((group) => renderFolderGroup(group, state, app));
  }
  return h('section', {
    class: 'sidebar-section section-folders', attrs: { 'aria-label': 'Folders' }, on: rootDrop,
  }, header, body);
}

function folderRootDropHandlers(state, app) {
  return {
    dragover(event) {
      const payload = readDragData(event.dataTransfer);
      if (!payload || payload.kind !== 'folder') return;
      if (!resolveFolderRootDrop(state.folders, payload.id, null)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      event.currentTarget.dataset.drop = 'root';
    },
    dragleave(event) {
      if (event.relatedTarget && event.currentTarget.contains?.(event.relatedTarget)) return;
      delete event.currentTarget.dataset.drop;
    },
    drop(event) {
      const payload = readDragData(event.dataTransfer);
      delete event.currentTarget.dataset.drop;
      if (!payload || payload.kind !== 'folder') return;
      const placement = resolveFolderRootDrop(state.folders, payload.id, null);
      if (!placement) return;
      event.preventDefault();
      event.stopPropagation();
      if (placement.changed) void app.actions.placeFolder(payload.id, placement);
    },
  };
}

function filterFolderGroups(groups) {
  const kept = [];
  for (const group of groups) {
    const children = filterFolderGroups(group.children ?? []);
    if (group.sessions.length > 0 || children.length > 0) {
      kept.push({ ...group, children });
    }
  }
  return kept;
}

function renderFolderGroup(group, state, app) {
  const { folder, sessions } = group;
  const children = group.children ?? [];
  const key = `folder:${folder.id}`;
  const inProject = folderProjectId(folder) !== null;
  const collapsed = !sectionOpen(state, key);
  const head = h('div', {
    class: 'folder-head-row', draggable: true, dataset: { folderId: folder.id },
    attrs: { title: 'Drag to reorder or nest; drop sessions here to file them' },
    on: folderDragHandlers(folder, state, app),
  },
    h('button', {
      class: 'project-head folder-head', type: 'button', title: folder.name,
      dataset: { focusKey: key },
      attrs: {
        'aria-expanded': collapsed ? 'false' : 'true',
        'aria-label': `${collapsed ? 'Expand' : 'Collapse'} folder ${folder.name}${countSuffix(sessions.length, 'session')}`,
      },
      on: { click: () => app.actions.toggleSection(key) },
    }, icon(collapsed ? 'chevron' : 'chevronDown', 13), icon('folder', 15),
    h('span', { class: 'project-name' }, folder.name),
    h('span', { class: 'section-count' }, sessions.length)),
    h('button', {
      class: 'icon-button folder-menu-button', type: 'button', title: 'Folder actions',
      attrs: { 'aria-label': `Folder actions for ${folder.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
      on: { click: (event) => {
        event.stopPropagation();
        app.openFolderMenu(folder.id, event.currentTarget);
      } },
    }, icon('more', 15)));
  const body = collapsed ? null : renderFolderBody(sessions, children, state, app);
  return h('div', { class: `folder-group ${inProject ? 'project-scoped' : ''}`.trim() }, head, body);
}

function folderDragHandlers(folder, state, app) {
  return {
    dragstart(event) {
      writeDragData(event.dataTransfer, 'folder', folder.id);
      event.currentTarget.classList.add('dragging');
      event.stopPropagation();
    },
    dragend(event) {
      event.currentTarget.classList.remove('dragging');
      delete event.currentTarget.dataset.drop;
    },
    dragover(event) {
      const payload = readDragData(event.dataTransfer);
      if (!payload) return;
      let placement = 'inside';
      if (payload.kind === 'folder') {
        const rect = event.currentTarget.getBoundingClientRect?.();
        placement = folderDropPlacement(event.clientY, rect);
        if (!resolveFolderDrop(state.folders, payload.id, folder.id, placement)) return;
      } else if (payload.kind === 'session') {
        const session = app.state.sessions.find((item) => item.id === payload.id);
        if (!session || !folderAppliesToSession(folder, session)) return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      const section = event.currentTarget.closest?.('.section-folders');
      if (section) delete section.dataset.drop;
      event.currentTarget.dataset.drop = placement;
      event.stopPropagation();
    },
    dragleave(event) {
      if (event.relatedTarget && event.currentTarget.contains?.(event.relatedTarget)) return;
      delete event.currentTarget.dataset.drop;
    },
    drop(event) {
      const payload = readDragData(event.dataTransfer);
      delete event.currentTarget.dataset.drop;
      if (!payload) return;
      event.preventDefault();
      event.stopPropagation();
      if (payload.kind === 'folder') {
        const rect = event.currentTarget.getBoundingClientRect?.();
        const placement = folderDropPlacement(event.clientY, rect);
        const resolved = resolveFolderDrop(state.folders, payload.id, folder.id, placement);
        if (resolved?.changed) void app.actions.placeFolder(payload.id, resolved);
      } else if (payload.kind === 'session') {
        const session = app.state.sessions.find((item) => item.id === payload.id);
        if (session && folderAppliesToSession(folder, session) && session.folderId !== folder.id) {
          void app.actions.setSessionFolder(payload.id, folder.id);
        }
      }
    },
  };
}

function renderFolderBody(sessions, children, state, app) {
  const parts = [];
  if (sessions.length > 0) {
    parts.push(h('div', { class: 'session-list' }, sessions.map((session) => renderSessionItem(session, app, { showDestination: true }))));
  }
  if (children.length > 0) {
    parts.push(h('div', { class: 'folder-children' }, children.map((child) => renderFolderGroup(child, state, app))));
  }
  if (parts.length === 0) {
    return h('div', { class: 'section-empty nested' }, 'No sessions in this folder.');
  }
  return parts;
}

function renderActiveSection(sessions, state, app) {
  const open = sectionOpen(state, 'active');
  const header = sectionHeader(app, state, 'active', 'Active', sessions.length);
  const body = !open ? null : (sessions.length === 0
    ? h('div', { class: 'section-empty' }, 'Project chats you open stay here until marked complete.')
    : h('div', { class: 'session-list' }, sessions.map((session) => renderSessionItem(session, app, { showDestination: true }))));
  return h('section', { class: 'sidebar-section section-active', attrs: { 'aria-label': 'Active' } }, header, body);
}

function renderChatsSection(sessions, state, app) {
  const open = sectionOpen(state, 'chats');
  const header = sectionHeader(app, state, 'chats', 'Chats', sessions.length, {
    action: h('button', {
      class: 'icon-button section-add', type: 'button', title: 'New projectless chat',
      attrs: { 'aria-label': 'New projectless chat' },
      on: { click: () => {
        void app.actions.openNewSession('chats');
      } },
    }, icon('plus', 15)),
  });
  const body = !open ? null : (sessions.length === 0
    ? h('div', { class: 'section-empty' }, 'Projectless chats live here.')
    : h('div', { class: 'session-list' }, sessions.map((session) => renderSessionItem(session, app, {}))));
  return h('section', { class: 'sidebar-section section-chats', attrs: { 'aria-label': 'Chats' } }, header, body);
}

function renderProjectsSection(projects, groups, state, app, searchActive = false) {
  const open = sectionOpen(state, 'projects');
  const visibleGroups = searchActive
    ? groups
      .map((group) => ({ ...group, folderGroups: filterFolderGroups(group.folderGroups ?? []) }))
      .filter((group) => group.sessions.length > 0 || group.folderGroups.length > 0)
    : groups;
  const header = sectionHeader(app, state, 'projects', 'Projects', visibleGroups.length, {
    action: h('button', {
      class: 'icon-button section-add', type: 'button', title: 'Add project folder',
      attrs: { 'aria-label': 'Add project folder' },
      on: { click: () => app.actions.openAddProjectDialog() },
    }, icon('plus', 15)),
  });
  if (!open) {
    return h('section', { class: 'sidebar-section section-projects', attrs: { 'aria-label': 'Projects' } }, header);
  }
  if (projects.length === 0) {
    return h('section', { class: 'sidebar-section section-projects', attrs: { 'aria-label': 'Projects' } },
      header, h('div', { class: 'section-empty' }, 'Add a trusted local folder to start project conversations.'));
  }
  const nodes = visibleGroups.map(({ project, sessions, folderGroups = [] }) => {
    const collapsed = state.sidebar.collapsedProjects?.has(project.id) === true;
    const projectIcon = icon(projectIconName(project), 15);
    const projectColor = projectColorValue(project);
    if (projectColor) {
      projectIcon.style.color = projectColor;
    }
    const parts = [];
    if (!collapsed) {
      if (folderGroups.length > 0) {
        parts.push(h('div', { class: 'project-folders' }, folderGroups.map((group) => renderFolderGroup(group, state, app))));
      }
      if (sessions.length > 0) {
        parts.push(h('div', { class: 'session-list' }, sessions.map((session) => renderSessionItem(session, app, {}))));
      }
      if (parts.length === 0) {
        parts.push(h('div', { class: 'section-empty nested' }, 'No completed chats yet.'));
      }
    }
    return h('div', { class: 'project-group' },
      h('div', { class: 'project-head-row' },
        h('button', {
          class: 'project-head', type: 'button',
          dataset: { focusKey: `project:${project.id}` },
          attrs: {
            'aria-expanded': collapsed ? 'false' : 'true',
            'aria-label': `${collapsed ? 'Expand' : 'Collapse'} project ${project.name}${countSuffix(sessions.length, 'session')}`,
          },
          title: `${project.name} · ${project.directory}`,
          on: { click: () => app.actions.toggleProjectCollapsed(project.id) },
        }, icon(collapsed ? 'chevron' : 'chevronDown', 13), projectIcon, h('span', { class: 'project-name' }, project.name),
        h('span', { class: 'section-count' }, sessions.length)),
        h('button', {
          class: 'icon-button project-menu-button', type: 'button', title: 'Project actions',
          attrs: { 'aria-label': `Project actions for ${project.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
          on: { click: (event) => {
            event.stopPropagation();
            app.openProjectMenu(project.id, event.currentTarget);
          } },
        }, icon('more', 15))),
      parts);
  });
  return h('section', { class: 'sidebar-section section-projects', attrs: { 'aria-label': 'Projects' } }, header, nodes);
}

function renderArchiveSection(archived, trash, state, app) {
  const open = state.sidebar.showArchive === true;
  const header = sectionHeader(app, state, 'archive', 'Archive', archived.length + trash.length);
  if (!open) return h('section', { class: 'sidebar-section section-archive' }, header);
  const nodes = [];
  if (archived.length > 0) {
    for (const session of archived) {
      nodes.push(h('div', { class: 'archive-row' },
        h('div', { class: 'archive-info' },
          h('span', { class: 'archive-title', title: session.title }, session.title),
          h('span', { class: 'archive-meta' }, `${destinationLabel(session)} · archived ${formatRelative(session.archivedAt)}`)),
        h('button', {
          class: 'button ghost small', type: 'button', on: { click: () => {
            void app.actions.unarchive(session.id);
          } },
        }, 'Restore')));
    }
  } else {
    nodes.push(h('div', { class: 'section-empty' }, 'No archived sessions.'));
  }
  if (trash.length > 0) {
    nodes.push(h('div', { class: 'archive-subhead' }, 'Recently deleted'));
    for (const item of trash) {
      nodes.push(h('div', { class: 'archive-row' },
        h('div', { class: 'archive-info' },
          h('span', { class: 'archive-title', title: item.session?.title ?? item.id }, item.session?.title ?? item.id),
          h('span', { class: 'archive-meta' }, `deleted ${formatRelative(item.deletedAt)}`)),
        h('button', {
          class: 'button ghost small', type: 'button', on: { click: () => {
            void app.actions.restoreTrash(item.id);
          } },
        }, 'Restore')));
    }
  }
  return h('section', { class: 'sidebar-section section-archive open' }, header, h('div', { class: 'archive-list' }, nodes));
}

function renderSessionItem(session, app, options) {
  const state = app.state;
  const selectionMode = state.sidebar.selectionMode === true;
  const bulkSelected = selectionMode && state.sidebar.selectedSessionIds instanceof Set
    && state.sidebar.selectedSessionIds.has(session.id);
  const selected = state.selectedId === session.id;
  const running = ['running', 'waiting'].includes(session.status);
  const done = session.workState === 'done';
  const pinned = isPinnedSession(session);
  const unread = session.unread === true;
  const attentionKind = session.attention?.kind ?? null;
  const statusText = unread ? attentionLabel(attentionKind) : session.status ?? 'idle';
  const projectSession = session.destination?.kind === 'project';
  const mainAttrs = {};
  if (selectionMode) {
    mainAttrs['aria-pressed'] = bulkSelected ? 'true' : 'false';
    mainAttrs['aria-label'] = `${bulkSelected ? 'Deselect' : 'Select'} ${session.title}`;
  } else if (unread) {
    mainAttrs['aria-label'] = `${session.title} · ${attentionLabel(attentionKind)}`;
  }
  if (selected && !selectionMode) mainAttrs['aria-current'] = 'page';
  const subline = [session.draft ? 'Draft' : null, sessionWorktreeLabel(session),
    options.showDestination ? destinationLabel(session) : null].filter(Boolean).join(' · ');
  const main = h('button', {
    class: 'session-main', type: 'button',
    attrs: Object.keys(mainAttrs).length > 0 ? mainAttrs : undefined,
    on: { click: () => {
      if (app.state.sidebar.selectionMode === true) {
        app.actions.toggleSessionSelected(session.id);
        return;
      }
      void app.actions.selectSession(session.id);
    } },
  },
  selectionMode ? h('span', {
    class: `bulk-check ${bulkSelected ? 'checked' : ''}`, attrs: { 'aria-hidden': 'true' },
  }, bulkSelected ? icon('check', 11) : null) : null,
  h('span', {
    class: `session-status ${running ? 'running' : unread ? 'unread' : done ? 'done' : 'idle'}`,
    title: statusText, attrs: { role: 'img', 'aria-label': statusText },
  },
  running ? h('span', { class: 'status-dot pulse' })
    : unread ? h('span', { class: 'status-dot attention-dot' })
      : done ? icon('check', 12) : h('span', { class: 'status-dot' })),
  h('span', { class: 'session-text' },
    h('span', { class: 'session-title', title: session.title }, session.title,
      isLeadSession(session) ? h('span', {
        class: 'session-lead-mark', title: 'Lead session', attrs: { 'aria-label': 'Lead session' },
      }, sessionRoleLabel(session.role)) : null),
    h('span', { class: 'session-sub' }, pinned
      ? h('span', { class: 'session-pin-mark', title: 'Pinned' }, icon('pin', 10)) : null,
    session.worktree ? h('span', { class: 'session-worktree-mark', title: session.worktree.path }, icon('git', 10)) : null,
    h('span', { class: 'session-sub-text', title: subline.length > 0 ? subline : undefined }, subline))));
  return h('div', {
    class: `session-item ${selected ? 'selected' : ''} ${bulkSelected ? 'bulk-selected' : ''} ${done ? 'done' : ''} ${pinned ? 'pinned' : ''} ${unread ? 'unread' : ''}`,
    draggable: selectionMode ? undefined : true,
    dataset: { sessionId: session.id },
    attrs: selectionMode ? undefined : { title: 'Drag to a folder to file this session' },
    on: sessionDragHandlers(session, app),
  },
    main,
    h('div', { class: 'session-actions' },
      h('button', {
        class: `icon-button pin-button ${pinned ? 'active' : ''}`, type: 'button',
        title: pinToggleLabel(session), attrs: { 'aria-label': pinToggleLabel(session), 'aria-pressed': pinned ? 'true' : 'false' },
        on: { click: (event) => {
          event.stopPropagation();
          void app.actions.setPinned(session.id, !pinned);
        } },
      }, icon('pin', 13)),
      projectSession && done ? h('button', {
        class: 'icon-button track-button', type: 'button',
        title: 'Track as in work', attrs: { 'aria-label': 'Track as in work' },
        on: { click: (event) => {
          event.stopPropagation();
          void app.actions.trackSession(session.id);
        } },
      }, icon('eye', 14)) : h('button', {
        class: `icon-button check-button ${done ? 'checked' : ''}`, type: 'button',
        title: done ? 'Mark not done' : 'Mark done',
        attrs: { 'aria-label': done ? 'Mark not done' : 'Mark done', 'aria-pressed': done ? 'true' : 'false' },
        on: { click: (event) => {
          event.stopPropagation();
          void app.actions.setDone(session.id, !done);
        } },
      }, icon('check', 13)),
      h('button', {
        class: 'icon-button more-button', type: 'button', title: 'Session actions',
        attrs: { 'aria-label': 'Session actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
        on: { click: (event) => {
          event.stopPropagation();
          app.actions.openSessionMenu(session.id, event.currentTarget);
        } },
      }, icon('more', 15))));
}

function sessionDragHandlers(session, app) {
  return {
    dragstart(event) {
      if (app.state.sidebar.selectionMode === true) {
        event.preventDefault();
        return;
      }
      writeDragData(event.dataTransfer, 'session', session.id);
      event.currentTarget.classList.add('dragging');
      event.stopPropagation();
    },
    dragend(event) {
      event.currentTarget.classList.remove('dragging');
    },
  };
}

function activeThemeIcon(state) {
  const themes = state.themes ?? [];
  const custom = themes.find((theme) => theme.id === state.preferences.customThemeId);
  if (custom) return 'palette';
  return state.preferences.theme === 'dark' ? 'moon' : 'sun';
}

function themeLabel(state) {
  const themes = state.themes ?? [];
  const custom = themes.find((theme) => theme.id === state.preferences.customThemeId);
  if (custom) return custom.name;
  const theme = state.preferences.theme;
  return theme === 'system' ? 'System' : theme === 'dark' ? 'Dark' : 'Light';
}
