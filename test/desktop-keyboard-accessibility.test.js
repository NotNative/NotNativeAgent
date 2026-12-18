// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { trapTopModalFocus } from '../src/desktop/client/js/dialog-behavior.js';
import { handlePaletteKeydown } from '../src/desktop/client/js/palette.js';
import { installPaletteActions } from '../src/desktop/client/js/actions-palette.js';
import { state } from '../src/desktop/client/js/state.js';

function createFakeDocument() {
  const previousDocument = globalThis.document;
  globalThis.document = { activeElement: null };
  return {
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
    },
  };
}

function fakeFocusable(label) {
  const item = {
    tagName: 'BUTTON',
    label,
    disabled: false,
    tabIndex: 0,
    attributes: {},
    focused: 0,
    getAttribute(name) {
      return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
    },
    focus() {
      this.focused += 1;
      if (globalThis.document) globalThis.document.activeElement = this;
    },
  };
  return item;
}

function fakeCard(items) {
  return {
    items,
    focused: 0,
    focus() {
      this.focused += 1;
    },
    querySelectorAll() {
      return items;
    },
  };
}

function tabEvent(shiftKey = false) {
  return {
    key: 'Tab',
    shiftKey,
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
}

function keyEvent(key, options = {}) {
  return {
    key,
    isComposing: options.composing === true,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
  };
}

test('top modal focus trap keeps Tab in the palette above an open dialog', (t) => {
  const dom = createFakeDocument();
  t.after(() => dom.restore());
  const input = fakeFocusable('input');
  const close = fakeFocusable('close');
  const dialogButton = fakeFocusable('dialog');
  const paletteCard = fakeCard([input, close]);
  const dialogCard = fakeCard([dialogButton]);

  document.activeElement = close;
  const forward = tabEvent();
  assert.equal(trapTopModalFocus(forward, { paletteCard, dialogCard }), true);
  assert.equal(forward.prevented, true);
  assert.equal(document.activeElement, input);

  document.activeElement = input;
  const backward = tabEvent(true);
  assert.equal(trapTopModalFocus(backward, { paletteCard, dialogCard }), true);
  assert.equal(backward.prevented, true);
  assert.equal(document.activeElement, close);
  assert.equal(dialogButton.focused, 0);

  document.activeElement = dialogButton;
  const dialogWrap = tabEvent();
  assert.equal(trapTopModalFocus(dialogWrap, { paletteCard: null, dialogCard }), true);
  assert.equal(dialogWrap.prevented, true);
  assert.equal(document.activeElement, dialogButton);

  const notTab = { key: 'Escape' };
  assert.equal(trapTopModalFocus(notTab, { paletteCard, dialogCard }), false);
  assert.equal(trapTopModalFocus(tabEvent(), { paletteCard: null, dialogCard: null }), false);
});

test('palette keys support Home/End, ignore IME, and ignore Home/End on empty lists', () => {
  const calls = [];
  const palette = { open: true, index: 1, entryCount: 4 };
  const app = {
    state: { palette },
    actions: {
      movePaletteSelection: (delta) => calls.push(['move', delta]),
      selectPaletteIndex: (index) => calls.push(['select', index]),
      runPaletteEntry: (entry) => calls.push(['run', entry]),
      closeCommandPalette: () => calls.push(['close']),
    },
  };

  const home = keyEvent('Home');
  handlePaletteKeydown(app, home);
  assert.equal(home.prevented, true);
  assert.deepEqual(calls.at(-1), ['select', 0]);

  const end = keyEvent('End');
  handlePaletteKeydown(app, end);
  assert.equal(end.prevented, true);
  assert.deepEqual(calls.at(-1), ['select', 3]);

  const before = calls.length;
  handlePaletteKeydown(app, keyEvent('Home', { composing: true }));
  assert.equal(calls.length, before);

  palette.entryCount = 0;
  const emptyHome = keyEvent('Home');
  handlePaletteKeydown(app, emptyHome);
  assert.equal(emptyHome.prevented, true);
  assert.equal(calls.length, before);

  const down = keyEvent('ArrowDown');
  handlePaletteKeydown(app, down);
  assert.deepEqual(calls.at(-1), ['move', 1]);

  const escape = keyEvent('Escape');
  handlePaletteKeydown(app, escape);
  assert.equal(escape.prevented, true);
  assert.equal(escape.stopped, true);
  assert.deepEqual(calls.at(-1), ['close']);
});

test('selectPaletteIndex clamps within entries and ignores closed or empty palettes', () => {
  const priorPalette = { ...state.palette };
  let renders = 0;
  const app = {
    state,
    api: {},
    actions: {},
    renderPalette: () => {
      renders += 1;
    },
  };
  try {
    installPaletteActions(app, app.actions);
    Object.assign(state.palette, { open: true, index: 0, entryCount: 3 });
    app.actions.selectPaletteIndex(99);
    assert.equal(state.palette.index, 2);
    assert.equal(renders, 1);
    app.actions.selectPaletteIndex(-5);
    assert.equal(state.palette.index, 0);
    assert.equal(renders, 2);
    app.actions.selectPaletteIndex(1.5);
    assert.equal(state.palette.index, 0);
    assert.equal(renders, 2);
    state.palette.entryCount = 0;
    app.actions.selectPaletteIndex(0);
    assert.equal(renders, 2);
    Object.assign(state.palette, { open: false, entryCount: 3, index: 1 });
    app.actions.selectPaletteIndex(0);
    assert.equal(state.palette.index, 1);
    assert.equal(renders, 2);
  } finally {
    Object.assign(state.palette, priorPalette);
  }
});

test('focus-visible rings and reduced-motion rules cover outline suppression', async () => {
  const css = await readFile(new URL('../src/desktop/client/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.file-editor:focus-visible \{ outline: 2px solid var\(--primary\);/u);
  assert.match(css, /\.palette-input:focus-visible \{ outline: 2px solid var\(--primary\);/u);
  const reduceBlockStart = css.indexOf('.reduce-motion *');
  assert.equal(reduceBlockStart >= 0, true);
  const reduceBlock = css.slice(reduceBlockStart, css.indexOf('/* Responsive */', reduceBlockStart));
  assert.equal((reduceBlock.match(/animation-iteration-count: 1 !important;/gu) ?? []).length, 2);
  assert.equal((reduceBlock.match(/transition-delay: 0ms !important;/gu) ?? []).length, 2);
  assert.equal(reduceBlock.includes('@media (prefers-reduced-motion: reduce)'), true);
});
