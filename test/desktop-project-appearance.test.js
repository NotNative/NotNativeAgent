// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopProjectStore, PROJECT_ICON_KEYS } from '../src/desktop/service/projects.js';
import { installProjectAppearanceActions } from '../src/desktop/client/js/actions-projects.js';
import {
  PROJECT_COLOR_PRESETS, PROJECT_ICON_CHOICES, normalizeProjectColor, normalizeProjectIcon,
  projectColorValue, projectIconName,
} from '../src/desktop/client/js/project-appearance.js';
import { renderDialogs } from '../src/desktop/client/js/dialogs.js';
import { renderSidebar } from '../src/desktop/client/js/sidebar.js';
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
  const root = await createScratch('nna-desktop-project-appearance-');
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
    createElement: (tag) => new FakeElement(tag),
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

test('project appearance choices stay bounded and align with the service icon keys', () => {
  assert.deepEqual(PROJECT_ICON_CHOICES.map((choice) => choice.key), [...PROJECT_ICON_KEYS]);
  assert.equal(new Set(PROJECT_ICON_KEYS).size, PROJECT_ICON_KEYS.length);
  assert.equal(PROJECT_COLOR_PRESETS.every((preset) => /^#[0-9a-f]{6}$/u.test(preset.value)), true);
  assert.equal(new Set(PROJECT_COLOR_PRESETS.map((preset) => preset.value)).size, PROJECT_COLOR_PRESETS.length);
  assert.equal(normalizeProjectIcon('rocket'), 'rocket');
  assert.equal(normalizeProjectIcon('unknown'), null);
  assert.equal(normalizeProjectColor('#3B82F6'), '#3b82f6');
  assert.equal(normalizeProjectColor('blue'), null);
  assert.equal(projectIconName({ icon: 'rocket' }), 'rocket');
  assert.equal(projectIconName({ icon: 'unknown' }), 'folder');
  assert.equal(projectIconName(null), 'folder');
  assert.equal(projectColorValue({ color: '#EF4444' }), '#ef4444');
  assert.equal(projectColorValue({ color: 'bad' }), null);
});

test('project appearance endpoint validates bounds, normalizes, persists, and restarts', async (t) => {
  const { projectDir, paths } = await createPaths(t);
  const first = await connect(t, paths);
  const unauthenticated = await fetch(`${first.base}/api/projects`);
  assert.equal(unauthenticated.status, 401);
  const created = await first.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  assert.equal(created.status, 201);
  assert.equal(created.value.project.icon, null);
  assert.equal(created.value.project.color, null);
  const projectId = created.value.project.id;
  const updated = await first.api('PATCH', `/api/projects/${projectId}`, {
    name: '  Demo Labs  ', icon: 'rocket', color: '#3B82F6',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.project.name, 'Demo Labs');
  assert.equal(updated.value.project.icon, 'rocket');
  assert.equal(updated.value.project.color, '#3b82f6');
  const partial = await first.api('PATCH', `/api/projects/${projectId}`, { icon: 'flask' });
  assert.equal(partial.value.project.name, 'Demo Labs');
  assert.equal(partial.value.project.icon, 'flask');
  assert.equal(partial.value.project.color, '#3b82f6');
  const cleared = await first.api('PATCH', `/api/projects/${projectId}`, { color: null });
  assert.equal(cleared.value.project.color, null);
  assert.equal(cleared.value.project.icon, 'flask');
  const wrongMethod = await first.api('POST', `/api/projects/${projectId}`, { name: 'Nope' });
  assert.equal(wrongMethod.status, 405);
  const missing = await first.api('PATCH', '/api/projects/project_missing', { icon: 'code' });
  assert.equal(missing.status, 404);
  assert.equal(missing.value.error.code, 'desktop_project_missing');
  const invalidBodies = [
    {}, { icon: 'unknown' }, { icon: 7 }, { color: 'blue' }, { color: '#fff' }, { color: 42 },
    { name: 'X', extra: true }, { name: 42 }, { name: 'Bad\u0007name' }, { name: 'A'.repeat(121) },
  ];
  for (const body of invalidBodies) {
    const response = await first.api('PATCH', `/api/projects/${projectId}`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_project_invalid');
  }
  const tooLarge = await first.api('PATCH', `/api/projects/${projectId}`, { name: 'A'.repeat(9000) });
  assert.equal(tooLarge.status, 413);
  const restored = await first.api('PATCH', `/api/projects/${projectId}`, {
    name: 'Demo Labs', icon: 'code', color: '#22C55E',
  });
  assert.equal(restored.status, 200);
  const listed = await first.api('GET', '/api/projects');
  assert.equal(listed.value.projects.find((project) => project.id === projectId).color, '#22c55e');
  await first.service.close();
  const second = await connect(t, paths);
  const afterRestart = await second.api('GET', `/api/projects/${projectId}`);
  assert.equal(afterRestart.value.project.name, 'Demo Labs');
  assert.equal(afterRestart.value.project.icon, 'code');
  assert.equal(afterRestart.value.project.color, '#22c55e');
  const stored = JSON.parse(await readFile(paths.desktopProjects, 'utf8'));
  const record = stored.projects.find((project) => project.id === projectId);
  assert.equal(record.icon, 'code');
  assert.equal(record.color, '#22c55e');
});

test('project store loads legacy records, rejects corrupt appearance, and skips no-op writes', async (t) => {
  const root = await createScratch('nna-desktop-project-store-');
  t.after(() => disposeScratch(root));
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  const projectsPath = join(root, 'projects.json');
  const legacyTime = '2026-12-01T00:00:00.000Z';
  await writeFile(projectsPath, JSON.stringify({
    version: 1,
    projects: [{
      id: 'project_legacy', name: 'Legacy', directory: projectDir, trusted: true,
      createdAt: legacyTime, updatedAt: legacyTime,
    }],
  }));
  const options = { path: projectsPath, trustedWorkspacesPath: join(root, 'trusted.json') };
  const store = await new DesktopProjectStore(options).initialize();
  const legacy = store.get('project_legacy');
  assert.equal(legacy.icon, null);
  assert.equal(legacy.color, null);
  const unchanged = await store.update('project_legacy', { name: 'Legacy', icon: null, color: null });
  assert.equal(unchanged.updatedAt, legacyTime);
  const changed = await store.update('project_legacy', { icon: 'globe', color: '#EC4899' });
  assert.equal(changed.icon, 'globe');
  assert.equal(changed.color, '#ec4899');
  await assert.rejects(() => store.update('project_missing', { icon: 'code' }), { code: 'desktop_project_missing' });
  await assert.rejects(() => store.update('project_legacy', {}), { code: 'desktop_project_invalid' });
  await assert.rejects(() => store.update('project_legacy', { icon: 'bad' }), { code: 'desktop_project_invalid' });
  await assert.rejects(() => store.update('project_legacy', { color: '#12345' }), { code: 'desktop_project_invalid' });
  const reloaded = await new DesktopProjectStore(options).initialize();
  assert.equal(reloaded.get('project_legacy').icon, 'globe');
  assert.equal(reloaded.get('project_legacy').color, '#ec4899');
  await writeFile(projectsPath, JSON.stringify({
    version: 1,
    projects: [{
      id: 'project_bad', name: 'Bad', directory: projectDir, trusted: true,
      icon: 'unknown', color: null, createdAt: legacyTime, updatedAt: legacyTime,
    }],
  }));
  await assert.rejects(() => new DesktopProjectStore(options).initialize(), { code: 'desktop_projects_invalid' });
  await writeFile(projectsPath, JSON.stringify({
    version: 1,
    projects: [{
      id: 'project_bad', name: 'Bad', directory: projectDir, trusted: true,
      icon: null, color: 'blue', createdAt: legacyTime, updatedAt: legacyTime,
    }],
  }));
  await assert.rejects(() => new DesktopProjectStore(options).initialize(), { code: 'desktop_projects_invalid' });
});

test('client project appearance actions open, save, normalize, and report failures', async () => {
  const prior = { projects: state.projects, dialogs: state.dialogs };
  const calls = [];
  const toasts = [];
  const app = {
    state,
    api: {
      async patch(path, body) {
        calls.push([path, body]);
        if (body.name === 'Broken') throw new Error('patch failed');
        return { project: { ...state.projects[0], ...body } };
      },
    },
    closeSessionMenu() {},
    renderDialogs() {},
    renderAll() {},
  };
  const actions = { toast(message, tone = 'neutral') { toasts.push({ message, tone }); } };
  state.projects = [{ id: 'project_1', name: 'Alpha', directory: '/alpha', icon: 'rocket', color: '#3B82F6' }];
  state.dialogs = null;
  installProjectAppearanceActions(app, actions);
  try {
    actions.openEditProjectDialog('project_missing');
    assert.equal(state.dialogs, null);
    actions.openEditProjectDialog('project_1');
    assert.deepEqual(state.dialogs, {
      type: 'editProject', projectId: 'project_1', name: 'Alpha', icon: 'rocket', color: '#3b82f6',
    });
    await actions.saveProjectDialog('   ', 'code', '#22C55E');
    assert.equal(calls.length, 0);
    assert.deepEqual(toasts.at(-1), { message: 'Enter a project name.', tone: 'error' });
    assert.notEqual(state.dialogs, null);
    await actions.saveProjectDialog('  Beta  ', 'code', '#22C55E');
    assert.deepEqual(calls.at(-1), ['/api/projects/project_1', {
      name: 'Beta', icon: 'code', color: '#22c55e',
    }]);
    assert.equal(state.projects[0].name, 'Beta');
    assert.equal(state.projects[0].color, '#22c55e');
    assert.equal(state.dialogs, null);
    assert.deepEqual(toasts.at(-1), { message: 'Project updated.', tone: 'neutral' });
    await actions.openEditProjectDialog('project_1');
    await actions.saveProjectDialog('Alpha', 'unknown', 'bad');
    assert.deepEqual(calls.at(-1), ['/api/projects/project_1', {
      name: 'Alpha', icon: null, color: null,
    }]);
    assert.equal(state.projects[0].icon, null);
    assert.equal(state.projects[0].color, null);
    await actions.openEditProjectDialog('project_1');
    await actions.saveProjectDialog('Broken', 'code', '#22c55e');
    assert.deepEqual(toasts.at(-1), { message: 'patch failed', tone: 'error' });
    assert.notEqual(state.dialogs, null);
    assert.equal(state.projects[0].name, 'Alpha');
  } finally {
    state.projects = prior.projects;
    state.dialogs = prior.dialogs;
  }
});

test('sidebar and customize dialog render project icon, color, menu, and selection state', async () => {
  const dom = createFakeDom();
  const prior = {
    projects: state.projects, sessions: state.sessions, folders: state.folders, dialogs: state.dialogs,
    preferences: state.preferences, connection: state.connection, trash: state.trash,
  };
  try {
    state.projects = [{ id: 'project_1', name: 'Alpha', directory: '/alpha', icon: 'rocket', color: '#3B82F6' }];
    state.sessions = [];
    state.folders = [];
    state.trash = [];
    state.preferences = { theme: 'system', density: 'comfortable', reduceMotion: false, browserNotifications: false };
    state.connection = 'connected';
    const opened = [];
    const actions = {
      toast() {},
      closeDialog() {},
      openEditProjectDialog(projectId) {
        opened.push(['edit', projectId]);
      },
    };
    const app = {
      state,
      api: { async patch(path, body) { return { project: { ...state.projects[0], ...body } }; } },
      actions,
      closeSessionMenu() {},
      renderDialogs() {},
      renderAll() {},
      openProjectMenu(projectId) {
        opened.push(['menu', projectId]);
      },
    };
    installProjectAppearanceActions(app, actions);
    const sidebarRoot = dom.createElement('aside');
    renderSidebar(sidebarRoot, app);
    const projectMenu = findAll(sidebarRoot, (node) => node.attributes['aria-label'] === 'Project actions for Alpha')[0];
    assert.ok(projectMenu);
    projectMenu.listeners.get('click')({ stopPropagation() {}, currentTarget: projectMenu });
    assert.deepEqual(opened.at(-1), ['menu', 'project_1']);
    const coloredIcons = findAll(sidebarRoot, (node) => node.className === 'icon' && node.style.color === '#3b82f6');
    assert.equal(coloredIcons.length >= 1, true);
    assert.match(textOf(sidebarRoot), /Alpha/u);

    state.dialogs = { type: 'editProject', projectId: 'project_1', name: 'Alpha', icon: 'rocket', color: '#3B82F6' };
    const dialogRoot = dom.createElement('div');
    renderDialogs(dialogRoot, app);
    const blue = findAll(dialogRoot, (node) => node.attributes['aria-label'] === 'Blue')[0];
    const green = findAll(dialogRoot, (node) => node.attributes['aria-label'] === 'Green')[0];
    const rocket = findAll(dialogRoot, (node) => node.attributes['aria-label'] === 'Icon: Rocket')[0];
    const code = findAll(dialogRoot, (node) => node.attributes['aria-label'] === 'Icon: Code')[0];
    assert.ok(blue && green && rocket && code);
    assert.equal(blue.classList.contains('selected'), true);
    assert.equal(rocket.classList.contains('selected'), true);
    green.listeners.get('click')();
    code.listeners.get('click')();
    assert.equal(green.classList.contains('selected'), true);
    assert.equal(blue.classList.contains('selected'), false);
    assert.equal(green.attributes['aria-pressed'], 'true');
    assert.equal(code.classList.contains('selected'), true);
    assert.equal(rocket.classList.contains('selected'), false);
    const nameInput = findAll(dialogRoot, (node) => node.tagName === 'input')[0];
    nameInput.value = 'Alpha Labs';
    const saveButton = findAll(dialogRoot, (node) => node.tagName === 'button' && textOf(node) === 'Save changes')[0];
    assert.ok(saveButton);
    saveButton.listeners.get('click')();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.dialogs, null);
    assert.equal(state.projects[0].name, 'Alpha Labs');
    assert.equal(state.projects[0].icon, 'code');
    assert.equal(state.projects[0].color, '#22c55e');
  } finally {
    state.projects = prior.projects;
    state.sessions = prior.sessions;
    state.folders = prior.folders;
    state.dialogs = prior.dialogs;
    state.preferences = prior.preferences;
    state.connection = prior.connection;
    state.trash = prior.trash;
    dom.restore();
  }
});
