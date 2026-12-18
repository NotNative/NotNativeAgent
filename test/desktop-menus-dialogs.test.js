// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { h } from '../src/desktop/client/js/dom.js';
import {
  createMenuController, enabledMenuItems, handleMenuKeydown, menuFocusIndex, menuPointFromEvent,
  menuPosition,
} from '../src/desktop/client/js/menu.js';
import {
  dialogFocusableItems, trapDialogFocus,
} from '../src/desktop/client/js/dialog-behavior.js';
import { renderDialogs } from '../src/desktop/client/js/dialogs.js';
import { installActionUtilities } from '../src/desktop/client/js/actions-core.js';
import { installSessionLifecycleActions } from '../src/desktop/client/js/actions-session.js';
import { state } from '../src/desktop/client/js/state.js';

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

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
      this.parentNode = null;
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
      this.innerHTML = '';
      this.value = '';
      this.title = '';
      this.type = '';
      this.disabled = false;
      this.checked = false;
      this.tabIndex = 0;
      this.isConnected = true;
      this.parentNode = null;
      this.style = { setProperty() {} };
      const getClasses = () => new Set(String(this.className).split(/\s+/u).filter(Boolean));
      const setClasses = (classes) => {
        this.className = [...classes].join(' ');
      };
      this.classList = {
        add: (...names) => {
          const classes = getClasses();
          for (const name of names) classes.add(name);
          setClasses(classes);
        },
        remove: (...names) => {
          const classes = getClasses();
          for (const name of names) classes.delete(name);
          setClasses(classes);
        },
        toggle: (name, force) => {
          const classes = getClasses();
          const active = force === undefined ? !classes.has(name) : Boolean(force);
          if (active) classes.add(name);
          else classes.delete(name);
          setClasses(classes);
          return active;
        },
        contains: (name) => getClasses().has(name),
      };
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    }

    contains(node) {
      let cursor = node;
      while (cursor) {
        if (cursor === this) return true;
        cursor = cursor.parentNode ?? null;
      }
      return false;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    focus() {
      if (this.disabled === true) return;
      this.focused = true;
      if (globalThis.document) globalThis.document.activeElement = this;
    }

    querySelectorAll(selector) {
      const matches = [];
      const visit = (node) => {
        for (const child of node.children ?? []) {
          if (child.tagName && matchesSelector(child, selector)) matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function matchesSelector(node, selector) {
  for (const group of String(selector).split(',').map((item) => item.trim())) {
    if (matchesGroup(node, group)) return true;
  }
  return false;
}

function matchesGroup(node, group) {
  const parts = group.split(/\s+/u).filter(Boolean);
  if (parts.length === 0 || !matchesSimple(node, parts.at(-1))) return false;
  let ancestor = node.parentNode;
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    while (ancestor && !matchesSimple(ancestor, parts[index])) ancestor = ancestor.parentNode;
    if (!ancestor) return false;
    ancestor = ancestor.parentNode;
  }
  return true;
}

function matchesSimple(node, part) {
  if (!node?.tagName) return false;
  if (part.startsWith('[') && part.endsWith(']')) {
    const inner = part.slice(1, -1);
    const [name, raw] = inner.split('=');
    if (raw === undefined) return node.getAttribute(name) !== null;
    return node.getAttribute(name) === raw.replace(/^"|"$/gu, '');
  }
  const classes = part.split('.').filter(Boolean);
  const tag = part.startsWith('.') ? null : classes.shift();
  if (tag && node.tagName !== tag) return false;
  const names = String(node.className).split(/\s+/u);
  return classes.every((name) => names.includes(name));
}

function menuButton(label, extra = {}) {
  return h('button', {
    class: 'session-menu-item', type: 'button', ...extra,
  }, label);
}

test('menu focus model navigates enabled items and wraps at both edges', () => {
  assert.equal(menuFocusIndex(0, -1, 'next'), -1);
  assert.equal(menuFocusIndex(3, -1, 'next'), 0);
  assert.equal(menuFocusIndex(3, 0, 'next'), 1);
  assert.equal(menuFocusIndex(3, 2, 'next'), 0);
  assert.equal(menuFocusIndex(3, -1, 'previous'), 2);
  assert.equal(menuFocusIndex(3, 0, 'previous'), 2);
  assert.equal(menuFocusIndex(3, 1, 'previous'), 0);
  assert.equal(menuFocusIndex(3, 1, 'first'), 0);
  assert.equal(menuFocusIndex(3, 1, 'last'), 2);
  assert.equal(menuFocusIndex(3, 1, 'unknown'), 1);
  const dom = createFakeDom();
  try {
    const menu = h('div', { class: 'session-menu' },
      menuButton('First'),
      menuButton('Disabled', { disabled: true }),
      menuButton('Hidden', { attrs: { 'aria-disabled': 'true' } }),
      menuButton('Last'));
    assert.deepEqual(enabledMenuItems(menu).map(textOf), ['First', 'Last']);
    assert.deepEqual(enabledMenuItems(null), []);
  } finally {
    dom.restore();
  }
});

test('menu placement supports pointer context menus, viewport clamping, and anchor fallback', () => {
  assert.deepEqual(menuPointFromEvent({ clientX: 120, clientY: 180 }), { x: 120, y: 180 });
  assert.equal(menuPointFromEvent({ clientX: Number.NaN, clientY: 10 }), null);
  assert.equal(menuPointFromEvent(null), null);

  const atPointer = menuPosition({
    point: { x: 120, y: 180 }, width: 224, height: 260, viewportWidth: 1000, viewportHeight: 700,
  });
  assert.deepEqual(atPointer, { left: 120, top: 186 });

  const clampedRight = menuPosition({
    point: { x: 990, y: 10 }, width: 224, height: 260, viewportWidth: 1000, viewportHeight: 700,
  });
  assert.deepEqual(clampedRight, { left: 768, top: 16 });

  const abovePointer = menuPosition({
    point: { x: 40, y: 690 }, width: 224, height: 260, viewportWidth: 1000, viewportHeight: 700,
  });
  assert.deepEqual(abovePointer, { left: 40, top: 424 });

  const anchored = menuPosition({
    anchorRect: { left: 880, top: 120, bottom: 148 },
    width: 224,
    height: 200,
    viewportWidth: 1000,
    viewportHeight: 700,
  });
  assert.deepEqual(anchored, { left: 768, top: 154 });

  const anchorAbove = menuPosition({
    anchorRect: { left: 20, top: 610, bottom: 638 },
    width: 224,
    height: 180,
    viewportWidth: 1000,
    viewportHeight: 700,
  });
  assert.deepEqual(anchorAbove, { left: 20, top: 424 });

  const fallback = menuPosition({ point: { x: -10, y: -10 }, viewportWidth: 320, viewportHeight: 200 });
  assert.deepEqual(fallback, { left: 8, top: 8 });
});

test('menus focus the first item, navigate by keyboard, dismiss, and restore trigger focus', () => {
  const dom = createFakeDom();
  try {
    const root = document.createElement('div');
    const anchor = document.createElement('button');
    document.activeElement = anchor;
    const prepare = () => {
      const menu = h('div', { class: 'session-menu' },
        menuButton('Pin'),
        menuButton('Disabled', { disabled: true }),
        menuButton('Hidden', { attrs: { 'aria-disabled': 'true' } }),
        menuButton('Delete', { class: 'session-menu-item danger' }));
      const controller = createMenuController({ root: () => root });
      controller.open(menu, anchor);
      return { menu, controller };
    };
    const { menu, controller } = prepare();
    const items = enabledMenuItems(menu);
    assert.equal(root.firstChild, menu);
    assert.equal(anchor.getAttribute('aria-haspopup'), 'menu');
    assert.equal(anchor.getAttribute('aria-expanded'), 'true');
    assert.equal(document.activeElement, items[0]);
    assert.equal(controller.isOpen(), true);

    const keydown = (event) => handleMenuKeydown(event, menu, () => controller.close());
    assert.equal(keydown({ key: 'ArrowDown' }), true);
    assert.equal(document.activeElement, items[1]);
    assert.equal(keydown({ key: 'ArrowDown' }), true);
    assert.equal(document.activeElement, items[0]);
    assert.equal(keydown({ key: 'ArrowUp' }), true);
    assert.equal(document.activeElement, items[1]);
    assert.equal(keydown({ key: 'Home' }), true);
    assert.equal(document.activeElement, items[0]);
    assert.equal(keydown({ key: 'End' }), true);
    assert.equal(document.activeElement, items[1]);
    assert.equal(keydown({ key: 'n', ctrlKey: true }), true);
    assert.equal(document.activeElement, items[0]);
    assert.equal(keydown({ key: 'p', ctrlKey: true }), true);
    assert.equal(document.activeElement, items[1]);
    assert.equal(keydown({ key: 'ArrowDown', isComposing: true }), false);
    assert.equal(keydown({ key: 'Enter' }), false);

    const composingEscape = {
      key: 'Escape', isComposing: true, preventDefault() {}, stopPropagation() {},
    };
    handleMenuKeydown(composingEscape, menu, () => controller.close());
    assert.equal(controller.isOpen(), true);
    let prevented = false;
    let stopped = false;
    handleMenuKeydown({
      key: 'Escape',
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    }, menu, () => controller.close());
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(controller.isOpen(), false);
    assert.equal(root.firstChild, null);
    assert.equal(anchor.getAttribute('aria-expanded'), 'false');
    assert.equal(document.activeElement, anchor);

    const reopened = prepare();
    const outside = document.createElement('button');
    document.activeElement = outside;
    reopened.controller.close({ restoreFocus: false });
    assert.equal(reopened.controller.isOpen(), false);
    assert.equal(document.activeElement, outside);
    assert.equal(anchor.getAttribute('aria-expanded'), 'false');
  } finally {
    dom.restore();
  }
});

test('destructive confirm dialogs focus Cancel, trap Tab, disable while busy, and restore focus', () => {
  const dom = createFakeDom();
  const prior = {
    dialogs: state.dialogs, sessionData: state.sessionData, sessions: state.sessions,
  };
  try {
    const trigger = document.createElement('button');
    document.activeElement = trigger;
    const root = document.createElement('div');
    const app = {
      state,
      actions: {
        closeDialog() {},
        deleteSession() {},
      },
    };
    state.sessionData = new Map();
    state.sessions = [];
    state.dialogs = { type: 'deleteSession', sessionId: 'ses_delete', title: 'Delete me' };
    renderDialogs(root, app);
    const buttons = findAll(root, (node) => node.tagName === 'button');
    const close = buttons.find((node) => node.attributes['aria-label'] === 'Close dialog');
    const cancel = buttons.find((node) => textOf(node).trim() === 'Cancel');
    const confirm = buttons.find((node) => textOf(node).includes('Delete session'));
    assert.ok(close && cancel && confirm);
    assert.equal(document.activeElement, cancel);
    assert.equal(close.disabled, false);
    assert.equal(cancel.disabled, false);
    assert.equal(confirm.disabled, false);

    const overlay = root.firstChild;
    const keydown = overlay.listeners.get('keydown');
    assert.ok(keydown);
    confirm.focus();
    let prevented = false;
    keydown({ key: 'Tab', preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(document.activeElement, close);
    cancel.focus();
    prevented = false;
    keydown({ key: 'Tab', preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(document.activeElement, cancel);
    prevented = false;
    keydown({ key: 'Tab', shiftKey: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(document.activeElement, cancel);
    close.focus();
    prevented = false;
    keydown({ key: 'Tab', shiftKey: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(document.activeElement, confirm);

    state.dialogs.busy = true;
    renderDialogs(root, app);
    const busyButtons = findAll(root, (node) => node.tagName === 'button');
    assert.equal(busyButtons.every((node) => node.disabled === true), true);
    const busyConfirm = busyButtons.find((node) => textOf(node).includes('Delete session'));
    assert.equal(busyConfirm.attributes['aria-busy'], 'true');
    const renders = [];
    const utilityApp = {
      state,
      api: {},
      renderDialogs() { renders.push('dialog'); },
    };
    const utilityActions = {};
    installActionUtilities(utilityApp, utilityActions);
    utilityActions.closeDialog();
    assert.equal(state.dialogs.busy, true);
    assert.equal(renders.length, 0);

    state.dialogs = null;
    renderDialogs(root, app);
    assert.equal(root.children.length, 0);
    assert.equal(root.classList.contains('empty'), true);
    assert.equal(document.activeElement, trigger);
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});

test('remove worktree confirmation keeps checkbox state and disables controls while busy', () => {
  const dom = createFakeDom();
  const prior = { dialogs: state.dialogs };
  try {
    const root = document.createElement('div');
    const app = { state, actions: { closeDialog() {}, removeSessionWorktree() {} } };
    state.dialogs = {
      type: 'removeWorktree', sessionId: 'ses_wt', title: 'Worktree',
      worktree: { branch: 'feature/wt', path: '/tmp/wt' }, force: false, deleteBranch: false,
    };
    renderDialogs(root, app);
    let checkboxes = findAll(root, (node) => node.tagName === 'input');
    assert.equal(checkboxes.length, 2);
    assert.equal(checkboxes[0].checked, false);
    checkboxes[0].checked = true;
    checkboxes[0].listeners.get('change')({ target: checkboxes[0] });
    assert.equal(state.dialogs.force, true);
    state.dialogs.busy = true;
    renderDialogs(root, app);
    checkboxes = findAll(root, (node) => node.tagName === 'input');
    assert.equal(checkboxes[0].checked, true);
    assert.equal(checkboxes[0].disabled, true);
    assert.equal(checkboxes[1].disabled, true);
    const buttons = findAll(root, (node) => node.tagName === 'button');
    assert.equal(buttons.every((node) => node.disabled === true), true);
  } finally {
    state.dialogs = prior.dialogs;
    dom.restore();
  }
});

test('unsaved file discard dialog focuses Cancel, disables while busy, and wires actions', () => {
  const dom = createFakeDom();
  const prior = { dialogs: state.dialogs };
  try {
    const root = document.createElement('div');
    const calls = [];
    const app = {
      state,
      actions: {
        closeDialog() { calls.push('cancel'); },
        confirmFileDiscard() { calls.push('discard'); },
        saveAndContinueFile() { calls.push('save'); },
      },
    };
    state.dialogs = {
      type: 'fileDiscard', path: 'src/app.js', next: { kind: 'close' }, busy: false,
    };
    renderDialogs(root, app);
    const buttons = findAll(root, (node) => node.tagName === 'button');
    const close = buttons.find((node) => node.attributes['aria-label'] === 'Close dialog');
    const cancel = buttons.find((node) => textOf(node).trim() === 'Cancel');
    const discard = buttons.find((node) => textOf(node).includes('Discard changes'));
    const save = buttons.find((node) => textOf(node).includes('Save & continue'));
    assert.ok(close && cancel && discard && save);
    assert.equal(document.activeElement, cancel);
    assert.match(textOf(root), /src\/app\.js/u);
    discard.listeners.get('click')();
    save.listeners.get('click')();
    cancel.listeners.get('click')();
    assert.deepEqual(calls, ['discard', 'save', 'cancel']);

    state.dialogs.busy = true;
    renderDialogs(root, app);
    const busyButtons = findAll(root, (node) => node.tagName === 'button');
    assert.equal(busyButtons.every((node) => node.disabled === true), true);
    const busyDiscard = busyButtons.find((node) => textOf(node).includes('Discard changes'));
    const busySave = busyButtons.find((node) => textOf(node).includes('Save & continue'));
    assert.equal(busyDiscard.attributes['aria-busy'], 'true');
    assert.equal(busySave.attributes['aria-busy'], 'true');
  } finally {
    state.dialogs = prior.dialogs;
    dom.restore();
  }
});

test('delete session confirmation ignores duplicate clicks while pending and recovers on failure', async () => {
  const dom = createFakeDom();
  const prior = {
    dialogs: state.dialogs, sessions: state.sessions, sessionData: state.sessionData,
    selectedId: state.selectedId, newSession: state.newSession,
  };
  try {
    state.sessionData = new Map();
    state.selectedId = null;
    state.newSession = null;
    state.sessions = [{ id: 'ses_delete', title: 'Delete me', destination: { kind: 'chats' } }];
    state.dialogs = { type: 'deleteSession', sessionId: 'ses_delete', title: 'Delete me' };
    let deleteCalls = 0;
    let resolveDelete = null;
    let dialogRenders = 0;
    const toasts = [];
    const app = {
      state,
      api: {
        delete() {
          deleteCalls += 1;
          return new Promise((resolve) => {
            resolveDelete = resolve;
          });
        },
      },
      closeSessionMenu() {},
      renderDialogs() { dialogRenders += 1; },
      renderAll() {},
    };
    const actions = {
      toast(message, tone = 'neutral') { toasts.push({ message, tone }); },
      async refreshTrash() {},
    };
    installSessionLifecycleActions(app, actions);
    const pending = actions.deleteSession('ses_delete');
    assert.equal(state.dialogs.busy, true);
    assert.equal(dialogRenders, 1);
    await actions.deleteSession('ses_delete');
    assert.equal(deleteCalls, 1);
    resolveDelete();
    await pending;
    assert.equal(state.dialogs, null);
    assert.equal(state.sessions.length, 0);
    assert.deepEqual(toasts.at(-1), { message: 'Session moved to Recently deleted.', tone: 'neutral' });

    state.sessions = [{ id: 'ses_fail', title: 'Fail', destination: { kind: 'chats' } }];
    state.dialogs = { type: 'deleteSession', sessionId: 'ses_fail', title: 'Fail' };
    app.api.delete = async () => {
      throw new Error('delete failed');
    };
    await actions.deleteSession('ses_fail');
    assert.equal(state.dialogs.busy, false);
    assert.equal(state.sessions.length, 1);
    assert.equal(dialogRenders >= 3, true);
    assert.deepEqual(toasts.at(-1), { message: 'delete failed', tone: 'error' });
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});

test('dialog focus stays inside across busy re-renders and returns to the opener', () => {
  const dom = createFakeDom();
  const prior = { dialogs: state.dialogs };
  try {
    const trigger = document.createElement('button');
    document.activeElement = trigger;
    const root = document.createElement('div');
    const app = {
      state,
      actions: {
        closeDialog() {},
        deleteSession() {},
      },
    };
    state.dialogs = { type: 'deleteSession', sessionId: 'ses_trap', title: 'Delete me' };
    renderDialogs(root, app);
    const buttons = () => findAll(root, (node) => node.tagName === 'button');
    let cancel = buttons().find((node) => textOf(node).trim() === 'Cancel');
    let confirm = buttons().find((node) => textOf(node).includes('Delete session'));
    assert.equal(document.activeElement, cancel);
    confirm.focus();

    state.dialogs.busy = true;
    renderDialogs(root, app);
    const card = findAll(root, (node) => String(node.className).includes('dialog-card'))[0];
    assert.ok(card);
    assert.equal(card.attributes.tabindex, '-1');
    assert.equal(document.activeElement, card);
    const busyOverlay = root.firstChild;
    busyOverlay.listeners.get('keydown')({ key: 'Tab', preventDefault() {} });
    assert.equal(document.activeElement, card);

    state.dialogs.busy = false;
    renderDialogs(root, app);
    cancel = buttons().find((node) => textOf(node).trim() === 'Cancel');
    confirm = buttons().find((node) => textOf(node).includes('Delete session'));
    assert.equal(document.activeElement, confirm);

    const outside = document.createElement('button');
    outside.focus();
    let prevented = false;
    root.firstChild.listeners.get('keydown')({
      key: 'Tab', preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(document.activeElement, buttons()[0]);

    outside.focus();
    prevented = false;
    root.firstChild.listeners.get('keydown')({
      key: 'Tab', shiftKey: true, preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(document.activeElement, buttons().at(-1));

    state.dialogs = null;
    renderDialogs(root, app);
    assert.equal(root.children.length, 0);
    assert.equal(document.activeElement, trigger);
  } finally {
    state.dialogs = prior.dialogs;
    dom.restore();
  }
});

test('dialog focus return falls back to a replacement opener after re-render', () => {
  const dom = createFakeDom();
  const prior = { dialogs: state.dialogs };
  try {
    const trigger = document.createElement('button');
    trigger.setAttribute('aria-label', 'Settings');
    const replacement = document.createElement('button');
    replacement.setAttribute('aria-label', 'Settings');
    document.querySelector = (selector) => (selector === '[aria-label="Settings"]' ? replacement : null);
    document.activeElement = trigger;
    const root = document.createElement('div');
    const app = { state, actions: { closeDialog() {}, renameSession() {} } };
    state.dialogs = { type: 'rename', sessionId: 'ses_rename', title: 'Rename' };
    renderDialogs(root, app);
    trigger.isConnected = false;
    state.dialogs = null;
    renderDialogs(root, app);
    assert.equal(document.activeElement, replacement);
  } finally {
    state.dialogs = prior.dialogs;
    dom.restore();
  }
});

test('dialog focus trap handles empty dialogs and direct helper checks', () => {
  const dom = createFakeDom();
  try {
    const card = document.createElement('div');
    const emptyEvent = { key: 'Tab', preventDefault() { this.prevented = true; } };
    let focusedCard = 0;
    card.focus = () => { focusedCard += 1; };
    assert.equal(trapDialogFocus(emptyEvent, card), true);
    assert.equal(emptyEvent.prevented, true);
    assert.equal(focusedCard, 1);
    assert.equal(trapDialogFocus({ key: 'Escape' }, card), false);
    const button = document.createElement('button');
    card.appendChild(button);
    assert.deepEqual(dialogFocusableItems(card), [button]);
    document.activeElement = card;
    const wrapEvent = { key: 'Tab', preventDefault() { this.prevented = true; } };
    assert.equal(trapDialogFocus(wrapEvent, card), true);
    assert.equal(wrapEvent.prevented, true);
    assert.equal(document.activeElement, button);
    button.disabled = true;
    assert.deepEqual(dialogFocusableItems(card), []);
  } finally {
    dom.restore();
  }
});
