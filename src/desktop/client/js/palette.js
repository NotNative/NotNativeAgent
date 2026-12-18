// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount } from './dom.js';
import { buildPaletteEntries } from './palette-model.js';
import { paletteCommands } from './actions-palette.js';
import { isComposingKeyEvent } from './shortcuts.js';

export function renderPalette(app) {
  const root = app.refs?.paletteRoot;
  if (!root) return;
  const palette = app.state.palette;
  if (!palette.open) {
    mount(root);
    app.paletteView = null;
    return;
  }
  let view = app.paletteView;
  if (!view) {
    view = buildPaletteView(app);
    app.paletteView = view;
    mount(root, view.backdrop);
    requestAnimationFrame(() => view.input.focus());
  } else if (!root.contains(view.backdrop)) {
    mount(root, view.backdrop);
  }
  updatePaletteView(view, app);
}

function buildPaletteView(app) {
  const palette = app.state.palette;
  const input = h('input', {
    class: 'palette-input', type: 'text', value: palette.query, maxlength: '200',
    placeholder: 'Search sessions, messages, and actions…',
    attrs: {
      role: 'combobox', 'aria-label': 'Command palette', 'aria-expanded': 'true',
      'aria-controls': 'palette-list', 'aria-autocomplete': 'list', autocomplete: 'off',
      spellcheck: 'false',
    },
    on: {
      input: (event) => app.actions.setPaletteQuery(event.target.value),
      keydown: (event) => handlePaletteKeydown(app, event),
    },
  });
  const searchRow = h('div', { class: 'palette-search-row' },
    icon('search', 17),
    input,
    h('button', {
      class: 'palette-kbd', type: 'button', title: 'Close command palette',
      attrs: { 'aria-label': 'Close command palette' },
      on: { click: () => app.actions.closeCommandPalette() },
    }, 'Esc'));
  const list = h('div', {
    class: 'palette-list', id: 'palette-list', attrs: { role: 'listbox', 'aria-label': 'Results' },
  });
  const status = h('div', { class: 'palette-status', attrs: { role: 'status', 'aria-live': 'polite' } });
  const footer = h('div', { class: 'palette-footer' },
    status,
    h('span', { class: 'palette-footer-hint' }, '↑↓ navigate · Home/End jump · Enter open · Esc close'));
  const card = h('div', {
    class: 'palette-card', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' },
  }, searchRow, list, footer);
  const backdrop = h('div', {
    class: 'palette-backdrop',
    on: { mousedown: (event) => {
      if (event.target === backdrop) app.actions.closeCommandPalette();
    } },
  }, card);
  return { backdrop, input, list, status };
}

function updatePaletteView(view, app) {
  const palette = app.state.palette;
  if (view.input.value !== palette.query) view.input.value = palette.query;
  const entries = buildPaletteEntries({
    query: palette.query,
    commands: paletteCommands(app),
    sessions: app.state.sessions,
    projects: app.state.projects,
    search: palette.response,
    searchQuery: palette.responseQuery,
  });
  palette.entryCount = entries.length;
  if (entries.length === 0) palette.index = 0;
  else palette.index = Math.min(Math.max(0, palette.index), entries.length - 1);
  renderEntryList(view, app, entries);
  updatePaletteStatus(view, app, entries);
}

function renderEntryList(view, app, entries) {
  const palette = app.state.palette;
  const nodes = [];
  let priorGroup = null;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.group !== priorGroup) {
      priorGroup = entry.group;
      nodes.push(h('div', { class: 'palette-group-label' }, entry.group));
    }
    const selected = index === palette.index;
    nodes.push(h('button', {
      class: `palette-item ${selected ? 'selected' : ''}`, type: 'button',
      attrs: {
        role: 'option', id: `palette-option-${index}`, 'aria-selected': selected ? 'true' : 'false',
        tabindex: '-1',
      },
      dataset: { index },
      on: {
        mousemove: () => {
          if (palette.index === index) return;
          palette.index = index;
          renderEntryList(view, app, entries);
          updatePaletteActiveDescendant(view, app, entries);
        },
        click: () => app.actions.runPaletteEntry(entry),
      },
    }, ...entryContent(entry, app)));
  }
  if (entries.length === 0) {
    const message = palette.error ? `Search failed: ${palette.error}`
      : palette.loading ? 'Searching…' : palette.query.trim() ? `No matches for “${palette.query.trim()}”` : 'No sessions yet.';
    nodes.push(h('div', { class: 'palette-empty' }, message));
  }
  mount(view.list, nodes);
  updatePaletteActiveDescendant(view, app, entries);
  const selectedNode = view.list.querySelector('.palette-item.selected');
  selectedNode?.scrollIntoView?.({ block: 'nearest' });
}

function updatePaletteActiveDescendant(view, app, entries) {
  const palette = app.state.palette;
  if (entries.length === 0) view.input.setAttribute('aria-activedescendant', '');
  else view.input.setAttribute('aria-activedescendant', `palette-option-${palette.index}`);
}

function updatePaletteStatus(view, app, entries) {
  const palette = app.state.palette;
  const pieces = [];
  if (palette.error) pieces.push(`Search failed: ${palette.error}`);
  else if (palette.loading) pieces.push('Searching messages…');
  else if (palette.response?.truncated) pieces.push('Showing first matches; refine to narrow');
  else if (entries.length > 0) pieces.push(`${entries.length} result${entries.length === 1 ? '' : 's'}`);
  view.status.textContent = pieces.join(' · ');
  view.status.classList.toggle('error-text', Boolean(palette.error));
}

function entryContent(entry, app) {
  if (entry.kind === 'command') {
    return [
      h('span', { class: 'palette-item-icon' }, icon(entry.icon ?? 'spark', 15)),
      h('span', { class: 'palette-item-title' }, entry.label),
      entry.hint ? h('span', { class: 'palette-item-hint' }, entry.hint) : null,
    ];
  }
  if (entry.kind === 'session') {
    const meta = [entry.subtitle, entry.draft ? 'Draft' : null, entry.archived ? 'Archived' : null].filter(Boolean).join(' · ');
    return [
      h('span', { class: 'palette-item-icon' }, icon(entry.destinationKind === 'chats' ? 'chat' : 'folder', 15)),
      h('span', { class: 'palette-item-body' },
        h('span', { class: 'palette-item-title' }, entry.title),
        h('span', { class: 'palette-item-sub' }, meta)),
    ];
  }
  const roleLabel = entry.role === 'user' ? 'You' : 'Agent';
  const subtitle = [entry.sessionTitle, entry.subtitle, entry.archived ? 'Archived' : null].filter(Boolean).join(' · ');
  return [
    h('span', { class: 'palette-item-icon' }, icon(entry.role === 'user' ? 'user' : 'bot', 15)),
    h('span', { class: 'palette-item-body' },
      h('span', { class: 'palette-item-title' }, entry.sessionTitle, h('span', { class: 'badge subtle' }, roleLabel)),
      h('span', { class: 'palette-item-snippet' }, entry.snippet),
      h('span', { class: 'palette-item-sub' }, subtitle)),
  ];
}

export function handlePaletteKeydown(app, event) {
  if (isComposingKeyEvent(event)) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    app.actions.movePaletteSelection(1);
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    app.actions.movePaletteSelection(-1);
    return;
  }
  if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    const count = app.state.palette.entryCount;
    if (count <= 0) return;
    app.actions.selectPaletteIndex(event.key === 'Home' ? 0 : count - 1);
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    const entries = currentEntries(app);
    app.actions.runPaletteEntry(entries[app.state.palette.index]);
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    app.actions.closeCommandPalette();
  }
}

function currentEntries(app) {
  const palette = app.state.palette;
  return buildPaletteEntries({
    query: palette.query,
    commands: paletteCommands(app),
    sessions: app.state.sessions,
    projects: app.state.projects,
    search: palette.response,
    searchQuery: palette.responseQuery,
  });
}
