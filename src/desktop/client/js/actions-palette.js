// SPDX-License-Identifier: Apache-2.0
import { findSession, persistView } from './state.js';
import { effectiveShortcuts, formatChord } from './shortcuts.js';

const SEARCH_DEBOUNCE_MS = 140;
const SEARCH_LIMIT = 20;
const HIGHLIGHT_MS = 1800;

export function paletteCommands(app) {
  const { state } = app;
  const shortcuts = effectiveShortcuts(state.preferences);
  const commands = [
    { id: 'new-session', label: 'New session', hint: formatChord(shortcuts.newSession), icon: 'plus', keywords: 'create start chat',
      run: () => app.actions.openNewSession(null) },
    { id: 'new-chat', label: 'New projectless chat', icon: 'chat', keywords: 'create start projectless',
      run: () => app.actions.openNewSession('chats') },
    { id: 'open-overview', label: 'Open overview', icon: 'grid', keywords: 'dashboard workspace health usage recent',
      run: () => app.actions.openOverview() },
    { id: 'open-diagnostics', label: 'Diagnostics and health', hint: formatChord(shortcuts.diagnostics), icon: 'alert', keywords: 'support bundle export logs health troubleshoot',
      run: () => app.actions.openDiagnostics() },
    { id: 'shortcut-help', label: 'Keyboard shortcuts', hint: '?', icon: 'keyboard', keywords: 'keybindings keys hotkeys help customize',
      run: () => app.actions.openShortcutHelp() },
    { id: 'toggle-sidebar', label: 'Toggle sidebar', hint: formatChord(shortcuts.toggleSidebar), icon: 'menu', keywords: 'drawer navigation',
      run: () => app.actions.toggleSidebar() },
    { id: 'open-settings', label: 'Open settings', icon: 'settings', keywords: 'providers appearance projects config',
      run: () => app.actions.openSettings() },
    { id: 'open-scheduled', label: 'Scheduled tasks', icon: 'clock', keywords: 'schedule automation timer',
      run: () => app.actions.openScheduledTasks() },
    { id: 'add-project', label: 'Add project folder', icon: 'folder', keywords: 'trust workspace directory',
      run: () => app.actions.openAddProjectDialog() },
    { id: 'toggle-panel', label: 'Toggle workspace panel', hint: formatChord(shortcuts.togglePanel), icon: 'panel', keywords: 'files changes terminal right',
      run: () => app.actions.toggleRightPanel() },
    { id: 'cycle-theme', label: 'Cycle theme', icon: 'sun', keywords: 'appearance dark light system',
      run: () => app.actions.cycleTheme() },
  ];
  if (state.selectedId && !state.newSession) {
    commands.push(
      { id: 'view-chat', label: 'View: Chat', icon: 'chat', keywords: 'transcript conversation',
        run: () => app.actions.setView('chat') },
      { id: 'view-trajectory', label: 'View: Trajectory', icon: 'spark', keywords: 'evidence journal audit',
        run: () => app.actions.setView('trajectory') },
      { id: 'view-context', label: 'View: Context', icon: 'target', keywords: 'usage tokens work goal',
        run: () => app.actions.setView('context') },
    );
  }
  return commands;
}

export function installPaletteActions(app, actions) {
  installPaletteLifecycleActions(app, actions);
  installPaletteExecutionActions(app, actions);
}

function installPaletteLifecycleActions(app, actions) {
  const { state, api } = app;
  const palette = () => state.palette;
  Object.assign(actions, {
    openCommandPalette() {
      const current = palette();
      if (current.open) return;
      app.paletteReturnFocus = typeof document !== 'undefined' ? document.activeElement : null;
      app.closeContextPopover?.();
      app.closeSessionMenu?.();
      current.open = true;
      current.query = '';
      current.index = 0;
      current.entryCount = 0;
      current.loading = false;
      current.response = null;
      current.responseQuery = '';
      current.error = null;
      current.sequence += 1;
      app.renderPalette();
    },
    closeCommandPalette() {
      const current = palette();
      if (!current.open) return;
      current.open = false;
      current.sequence += 1;
      current.loading = false;
      clearPaletteTimer(app);
      app.renderPalette();
      const target = app.paletteReturnFocus;
      app.paletteReturnFocus = null;
      if (target?.isConnected) requestAnimationFrame(() => target.focus());
    },
    toggleCommandPalette() {
      if (palette().open) actions.closeCommandPalette();
      else actions.openCommandPalette();
    },
    setPaletteQuery(value) {
      const current = palette();
      const query = String(value ?? '').slice(0, 200);
      current.query = query;
      current.index = 0;
      current.error = null;
      current.sequence += 1;
      const sequence = current.sequence;
      clearPaletteTimer(app);
      const trimmed = query.trim();
      if (!trimmed) {
        current.loading = false;
        current.response = null;
        current.responseQuery = '';
        app.renderPalette();
        return;
      }
      current.loading = true;
      app.renderPalette();
      app.paletteTimer = setTimeout(() => {
        app.paletteTimer = null;
        void searchPalette(api, current, trimmed, sequence).then(() => app.renderPalette());
      }, SEARCH_DEBOUNCE_MS);
    },
  });
}

function installPaletteExecutionActions(app, actions) {
  const { state } = app;
  const palette = () => state.palette;
  Object.assign(actions, {
    movePaletteSelection(delta) {
      const current = palette();
      const count = current.entryCount;
      if (!current.open || count <= 0) return;
      current.index = (current.index + delta + count) % count;
      app.renderPalette();
    },
    selectPaletteIndex(index) {
      const current = palette();
      const count = current.entryCount;
      if (!current.open || count <= 0 || !Number.isInteger(index)) return;
      current.index = Math.min(Math.max(0, index), count - 1);
      app.renderPalette();
    },
    runPaletteEntry(entry) {
      if (!entry) return;
      actions.closeCommandPalette();
      if (entry.kind === 'command') {
        const command = paletteCommands(app).find((item) => item.id === entry.commandId);
        if (command) void Promise.resolve(command.run()).catch(() => undefined);
        return;
      }
      if (entry.kind === 'session') {
        void actions.selectSession(entry.sessionId);
        return;
      }
      if (entry.kind === 'message') void actions.openSearchHit(entry);
    },
    async openSearchHit(hit) {
      if (!hit?.sessionId) return;
      await actions.selectSession(hit.sessionId);
      if (!findSession(hit.sessionId)) {
        actions.toast('That session is no longer available.', 'warning');
        return;
      }
      persistView('chat');
      app.renderTopbar();
      app.renderCenterView();
      requestAnimationFrame(() => highlightTurn(app, hit.sessionId, hit.turnId));
    },
  });
}

function clearPaletteTimer(app) {
  if (!app.paletteTimer) return;
  clearTimeout(app.paletteTimer);
  app.paletteTimer = null;
}

async function searchPalette(api, palette, query, sequence) {
  try {
    const response = await api.get(`/api/search?q=${encodeURIComponent(query)}&limit=${SEARCH_LIMIT}`);
    if (!palette.open || palette.sequence !== sequence) return;
    palette.response = response;
    palette.responseQuery = query;
    palette.loading = false;
    palette.error = null;
    palette.index = 0;
  } catch (error) {
    if (!palette.open || palette.sequence !== sequence) return;
    palette.response = null;
    palette.responseQuery = query;
    palette.loading = false;
    palette.error = error?.message || error?.code || 'Search failed';
  }
}

function highlightTurn(app, sessionId, turnId) {
  if (!turnId || app.state.selectedId !== sessionId) return;
  const container = app.refs?.transcriptView;
  if (!container) return;
  const section = [...container.querySelectorAll('.turn')]
    .find((node) => node.dataset.turnId === turnId);
  if (!section) return;
  section.scrollIntoView({ block: 'center' });
  section.classList.add('search-hit');
  setTimeout(() => section.classList.remove('search-hit'), HIGHLIGHT_MS);
}
