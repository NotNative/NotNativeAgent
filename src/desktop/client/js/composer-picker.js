// SPDX-License-Identifier: Apache-2.0
import { h, mount } from './dom.js';
import { snippetMatches, snippetTokenAtEnd, insertSnippetToken, snippetPreview } from './snippets.js';

const SLASH_QUERY = /^\/([A-Za-z0-9_-]*)$/u;
const MAX_SKILL_ITEMS = 8;

export function createComposerPicker(app, menu, textarea, onTextChange) {
  let items = [];
  let activeIndex = 0;
  let title = 'Suggestions';

  const close = () => {
    items = [];
    activeIndex = 0;
    menu.dataset.open = 'false';
    mount(menu);
  };

  const choose = (item) => {
    if (item) item.apply();
  };

  const render = () => {
    menu.dataset.open = 'true';
    const rows = items.map((entry, index) => h('button', {
      class: `slash-item ${index === activeIndex ? 'active' : ''}`, type: 'button',
      attrs: { role: 'option', 'aria-selected': index === activeIndex ? 'true' : 'false' },
      on: {
        click: () => choose(entry),
        mouseenter: () => {
          if (activeIndex === index) return;
          activeIndex = index;
          render();
        },
      },
    },
    h('span', { class: 'slash-item-id' }, entry.label),
    h('span', { class: 'slash-item-desc' }, entry.description)));
    mount(menu, h('div', { class: 'slash-menu-title' }, title), rows);
  };

  const show = (nextTitle, entries) => {
    items = entries;
    title = nextTitle;
    if (activeIndex >= items.length) activeIndex = 0;
    render();
  };

  const update = () => {
    const value = textarea.value ?? '';
    const slash = SLASH_QUERY.exec(value);
    if (slash) {
      const entries = skillEntries(app, textarea, slash[1].toLowerCase(), onTextChange, close);
      if (entries.length === 0) {
        close();
        return;
      }
      activeIndex = 0;
      show('Skills', entries);
      return;
    }
    const token = snippetTokenAtEnd(value);
    if (token) {
      const entries = snippetEntries(app, textarea, token, onTextChange, close);
      if (entries.length > 0) {
        activeIndex = 0;
        show('Snippets', entries);
        return;
      }
    }
    close();
  };

  const move = (delta) => {
    if (items.length === 0) return;
    activeIndex = (activeIndex + delta + items.length) % items.length;
    render();
  };

  const keydown = (event) => {
    if (menu.dataset.open !== 'true' || items.length === 0) return false;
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
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      choose(items[activeIndex]);
      return true;
    }
    return false;
  };

  return { update, keydown, close, isOpen: () => menu.dataset.open === 'true' };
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
