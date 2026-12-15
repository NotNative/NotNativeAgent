// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatRelative } from './dom.js';
import { destinationLabel } from './state.js';
import { sidebarModel } from './sidebar-model.js';

export function renderSidebar(root, app) {
  const { state } = app;
  const model = sidebarModel(state.sessions, state.projects);
  const scroll = h('div', { class: 'sidebar-scroll' },
    renderActiveSection(model.active, state, app),
    renderChatsSection(model.chats, state, app),
    renderProjectsSection(state.projects, model.projectGroups, state, app),
    renderArchiveSection(model.archived, state.trash, state, app));
  const connectionLabel = state.connection === 'connected' ? 'Service connected' : state.connection === 'reconnecting' ? 'Reconnecting…' : 'Connecting…';
  mount(root, h('div', { class: 'sidebar-inner' },
    h('div', { class: 'brand-row' },
      h('div', { class: 'brand' },
        h('span', { class: 'brand-mark' }, 'N'),
        h('div', { class: 'brand-text' }, h('strong', null, 'NNA'), h('span', null, 'Desktop'))),
      h('button', {
        class: 'button primary new-session-button', type: 'button', title: 'New session (Ctrl+N)',
        attrs: { 'aria-label': 'New session' },
        on: { click: () => {
          void app.actions.openNewSession(null);
        } },
      }, icon('plus', 16), h('span', null, 'New session'))),
    scroll,
    h('div', { class: 'sidebar-footer' },
      h('div', { class: `connection-row ${state.connection}` },
        h('span', { class: 'connection-dot' }), h('span', null, connectionLabel)),
      h('div', { class: 'footer-buttons' },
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
          class: 'footer-button footer-theme', type: 'button', title: 'Cycle theme', on: { click: () => {
            void app.actions.cycleTheme();
          } },
        }, icon(state.preferences.theme === 'dark' ? 'moon' : 'sun', 15),
        h('span', null, themeLabel(state.preferences.theme)))))));
}

function sectionOpen(state, key) {
  return state.sidebar.collapsedSections?.has(key) !== true;
}

function sectionHeader(app, state, key, title, count, options = {}) {
  const open = key === 'archive' ? state.sidebar.showArchive === true : sectionOpen(state, key);
  const toggle = () => {
    if (key === 'archive') app.actions.toggleArchiveSection();
    else app.actions.toggleSection(key);
  };
  return h('div', { class: 'section-header' },
    h('button', {
      class: 'section-toggle', type: 'button', attrs: { 'aria-expanded': open ? 'true' : 'false' },
      on: { click: toggle },
    }, icon(open ? 'chevronDown' : 'chevron', 13),
    h('span', { class: 'section-title' }, title, count ? h('span', { class: 'section-count' }, count) : null)),
    options.action ?? null);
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

function renderProjectsSection(projects, groups, state, app) {
  const open = sectionOpen(state, 'projects');
  const header = sectionHeader(app, state, 'projects', 'Projects', projects.length, {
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
  const nodes = groups.map(({ project, sessions }) => {
    const collapsed = state.sidebar.collapsedProjects?.has(project.id) === true;
    return h('div', { class: 'project-group' },
      h('button', {
        class: 'project-head', type: 'button', attrs: { 'aria-expanded': collapsed ? 'false' : 'true' },
        title: project.directory,
        on: { click: () => app.actions.toggleProjectCollapsed(project.id) },
      }, icon(collapsed ? 'chevron' : 'chevronDown', 13), icon('folder', 15), h('span', { class: 'project-name' }, project.name),
      h('span', { class: 'section-count' }, sessions.length)),
      collapsed ? null : (sessions.length === 0
        ? h('div', { class: 'section-empty nested' }, 'No completed chats yet.')
        : h('div', { class: 'session-list' }, sessions.map((session) => renderSessionItem(session, app, {})))));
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
          h('span', { class: 'archive-title' }, session.title),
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
          h('span', { class: 'archive-title' }, item.session?.title ?? item.id),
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
  const selected = app.state.selectedId === session.id;
  const running = ['running', 'waiting'].includes(session.status);
  const done = session.workState === 'done';
  const projectSession = session.destination?.kind === 'project';
  const main = h('button', {
    class: 'session-main', type: 'button',
    on: { click: () => {
      void app.actions.selectSession(session.id);
    } },
  },
  h('span', { class: `session-status ${running ? 'running' : done ? 'done' : 'idle'}`, title: session.status ?? 'idle' },
    running ? h('span', { class: 'status-dot pulse' }) : done ? icon('check', 12) : h('span', { class: 'status-dot' })),
  h('span', { class: 'session-text' },
    h('span', { class: 'session-title' }, session.title),
    h('span', { class: 'session-sub' }, [session.draft ? 'Draft' : null, options.showDestination ? destinationLabel(session) : null].filter(Boolean).join(' · '))));
  return h('div', { class: `session-item ${selected ? 'selected' : ''} ${done ? 'done' : ''}` },
    main,
    h('div', { class: 'session-actions' },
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
        attrs: { 'aria-label': done ? 'Mark not done' : 'Mark done' },
        on: { click: (event) => {
          event.stopPropagation();
          void app.actions.setDone(session.id, !done);
        } },
      }, icon('check', 13)),
      h('button', {
        class: 'icon-button more-button', type: 'button', title: 'Session actions',
        attrs: { 'aria-label': 'Session actions' },
        on: { click: (event) => {
          event.stopPropagation();
          app.actions.openSessionMenu(session.id, event.currentTarget);
        } },
      }, icon('more', 15))));
}

function themeLabel(theme) {
  return theme === 'system' ? 'System' : theme === 'dark' ? 'Dark' : 'Light';
}
