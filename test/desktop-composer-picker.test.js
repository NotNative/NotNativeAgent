// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createComposerPicker } from '../src/desktop/client/js/composer-picker.js';

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function createFakeDom() {
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super();
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.scrollCalls = [];
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    removeAttribute(name) {
      delete this.attributes[name];
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    contains(node) {
      if (node === this) return true;
      return this.children.some((child) => child === node || child?.contains?.(node) === true);
    }

    scrollIntoView(options) {
      this.scrollCalls.push(options);
    }

    focus() {}
  }
  const documentListeners = new Map();
  const addDocumentListener = (name, handler) => {
    if (!documentListeners.has(name)) documentListeners.set(name, new Set());
    documentListeners.get(name).add(handler);
  };
  const removeDocumentListener = (name, handler) => {
    documentListeners.get(name)?.delete(handler);
  };
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
    addEventListener: addDocumentListener,
    removeEventListener: removeDocumentListener,
  };
  return {
    listenerCount(name) {
      return documentListeners.get(name)?.size ?? 0;
    },
    dispatch(name, event) {
      for (const handler of [...(documentListeners.get(name) ?? [])]) handler(event);
    },
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function createTextarea() {
  return {
    value: '',
    attributes: {},
    focused: 0,
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    focus() {
      this.focused += 1;
    },
  };
}

function keyEvent(key, extra = {}) {
  return {
    key,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...extra,
  };
}

function setup(skills, snippets) {
  const app = {
    state: {
      composer: { skills },
      snippets,
    },
  };
  const menu = document.createElement('div');
  menu.dataset.open = 'false';
  const textarea = createTextarea();
  let draft = '';
  const picker = createComposerPicker(app, menu, textarea, (value) => {
    draft = value;
  });
  return { picker, menu, textarea, draft: () => draft };
}

test('composer picker shows empty states and keeps Escape working without matches', () => {
  const dom = createFakeDom();
  try {
    const skills = [
      { id: 'alpha', description: 'First' },
      { id: 'beta', description: 'Second' },
      { id: 'alphabet', description: 'Third' },
    ];
    const snippets = [{ id: 'snp_a', name: 'checklist', description: '', content: 'Check tests.' }];
    const { picker, menu, textarea } = setup(skills, snippets);

    textarea.value = '/zzz';
    picker.update();
    assert.equal(picker.isOpen(), true);
    assert.equal(textOf(menu).includes('Skills'), true);
    assert.equal(textOf(menu).includes('No matching skills'), true);
    assert.equal(textOf(menu).includes('Enter/Tab select'), false);
    assert.equal(menu.children.filter((child) => String(child.className).includes('slash-item')).length, 0);
    assert.equal(textarea.attributes['aria-expanded'], 'true');
    assert.equal('aria-activedescendant' in textarea.attributes, false);
    const enter = keyEvent('Enter');
    assert.equal(picker.keydown(enter), false);
    assert.equal(enter.defaultPrevented, false);
    const tab = keyEvent('Tab');
    assert.equal(picker.keydown(tab), false);
    assert.equal(tab.defaultPrevented, false);
    const escape = keyEvent('Escape');
    assert.equal(picker.keydown(escape), true);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(picker.isOpen(), false);
    assert.equal(textarea.attributes['aria-expanded'], 'false');
    assert.equal('aria-activedescendant' in textarea.attributes, false);

    textarea.value = 'Please #zzz';
    picker.update();
    assert.equal(picker.isOpen(), true);
    assert.equal(textOf(menu).includes('Snippets'), true);
    assert.equal(textOf(menu).includes('No matching snippets'), true);
    assert.equal(picker.keydown(keyEvent('Enter')), false);
    assert.equal(picker.keydown(keyEvent('Escape')), true);
    assert.equal(picker.isOpen(), false);

    const bare = setup([], []);
    bare.textarea.value = 'issue #';
    bare.picker.update();
    assert.equal(bare.picker.isOpen(), false);
    bare.textarea.value = '/';
    bare.picker.update();
    assert.equal(bare.picker.isOpen(), true);
    assert.equal(textOf(bare.menu).includes('No matching skills'), true);
  } finally {
    dom.restore();
  }
});

test('composer picker ranks skill prefixes, navigates edges, scrolls, and exposes listbox ARIA', () => {
  const dom = createFakeDom();
  try {
    const skills = [
      { id: 'preview', description: 'Preview changes' },
      { id: 'review', description: 'Review changes' },
      { id: 'review-extra', description: 'Extra review' },
    ];
    const { picker, menu, textarea } = setup(skills, []);
    const rows = () => menu.children.filter((child) => String(child.className).includes('slash-item'));

    textarea.value = '/re';
    picker.update();
    assert.equal(picker.isOpen(), true);
    assert.equal(menu.attributes.role, 'listbox');
    assert.equal(menu.attributes['aria-label'], 'Skills');
    assert.match(menu.attributes.id, /^composer-picker-\d+$/u);
    assert.equal(textarea.attributes['aria-controls'], menu.attributes.id);
    assert.equal(textarea.attributes['aria-haspopup'], 'listbox');
    assert.deepEqual(rows().map((row) => textOf(row).includes('/review-extra')), [false, true, false]);
    assert.deepEqual(rows().map((row) => textOf(row).includes('/review') && !textOf(row).includes('/review-extra')), [true, false, false]);
    assert.deepEqual(rows().map((row) => textOf(row).includes('/preview')), [false, false, true]);
    assert.equal(rows()[0].attributes.id, `${menu.attributes.id}-option-0`);
    assert.equal(textarea.attributes['aria-activedescendant'], rows()[0].attributes.id);
    assert.equal(rows()[0].attributes['aria-selected'], 'true');
    assert.equal(textOf(menu).includes('Up/Down navigate · Enter/Tab select · Esc close'), true);

    const end = keyEvent('End');
    assert.equal(picker.keydown(end), true);
    assert.equal(end.defaultPrevented, true);
    assert.equal(rows()[2].className.includes('active'), true);
    assert.equal(rows()[2].attributes['aria-selected'], 'true');
    assert.equal(rows()[0].attributes['aria-selected'], 'false');
    assert.equal(textarea.attributes['aria-activedescendant'], rows()[2].attributes.id);
    assert.equal(rows()[2].scrollCalls.length, 1);

    const home = keyEvent('Home');
    assert.equal(picker.keydown(home), true);
    assert.equal(rows()[0].className.includes('active'), true);
    assert.equal(textarea.attributes['aria-activedescendant'], rows()[0].attributes.id);

    const down = keyEvent('ArrowDown');
    assert.equal(picker.keydown(down), true);
    assert.equal(rows()[1].className.includes('active'), true);
    assert.equal(rows()[1].scrollCalls.length, 1);
    assert.equal(picker.keydown(keyEvent('ArrowUp', { isComposing: true })), false);
    assert.equal(picker.keydown(keyEvent('ArrowUp')), true);
    assert.equal(rows()[0].className.includes('active'), true);

    const tab = keyEvent('Tab');
    assert.equal(picker.keydown(tab), true);
    assert.equal(tab.defaultPrevented, true);
    assert.equal(textarea.value, '/review ');
    assert.equal(picker.isOpen(), false);
    assert.equal(textarea.focused, 1);
    assert.equal(textarea.attributes['aria-expanded'], 'false');
    assert.equal('aria-activedescendant' in textarea.attributes, false);
  } finally {
    dom.restore();
  }
});

test('composer picker closes on outside pointerdown and cleans up its document listener', () => {
  const dom = createFakeDom();
  try {
    const skills = [{ id: 'review', description: 'Review changes' }];
    const { picker, menu, textarea } = setup(skills, []);
    textarea.value = '/re';
    picker.update();
    assert.equal(picker.isOpen(), true);
    assert.equal(dom.listenerCount('pointerdown'), 1);

    dom.dispatch('pointerdown', { target: menu.children[0] });
    assert.equal(picker.isOpen(), true);
    dom.dispatch('pointerdown', { target: textarea });
    assert.equal(picker.isOpen(), true);

    dom.dispatch('pointerdown', { target: { tagName: 'DIV' } });
    assert.equal(picker.isOpen(), false);
    assert.equal(menu.dataset.open, 'false');
    assert.equal(textarea.attributes['aria-expanded'], 'false');
    assert.equal(dom.listenerCount('pointerdown'), 0);

    textarea.value = '/re';
    picker.update();
    assert.equal(dom.listenerCount('pointerdown'), 1);
    assert.equal(picker.keydown(keyEvent('Escape')), true);
    assert.equal(picker.isOpen(), false);
    assert.equal(dom.listenerCount('pointerdown'), 0);
  } finally {
    dom.restore();
  }
});
