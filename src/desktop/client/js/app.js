// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, clear } from './dom.js';
import { DesktopApi } from './api.js';
import { state, ensureSessionData, findSession, destinationLabel, modelLabel } from './state.js';
import { isPinnedSession, pinToggleLabel, sessionWorktreeLabel } from './sidebar-model.js';
import { createActions } from './actions.js';
import { renderSidebar } from './sidebar.js';
import { renderTranscript } from './transcript.js';
import { renderWaitingDock } from './waiting.js';
import { renderComposer } from './composer.js';
import { renderNewSession } from './new-session.js';
import { renderRightPanel } from './panels.js';
import { renderDialogs } from './dialogs.js';
import { renderTrajectory, renderContext, renderContextPopover } from './views.js';
import { renderWorkPanel } from './work-panel.js';
import { renderPalette } from './palette.js';
import { connectEventStream } from './events.js';
import { applyAttentionCue, installAttentionTracking } from './notifications.js';

const api = new DesktopApi();
const app = {
  state,
  api,
  refs: {},
  actions: null,
};
app.actions = createActions(app);

app.applyPreferences = () => {
  const prefs = state.preferences;
  const media = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
  const dark = prefs.theme === 'dark' || (prefs.theme === 'system' && media);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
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
  const rightVisible = state.right.open && Boolean(state.selectedId) && !state.newSession;
  layout.classList.toggle('right-open', rightVisible);
  layout.classList.toggle('sidebar-open', state.sidebar.mobileOpen === true);
  layout.style.setProperty('--right-width', `${state.right.width || 380}px`);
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
  const session = findSession(state.selectedId);
  const draft = state.newSession;
  const data = state.selectedId ? state.sessionData.get(state.selectedId) : null;
  const title = draft ? 'New session' : session?.title ?? 'NNA Desktop';
  const worktreeText = session ? sessionWorktreeLabel(session) : null;
  const subtitle = draft ? `Draft · ${destinationLabel(draft.session ?? session)}${worktreeText ? ` · ${worktreeText}` : ''}`
    : session ? `${destinationLabel(session)}${worktreeText ? ` · ${worktreeText}` : ''} · ${modelLabel(session.model)}` : 'Local-first agent workspace';
  const status = draft ? 'draft' : data?.status ?? session?.status ?? 'idle';
  const left = h('div', { class: 'topbar-left' },
    h('button', {
      class: 'icon-button topbar-menu', type: 'button', attrs: { 'aria-label': 'Toggle sidebar' },
      on: { click: () => app.actions.toggleSidebar() },
    }, icon('menu', 18)),
    h('div', { class: 'topbar-title' },
      h('div', { class: 'topbar-title-row' },
        h('h1', { title }, title),
        session && !draft ? statusBadge(status) : null),
      h('span', { class: 'topbar-subtitle', title: session?.directory ?? '' }, subtitle)));
  const tabs = session && !draft ? h('nav', { class: 'view-tabs', attrs: { 'aria-label': 'Session views' } },
    [['chat', 'Chat'], ['trajectory', 'Trajectory'], ['context', 'Context']].map(([view, label]) => h('button', {
      class: `view-tab ${state.view === view ? 'active' : ''}`, type: 'button',
      attrs: { 'aria-selected': state.view === view ? 'true' : 'false' },
      on: { click: () => app.actions.setView(view) },
    }, label))) : null;
  const right = h('div', { class: 'topbar-right' },
    session && !draft ? contextChip(app, data, state.view === 'context') : null,
    session && !draft ? h('button', {
      class: `icon-button topbar-panel-button ${state.right.open ? 'active' : ''}`, type: 'button',
      title: 'Toggle workspace panel', attrs: { 'aria-label': 'Toggle workspace panel', 'aria-pressed': state.right.open ? 'true' : 'false' },
      on: { click: () => app.actions.toggleRightPanel() },
    }, icon('panel', 17)) : null);
  mount(topbar, left, tabs, right);
  applyAttentionCue(state);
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
    attrs: { 'aria-label': 'Session context summary', 'aria-expanded': state.contextPopoverOpen ? 'true' : 'false' },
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
    renderWelcome(refs.welcomeRoot, app);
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
  mount(root, state.toasts.map((toast) => h('div', { class: `toast tone-${toast.tone}`, attrs: { role: 'status' } },
    icon(toast.tone === 'error' ? 'alert' : toast.tone === 'success' ? 'check' : 'spark', 15),
    h('span', null, toast.message),
    h('button', {
      class: 'icon-button toast-close', type: 'button', attrs: { 'aria-label': 'Dismiss notification' },
      on: {
        click: () => {
          state.toasts = state.toasts.filter((item) => item.id !== toast.id);
          app.renderToasts();
        },
      },
    }, icon('x', 13)))));
};

app.renderPopover = () => {
  const root = app.refs.popoverRoot;
  if (!root) return;
  if (!state.contextPopoverOpen) {
    mount(root);
    return;
  }
  renderContextPopover(root, app);
  root.style.right = state.right.open ? `${(state.right.width || 380) + 18}px` : '18px';
};

app.openContextPopover = () => {
  state.contextPopoverOpen = !state.contextPopoverOpen;
  const data = state.selectedId ? state.sessionData.get(state.selectedId) : null;
  if (state.contextPopoverOpen && data && !data.contextLoaded) void app.actions.loadContext();
  app.renderPopover();
  app.renderTopbar();
};

app.closeContextPopover = () => {
  state.contextPopoverOpen = false;
  app.renderPopover();
  app.renderTopbar();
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
  mount(app.refs.menuRoot, menu);
  positionMenu(menu, anchor, 330);
};

function sessionFolderMenuItems(session) {
  const folders = Array.isArray(state.folders) ? state.folders : [];
  const activeFolderId = folders.some((folder) => folder.id === session.folderId) ? session.folderId : null;
  const items = folders.map((folder) => {
    const current = folder.id === activeFolderId;
    return menuItem(current ? 'check' : 'folder', current ? `In ${folder.name}` : `Move to ${folder.name}`, () => {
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

app.openFolderMenu = (folderId, anchor) => {
  app.closeContextPopover();
  const folders = Array.isArray(state.folders) ? state.folders : [];
  const index = folders.findIndex((item) => item.id === folderId);
  if (index < 0) return;
  const menu = h('div', { class: 'session-menu', attrs: { role: 'menu', 'aria-label': 'Folder actions' } },
    menuItem('chevronUp', 'Move folder up', () => {
      app.closeSessionMenu();
      void app.actions.moveFolder(folderId, 'up');
    }, '', index === 0),
    menuItem('chevronDown', 'Move folder down', () => {
      app.closeSessionMenu();
      void app.actions.moveFolder(folderId, 'down');
    }, '', index === folders.length - 1),
    h('div', { class: 'menu-separator' }),
    menuItem('edit', 'Rename folder…', () => {
      app.actions.openRenameFolderDialog(folderId);
    }),
    menuItem('trash', 'Delete folder…', () => {
      app.actions.openDeleteFolderDialog(folderId);
    }, 'danger'));
  mount(app.refs.menuRoot, menu);
  positionMenu(menu, anchor, 154);
};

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

app.closeSessionMenu = () => {
  if (app.refs.menuRoot) mount(app.refs.menuRoot);
};

function renderWelcome(container, app) {
  const providerless = app.state.providers.providerless || app.state.providers.profiles.length === 0;
  mount(container, h('div', { class: 'welcome' },
    h('div', { class: 'welcome-mark' }, icon('spark', 30)),
    h('h1', null, 'Your local-first agent workspace'),
    h('p', { class: 'welcome-lead' }, 'Pick up a chat from the sidebar, or start a new session in a trusted project. Conversations, transcripts, and settings stay under ~/.nna.'),
    h('div', { class: 'welcome-actions' },
      h('button', { class: 'button primary large', type: 'button', on: { click: () => {
        void app.actions.openNewSession(null);
      } } },
        icon('plus', 17), 'New session'),
      h('button', { class: 'button secondary large', type: 'button', on: { click: () => app.actions.openSettings('providers') } },
        icon('settings', 16), 'Configure providers')),
    providerless ? h('div', { class: 'callout warning welcome-callout' },
      icon('alert', 16),
      h('div', null, h('strong', null, 'No provider is configured yet.'),
        h('p', null, 'Open Settings → Providers to add an endpoint and model. You can create sessions now and send after configuring the provider.'))) : null,
    h('div', { class: 'welcome-hints' },
      hint('1', 'New session', 'Ctrl+N opens a composer-first draft with destination, model, posture, and durable goal.'),
      hint('2', 'Review while running', 'Tool calls group into phases and fold away above the final answer.'),
      hint('3', 'Work beside the chat', 'Files, Changes, and a streaming Terminal live in the right panel.'))));
}

function hint(index, title, body) {
  return h('div', { class: 'welcome-hint' },
    h('span', { class: 'hint-index' }, index), h('div', null, h('strong', null, title), h('p', null, body)));
}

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
    h('div', { class: 'sidebar-scrim', on: { click: () => app.actions.toggleSidebar(false) } }),
    h('main', { class: 'main', id: 'main' },
      h('header', { class: 'topbar', id: 'topbar' }),
      h('div', { class: 'center' },
        h('div', { class: 'view-stack' },
          h('div', { class: 'transcript-view', id: 'transcript-view' }),
          h('div', { class: 'view-panel hidden', id: 'view-panel' }),
          h('div', { class: 'landing-root hidden', id: 'landing-root' }),
          h('div', { class: 'welcome-root hidden', id: 'welcome-root' })),
        h('div', { class: 'work-panel hidden', id: 'work-panel' }),
        h('div', { class: 'waiting-dock hidden empty', id: 'waiting-dock' }),
        h('div', { class: 'composer-wrap hidden', id: 'composer-root' }))),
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
}

function installGlobalListeners() {
  window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      app.actions.toggleCommandPalette();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      void app.actions.openNewSession(null);
      return;
    }
    if (event.key === 'Escape') {
      if (state.palette.open) app.actions.closeCommandPalette();
      else if (state.contextPopoverOpen) app.closeContextPopover();
      else if (app.refs.menuRoot.childElementCount > 0) app.closeSessionMenu();
      else if (state.dialogs) app.actions.closeDialog();
      else if (state.sidebar.mobileOpen) app.actions.toggleSidebar(false);
    }
  });
  document.addEventListener('mousedown', (event) => {
    if (state.contextPopoverOpen && !event.target.closest?.('.popover-root, .context-chip')) app.closeContextPopover();
    if (app.refs.menuRoot?.childElementCount > 0 && !event.target.closest?.('.session-menu, .more-button, .folder-menu-button')) app.closeSessionMenu();
  });
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  media?.addEventListener?.('change', () => app.applyPreferences());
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
