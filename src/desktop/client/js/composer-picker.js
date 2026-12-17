// SPDX-License-Identifier: Apache-2.0
import { h, mount } from './dom.js';
import { snippetMatches, snippetTokenAtEnd, insertSnippetToken, snippetPreview } from './snippets.js';
import { referenceMatches, referenceTokenAtEnd, insertReferenceToken } from './composer-attachments.js';
import { isComposingKeyEvent } from './shortcuts.js';

const SLASH_QUERY = /^\/([A-Za-z0-9_-]*)$/u;
const MAX_SKILL_ITEMS = 8;

export function createComposerPicker(app, menu, textarea, onTextChange, options = {}) {
  const view = { items: [], activeIndex: 0, title: 'Suggestions' };
  let referenceSequence = 0;

  const close = () => {
    view.items = [];
    view.activeIndex = 0;
    menu.dataset.open = 'false';
    mount(menu);
  };
  const choose = (item) => {
    if (item) item.apply();
  };
  const render = () => {
    renderPickerMenu(menu, view, choose, (index) => {
      view.activeIndex = index;
      render();
    });
  };
  const show = (nextTitle, entries) => {
    view.items = entries;
    view.title = nextTitle;
    if (view.activeIndex >= view.items.length) view.activeIndex = 0;
    render();
  };
  const update = () => {
    const value = textarea.value ?? '';
    const sequence = ++referenceSequence;
    const slash = SLASH_QUERY.exec(value);
    if (slash) {
      const entries = skillEntries(app, textarea, slash[1].toLowerCase(), onTextChange, close);
      if (entries.length === 0) {
        close();
        return;
      }
      view.activeIndex = 0;
      show('Skills', entries);
      return;
    }
    const token = snippetTokenAtEnd(value);
    if (token) {
      const entries = snippetEntries(app, textarea, token, onTextChange, close);
      if (entries.length > 0) {
        view.activeIndex = 0;
        show('Snippets', entries);
        return;
      }
    }
    const mention = referenceTokenAtEnd(value);
    if (mention && options.scopeId && typeof app.actions?.searchFiles === 'function') {
      updateFileMentions(app, textarea, mention, options, close, {
        current: () => sequence === referenceSequence,
        accept: (paths) => {
          view.activeIndex = 0;
          show('Files', fileEntries(textarea, mention, paths, options, onTextChange, close));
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
  const keydown = (event) => {
    if (isComposingKeyEvent(event)) return false;
    if (menu.dataset.open !== 'true' || view.items.length === 0) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return true;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(1);
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(-1);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      choose(view.items[view.activeIndex]);
      return true;
    }
    return false;
  };
  return { update, keydown, close, isOpen: () => menu.dataset.open === 'true' };
}

function renderPickerMenu(menu, view, choose, setActive) {
  menu.dataset.open = 'true';
  const rows = view.items.map((entry, index) => h('button', {
    class: `slash-item ${index === view.activeIndex ? 'active' : ''}`, type: 'button',
    attrs: { role: 'option', 'aria-selected': index === view.activeIndex ? 'true' : 'false' },
    on: {
      click: () => choose(entry),
      mouseenter: () => {
        if (view.activeIndex === index) return;
        setActive(index);
      },
    },
  },
  h('span', { class: 'slash-item-id' }, entry.label),
  h('span', { class: 'slash-item-desc' }, entry.description)));
  mount(menu, h('div', { class: 'slash-menu-title' }, view.title), rows);
}

function skillEntries(app, textarea, query, onTextChange, close) {
  const skills = app.state.composer.skills ?? [];
  const matches = skills
    .filter((skill) => String(skill.id ?? '').toLowerCase().includes(query))
    .slice(0, MAX_SKILL_ITEMS);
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
