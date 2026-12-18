// SPDX-License-Identifier: Apache-2.0
import { h, mount } from './dom.js';
import { snippetMatches, snippetTokenAtEnd, insertSnippetToken, snippetPreview } from './snippets.js';
import { referenceMatches, referenceTokenAtEnd, insertReferenceToken } from './composer-attachments.js';
import { isComposingKeyEvent } from './shortcuts.js';

const SLASH_QUERY = /^\/([A-Za-z0-9_-]*)$/u;
const MAX_SKILL_ITEMS = 8;
let pickerMenuSequence = 0;

export function createComposerPicker(app, menu, textarea, onTextChange, options = {}) {
  const view = {
    items: [],
    activeIndex: 0,
    title: 'Suggestions',
    empty: 'No matches',
    rows: [],
    menuId: `composer-picker-${++pickerMenuSequence}`,
    textarea,
    detachOutside: null,
  };
  let referenceSequence = 0;

  const close = () => {
    if (view.detachOutside) {
      view.detachOutside();
      view.detachOutside = null;
    }
    view.items = [];
    view.activeIndex = 0;
    view.rows = [];
    menu.dataset.open = 'false';
    mount(menu);
    syncTextareaState(view, false);
  };
  const choose = (item) => {
    if (item) item.apply();
  };
  const render = () => {
    if (!view.detachOutside) {
      view.detachOutside = attachOutsidePointer(view, menu, close);
    }
    renderPickerMenu(menu, view, choose, (index) => {
      view.activeIndex = index;
      render();
    });
  };
  const show = (nextTitle, entries, emptyMessage) => {
    view.items = entries;
    view.title = nextTitle;
    view.empty = emptyMessage;
    if (view.activeIndex >= view.items.length) view.activeIndex = 0;
    render();
  };
  const update = () => {
    const value = textarea.value ?? '';
    const sequence = ++referenceSequence;
    const slash = SLASH_QUERY.exec(value);
    if (slash) {
      view.activeIndex = 0;
      const entries = skillEntries(app, textarea, slash[1].toLowerCase(), onTextChange, close);
      show('Skills', entries, 'No matching skills');
      return;
    }
    const token = snippetTokenAtEnd(value);
    if (token) {
      const entries = snippetEntries(app, textarea, token, onTextChange, close);
      if (entries.length > 0 || needsSnippetEmptyState(app, token)) {
        view.activeIndex = 0;
        show('Snippets', entries, 'No matching snippets');
        return;
      }
    }
    const mention = referenceTokenAtEnd(value);
    if (mention && options.scopeId && typeof app.actions?.searchFiles === 'function') {
      updateFileMentions(app, textarea, mention, options, close, {
        current: () => sequence === referenceSequence,
        accept: (paths) => {
          view.activeIndex = 0;
          show('Files', fileEntries(textarea, mention, paths, options, onTextChange, close), 'No matching files');
        },
      });
      return;
    }
    close();
  };
  const move = (delta) => {
    if (view.items.length === 0) return;
    view.activeIndex = (view.activeIndex + delta + view.items.length) % view.items.length;
    render();
  };
  const selectEdge = (edge) => {
    if (view.items.length === 0) return;
    view.activeIndex = edge === 'first' ? 0 : view.items.length - 1;
    render();
  };
  const keydown = (event) => handlePickerKeydown(event, menu, view, { close, move, selectEdge, choose });
  return { update, keydown, close, isOpen: () => menu.dataset.open === 'true' };
}

function handlePickerKeydown(event, menu, view, actions) {
  if (isComposingKeyEvent(event)) return false;
  if (menu.dataset.open !== 'true') return false;
  if (event.key === 'Escape') {
    event.preventDefault();
    actions.close();
    return true;
  }
  if (view.items.length === 0) return false;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    actions.move(1);
    return true;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    actions.move(-1);
    return true;
  }
  if (event.key === 'Home') {
    event.preventDefault();
    actions.selectEdge('first');
    return true;
  }
  if (event.key === 'End') {
    event.preventDefault();
    actions.selectEdge('last');
    return true;
  }
  if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
    event.preventDefault();
    actions.choose(view.items[view.activeIndex]);
    return true;
  }
  return false;
}

function renderPickerMenu(menu, view, choose, setActive) {
  menu.dataset.open = 'true';
  setAttr(menu, 'id', view.menuId);
  setAttr(menu, 'role', 'listbox');
  setAttr(menu, 'aria-label', view.title);
  const rows = view.items.map((entry, index) => pickerRow(view, entry, index, choose, setActive));
  view.rows = rows;
  const body = rows.length > 0
    ? rows
    : h('div', { class: 'slash-empty', attrs: { role: 'status' } }, view.empty);
  const hint = rows.length > 0
    ? h('div', { class: 'slash-menu-hint', attrs: { 'aria-hidden': 'true' } }, 'Up/Down navigate · Enter/Tab select · Esc close')
    : null;
  mount(menu, h('div', { class: 'slash-menu-title', attrs: { role: 'presentation' } }, view.title), body, hint);
  syncTextareaState(view, true);
  scrollActiveRow(view);
}

function attachOutsidePointer(view, menu, close) {
  const doc = globalThis.document;
  if (!doc || typeof doc.addEventListener !== 'function') return null;
  const handle = (event) => {
    if (isPickerOwnedTarget(menu, view.textarea, event?.target)) return;
    close();
  };
  doc.addEventListener('pointerdown', handle, true);
  return () => {
    doc.removeEventListener?.('pointerdown', handle, true);
  };
}

function isPickerOwnedTarget(menu, textarea, target) {
  if (!target) return false;
  if (target === textarea || target === menu) return true;
  return typeof menu.contains === 'function' && menu.contains(target);
}

function pickerRow(view, entry, index, choose, setActive) {
  const active = index === view.activeIndex;
  return h('button', {
    class: `slash-item ${active ? 'active' : ''}`,
    type: 'button',
    attrs: {
      id: rowId(view, index),
      role: 'option',
      'aria-selected': active ? 'true' : 'false',
    },
    on: {
      click: () => choose(entry),
      mouseenter: () => {
        if (view.activeIndex === index) return;
        setActive(index);
      },
    },
  },
  h('span', { class: 'slash-item-id' }, entry.label),
  h('span', { class: 'slash-item-desc' }, entry.description));
}

function rowId(view, index) {
  return `${view.menuId}-option-${index}`;
}

function setAttr(element, name, value) {
  if (element && typeof element.setAttribute === 'function') element.setAttribute(name, value);
}

function removeAttr(element, name) {
  if (element && typeof element.removeAttribute === 'function') element.removeAttribute(name);
}

function syncTextareaState(view, open) {
  const { textarea } = view;
  setAttr(textarea, 'aria-expanded', open ? 'true' : 'false');
  setAttr(textarea, 'aria-controls', view.menuId);
  setAttr(textarea, 'aria-haspopup', 'listbox');
  if (!open) {
    removeAttr(textarea, 'aria-activedescendant');
    return;
  }
  const row = view.rows[view.activeIndex];
  if (row) setAttr(textarea, 'aria-activedescendant', rowId(view, view.activeIndex));
  else removeAttr(textarea, 'aria-activedescendant');
}

function scrollActiveRow(view) {
  const row = view.rows[view.activeIndex];
  if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
}

function needsSnippetEmptyState(app, token) {
  if (token.query.length > 0) return true;
  return Array.isArray(app.state.snippets) && app.state.snippets.length > 0;
}

function skillEntries(app, textarea, query, onTextChange, close) {
  const skills = app.state.composer.skills ?? [];
  const matches = rankSkillMatches(skills, query);
  return matches.map((skill) => ({
    label: `/${skill.id}`,
    description: skill.description ?? '',
    apply: () => {
      const next = `/${skill.id} `;
      textarea.value = next;
      onTextChange(next);
      close();
      textarea.focus();
    },
  }));
}

function rankSkillMatches(skills, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  const ranked = [];
  skills.forEach((skill, order) => {
    const id = String(skill?.id ?? '');
    if (!id) return;
    const name = id.toLowerCase();
    const index = needle ? name.indexOf(needle) : 0;
    if (needle && index < 0) return;
    ranked.push({ skill, rank: index === 0 ? 0 : 1, order });
  });
  ranked.sort((left, right) => left.rank - right.rank || left.order - right.order);
  return ranked.slice(0, MAX_SKILL_ITEMS).map((entry) => entry.skill);
}

function updateFileMentions(app, textarea, mention, options, close, hooks) {
  const query = mention.query;
  Promise.resolve(app.actions.searchFiles(options.scopeId, query)).then((results) => {
    if (!hooks.current()) return;
    const paths = referenceMatches(results, query);
    if (paths.length === 0) {
      close();
      return;
    }
    hooks.accept(paths);
  }).catch(() => {
    if (hooks.current()) close();
  });
}

function fileEntries(textarea, mention, paths, options, onTextChange, close) {
  return paths.map((path) => ({
    label: `@${path}`,
    description: 'Reference workspace file',
    apply: () => {
      const current = referenceTokenAtEnd(textarea.value);
      const start = current ? current.start : mention.start;
      const next = insertReferenceToken(textarea.value, start, path);
      textarea.value = next;
      onTextChange(next);
      close();
      textarea.focus();
      options.onReference?.(path);
    },
  }));
}

function snippetEntries(app, textarea, token, onTextChange, close) {
  return snippetMatches(app.state.snippets ?? [], token.query).map((snippet) => ({
    label: `#${snippet.name}`,
    description: snippet.description || snippetPreview(snippet.content),
    apply: () => {
      const next = insertSnippetToken(textarea.value, token.start, snippet.name);
      textarea.value = next;
      onTextChange(next);
      close();
      textarea.focus();
    },
  }));
}
