// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, formatRelative } from './dom.js';
import { destinationLabel } from './state.js';

export function renderSidebar(root, app) {
  const { state } = app;
  const projects = state.projects;
  const visible = state.sessions.filter((session) => session.archivedAt === null);
  const activeSessions = visible
    .filter((session) => session.workState === 'open' && session.activeAt !== null)
    .sort((left, right) => (right.activeAt ?? 0) - (left.activeAt ?? 0))
    .slice(0, 30);
  const chatSessions = sortSessions(visible.filter((session) => session.destination?.kind === 'chats'));
  const archived = state.sessions
    .filter((session) => session.archivedAt !== null)
    .sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0));
  const scroll = h('div', { class: 'sidebar-scroll' },
    renderSection('Active', activeSessions, app, { empty: 'Open a chat to add it to Active.', showDestination: true }),
    renderChatsSection(chatSessions, app),
    renderProjectsSection(projects, visible, app),
    renderArchiveSection(archived, state.trash, state, app));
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
          class: 'footer-button', type: 'button', title: 'Cycle theme', on: { click: () => {
            void app.actions.cycleTheme();
          } },
        }, icon(state.preferences.theme === 'dark' ? 'moon' : 'sun', 15),
        h('span', null, themeLabel(state.preferences.theme)))))));
}

function renderSection(title, sessions, app, options = {}) {
  const header = h('div', { class: 'section-header' },
    h('span', { class: 'section-title' }, title, sessions.length ? h('span', { class: 'section-count' }, sessions.length) : null));
  const body = sessions.length === 0
    ? (options.empty ? h('div', { class: 'section-empty' }, options.empty) : null)
    : h('div', { class: 'session-list' }, sessions.map((session) => renderSessionItem(session, app, options)));
  return h('section', { class: `sidebar-section section-${title.toLowerCase()}`, attrs: { 'aria-label': title } }, header, body);
}

function renderChatsSection(sessions, app) {
  const header = h('div', { class: 'section-header' },
    h('span', { class: 'section-title' }, 'Chats', sessions.length ? h('span', { class: 'section-count' }, sessions.length) : null),
    h('button', {
      class: 'icon-button section-add', type: 'button', title: 'New projectless chat',
      attrs: { 'aria-label': 'New projectless chat' },
      on: { click: () => {
        void app.actions.openNewSession('chats');
      } },
    }, icon('plus', 15)));
  const body = sessions.length === 0
    ? h('div', { class: 'section-empty' }, 'Projectless chats live here.')
    : h('div', { class: 'session-list' }, sessions.map((session) => renderSessionItem(session, app, {})));
  return h('section', { class: 'sidebar-section section-chats', attrs: { 'aria-label': 'Chats' } }, header, body);
}

function renderProjectsSection(projects, sessions, app) {
  const header = h('div', { class: 'section-header' },
    h('span', { class: 'section-title' }, 'Projects', projects.length ? h('span', { class: 'section-count' }, projects.length) : null),
    h('button', {
      class: 'icon-button section-add', type: 'button', title: 'Add project folder',
      attrs: { 'aria-label': 'Add project folder' },
      on: { click: () => app.actions.openAddProjectDialog() },
    }, icon('plus', 15)));
  if (projects.length === 0) {
    return h('section', { class: 'sidebar-section section-projects', attrs: { 'aria-label': 'Projects' } },
      header, h('div', { class: 'section-empty' }, 'Add a trusted local folder to start project conversations.'));
  }
  const groups = projects.map((project) => {
    const collapsed = app.state.sidebar.collapsedProjects?.has(project.id) === true;
    const own = sortSessions(sessions.filter((session) => session.destination?.kind === 'project' && session.destination.projectId === project.id));
    return h('div', { class: 'project-group' },
      h('button', {
        class: 'project-head', type: 'button', attrs: { 'aria-expanded': collapsed ? 'false' : 'true' },
        title: project.directory,
        on: { click: () => app.actions.toggleProjectCollapsed(project.id) },
      }, icon(collapsed ? 'chevron' : 'chevronDown', 13), icon('folder', 15), h('span', { class: 'project-name' }, project.name),
      h('span', { class: 'section-count' }, own.length)),
      collapsed ? null : (own.length === 0
        ? h('div', { class: 'section-empty nested' }, 'No chats yet.')
        : h('div', { class: 'session-list' }, own.map((session) => renderSessionItem(session, app, {})))));
  });
  return h('section', { class: 'sidebar-section section-projects', attrs: { 'aria-label': 'Projects' } }, header, groups);
}

function renderArchiveSection(archived, trash, state, app) {
  const open = state.sidebar.showArchive === true;
  const header = h('button', {
    class: 'section-header clickable', type: 'button', attrs: { 'aria-expanded': open ? 'true' : 'false' },
    on: { click: () => app.actions.toggleArchiveSection() },
  }, icon(open ? 'chevronDown' : 'chevron', 13), h('span', { class: 'section-title' }, 'Archive'),
  h('span', { class: 'section-count' }, archived.length + trash.length));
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
    options.showDestination || session.draft
      ? h('span', { class: 'session-sub' }, [session.draft ? 'Draft' : null, options.showDestination ? destinationLabel(session) : null].filter(Boolean).join(' · '))
      : null));
  return h('div', { class: `session-item ${selected ? 'selected' : ''} ${done ? 'done' : ''}` },
    main,
    h('div', { class: 'session-actions' },
      h('button', {
        class: `icon-button check-button ${done ? 'checked' : ''}`, type: 'button',
        title: done ? 'Reopen session' : 'Mark done',
        attrs: { 'aria-label': done ? 'Reopen session' : 'Mark done' },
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

function sortSessions(sessions) {
  return [...sessions].sort((left, right) => {
    if (left.workState !== right.workState) return left.workState === 'done' ? 1 : -1;
    return (right.lastActivityAt ?? right.updatedAt ?? 0) - (left.lastActivityAt ?? left.updatedAt ?? 0);
  });
}

function themeLabel(theme) {
  return theme === 'system' ? 'System' : theme === 'dark' ? 'Dark' : 'Light';
}
