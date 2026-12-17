// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import {
  DesktopThemeStore, THEME_FORMAT, THEME_FORMAT_VERSION, THEME_LIMITS, THEME_TOKEN_KEYS,
  authoringInputFromImport, themeExportDocument,
} from '../src/desktop/service/themes.js';
import {
  THEME_TOKENS, THEME_TOKEN_MAP, applyTheme, isValidThemeColor, parseThemeDocument,
  themeExportDocument as clientThemeExportDocument, themeFileName, validateThemeDraft,
} from '../src/desktop/client/js/themes.js';
import { installThemeActions } from '../src/desktop/client/js/actions-themes.js';
import { installSettingsNavigationActions } from '../src/desktop/client/js/actions-settings.js';
import { renderAppearanceThemes } from '../src/desktop/client/js/themes-settings.js';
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
  const root = await createScratch('nna-desktop-themes-');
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
  return { root, projectDir, paths };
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
      this.clicked = 0;
      this.style = { setProperty() {} };
      const setClasses = (classes) => {
        this.className = [...classes].join(' ');
      };
      const getClasses = () => new Set(String(this.className).split(/\s+/u).filter(Boolean));
      this.classList = {
        add: (...names) => {
          const classes = getClasses();
          for (const name of names) {
            classes.add(name);
          }
          setClasses(classes);
        },
        remove: (...names) => {
          const classes = getClasses();
          for (const name of names) {
            classes.delete(name);
          }
          setClasses(classes);
        },
        toggle: (name, force) => {
          const classes = getClasses();
          const active = force === undefined ? !classes.has(name) : Boolean(force);
          if (active) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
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

    click() {
      this.clicked += 1;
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

function fakeStyleRoot() {
  const properties = new Map();
  return {
    dataset: {},
    properties,
    style: {
      setProperty(name, value) {
        properties.set(name, value);
      },
      removeProperty(name) {
        properties.delete(name);
      },
    },
  };
}

test('theme endpoints enforce auth, validation, CRUD, import, export, rotation, and events', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const unauthenticated = await fetch(`${first.base}/api/themes`);
  assert.equal(unauthenticated.status, 401);
  const noCsrf = await fetch(`${first.base}/api/themes`, {
    method: 'POST', headers: { authorization: first.headers.authorization, origin: first.base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'No CSRF', base: 'dark', values: { bg: '#111111' } }),
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await first.api('PUT', '/api/themes')).status, 405);
  const empty = await first.api('GET', '/api/themes');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.value.themes, []);
  const invalidBodies = [
    {}, { name: 'Ink', base: 'dark' }, { name: 'Ink', values: { bg: '#111111' } },
    { name: '', base: 'dark', values: { bg: '#111111' } },
    { name: 'x'.repeat(81), base: 'dark', values: { bg: '#111111' } },
    { name: 'Ink\u0000', base: 'dark', values: { bg: '#111111' } },
    { name: 'Ink', description: 'd'.repeat(201), base: 'dark', values: { bg: '#111111' } },
    { name: 'Ink', base: 'sepia', values: { bg: '#111111' } },
    { name: 'Ink', base: 'dark', values: {} },
    { name: 'Ink', base: 'dark', values: { unknown: '#111111' } },
    { name: 'Ink', base: 'dark', values: { bg: 'red' } },
    { name: 'Ink', base: 'dark', values: { bg: 'url(https://example.com/x)' } },
    { name: 'Ink', base: 'dark', values: { bg: '#fff; color:red' } },
    { name: 'Ink', base: 'dark', values: { bg: '#12' } },
    { name: 'Ink', base: 'dark', values: { bg: '#12345' } },
    { name: 'Ink', base: 'dark', values: { bg: 7 } },
    { name: 'Ink', base: 'dark', values: { bg: '#111111' }, extra: true },
  ];
  for (const body of invalidBodies) {
    const response = await first.api('POST', '/api/themes', body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_theme_invalid');
  }
  const created = await first.api('POST', '/api/themes', {
    name: ' Forest Dusk ', description: ' Quiet dark palette ',
    base: 'dark', values: { bg: ' #101411 ', primary: '#45A78D' },
  });
  assert.equal(created.status, 201);
  assert.match(created.value.theme.id, /^thm_/u);
  assert.equal(created.value.theme.name, 'Forest Dusk');
  assert.equal(created.value.theme.description, 'Quiet dark palette');
  assert.deepEqual(created.value.theme.values, { bg: '#101411', primary: '#45a78d' });
  assert.equal(created.value.themes.length, 1);
  assert.equal(first.service.eventBus.events.at(-1).type, 'themes.changed');
  const themeId = created.value.theme.id;
  const duplicate = await first.api('POST', '/api/themes', {
    name: 'forest dusk', base: 'light', values: { bg: '#ffffff' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.value.error.code, 'desktop_theme_exists');
  for (const body of [{}, { values: {} }, { base: 'sepia' }, { values: { bg: 'red' } }, { extra: 1 }]) {
    const response = await first.api('PATCH', `/api/themes/${themeId}`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_theme_invalid');
  }
  const missingPatch = await first.api('PATCH', '/api/themes/thm_missing', { base: 'light' });
  assert.equal(missingPatch.status, 404);
  assert.equal(missingPatch.value.error.code, 'desktop_theme_missing');
  const updated = await first.api('PATCH', `/api/themes/${themeId}`, {
    name: 'Forest Noon', base: 'light', values: { bg: '#FAFAF7', text: '#1E221F' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.theme.name, 'Forest Noon');
  assert.equal(updated.value.theme.base, 'light');
  assert.equal(updated.value.themes[0].name, 'Forest Noon');
  const exported = await first.api('GET', `/api/themes/${themeId}/export`);
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.value.document, {
    format: THEME_FORMAT, version: THEME_FORMAT_VERSION, name: 'Forest Noon', description: 'Quiet dark palette',
    base: 'light', values: { bg: '#fafaf7', text: '#1e221f' },
  });
  for (const body of [
    { ...exported.value.document, format: 'other' }, { ...exported.value.document, version: 2 },
    { ...exported.value.document, extra: true }, { name: 'No wrapper', base: 'light', values: { bg: '#ffffff' } },
  ]) {
    const response = await first.api('POST', '/api/themes/import', body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_theme_invalid');
  }
  const importedBody = { ...exported.value.document, name: 'Imported Forest' };
  const imported = await first.api('POST', '/api/themes/import', importedBody);
  assert.equal(imported.status, 201);
  assert.equal(imported.value.theme.name, 'Imported Forest');
  assert.deepEqual(imported.value.theme.values, { bg: '#fafaf7', text: '#1e221f' });
  const importedId = imported.value.theme.id;
  const selected = await first.api('PATCH', '/api/preferences', { customThemeId: themeId });
  assert.equal(selected.status, 200);
  assert.equal(selected.value.preferences.customThemeId, themeId);
  const badPreference = await first.api('PATCH', '/api/preferences', { customThemeId: 'bad id' });
  assert.equal(badPreference.status, 400);
  assert.equal(badPreference.value.error.code, 'desktop_preferences_invalid');
  const eventsBeforeDelete = first.service.eventBus.events.length;
  const removed = await first.api('DELETE', `/api/themes/${themeId}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.value.removed.id, themeId);
  assert.deepEqual(removed.value.themes.map((item) => item.id), [importedId]);
  const events = first.service.eventBus.events.slice(eventsBeforeDelete).map((event) => event.type);
  assert.equal(events.includes('themes.changed'), true);
  assert.equal(events.includes('preferences.changed'), true);
  assert.equal((await first.api('GET', '/api/preferences')).value.preferences.customThemeId, null);
  assert.equal((await first.api('DELETE', `/api/themes/${themeId}`)).status, 404);
  assert.equal((await first.api('GET', `/api/themes/${importedId}`)).status, 405);
  assert.equal((await first.api('POST', `/api/themes/${importedId}/export`)).status, 405);
  await first.service.close();
  const restarted = await connect(t, paths);
  const listed = await restarted.api('GET', '/api/themes');
  assert.deepEqual(listed.value.themes.map((item) => [item.name, item.base, item.values]), [
    ['Imported Forest', 'light', { bg: '#fafaf7', text: '#1e221f' }],
  ]);
  const stored = JSON.parse(await readFile(paths.desktopThemes, 'utf8'));
  assert.equal(stored.version, 1);
  assert.equal(stored.themes.length, 1);
});

test('theme store bounds counts, validates stored entries, and rejects corrupt files', async (t) => {
  const root = await createScratch('nna-desktop-theme-store-');
  t.after(() => disposeScratch(root));
  const themesPath = join(root, 'themes.json');
  const empty = await new DesktopThemeStore({ path: themesPath }).initialize();
  assert.deepEqual(empty.list(), []);
  const created = await empty.create({ name: 'Alpha', base: 'system', values: { bg: '#112233' } });
  assert.equal(created.id.startsWith('thm_'), true);
  assert.equal((await empty.get(created.id)).name, 'Alpha');
  const same = await empty.update(created.id, { name: 'Alpha', values: { bg: '#112233' } });
  assert.deepEqual(same, created);
  await assert.rejects(() => empty.update('thm_missing', { base: 'light' }), { code: 'desktop_theme_missing' });
  const many = Array.from({ length: THEME_LIMITS.maxThemes }, (_, index) => ({
    id: `thm_${index}`, name: `theme-${index}`, description: '', base: 'dark',
    values: { bg: `#${String(index).padStart(6, '0')}` }, createdAt: 1, updatedAt: 1,
  }));
  await writeFile(themesPath, JSON.stringify({ version: 1, themes: many }));
  const full = await new DesktopThemeStore({ path: themesPath }).initialize();
  assert.equal(full.list().length, THEME_LIMITS.maxThemes);
  await assert.rejects(() => full.create({ name: 'overflow', base: 'dark', values: { bg: '#111111' } }),
    { code: 'desktop_theme_capacity', httpStatus: 429 });
  const corruptCases = [
    '{ not json',
    JSON.stringify({ version: 2, themes: [] }),
    JSON.stringify({ version: 1, themes: 'nope' }),
    JSON.stringify({ version: 1, themes: [{ id: 'bad id', name: 'x', description: '', base: 'dark', values: { bg: '#111111' } }] }),
    JSON.stringify({ version: 1, themes: [{ id: 'thm_a', name: 'A', description: '', base: 'sepia', values: { bg: '#111111' } }] }),
    JSON.stringify({ version: 1, themes: [{ id: 'thm_a', name: 'A', description: '', base: 'dark', values: { bg: 'red' } }] }),
    JSON.stringify({ version: 1, themes: [{ id: 'thm_a', name: 'A', description: '', base: 'dark', values: {} }] }),
    JSON.stringify({
      version: 1,
      themes: [
        { id: 'thm_a', name: 'Same', description: '', base: 'dark', values: { bg: '#111111' } },
        { id: 'thm_b', name: 'same', description: '', base: 'dark', values: { bg: '#222222' } },
      ],
    }),
    JSON.stringify({
      version: 1,
      themes: [
        { id: 'thm_a', name: 'One', description: '', base: 'dark', values: { bg: '#111111' } },
        { id: 'thm_a', name: 'Two', description: '', base: 'dark', values: { bg: '#222222' } },
      ],
    }),
    'x'.repeat(THEME_LIMITS.maxFileBytes + 1),
  ];
  for (const content of corruptCases) {
    await writeFile(themesPath, content);
    await assert.rejects(() => new DesktopThemeStore({ path: themesPath }).initialize(),
      { code: 'desktop_themes_invalid' });
  }
  assert.deepEqual(authoringInputFromImport({
    format: THEME_FORMAT, version: THEME_FORMAT_VERSION, name: 'Imported', base: 'light', values: { bg: '#ffffff' },
  }), { name: 'Imported', base: 'light', values: { bg: '#ffffff' } });
  assert.throws(() => authoringInputFromImport({ format: 'x', version: 1, name: 'Bad', base: 'light', values: { bg: '#ffffff' } }),
    { code: 'desktop_theme_invalid' });
  assert.equal(themeExportDocument(created).format, THEME_FORMAT);
});

test('theme helpers validate values, apply CSS custom properties, and fall back cleanly', async () => {
  assert.deepEqual(THEME_TOKENS.map((token) => token.key), [...THEME_TOKEN_KEYS]);
  assert.equal(new Set(THEME_TOKENS.map((token) => token.cssVar)).size, THEME_TOKENS.length);
  assert.equal(Object.keys(THEME_TOKEN_MAP).length, THEME_TOKEN_KEYS.length);
  const css = await readFile(new URL('../src/desktop/client/styles.css', import.meta.url), 'utf8');
  for (const token of THEME_TOKENS) {
    assert.equal(css.includes(`${token.cssVar}:`), true, `${token.cssVar} is missing from styles.css`);
  }
  assert.equal(isValidThemeColor('#abc'), true);
  assert.equal(isValidThemeColor(' #ABCD '), true);
  assert.equal(isValidThemeColor('#11223344'), true);
  assert.equal(isValidThemeColor('red'), false);
  assert.equal(isValidThemeColor('rgb(0 0 0)'), false);
  assert.equal(isValidThemeColor('#12345'), false);
  assert.equal(isValidThemeColor('var(--bg)'), false);
  assert.equal(isValidThemeColor(null), false);
  assert.deepEqual(validateThemeDraft({
    name: ' Forest ', description: ' Quiet ', base: 'dark', values: { bg: '#101411', primary: ' #45A78D ', text: '' },
  }), { name: 'Forest', description: 'Quiet', base: 'dark', values: { bg: '#101411', primary: '#45a78d' } });
  for (const draft of [
    null, {}, { name: '', base: 'dark', values: { bg: '#111111' } },
    { name: 'x'.repeat(81), base: 'dark', values: { bg: '#111111' } },
    { name: 'Bad\u0000', base: 'dark', values: { bg: '#111111' } },
    { name: 'Ink', description: 'd'.repeat(201), base: 'dark', values: { bg: '#111111' } },
    { name: 'Ink', base: 'sepia', values: { bg: '#111111' } },
    { name: 'Ink', base: 'dark', values: {} },
    { name: 'Ink', base: 'dark', values: { unknown: '#111111' } },
    { name: 'Ink', base: 'dark', values: { bg: '#fff; color:red' } },
  ]) {
    assert.throws(() => validateThemeDraft(draft));
  }
  const doc = clientThemeExportDocument({ name: 'Forest', description: '', base: 'dark', values: { bg: '#101411' } });
  assert.deepEqual(doc, {
    format: 'nna-theme', version: 1, name: 'Forest', description: '', base: 'dark', values: { bg: '#101411' },
  });
  assert.deepEqual(parseThemeDocument(JSON.stringify(doc)), doc);
  for (const text of [
    'not json', '[]', JSON.stringify({ ...doc, extra: true }), JSON.stringify({ ...doc, format: 'x' }),
    JSON.stringify({ ...doc, version: 2 }), JSON.stringify({ ...doc, values: { bg: 'red' } }),
    'x'.repeat(65_537),
  ]) {
    assert.throws(() => parseThemeDocument(text));
  }
  assert.equal(themeFileName({ name: 'Forest / Dusk!' }), 'forest-dusk.nna-theme.json');
  assert.equal(themeFileName({ name: '   ' }), 'theme.nna-theme.json');
  const root = fakeStyleRoot();
  const themes = [
    { id: 'thm_dark', name: 'Forest', base: 'dark', values: { bg: '#101411', primary: '#45a78d' } },
    { id: 'thm_system', name: 'Auto', base: 'system', values: { bg: '#fafaf7' } },
  ];
  const darkApplied = applyTheme(root, { theme: 'light', customThemeId: 'thm_dark' }, themes, false);
  assert.equal(darkApplied.dark, true);
  assert.equal(darkApplied.theme.id, 'thm_dark');
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(root.properties.get('--bg'), '#101411');
  assert.equal(root.properties.get('--primary'), '#45a78d');
  const systemLight = applyTheme(root, { theme: 'dark', customThemeId: 'thm_system' }, themes, false);
  assert.equal(systemLight.dark, false);
  assert.equal(root.dataset.theme, 'light');
  assert.equal(root.properties.get('--bg'), '#fafaf7');
  assert.equal(root.properties.has('--primary'), false);
  const systemDark = applyTheme(root, { theme: 'light', customThemeId: 'thm_system' }, themes, true);
  assert.equal(systemDark.dark, true);
  const fallback = applyTheme(root, { theme: 'dark', customThemeId: 'thm_missing' }, themes, false);
  assert.equal(fallback.theme, null);
  assert.equal(fallback.dark, true);
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(root.properties.size, 0);
  const builtIn = applyTheme(root, { theme: 'system', customThemeId: null }, themes, true);
  assert.equal(builtIn.theme, null);
  assert.equal(builtIn.dark, true);
  const lightBuiltIn = applyTheme(root, { theme: 'light', customThemeId: null }, themes, true);
  assert.equal(lightBuiltIn.dark, false);
});

test('client theme actions map endpoints, update state, export/import, and report failures', async () => {
  const prior = {
    themes: state.themes, preferences: state.preferences, dialogs: state.dialogs,
    settingsUi: { themes: state.settingsUi.themes, tab: state.settingsUi.tab, editing: state.settingsUi.editing },
  };
  const calls = [];
  const toasts = [];
  let applied = 0;
  let rendered = 0;
  let serverThemes = [{
    id: 'thm_alpha', name: 'Alpha', description: 'First', base: 'dark',
    values: { bg: '#101411', primary: '#45a78d' }, createdAt: 1, updatedAt: 1,
  }];
  const savedDocuments = [];
  const dom = createFakeDom();
  const priorCreateObjectUrl = URL.createObjectURL;
  const priorRevokeObjectUrl = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    savedDocuments.push(blob);
    return 'blob:theme';
  };
  URL.revokeObjectURL = () => {};
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const app = {
    state,
    api: {
      async get(path) {
        calls.push(['get', path]);
        return { themes: serverThemes };
      },
      async post(path, body) {
        calls.push(['post', path, body]);
        if (body.name === 'Broken') throw new Error('create failed');
        const id = path === '/api/themes/import' ? `thm_import_${serverThemes.length}` : 'thm_created';
        const theme = { id, ...body, createdAt: 2, updatedAt: 2 };
        serverThemes = [...serverThemes, theme];
        return { theme, themes: serverThemes };
      },
      async patch(path, body) {
        calls.push(['patch', path, body]);
        if (path === '/api/preferences') {
          return { preferences: { ...state.preferences, ...body } };
        }
        if (body.name === 'Duplicate') throw new Error('a theme with that name already exists');
        serverThemes = serverThemes.map((item) => (item.id === 'thm_alpha' ? { ...item, ...body } : item));
        return { theme: serverThemes[0], themes: serverThemes };
      },
      async delete(path) {
        calls.push(['delete', path]);
        serverThemes = serverThemes.filter((item) => !path.endsWith(item.id));
        return { removed: { id: 'thm_alpha' }, themes: serverThemes };
      },
    },
    applyPreferences() {
      applied += 1;
    },
    renderDialogs() {
      rendered += 1;
    },
  };
  state.themes = [];
  state.preferences = {
    theme: 'system', customThemeId: null, density: 'comfortable', reduceMotion: false, browserNotifications: false,
  };
  state.dialogs = { type: 'settings', tab: 'appearance' };
  state.settingsUi.themes = { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false };
  installSettingsNavigationActions(app, actions);
  installThemeActions(app, actions);
  try {
    await actions.refreshThemes();
    assert.equal(state.themes.length, 1);
    assert.equal(calls.at(-1)[0], 'get');
    await actions.selectBuiltInTheme('light');
    assert.deepEqual(calls.at(-1)[2], { theme: 'light', customThemeId: null });
    assert.equal(state.preferences.theme, 'light');
    assert.equal(applied, 1);
    await actions.selectCustomTheme('thm_alpha');
    assert.deepEqual(calls.at(-1)[2], { customThemeId: 'thm_alpha' });
    assert.equal(state.preferences.customThemeId, 'thm_alpha');
    const beforeMissing = calls.length;
    await actions.selectCustomTheme('thm_missing');
    assert.equal(calls.length, beforeMissing);
    assert.equal(toasts.at(-1).message, 'Theme was not found.');

    actions.openThemeEditor(null);
    assert.deepEqual(state.settingsUi.themes.form, { name: '', description: '', base: 'system', values: {} });
    actions.setThemeFormField('name', 'Night');
    actions.setThemeFormField('description', 'Dark');
    actions.setThemeFormField('base', 'dark');
    actions.setThemeFormColor('bg', '#101411');
    actions.setThemeFormColor('unknown', '#ffffff');
    actions.setThemeFormField('unknown', 'ignored');
    await actions.saveTheme();
    assert.equal(calls.at(-1)[0], 'post');
    assert.equal(calls.at(-1)[1], '/api/themes');
    assert.deepEqual(calls.at(-1)[2], {
      name: 'Night', description: 'Dark', base: 'dark', values: { bg: '#101411' },
    });
    assert.equal(state.settingsUi.themes.form, null);
    assert.equal(state.themes.length, 2);
    assert.equal(toasts.at(-1).message, 'Theme created.');

    actions.openThemeEditor('thm_alpha');
    assert.equal(state.settingsUi.themes.form.name, 'Alpha');
    actions.setThemeFormColor('bg', 'not-a-color');
    await actions.saveTheme();
    assert.match(state.settingsUi.themes.error, /hex color/u);
    actions.setThemeFormColor('bg', '#202020');
    actions.setThemeFormField('name', 'Duplicate');
    await actions.saveTheme();
    assert.equal(state.settingsUi.themes.error, 'a theme with that name already exists');
    assert.equal(state.settingsUi.themes.busy, false);
    actions.setThemeFormField('name', 'Alpha Two');
    await actions.saveTheme();
    assert.equal(calls.at(-1)[0], 'patch');
    assert.equal(calls.at(-1)[1], '/api/themes/thm_alpha');
    assert.equal(state.themes[0].name, 'Alpha Two');
    assert.equal(state.settingsUi.themes.form, null);
    assert.equal(toasts.at(-1).message, 'Theme updated.');

    const exported = actions.exportTheme('thm_alpha');
    assert.equal(exported.format, 'nna-theme');
    assert.equal(exported.name, 'Alpha Two');
    assert.equal(savedDocuments.length, 1);
    assert.equal(toasts.at(-1).message, 'Theme exported.');
    const noDocument = actions.exportTheme('thm_missing');
    assert.equal(noDocument, null);
    assert.equal(toasts.at(-1).message, 'Theme was not found.');

    assert.equal(await actions.importThemeText('not json'), null);
    assert.match(state.settingsUi.themes.error, /valid JSON/u);
    const imported = await actions.importThemeText(JSON.stringify({
      format: 'nna-theme', version: 1, name: 'Imported', description: '', base: 'light', values: { bg: '#ffffff' },
    }));
    assert.equal(imported.id, 'thm_import_2');
    assert.equal(calls.at(-1)[1], '/api/themes/import');
    assert.equal(calls.at(-1)[2].format, 'nna-theme');
    assert.equal(state.themes.length, 3);
    assert.equal(toasts.at(-1).message, 'Theme imported.');
    const fromFile = await actions.importThemeFile({
      async text() {
        return JSON.stringify({
          format: 'nna-theme', version: 1, name: 'From file', description: '', base: 'dark', values: { bg: '#111111' },
        });
      },
    });
    assert.equal(fromFile.name, 'From file');
    assert.equal(state.themes.length, 4);
    assert.equal(await actions.importThemeFile(null), null);
    assert.equal(toasts.at(-1).message, 'Choose a theme JSON file to import.');

    state.preferences = { ...state.preferences, customThemeId: 'thm_alpha' };
    actions.confirmDeleteTheme('thm_alpha');
    assert.equal(state.settingsUi.themes.confirmDeleteId, 'thm_alpha');
    actions.cancelDeleteTheme();
    assert.equal(state.settingsUi.themes.confirmDeleteId, null);
    actions.confirmDeleteTheme('thm_alpha');
    const appliedBeforeDelete = applied;
    await actions.deleteTheme('thm_alpha');
    assert.equal(calls.at(-1)[1], '/api/themes/thm_alpha');
    assert.equal(state.themes.some((theme) => theme.id === 'thm_alpha'), false);
    assert.equal(state.preferences.customThemeId, null);
    assert.equal(applied, appliedBeforeDelete + 1);
    assert.equal(state.settingsUi.themes.confirmDeleteId, null);
    assert.equal(toasts.at(-1).message, 'Theme deleted.');
    assert.equal(rendered > 0, true);
  } finally {
    URL.createObjectURL = priorCreateObjectUrl;
    URL.revokeObjectURL = priorRevokeObjectUrl;
    state.themes = prior.themes;
    state.preferences = prior.preferences;
    state.dialogs = prior.dialogs;
    state.settingsUi.themes = prior.settingsUi.themes;
    state.settingsUi.tab = prior.settingsUi.tab;
    state.settingsUi.editing = prior.settingsUi.editing;
    dom.restore();
  }
});

test('settings appearance renders custom theme catalog, editor values, and applicable actions', () => {
  const dom = createFakeDom();
  const prior = {
    themes: state.themes, preferences: state.preferences, settingsUi: state.settingsUi.themes,
  };
  const calls = [];
  const actions = {
    openThemeEditor: (id) => calls.push(['edit', id]),
    selectCustomTheme: (id) => calls.push(['use', id]),
    exportTheme: (id) => calls.push(['export', id]),
    confirmDeleteTheme: (id) => calls.push(['delete', id]),
    cancelDeleteTheme: () => calls.push(['cancel-delete']),
    deleteTheme: (id) => calls.push(['confirm-delete', id]),
    importThemeFile: () => {},
    setThemeFormColor: (key, value) => calls.push(['color', key, value]),
    setThemeFormField: (field, value) => calls.push(['field', field, value]),
    closeThemeEditor: () => calls.push(['close']),
    saveTheme: () => calls.push(['save']),
  };
  const app = { state, actions };
  try {
    state.preferences = {
      theme: 'system', customThemeId: 'thm_a', density: 'comfortable', reduceMotion: false, browserNotifications: false,
    };
    state.themes = [{
      id: 'thm_a', name: 'Forest', description: 'Quiet palette', base: 'dark',
      values: { bg: '#101411', surface: '#171c18', primary: '#45a78d', text: '#e7ece7' },
    }];
    state.settingsUi.themes = { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false };
    const catalog = renderAppearanceThemes(app);
    const text = textOf(catalog);
    assert.equal(text.includes('Custom themes'), true);
    assert.equal(text.includes('Forest'), true);
    assert.equal(text.includes('Quiet palette'), true);
    assert.equal(text.includes('Active'), true);
    assert.ok(findAll(catalog, (node) => node.className === 'theme-swatch').length >= 1);
    const edit = findAll(catalog, (node) => node.tagName === 'button' && textOf(node) === 'Edit')[0];
    edit.listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['edit', 'thm_a']);
    const exportButton = findAll(catalog, (node) => node.tagName === 'button' && textOf(node).trim() === 'Export')[0];
    exportButton.listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['export', 'thm_a']);
    const deleteButton = findAll(catalog, (node) => node.tagName === 'button' && textOf(node).trim() === 'Delete')[0];
    deleteButton.listeners.get('click')();
    assert.deepEqual(calls.at(-1), ['delete', 'thm_a']);

    state.settingsUi.themes.form = { name: 'New', description: '', base: 'dark', values: { bg: '#101411' } };
    const form = renderAppearanceThemes(app);
    const tokenInputs = findAll(form, (node) => node.tagName === 'input' && node.dataset.themeToken);
    assert.equal(tokenInputs.length, THEME_TOKENS.length);
    const backgroundInput = tokenInputs.find((node) => node.dataset.themeToken === 'bg');
    assert.equal(backgroundInput.value, '#101411');
    backgroundInput.listeners.get('input')({ target: { value: '#202020' } });
    assert.deepEqual(calls.at(-1), ['color', 'bg', '#202020']);
    const nameInput = findAll(form, (node) => node.tagName === 'input' && node.dataset.themeField === 'name')[0];
    nameInput.listeners.get('input')({ target: { value: 'Renamed' } });
    assert.deepEqual(calls.at(-1), ['field', 'name', 'Renamed']);
    const saveButton = findAll(form, (node) => node.tagName === 'button' && textOf(node) === 'Create theme')[0];
    assert.ok(saveButton);
  } finally {
    state.themes = prior.themes;
    state.preferences = prior.preferences;
    state.settingsUi.themes = prior.settingsUi;
    dom.restore();
  }
});
