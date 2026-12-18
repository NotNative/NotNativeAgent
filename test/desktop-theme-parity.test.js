// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderSidebar } from '../src/desktop/client/js/sidebar.js';
import { state } from '../src/desktop/client/js/state.js';
import {
  THEME_CYCLE_ORDER, THEME_TOKEN_MAP, applyTheme, nextBuiltInTheme, themeControlState, validateThemeDraft,
} from '../src/desktop/client/js/themes.js';
import { THEME_TOKEN_KEYS } from '../src/desktop/service/themes.js';

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children && node.children.length > 0) return node.children.map(textOf).join('');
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
      this.value = '';
      this.innerHTML = '';
      this.style = { setProperty() {}, removeProperty() {} };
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

function blockVars(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.equal(start >= 0, true, `${selector} block is missing from styles.css`);
  const bodyStart = css.indexOf('{', start) + 1;
  const bodyEnd = css.indexOf('}', bodyStart);
  const vars = {};
  for (const match of css.slice(bodyStart, bodyEnd).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)) {
    vars[match[1]] = match[2].trim();
  }
  return vars;
}

function relativeLuminance(hex) {
  const channels = hex.slice(1).match(/../gu).map((part) => parseInt(part, 16) / 255)
    .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground, background) {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

const CONTRAST_SURFACES = ['--bg', '--surface', '--sidebar-bg', '--surface-2', '--surface-3'];

const TEXT_SURFACE_PAIRS = [
  ['--text', ...CONTRAST_SURFACES],
  ['--text-muted', ...CONTRAST_SURFACES],
  ['--text-faint', ...CONTRAST_SURFACES],
  ['--primary', '--bg', '--surface', '--primary-soft'],
  ['--primary-contrast', '--primary'],
  ['--danger', '--surface', '--danger-soft'],
  ['--danger-contrast', '--danger'],
  ['--success', '--surface', '--success-soft'],
  ['--warning', '--surface', '--warning-soft'],
  ['--info', '--surface', '--info-soft'],
  ['--code-text', '--code-bg'],
];

test('built-in light and dark tokens keep readable contrast across surfaces, badges, diffs, and buttons', async () => {
  const css = await readFile(new URL('../src/desktop/client/styles.css', import.meta.url), 'utf8');
  const themes = {
    light: blockVars(css, ':root'),
    dark: blockVars(css, '[data-theme="dark"]'),
  };
  for (const [name, vars] of Object.entries(themes)) {
    for (const [foreground, ...backgrounds] of TEXT_SURFACE_PAIRS) {
      for (const background of backgrounds) {
        const ratio = contrastRatio(vars[foreground], vars[background]);
        assert.ok(ratio >= 4.5, `${name} ${foreground} on ${background} contrast ${ratio.toFixed(2)} is below 4.5`);
      }
    }
  }
  assert.equal(css.includes('.button.danger { background: var(--danger); color: var(--danger-contrast); }'), true);
  assert.equal(css.includes('--danger-contrast:'), true);
});

test('compact density tightens core chrome, transcript, composer, panels, and dialogs beyond the topbar', async () => {
  const css = await readFile(new URL('../src/desktop/client/styles.css', import.meta.url), 'utf8');
  const compactRules = css.match(/\[data-density="compact"\][^{]*\{[^}]*\}/gu) ?? [];
  assert.ok(compactRules.length >= 15, 'compact density should cover the main surfaces');
  const expected = [
    '--topbar-height: 50px;',
    '.session-item { min-height: 31px; }',
    '.session-main { padding: 4px 4px 4px 7px; gap: 6px; }',
    '.transcript-list { gap: 20px; }',
    '.turn { gap: 8px; }',
    '.tool-row { padding: 3px 7px; }',
    '.composer { padding: 8px 10px 6px; }',
    '.file-row, [data-density="compact"] .change-row, [data-density="compact"] .search-row { min-height: 27px; padding: 4px 7px; }',
    '.dialog-body { padding: 12px 14px; }',
  ];
  for (const rule of expected) {
    assert.equal(compactRules.some((block) => block.includes(rule)), true, `missing compact rule: ${rule}`);
  }
});

test('theme control reflects resolved system appearance and custom themes with cycle labels', () => {
  assert.deepEqual([...THEME_CYCLE_ORDER], ['system', 'light', 'dark']);
  assert.equal(nextBuiltInTheme('system'), 'light');
  assert.equal(nextBuiltInTheme('light'), 'dark');
  assert.equal(nextBuiltInTheme('dark'), 'system');

  const systemDark = themeControlState({ theme: 'system', customThemeId: null }, [], true);
  assert.equal(systemDark.icon, 'moon');
  assert.equal(systemDark.label, 'System · Dark');
  assert.equal(systemDark.nextTheme, 'light');
  assert.equal(systemDark.ariaLabel, 'Theme: System · Dark. Cycle to Light.');
  assert.match(systemDark.title, /System · Dark/u);

  const systemLight = themeControlState({ theme: 'system', customThemeId: null }, [], false);
  assert.equal(systemLight.icon, 'sun');
  assert.equal(systemLight.label, 'System · Light');
  assert.equal(systemLight.ariaLabel, 'Theme: System · Light. Cycle to Light.');

  const dark = themeControlState({ theme: 'dark', customThemeId: null }, [], false);
  assert.equal(dark.icon, 'moon');
  assert.equal(dark.label, 'Dark');
  assert.equal(dark.nextTheme, 'system');

  const themes = [{ id: 'thm_f', name: 'Forest', base: 'system', values: { primary: '#45a78d' } }];
  const custom = themeControlState({ theme: 'light', customThemeId: 'thm_f' }, themes, true);
  assert.equal(custom.icon, 'palette');
  assert.equal(custom.label, 'Forest');
  assert.equal(custom.nextTheme, 'dark');
  assert.equal(custom.ariaLabel, 'Theme: Forest. Cycle to Dark.');

  const root = {
    dataset: {},
    properties: new Map(),
    style: {
      setProperty(name, value) { root.properties.set(name, value); },
      removeProperty(name) { root.properties.delete(name); },
    },
  };
  const applied = applyTheme(root, { theme: 'system', customThemeId: null }, [], true);
  assert.equal(applied.dark, true);
  assert.equal(themeControlState({ theme: 'system', customThemeId: null }, [], applied.dark).label, 'System · Dark');
});

test('sidebar theme button exposes resolved label and aria guidance, and custom themes can set danger contrast', () => {
  const dom = createFakeDom();
  const prior = {
    selectedId: state.selectedId, sessions: state.sessions, projects: state.projects,
    folders: state.folders, trash: state.trash, sidebar: state.sidebar,
    preferences: state.preferences, themes: state.themes, connection: state.connection,
    resolvedThemeDark: state.resolvedThemeDark,
  };
  try {
    state.selectedId = null;
    state.projects = [];
    state.folders = [];
    state.trash = [];
    state.sessions = [];
    state.themes = [];
    state.connection = 'connected';
    state.resolvedThemeDark = true;
    state.preferences = { theme: 'system', customThemeId: null, density: 'compact', reduceMotion: false };
    state.sidebar = {
      ...state.sidebar, mobileOpen: false, searchQuery: '', selectionMode: false,
      selectedSessionIds: new Set(), collapsedSections: new Set(), collapsedProjects: new Set(),
      showArchive: false,
    };
    let cycles = 0;
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, {
      state,
      actions: {
        cycleTheme: () => { cycles += 1; },
        openOverview() {}, openSettings() {}, openShortcutHelp() {}, openScheduledTasks() {},
        toggleSessionSelectionMode() {}, openCommandPalette() {}, openNewSession() {},
      },
    });
    const themeButton = findAll(sidebarRoot, (node) => String(node.className).includes('footer-theme'))[0];
    assert.ok(themeButton);
    assert.equal(textOf(themeButton), 'System · Dark');
    assert.equal(themeButton.attributes['aria-label'], 'Theme: System · Dark. Cycle to Light.');
    assert.match(themeButton.attributes.title, /System · Dark/u);
    const themeIcon = findAll(themeButton, (node) => node.className === 'icon')[0];
    assert.match(themeIcon.innerHTML, /M12 3a6 6 0 0 0 9 9/u);
    themeButton.listeners.get('click')();
    assert.equal(cycles, 1);

    assert.equal(THEME_TOKEN_KEYS.includes('dangerContrast'), true);
    assert.equal(THEME_TOKEN_MAP.dangerContrast, '--danger-contrast');
    const draft = validateThemeDraft({
      name: 'Ember', base: 'dark', values: { danger: '#e0746a', dangerContrast: '#1b0b09' },
    });
    assert.deepEqual(draft.values, { danger: '#e0746a', dangerContrast: '#1b0b09' });
    const root = document.createElement('div');
    const applied = applyTheme(root, { theme: 'light', customThemeId: 'thm_ember' }, [
      { id: 'thm_ember', name: 'Ember', base: 'dark', values: draft.values },
    ], false);
    assert.equal(applied.dark, true);
    assert.equal(root.dataset.theme, 'dark');
  } finally {
    Object.assign(state, prior);
    dom.restore();
  }
});
