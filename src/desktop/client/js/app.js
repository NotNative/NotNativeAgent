// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, clear } from './dom.js';
import { DesktopApi } from './api.js';
import { state, ensureSessionData, findSession, destinationLabel, modelLabel } from './state.js';
import { isLeadSession, isPinnedSession, pinToggleLabel, sessionRoleToggleLabel, sessionWorktreeLabel } from './sidebar-model.js';
import { flattenFolders, folderPath, foldersForSession, foldersForSessions } from './folders-model.js';
import { createActions } from './actions.js';
import { renderSidebar } from './sidebar.js';
import { renderTranscript } from './transcript.js';
import { renderWaitingDock } from './waiting.js';
import { renderComposer } from './composer.js';
import { renderNewSession } from './new-session.js';
import { renderRightPanel } from './panels.js';
import { renderDialogs } from './dialogs.js';
import { trapTopModalFocus } from './dialog-behavior.js';
import { toastRole } from './toast-behavior.js';
import { renderTrajectory, renderContext, renderContextPopover } from './views.js';
import { renderOverview } from './overview.js';
import { renderWorkPanel } from './work-panel.js';
import { renderPalette } from './palette.js';
import { connectEventStream } from './events.js';
import { applyAttentionCue, installAttentionTracking } from './notifications.js';
import { applyTheme } from './themes.js';
import { handleTranscriptClick } from './message-actions.js';
import { isComposingKeyEvent, isShortcutHelpKey, matchGlobalShortcut } from './shortcuts.js';
import {
  computeContextPopoverLayout, isPanelOverlayViewport, renderSessionViewTabs, resolveEscapeAction,
} from './header-controls.js';
import { createMenuController } from './menu.js';
import { applySidebarDrawerPresentation, sidebarDrawerPresentation } from './responsive-layout.js';

const api = new DesktopApi();
const app = {
  state,
  api,
  refs: {},
  actions: null,
};
app.actions = createActions(app);
const menuController = createMenuController({ root: () => app.refs.menuRoot });
app.applyPreferences = () => {
  const prefs = state.preferences;
  const media = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
  state.resolvedThemeDark = applyTheme(document.documentElement, prefs, state.themes, media).dark;
  document.documentElement.dataset.density = prefs.density || 'comfortable';
  document.documentElement.classList.toggle('reduce-motion', prefs.reduceMotion === true);
};
app.renderAll = () => {
  app.renderLayout();
  app.renderSidebar();
  app.renderTopbar();
  app.renderCenterView();
  app.renderRightPanel();
  app.renderPopover();
  app.renderDialogs();
  app.renderToasts();
  app.renderPalette();
};
app.renderPalette = () => {
  renderPalette(app);
};

app.renderLayout = () => {
  const layout = app.refs.layout;
  if (!layout) return;
  const width = typeof window !== 'undefined' ? window.innerWidth : 0;
  layout.classList.toggle('right-open', state.right.open && Boolean(state.selectedId) && !state.newSession);
  layout.style.setProperty('--right-width', `${state.right.width || 380}px`);
  const drawer = sidebarDrawerPresentation(width, state.sidebar.mobileOpen);
  applySidebarDrawerPresentation({ layout, sidebar: app.refs.sidebar, menuButton: app.refs.topbarMenuButton }, drawer);
};

app.renderSidebar = () => {
  if (!app.refs.sidebar) return;
  renderSidebar(app.refs.sidebar, app);
  applyAttentionCue(state);
  app.renderLayout();
};

app.renderTopbar = () => {
  const topbar = app.refs.topbar;
  if (!topbar) return;
  const activeElement = document.activeElement;
  const restoreView = activeElement?.dataset?.viewTab ?? null;
  const restoreChip = activeElement?.classList?.contains?.('context-chip') === true;
  const restorePanel = activeElement?.classList?.contains?.('topbar-panel-button') === true;
  const session = findSession(state.selectedId);
  const draft = state.newSession;
  const data = state.selectedId ? state.sessionData.get(state.selectedId) : null;
  const title = draft ? 'New session' : session?.title ?? 'Overview';
  const worktreeText = session ? sessionWorktreeLabel(session) : null;
  const roleText = isLeadSession(session) ? 'Lead' : null;
  const subtitle = draft ? `Draft · ${destinationLabel(draft.session ?? session)}${roleText ? ` · ${roleText}` : ''}${worktreeText ? ` · ${worktreeText}` : ''}`
    : session ? `${destinationLabel(session)}${worktreeText ? ` · ${worktreeText}` : ''}${roleText ? ` · ${roleText}` : ''} · ${modelLabel(session.model)}` : 'Workspace overview';
  const status = draft ? 'draft' : data?.status ?? session?.status ?? 'idle';
  const menuButton = h('button', { class: 'icon-button topbar-menu', type: 'button',
    attrs: { 'aria-label': 'Toggle sidebar', 'aria-controls': 'sidebar', 'aria-expanded': state.sidebar.mobileOpen ? 'true' : 'false' },
    on: { click: () => app.actions.toggleSidebar() } }, icon('menu', 18));
  app.refs.topbarMenuButton = menuButton;
  const left = h('div', { class: 'topbar-left' }, menuButton,
    h('div', { class: 'topbar-title' },
      h('div', { class: 'topbar-title-row' },
        h('h1', { title }, title),
        session && !draft ? statusBadge(status) : null),
      h('span', { class: 'topbar-subtitle', title: session?.directory ?? '' }, subtitle)));
  const tabs = session && !draft ? renderSessionViewTabs(app) : null;
  app.refs.viewTabs = tabs;
  const chip = session && !draft ? contextChip(app, data, state.view === 'context') : null;
  app.refs.contextChip = chip;
  const panelButton = session && !draft ? h('button', {
    class: `icon-button topbar-panel-button ${state.right.open ? 'active' : ''}`, type: 'button',
    title: 'Toggle workspace panel',
    attrs: {
      'aria-label': 'Toggle workspace panel',
      'aria-pressed': state.right.open ? 'true' : 'false',
      'aria-controls': 'right-panel',
    },
    on: { click: () => app.actions.toggleRightPanel() },
  }, icon('panel', 17)) : null;
  app.refs.panelToggleButton = panelButton;
  const right = h('div', { class: 'topbar-right' }, chip, panelButton);
  mount(topbar, left, tabs, right);
  applyAttentionCue(state);
  if (restoreView) app.focusViewTab(restoreView);
  else if (restoreChip) chip?.focus?.();
  else if (restorePanel) panelButton?.focus?.();
};

app.focusViewTab = (view) => {
  app.refs.viewTabs?.querySelector?.(`[data-view-tab="${view}"]`)?.focus?.();
};

function statusBadge(status) {
  const label = status === 'waiting' ? 'Waiting on you' : status === 'running' ? 'Running' : 'Idle';
  return h('span', { class: `badge status-badge status-${status}` },
    status === 'running' ? h('span', { class: 'spinner tiny' }) : h('span', { class: 'status-dot' }), label);
}

function contextChip(app, data, active) {
  const context = data?.context;
  const usage = context ? contextUsage(context) : null;
  const label = usage ? `${usage.percent === null ? formatTokens(usage.used) : `${usage.percent}%`} context` : 'Context';
  return h('button', {
    class: `context-chip ${active ? 'active' : ''}`, type: 'button',
    attrs: {
      'aria-label': 'Session context summary',
      'aria-expanded': state.contextPopoverOpen ? 'true' : 'false',
      'aria-haspopup': 'dialog',
      'aria-controls': 'popover-root',
    },
    on: { click: () => app.openContextPopover() },
  }, icon('spark', 14), h('span', null, label));
}

app.renderCenterView = () => {
  const refs = app.refs;
  if (!refs.transcriptView) return;
  const draft = state.newSession;
  const session = findSession(state.selectedId);
  const showLanding = Boolean(draft);
  const showSession = Boolean(session) && !showLanding;
  const chatView = showSession && state.view === 'chat';
  refs.transcriptView.classList.toggle('hidden', !chatView);
  refs.viewPanel.classList.toggle('hidden', !(showSession && state.view !== 'chat'));
  refs.viewPanel.setAttribute?.('aria-labelledby', state.view === 'context' ? 'view-tab-context' : 'view-tab-trajectory');
  refs.landingRoot.classList.toggle('hidden', !showLanding);
  refs.welcomeRoot.classList.toggle('hidden', Boolean(showSession) || showLanding);
  refs.waitingDock.classList.toggle('hidden', !chatView);
  refs.workPanel?.classList.toggle('hidden', !chatView);
  refs.composerRoot.classList.toggle('hidden', !chatView);
  if (showLanding) {
    renderNewSession(refs.landingRoot, app);
    return;
  }
  if (!showSession) {
    if (!state.overview.loaded && !state.overview.loading && !state.overview.error) {
      void app.actions.loadOverview();
    }
    renderOverview(refs.welcomeRoot, app);
    return;
  }
  if (state.view === 'chat') {
    app.renderTranscript();
    app.renderWorkPanel();
    app.renderWaitingDock();
    app.renderComposer();
    return;
  }
  if (state.view === 'trajectory') renderTrajectory(refs.viewPanel, app);
  else renderContext(refs.viewPanel, app);
};

app.renderLanding = () => {
  if (state.newSession) renderNewSession(app.refs.landingRoot, app);
};

app.renderTranscript = () => {
  if (!state.selectedId || state.newSession) return;
  renderTranscript(app.refs.transcriptView, app);
};

app.renderWorkPanel = () => {
  if (!app.refs.workPanel) return;
  renderWorkPanel(app.refs.workPanel, app);
};

let transcriptFrame = null;
app.scheduleTranscriptRender = () => {
  if (transcriptFrame !== null) return;
  transcriptFrame = requestAnimationFrame(() => {
    transcriptFrame = null;
    app.renderTranscript();
  });
};

app.renderWaitingDock = () => {
  if (!app.refs.waitingDock) return;
  renderWaitingDock(app.refs.waitingDock, app);
};

app.renderComposer = () => {
  if (!app.refs.composerRoot) return;
  if (!state.selectedId || state.newSession) {
    mount(app.refs.composerRoot);
    return;
  }
  renderComposer(app.refs.composerRoot, app);
};

app.renderRightPanel = () => {
  const panel = app.refs.rightPanel;
  if (!panel) return;
  renderRightPanel(panel, app);
  app.renderLayout();
};

app.renderDialogs = () => {
  renderDialogs(app.refs.dialogRoot, app);
};

app.renderToasts = () => {
  const root = app.refs.toastRoot;
  if (!root) return;
  mount(root, state.toasts.map((toast) => h('div', {
    class: `toast tone-${toast.tone}`,
    attrs: { role: toastRole(toast.tone) },
    on: {
      mouseenter: () => app.actions.pauseToast?.(toast.id),
      mouseleave: () => app.actions.resumeToast?.(toast.id),
      focusin: () => app.actions.pauseToast?.(toast.id),
      focusout: (event) => {
        if (!event?.relatedTarget || !event.currentTarget?.contains?.(event.relatedTarget)) app.actions.resumeToast?.(toast.id);
      },
    },
  },
  icon(toast.tone === 'error' ? 'alert' : toast.tone === 'success' ? 'check' : 'spark', 15),
  h('span', null, toast.message),
  h('button', {
    class: 'icon-button toast-close', type: 'button', attrs: { 'aria-label': 'Dismiss notification' },
    on: { click: () => app.actions.dismissToast?.(toast.id) },
  }, icon('x', 13)))));
};

app.renderPopover = () => {
  const root = app.refs.popoverRoot;
  if (!root) return;
  if (!state.contextPopoverOpen) {
    mount(root);
    return;
  }
  const previousButtons = [...(root.querySelectorAll?.('.context-popover button') ?? [])];
  const focusIndex = previousButtons.indexOf(document.activeElement);
  renderContextPopover(root, app);
  const viewportWidth = window.innerWidth;
  const layout = computeContextPopoverLayout({
    chipRect: app.refs.contextChip?.getBoundingClientRect?.() ?? null,
    viewport: { width: viewportWidth, height: window.innerHeight },
    panelOpen: state.right.open,
    panelWidth: state.right.width || 380,
    overlay: isPanelOverlayViewport(viewportWidth),
  });
  root.style.left = `${layout.left}px`;
  root.style.top = `${layout.top}px`;
  root.style.right = 'auto';
  root.style.width = `${layout.width}px`;
  root.style.maxHeight = `${layout.maxHeight}px`;
  if (focusIndex >= 0) {
    root.querySelectorAll?.('.context-popover button')?.[focusIndex]?.focus?.();
  }
};

app.openContextPopover = () => {
  state.contextPopoverOpen = !state.contextPopoverOpen;
  const data = state.selectedId ? state.sessionData.get(state.selectedId) : null;
  if (state.contextPopoverOpen && data && !data.contextLoaded) void app.actions.loadContext();
  if (state.contextPopoverOpen && data) void app.actions.loadContextSources(Boolean(data.sourcesLoaded), true);
  app.renderPopover();
  app.renderTopbar();
  if (state.contextPopoverOpen) {
    app.refs.popoverRoot?.querySelector?.('.context-popover button')?.focus?.();
  } else {
    app.refs.contextChip?.focus?.();
  }
};

app.closeContextPopover = (options = {}) => {
  state.contextPopoverOpen = false;
  app.renderPopover();
  app.renderTopbar();
  if (options.restoreFocus === true) app.refs.contextChip?.focus?.();
};

app.openSessionMenu = (sessionId, anchor) => {
  app.closeContextPopover();
  const session = findSession(sessionId);
  if (!session) return;
  const pinned = isPinnedSession(session);
  const folderItems = sessionFolderMenuItems(session);
  const menu = h('div', { class: 'session-menu', attrs: { role: 'menu', 'aria-label': 'Session actions' } },
    menuItem('pin', pinToggleLabel(session), () => {
      app.closeSessionMenu();
      void app.actions.setPinned(sessionId, !pinned);
    }),
    menuItem('edit', 'Rename…', () => app.actions.openRenameDialog(sessionId)),
    menuItem('bot', sessionRoleToggleLabel(session), () => {
      app.closeSessionMenu();
      void app.actions.setRole(sessionId, isLeadSession(session) ? 'session' : 'lead');
    }),
    ...(session.destination?.kind === 'project' ? [
      session.worktree
        ? menuItem('git', 'Remove worktree…', () => {
          app.closeSessionMenu();
          app.actions.openRemoveWorktreeDialog(sessionId);
        })
        : menuItem('git', 'Create worktree…', () => {
          app.closeSessionMenu();
          app.actions.openCreateWorktreeDialog(sessionId);
        }),
    ] : []),
    ...(folderItems.length > 0 ? [h('div', { class: 'menu-separator' }), ...folderItems] : []),
    h('div', { class: 'menu-separator' }),
    menuItem(session.workState === 'done' && session.destination?.kind === 'project' ? 'eye' : 'check',
      session.workState === 'done' ? (session.destination?.kind === 'project' ? 'Track as in work' : 'Mark not done') : 'Mark done',
      () => {
        app.closeSessionMenu();
        if (session.workState !== 'done') void app.actions.setDone(sessionId, true);
        else if (session.destination?.kind === 'project') void app.actions.trackSession(sessionId);
        else void app.actions.setDone(sessionId, false);
      }),
    menuItem('git', 'Fork session', () => {
      app.closeSessionMenu();
      void app.actions.forkSession(sessionId);
    }),
    menuItem('spark', 'Compact conversation', () => {
      app.closeSessionMenu();
      void app.actions.compactSession(sessionId);
    }),
    menuItem('chevron', 'Revert last turn', () => {
      app.closeSessionMenu();
      void app.actions.revertSession(sessionId);
    }),
    menuItem('refresh', 'Restore reverted turn', () => {
      app.closeSessionMenu();
      void app.actions.unrevertSession(sessionId);
    }),
    menuItem('archive', 'Archive session', () => {
      app.closeSessionMenu();
      void app.actions.archiveSession(sessionId);
    }),
    h('div', { class: 'menu-separator' }),
    menuItem('trash', 'Delete session…', () => {
      app.closeSessionMenu();
      app.actions.openDeleteDialog(sessionId);
    }, 'danger'));
  showMenu(menu, anchor, 330);
};

function sessionFolderMenuItems(session) {
  const allFolders = Array.isArray(state.folders) ? state.folders : [];
  const folders = foldersForSession(allFolders, session);
  const activeFolderId = folders.some((folder) => folder.id === session.folderId) ? session.folderId : null;
  const items = flattenFolders(folders).map(({ folder }) => {
    const current = folder.id === activeFolderId;
    const label = folderPath(allFolders, folder.id) || folder.name;
    return menuItem(current ? 'check' : 'folder', current ? `In ${label}` : `Move to ${label}`, () => {
      app.closeSessionMenu();
      void app.actions.setSessionFolder(session.id, folder.id);
    });
  });
  if (activeFolderId) {
    items.push(menuItem('x', 'Remove from folder', () => {
      app.closeSessionMenu();
      void app.actions.setSessionFolder(session.id, null);
    }));
  }
  return items;
}

app.openBulkFolderMenu = (anchor) => {
  app.closeContextPopover();
  const allFolders = Array.isArray(state.folders) ? state.folders : [];
  const selected = state.sidebar.selectedSessionIds instanceof Set ? state.sidebar.selectedSessionIds : new Set();
  const selectedSessions = state.sessions.filter((session) => selected.has(session.id));
  const folders = foldersForSessions(allFolders, selectedSessions);
  const hasFiled = selectedSessions.some((session) => session.folderId);
  const items = flattenFolders(folders).map(({ folder }) => {
    const label = folderPath(allFolders, folder.id) || folder.name;
    return menuItem('folder', `Move to ${label}`, () => {
      app.closeSessionMenu();
      void app.actions.bulkSetFolder(folder.id);
    });
  });
  if (items.length === 0) {
    items.push(menuItem('folder', 'No folders yet', () => {}, '', true));
  }
  if (hasFiled) {
    items.push(h('div', { class: 'menu-separator' }));
    items.push(menuItem('x', 'Remove from folder', () => {
      app.closeSessionMenu();
      void app.actions.bulkSetFolder(null);
    }));
  }
  const menu = h('div', {
    class: 'session-menu', attrs: { role: 'menu', 'aria-label': 'Move selected sessions to folder' },
  }, ...items);
  showMenu(menu, anchor, 260);
};

app.openFolderMenu = (folderId, anchor) => {
  app.closeContextPopover();
  const folders = Array.isArray(state.folders) ? state.folders : [];
  const folder = folders.find((item) => item.id === folderId);
  if (!folder) return;
  const scope = folder.projectId ?? null;
  const siblings = folders.filter((item) => (
    (item.parentId ?? null) === (folder.parentId ?? null) && (item.projectId ?? null) === scope
  ));
  const index = siblings.findIndex((item) => item.id === folderId);
  const menu = h('div', { class: 'session-menu', attrs: { role: 'menu', 'aria-label': 'Folder actions' } },
    menuItem('chevronUp', 'Move folder up', () => {
      app.closeSessionMenu();
      void app.actions.moveFolder(folderId, 'up');
    }, '', index <= 0),
    menuItem('chevronDown', 'Move folder down', () => {
      app.closeSessionMenu();
      void app.actions.moveFolder(folderId, 'down');
    }, '', index < 0 || index === siblings.length - 1),
    h('div', { class: 'menu-separator' }),
    menuItem('plus', 'New subfolder…', () => {
      app.closeSessionMenu();
      app.actions.openCreateFolderDialog(folderId);
    }),
    menuItem('folder', 'Move into…', () => {
      app.closeSessionMenu();
      app.actions.openMoveFolderDialog(folderId);
    }),
    ...(folder.parentId
      ? [menuItem('chevronUp', 'Move to top level', () => {
        app.closeSessionMenu();
        void app.actions.moveFolderToTop(folderId);
      })] : []),
    h('div', { class: 'menu-separator' }),
    menuItem('edit', 'Rename folder…', () => {
      app.actions.openRenameFolderDialog(folderId);
    }),
    menuItem('trash', 'Delete folder…', () => {
      app.actions.openDeleteFolderDialog(folderId);
    }, 'danger'));
  showMenu(menu, anchor, 230);
};

app.openProjectMenu = (projectId, anchor) => {
  app.closeContextPopover();
  const project = state.projects.find((item) => item.id === projectId);
  if (!project) return;
  const menu = h('div', { class: 'session-menu', attrs: { role: 'menu', 'aria-label': 'Project actions' } },
    menuItem('edit', 'Customize project…', () => {
      app.closeSessionMenu();
      app.actions.openEditProjectDialog(projectId);
    }),
    menuItem('folder', 'New folder…', () => {
      app.closeSessionMenu();
      app.actions.openCreateFolderDialog(null, projectId);
    }),
    menuItem('plus', 'New session here', () => {
      app.closeSessionMenu();
      void app.actions.openNewSession({ kind: 'project', projectId });
    }));
  showMenu(menu, anchor, 170);
};

function showMenu(menu, anchor, fallbackHeight) {
  menuController.open(menu, anchor);
  positionMenu(menu, anchor, fallbackHeight);
}

function positionMenu(menu, anchor, fallbackHeight) {
  const rect = anchor.getBoundingClientRect();
  const width = 224;
  const height = Math.min(menu.offsetHeight || fallbackHeight, window.innerHeight - 16);
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const top = rect.bottom + height + 8 > window.innerHeight ? Math.max(8, rect.top - height - 6) : rect.bottom + 6;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function menuItem(iconName, label, handler, tone = '', disabled = false) {
  return h('button', {
    class: `session-menu-item ${tone}`, type: 'button',
    attrs: { role: 'menuitem', ...(disabled ? { disabled: 'true', 'aria-disabled': 'true' } : {}) },
    on: { click: handler },
  }, icon(iconName, 14), h('span', null, label));
}

app.closeSessionMenu = (options = {}) => {
  menuController.close(options);
};

function contextUsage(context) {
  const measurement = context.measurement ?? {};
  const observed = context.contextUsage ?? {};
  const used = finite(measurement.tokens) ?? finite(measurement.estimated_tokens) ?? finite(observed.estimatedTokens) ?? 0;
  const limit = finite(measurement.windowTokens) ?? finite(measurement.limitTokens) ?? finite(observed.limitTokens) ?? null;
  return { used, limit, percent: limit ? Math.round((used / limit) * 100) : null };
}

function formatTokens(value) {
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

function finite(value) {
  return Number.isFinite(value) ? value : null;
}

function buildShell() {
  const root = document.getElementById('app');
  root.className = 'app-root';
  const layout = h('div', { class: 'layout', id: 'layout' },
    h('aside', { class: 'sidebar', id: 'sidebar', attrs: { 'aria-label': 'Projects and sessions' } }),
    h('div', { class: 'sidebar-scrim', on: { click: () => app.actions.toggleSidebar(false, { restoreFocus: true }) } }),
    h('main', { class: 'main', id: 'main' },
      h('header', { class: 'topbar', id: 'topbar' }),
      h('div', { class: 'center' },
        h('div', { class: 'view-stack' },
          h('div', {
            class: 'transcript-view', id: 'transcript-view',
            attrs: { role: 'tabpanel', 'aria-labelledby': 'view-tab-chat' },
          }),
          h('div', {
            class: 'view-panel hidden', id: 'view-panel',
            attrs: { role: 'tabpanel', 'aria-labelledby': 'view-tab-trajectory' },
          }),
          h('div', { class: 'landing-root hidden', id: 'landing-root' }),
          h('div', { class: 'welcome-root hidden', id: 'welcome-root' })),
        h('div', { class: 'work-panel hidden', id: 'work-panel' }),
        h('div', { class: 'waiting-dock hidden empty', id: 'waiting-dock' }),
        h('div', { class: 'composer-wrap hidden', id: 'composer-root' }))),
    h('div', {
      class: 'panel-scrim',
      attrs: { 'aria-hidden': 'true' },
      on: { click: () => app.actions.toggleRightPanel(false) },
    }),
    h('aside', { class: 'right-panel', id: 'right-panel', attrs: { 'aria-label': 'Workspace panel' } }),
    h('div', { class: 'popover-root', id: 'popover-root' }),
    h('div', { class: 'menu-root', id: 'menu-root' }),
    h('div', { class: 'dialog-root empty', id: 'dialog-root' }),
    h('div', { class: 'palette-root', id: 'palette-root' }),
    h('div', { class: 'toast-root', id: 'toast-root', attrs: { 'aria-live': 'polite' } }));
  mount(root, layout);
  app.refs = {
    root,
    layout,
    sidebar: document.getElementById('sidebar'),
    topbar: document.getElementById('topbar'),
    transcriptView: document.getElementById('transcript-view'),
    viewPanel: document.getElementById('view-panel'),
    landingRoot: document.getElementById('landing-root'),
    welcomeRoot: document.getElementById('welcome-root'),
    workPanel: document.getElementById('work-panel'),
    waitingDock: document.getElementById('waiting-dock'),
    composerRoot: document.getElementById('composer-root'),
    rightPanel: document.getElementById('right-panel'),
    popoverRoot: document.getElementById('popover-root'),
    menuRoot: document.getElementById('menu-root'),
    dialogRoot: document.getElementById('dialog-root'),
    paletteRoot: document.getElementById('palette-root'),
    toastRoot: document.getElementById('toast-root'),
  };
  app.refs.transcriptView.addEventListener('click', (event) => {
    void handleTranscriptClick(event);
  });
}

function installGlobalListeners() {
  window.addEventListener('keydown', (event) => {
    if (state.settingsUi?.shortcuts?.recordingId && state.dialogs?.type === 'settings') {
      event.preventDefault();
      app.actions.captureShortcut(event);
      return;
    }
    if (!isComposingKeyEvent(event)) {
      const shortcut = matchGlobalShortcut(event, state.preferences);
      if (shortcut === 'newSession') {
        event.preventDefault();
        void app.actions.openNewSession(null);
        return;
      }
      if (shortcut === 'commandPalette') {
        event.preventDefault();
        app.actions.toggleCommandPalette();
        return;
      }
      if (shortcut === 'toggleSidebar') {
        event.preventDefault();
        app.actions.toggleSidebar();
        return;
      }
      if (shortcut === 'togglePanel') {
        event.preventDefault();
        app.actions.toggleRightPanel();
        return;
      }
      if (shortcut === 'diagnostics') {
        event.preventDefault();
        void app.actions.openDiagnostics();
        return;
      }
      if (!state.dialogs && isShortcutHelpKey(event, event.target)) {
        event.preventDefault();
        app.actions.openShortcutHelp();
        return;
      }
    }
    if (event.key === 'Tab' && !isComposingKeyEvent(event) && !event.defaultPrevented) {
      const paletteCard = state.palette.open ? app.refs.paletteRoot?.querySelector?.('.palette-card') ?? null : null;
      trapTopModalFocus(event, { paletteCard, dialogCard: state.dialogs ? app.refs.dialogRoot?.querySelector?.('.dialog-card') ?? null : null });
    }
    if (event.key === 'Escape' && !isComposingKeyEvent(event)) {
      const escapeAction = resolveEscapeAction({
        paletteOpen: state.palette.open,
        contextPopoverOpen: state.contextPopoverOpen,
        menuOpen: menuController.isOpen(),
        dialogOpen: Boolean(state.dialogs),
        panelOverlayOpen: state.right.open && isPanelOverlayViewport(window.innerWidth),
        sidebarOpen: state.sidebar.mobileOpen,
      });
      if (escapeAction === 'palette') app.actions.closeCommandPalette();
      else if (escapeAction === 'context-popover') app.closeContextPopover({ restoreFocus: true });
      else if (escapeAction === 'session-menu') app.closeSessionMenu();
      else if (escapeAction === 'dialog') app.actions.closeDialog();
      else if (escapeAction === 'right-panel') app.actions.toggleRightPanel(false, { restoreFocus: true });
      else if (escapeAction === 'sidebar') app.actions.toggleSidebar(false, { restoreFocus: true });
    }
  });
  document.addEventListener('mousedown', (event) => {
    if (state.contextPopoverOpen && !event.target.closest?.('.popover-root, .context-chip')) app.closeContextPopover();
    if (menuController.isOpen() && !event.target.closest?.('.session-menu, .more-button, .folder-menu-button, .bulk-folder-button, .project-menu-button')) {
      app.closeSessionMenu({ restoreFocus: false });
    }
  });
  window.addEventListener('blur', () => {
    if (menuController.isOpen()) app.closeSessionMenu({ restoreFocus: false });
  });
  window.addEventListener('resize', () => {
    app.renderLayout();
    if (state.contextPopoverOpen) app.renderPopover();
  });
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', () => (app.applyPreferences(), app.renderSidebar()));
}

async function init() {
  const root = document.getElementById('app');
  root.innerHTML = '<div class="boot-screen"><span class="spinner"></span><span>Starting NNA Desktop…</span></div>';
  try {
    await api.bootstrap();
    buildShell();
    installGlobalListeners();
    app.applyPreferences();
    await app.actions.loadInitial();
    connectEventStream(app);
    installAttentionTracking(app);
  } catch (error) {
    showBootError(root, error);
  }
}

function showBootError(root, error) {
  root.innerHTML = '';
  mount(root, h('div', { class: 'boot-error' },
    h('div', { class: 'boot-error-card' },
      h('div', { class: 'brand-mark' }, 'N'),
      h('h1', null, 'NNA Desktop could not connect'),
      h('p', null, error.message || 'Unknown startup failure'),
      h('p', { class: 'muted small' }, `Code: ${error.code || 'unknown'}`),
      h('p', { class: 'muted small' }, 'Start the service with nna ui and open the printed loopback URL again.'))));
}

void init();
