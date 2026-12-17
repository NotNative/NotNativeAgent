// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopPreferences } from '../src/desktop/service/preferences.js';
import {
  DEFAULT_SHORTCUTS, FIXED_SHORTCUTS, SHORTCUT_ACTIONS, chordMatchesEvent, effectiveShortcuts,
  eventToChord, formatChord, isShortcutHelpKey, isValidChord, matchGlobalShortcut, matchesShortcut,
  parseChord, shortcutConflict, shortcutOverridesWith,
} from '../src/desktop/client/js/shortcuts.js';
import { installShortcutActions } from '../src/desktop/client/js/actions-shortcuts.js';
import {
  renderShortcutsHelpBody, renderShortcutsSettings, shortcutCaptureHint, shortcutConflictMessage,
} from '../src/desktop/client/js/shortcuts-settings.js';
import { renderDialogs } from '../src/desktop/client/js/dialogs.js';
import { state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t) {
  const root = await createScratch('nna-desktop-shortcuts-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1,
    persistence: 'durable',
    workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  return { root, paths };
}

async function connect(t, paths) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory: replyProvider(), engineClass: TypedSessionEngine,
  });
  t.after(() => service.close().catch(() => undefined));
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: service.auth.launchToken }),
  });
  assert.equal(exchanged.status, 200);
  const auth = await exchanged.json();
  const headers = {
    authorization: `Bearer ${auth.credential}`,
    'content-type': 'application/json',
    'x-nna-csrf': auth.csrfToken,
    origin: base,
  };
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const value = await response.json().catch(() => null);
    return { status: response.status, value };
  };
  return { service, base, headers, api };
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children && node.children.length > 0) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function findButton(node, label) {
  return findAll(node, (item) => item.tagName === 'button' && textOf(item).trim() === label)[0];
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
      this.value = '';
      this.disabled = false;
      this.innerHTML = '';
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

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    querySelector() {
      return null;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform: 'Win32', userAgent: 'node' },
  });
  return {
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: previousNavigator });
    },
  };
}

function lastPatch(calls) {
  return calls.filter((call) => call[0] === 'patch').at(-1)?.[2];
}

function keyEvent(key, modifiers = {}) {
  return {
    key,
    ctrlKey: modifiers.ctrl === true,
    metaKey: modifiers.meta === true,
    shiftKey: modifiers.shift === true,
    altKey: modifiers.alt === true,
    isComposing: modifiers.composing === true,
    repeat: false,
  };
}

test('shortcut preferences validate, normalize, persist, and reject conflicts through endpoints', async (t) => {
  const { paths } = await createPaths(t);
  const preferencesPath = join(paths.desktop, 'preferences.json');
  const legacy = new DesktopPreferences(preferencesPath).initialize();
  const loaded = await legacy;
  assert.deepEqual(loaded.get().shortcuts, {});
  await assert.rejects(loaded.update({ shortcuts: { unknown: 'mod+u' } }), /unknown action/u);
  await assert.rejects(loaded.update({ shortcuts: { newSession: 'n' } }), /shortcut binding/u);
  await assert.rejects(loaded.update({ shortcuts: { newSession: 'mod+shift+n+extra' } }), /shortcut binding/u);
  await assert.rejects(loaded.update({ shortcuts: { newSession: 'shift+mod+n' } }), /shortcut binding/u);
  await assert.rejects(loaded.update({ shortcuts: { newSession: 'mod+mod+n' } }), /shortcut binding/u);
  await assert.rejects(loaded.update({ shortcuts: { newSession: 'mod+K' } }), /shortcut binding/u);
  await assert.rejects(loaded.update({ shortcuts: { send: 'mod+k' } }), /shortcut binding/u);
  await assert.rejects(loaded.update({ shortcuts: { newSession: 'mod+k' } }), /must not conflict/u);
  await assert.rejects(loaded.update({ shortcuts: [] }), /shortcuts must be an object/u);
  await assert.rejects(loaded.update({ shortcuts: { newSession: [] } }), /shortcut binding/u);
  const updated = await loaded.update({ shortcuts: { newSession: 'mod+alt+n', send: 'mod+enter' } });
  assert.deepEqual(updated.shortcuts, { newSession: 'mod+alt+n', send: 'mod+enter' });
  const restarted = await new DesktopPreferences(preferencesPath).initialize();
  assert.deepEqual(restarted.get().shortcuts, { newSession: 'mod+alt+n', send: 'mod+enter' });
  const legacyRecord = await writeFile(preferencesPath, `${JSON.stringify({
    version: 1, preferences: { theme: 'dark', customThemeId: null, density: 'compact', reduceMotion: false, browserNotifications: false },
  })}\n`);
  assert.equal(legacyRecord, undefined);
  const migrated = await new DesktopPreferences(preferencesPath).initialize();
  assert.deepEqual(migrated.get().shortcuts, {});

  const fx = await connect(t, paths);
  const unauthenticated = await fetch(`${fx.base}/api/preferences`);
  assert.equal(unauthenticated.status, 401);
  const invalid = await fx.api('PATCH', '/api/preferences', { shortcuts: { newSession: 'mod+k' } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.value.error.code, 'desktop_preferences_invalid');
  const saved = await fx.api('PATCH', '/api/preferences', { shortcuts: { togglePanel: 'mod+alt+p', send: 'mod+enter' } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.value.preferences.shortcuts, { togglePanel: 'mod+alt+p', send: 'mod+enter' });
  assert.equal(fx.service.eventBus.events.at(-1).type, 'preferences.changed');
  const fetched = await fx.api('GET', '/api/preferences');
  assert.deepEqual(fetched.value.preferences.shortcuts, { togglePanel: 'mod+alt+p', send: 'mod+enter' });
});

test('shortcut helpers resolve defaults, overrides, conflicts, formatting, and event matching', () => {
  assert.equal(SHORTCUT_ACTIONS.length, 6);
  assert.equal(new Set(SHORTCUT_ACTIONS.map((action) => action.id)).size, SHORTCUT_ACTIONS.length);
  assert.equal(Object.keys(DEFAULT_SHORTCUTS).length, SHORTCUT_ACTIONS.length);
  assert.equal(new Set(Object.values(DEFAULT_SHORTCUTS)).size, SHORTCUT_ACTIONS.length);
  assert.ok(FIXED_SHORTCUTS.some((item) => item.keys === '?'));
  for (const action of SHORTCUT_ACTIONS) {
    assert.equal(isValidChord(action.id, action.defaultChord), true);
  }
  assert.equal(parseChord('mod+shift+l').key, 'l');
  assert.equal(parseChord('shift+mod+l'), null);
  assert.equal(parseChord('mod+mod+l'), null);
  assert.equal(parseChord('mod+'), null);
  assert.equal(isValidChord('newSession', 'mod+shift+n'), true);
  assert.equal(isValidChord('newSession', 'shift+n'), true);
  assert.equal(isValidChord('newSession', 'n'), false);
  assert.equal(isValidChord('newSession', 'mod+arrowup'), false);
  assert.equal(isValidChord('send', 'enter'), true);
  assert.equal(isValidChord('send', 'mod+enter'), true);
  assert.equal(isValidChord('send', 'shift+enter'), true);
  assert.equal(isValidChord('send', 'enter+shift'), false);
  assert.equal(isValidChord('send', 'mod+n'), false);
  assert.equal(formatChord('mod+shift+l', { mac: false }), 'Ctrl+Shift+L');
  assert.equal(formatChord('mod+shift+l', { mac: true }), '⌘⇧L');
  assert.equal(formatChord('enter', { mac: false }), 'Enter');
  assert.equal(formatChord('mod+enter', { mac: true }), '⌘Enter');
  assert.equal(formatChord('bogus'), '');

  const preferences = { shortcuts: { newSession: 'mod+alt+n' } };
  const effective = effectiveShortcuts(preferences);
  assert.equal(effective.newSession, 'mod+alt+n');
  assert.equal(effective.commandPalette, 'mod+k');
  assert.equal(effectiveShortcuts({ shortcuts: { newSession: 'n' } }).newSession, 'mod+n');
  const overrides = shortcutOverridesWith(preferences, 'send', 'mod+enter');
  assert.deepEqual(overrides, { newSession: 'mod+alt+n', send: 'mod+enter' });
  assert.deepEqual(shortcutOverridesWith({ shortcuts: overrides }, 'send', 'enter'), { newSession: 'mod+alt+n' });
  assert.equal(shortcutConflict({ shortcuts: { newSession: 'mod+k' } }, 'newSession', 'mod+k')?.id, 'commandPalette');
  assert.equal(shortcutConflict(preferences, 'send', 'mod+enter'), null);
  assert.equal(shortcutConflictMessage({ shortcuts: { newSession: 'mod+k' } }, 'newSession', 'mod+k').includes('Search and commands'), true);

  assert.equal(eventToChord(keyEvent('n', { ctrl: true }), 'newSession'), 'mod+n');
  assert.equal(eventToChord(keyEvent('N', { meta: true, shift: true }), 'newSession'), 'mod+shift+n');
  assert.equal(eventToChord(keyEvent('n', { alt: true, ctrl: true }), 'newSession'), 'mod+alt+n');
  assert.equal(eventToChord(keyEvent('n'), 'newSession'), null);
  assert.equal(eventToChord(keyEvent('N', { ctrl: true, composing: true }), 'newSession'), null);
  assert.equal(eventToChord(keyEvent('Enter'), 'send'), 'enter');
  assert.equal(eventToChord(keyEvent('Enter', { ctrl: true }), 'send'), 'mod+enter');
  assert.equal(eventToChord(keyEvent('n', { ctrl: true }), 'send'), null);

  assert.equal(chordMatchesEvent('mod+k', keyEvent('k', { ctrl: true })), true);
  assert.equal(chordMatchesEvent('mod+k', keyEvent('K', { ctrl: true, shift: true })), false);
  assert.equal(matchesShortcut('send', keyEvent('Enter'), {}), true);
  assert.equal(matchesShortcut('send', keyEvent('Enter', { shift: true }), {}), false);
  assert.equal(matchesShortcut('send', keyEvent('Enter', { composing: true }), {}), false);
  assert.equal(matchesShortcut('send', keyEvent('Enter', { ctrl: true }), { shortcuts: { send: 'mod+enter' } }), true);
  assert.equal(matchesShortcut('send', keyEvent('Enter'), { shortcuts: { send: 'mod+enter' } }), false);
  assert.equal(matchGlobalShortcut(keyEvent('n', { ctrl: true }), preferences), null);
  assert.equal(matchGlobalShortcut(keyEvent('n', { ctrl: true, alt: true }), preferences), 'newSession');
  assert.equal(matchGlobalShortcut(keyEvent('n', { ctrl: true }), {}), 'newSession');
  assert.equal(matchGlobalShortcut(keyEvent('k', { ctrl: true }), {}), 'commandPalette');
  assert.equal(matchGlobalShortcut(keyEvent('Enter'), {}), null);
  assert.equal(matchGlobalShortcut(keyEvent('k', { ctrl: true, composing: true }), {}), null);
  assert.equal(isShortcutHelpKey(keyEvent('?', { shift: true }), null), true);
  assert.equal(isShortcutHelpKey(keyEvent('?', { shift: true }), { tagName: 'TEXTAREA' }), false);
  assert.equal(isShortcutHelpKey(keyEvent('?', { shift: true }), { tagName: 'DIV', isContentEditable: true }), false);
  assert.equal(isShortcutHelpKey(keyEvent('?', { shift: true, composing: true }), null), false);
  assert.equal(isShortcutHelpKey(keyEvent('?', { shift: true, ctrl: true }), null), false);
});

test('shortcut actions record, validate conflicts, save, reset, and open help/settings', async () => {
  const dom = createFakeDom();
  const prior = {
    preferences: state.preferences, dialogs: state.dialogs, settingsUi: state.settingsUi,
  };
  const calls = [];
  const toasts = [];
  let failPatch = false;
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const app = {
    state,
    actions,
    api: {
      async patch(path, body) {
        calls.push(['patch', path, body]);
        if (failPatch) throw Object.assign(new Error('shortcut store offline'), { code: 'desktop_offline' });
        return { preferences: { ...state.preferences, ...body } };
      },
    },
    closeContextPopover() { calls.push(['close-popover']); },
    closeSessionMenu() { calls.push(['close-menu']); },
    renderDialogs() { calls.push(['render']); },
    renderAll() { calls.push(['render-all']); },
    applyPreferences() { calls.push(['apply']); },
  };
  state.preferences = { theme: 'system', customThemeId: null, density: 'comfortable', reduceMotion: false, browserNotifications: false, shortcuts: {} };
  state.dialogs = null;
  state.settingsUi = { shortcuts: { recordingId: null, error: null, busy: false } };
  try {
    actions.openSettings = (tab) => calls.push(['open-settings', tab]);
    installShortcutActions(app, actions);
    actions.openShortcutHelp();
    assert.equal(state.dialogs.type, 'shortcutHelp');
    assert.deepEqual(calls.slice(0, 2), [['close-popover'], ['close-menu']]);
    actions.openShortcutSettings();
    assert.equal(state.dialogs, null);
    assert.deepEqual(calls.at(-1), ['open-settings', 'keyboard']);

    actions.startShortcutRecording('newSession');
    assert.equal(state.settingsUi.shortcuts.recordingId, 'newSession');
    actions.captureShortcut(keyEvent('Control', { ctrl: true }));
    assert.equal(state.settingsUi.shortcuts.error, null);
    actions.captureShortcut(keyEvent('Escape'));
    assert.equal(state.settingsUi.shortcuts.recordingId, null);
    actions.startShortcutRecording('newSession');
    actions.captureShortcut(keyEvent('n'));
    assert.equal(state.settingsUi.shortcuts.error, shortcutCaptureHint('newSession'));
    actions.captureShortcut(keyEvent('k', { ctrl: true }));
    await Promise.resolve();
    assert.equal(state.settingsUi.shortcuts.error, 'Ctrl+K is already assigned to Search and commands.');
    const before = calls.length;
    actions.startShortcutRecording('newSession');
    actions.captureShortcut(keyEvent('n', { ctrl: true, alt: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(lastPatch(calls), { shortcuts: { newSession: 'mod+alt+n' } });
    assert.equal(state.preferences.shortcuts.newSession, 'mod+alt+n');
    assert.equal(state.settingsUi.shortcuts.recordingId, null);
    assert.equal(toasts.at(-1).message, 'Shortcut saved.');
    assert.ok(calls.length > before);

    actions.startShortcutRecording('newSession');
    actions.captureShortcut(keyEvent('Escape'));
    await actions.resetShortcut('newSession');
    assert.deepEqual(lastPatch(calls), { shortcuts: {} });
    assert.equal(toasts.at(-1).message, 'Shortcut reset.');
    await actions.saveShortcut('send', 'mod+enter');
    assert.deepEqual(lastPatch(calls), { shortcuts: { send: 'mod+enter' } });
    await actions.resetAllShortcuts();
    assert.deepEqual(lastPatch(calls), { shortcuts: {} });
    assert.equal(toasts.at(-1).message, 'Shortcuts reset.');

    failPatch = true;
    const failed = await actions.saveShortcut('newSession', 'mod+alt+n');
    assert.equal(failed, false);
    assert.equal(state.settingsUi.shortcuts.error, 'shortcut store offline');
    assert.equal(state.settingsUi.shortcuts.busy, false);
    failPatch = false;

    state.preferences = { ...state.preferences, shortcuts: { toggleSidebar: 'mod+alt+b' } };
    actions.startShortcutRecording('send');
    actions.captureShortcut(keyEvent('Enter', { ctrl: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(lastPatch(calls), { shortcuts: { toggleSidebar: 'mod+alt+b', send: 'mod+enter' } });
  } finally {
    state.preferences = prior.preferences;
    state.dialogs = prior.dialogs;
    state.settingsUi = prior.settingsUi;
    dom.restore();
  }
});

test('shortcut settings and help dialog render current bindings, custom state, and recording controls', () => {
  const dom = createFakeDom();
  const prior = { preferences: state.preferences, settingsUi: state.settingsUi, dialogs: state.dialogs };
  const calls = [];
  const actions = {
    openShortcutHelp: () => calls.push(['help']),
    openShortcutRecording: (id) => calls.push(['start', id]),
    startShortcutRecording: (id) => calls.push(['start', id]),
    cancelShortcutRecording: () => calls.push(['cancel']),
    resetShortcut: (id) => {
      calls.push(['reset', id]);
      return Promise.resolve(true);
    },
    resetAllShortcuts: () => {
      calls.push(['reset-all']);
      return Promise.resolve(true);
    },
    closeDialog: () => calls.push(['close']),
    openShortcutSettings: () => calls.push(['customize']),
  };
  const app = { state, actions };
  try {
    state.preferences = {
      theme: 'system', customThemeId: null, density: 'comfortable', reduceMotion: false, browserNotifications: false,
      shortcuts: { newSession: 'mod+alt+n' },
    };
    state.settingsUi = { shortcuts: { recordingId: null, error: null, busy: false } };
    const settings = renderShortcutsSettings(app);
    const text = textOf(settings);
    assert.match(text, /Keyboard shortcuts/u);
    assert.match(text, /New session/u);
    assert.match(text, /Custom/u);
    assert.match(text, /Ctrl\+Alt\+N/u);
    assert.match(text, /Ctrl\+K/u);
    assert.equal(findButton(settings, 'Reset all').disabled, false);
    const changeButtons = findAll(settings, (node) => node.tagName === 'button' && node.attributes['aria-label'] === 'Change shortcut for New session');
    assert.equal(changeButtons.length, 1);
    changeButtons[0].listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['start', 'newSession']);
    const resetButton = findAll(settings, (node) => node.tagName === 'button' && node.attributes['aria-label'] === 'Reset shortcut for New session')[0];
    resetButton.listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['reset', 'newSession']);
    findButton(settings, 'Shortcut help').listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['help']);
    findButton(settings, 'Reset all').listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['reset-all']);

    const customPreferences = state.preferences;
    state.preferences = { ...state.preferences, shortcuts: {} };
    state.settingsUi = { shortcuts: { recordingId: 'send', error: 'Press a valid chord.', busy: false } };
    const recording = renderShortcutsSettings(app);
    assert.match(textOf(recording), /Press keys…/u);
    assert.match(textOf(recording), /Press a valid chord\./u);
    assert.equal(findButton(recording, 'Reset all').disabled, true);
    findButton(recording, 'Cancel').listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['cancel']);

    state.preferences = customPreferences;
    state.settingsUi = { shortcuts: { recordingId: null, error: null, busy: false } };
    const help = renderShortcutsHelpBody(app);
    const helpText = textOf(help);
    assert.match(helpText, /Configurable/u);
    assert.match(helpText, /Always available/u);
    assert.match(helpText, /Ctrl\+Alt\+N/u);
    assert.match(helpText, /Ctrl\+Shift\+L/u);
    assert.match(helpText, /Shift\+Enter/u);
    assert.match(helpText, /Open keyboard shortcuts/u);

    state.dialogs = { type: 'shortcutHelp' };
    const root = document.createElement('div');
    renderDialogs(root, app);
    const dialogText = textOf(root);
    assert.match(dialogText, /Keyboard shortcuts/u);
    const customize = findButton(root, 'Customize shortcuts');
    assert.ok(customize);
    customize.listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['customize']);
    findButton(root, 'Close').listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['close']);
  } finally {
    state.preferences = prior.preferences;
    state.settingsUi = prior.settingsUi;
    state.dialogs = prior.dialogs;
    dom.restore();
  }
});
