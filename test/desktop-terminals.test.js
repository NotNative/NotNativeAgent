// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopTerminalManager, normalizeTerminalTitle } from '../src/desktop/service/terminal-manager.js';
import {
  detectTerminalShells, normalizeTerminalShellPreference, resolveTerminalShell, shellIdFromExecutable,
  terminalShellArgs,
} from '../src/desktop/service/terminal-shells.js';
import { installTerminalActions } from '../src/desktop/client/js/actions-terminals.js';
import { renderTerminal, terminalStatusLabel } from '../src/desktop/client/js/panels.js';
import { routeEvent } from '../src/desktop/client/js/events.js';
import { state } from '../src/desktop/client/js/state.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

function fakeChild(options = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.written = [];
  child.killed = false;
  child.killCount = 0;
  child.stdin = {
    destroyed: false,
    write: (data) => child.written.push(data),
  };
  child.kill = () => {
    child.killed = true;
    child.killCount += 1;
    if (options.emitCloseOnKill !== false) child.emit('close', 0, null);
  };
  return child;
}

function captureBus() {
  const events = [];
  return {
    events,
    publish(type, payload) {
      events.push({ type, payload });
    },
  };
}

function testShellCatalog() {
  return [
    { id: 'auto', name: 'Auto', executable: '/bin/bash', available: true },
    { id: 'bash', name: 'Bash', executable: '/bin/bash', available: true },
    { id: 'sh', name: 'Shell', executable: '/bin/sh', available: true },
    { id: 'zsh', name: 'Zsh', executable: null, available: false },
  ];
}

async function waitFor(predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met before timeout');
}

async function startTerminalFixture(t, options = {}) {
  const root = await createScratch('nna-desktop-terminals-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'durable', workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  const service = await startDesktopService({
    paths,
    port: 0,
    providerFactory: replyProvider(),
    platform: 'linux',
    terminalShellDetector: testShellCatalog,
    ...options,
  });
  t.after(() => service.close().catch(() => undefined));
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: service.auth.launchToken }),
  }).then((response) => response.json());
  const headers = {
    authorization: `Bearer ${exchanged.credential}`, 'content-type': 'application/json',
    'x-nna-csrf': exchanged.csrfToken, origin: base,
  };
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: response.status, value: await response.json().catch(() => null) };
  };
  const project = await api('POST', '/api/projects', { directory: projectDir, name: 'Workspace' });
  const session = await api('POST', '/api/sessions', { destination: { kind: 'project', projectId: project.value.project.id } });
  return { root, paths, projectDir, service, base, headers, api, project: project.value.project, session: session.value.session };
}

test('shell detection and resolution selects families and rejects invalid or unavailable shells', () => {
  assert.equal(normalizeTerminalShellPreference(null), 'auto');
  assert.equal(normalizeTerminalShellPreference(' BASH '), 'bash');
  assert.equal(normalizeTerminalShellPreference('nope'), null);
  assert.equal(normalizeTerminalShellPreference(7), null);
  assert.equal(shellIdFromExecutable('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), 'powershell');
  assert.equal(shellIdFromExecutable('/usr/bin/zsh'), 'zsh');
  assert.equal(shellIdFromExecutable('/usr/bin/unknown'), null);
  assert.deepEqual(terminalShellArgs('pwsh', 'win32'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-']);
  assert.deepEqual(terminalShellArgs('cmd', 'win32'), ['/Q', '/D']);
  assert.deepEqual(terminalShellArgs('bash', 'linux'), []);

  const windowsPath = 'C:\\tools';
  const pwsh = join(windowsPath, 'pwsh.exe');
  const windows = detectTerminalShells({
    platform: 'win32',
    env: { PATH: windowsPath },
    isExecutable: (candidate) => candidate === pwsh,
  });
  assert.equal(windows[0].id, 'auto');
  assert.equal(windows[0].executable, pwsh);
  assert.equal(windows.find((shell) => shell.id === 'pwsh').available, true);
  assert.equal(windows.find((shell) => shell.id === 'cmd').available, false);

  const zsh = join('/usr/bin', 'zsh');
  const bash = join('/usr/bin', 'bash');
  const linux = detectTerminalShells({
    platform: 'linux',
    env: { PATH: '/usr/bin', SHELL: zsh },
    isExecutable: (candidate) => candidate === zsh || candidate === bash,
  });
  assert.equal(linux[0].executable, zsh);
  assert.equal(linux.find((shell) => shell.id === 'bash').executable, bash);
  assert.equal(linux.find((shell) => shell.id === 'sh').available, false);

  const resolved = resolveTerminalShell('bash', { platform: 'linux', env: { PATH: '/usr/bin' }, shells: testShellCatalog() });
  assert.equal(resolved.executable, '/bin/bash');
  assert.deepEqual(resolveTerminalShell('auto', { platform: 'linux', shells: testShellCatalog() }).args, []);
  assert.throws(
    () => resolveTerminalShell('zsh', { platform: 'linux', shells: testShellCatalog() }),
    { code: 'desktop_terminal_shell_unavailable' },
  );
  assert.throws(
    () => resolveTerminalShell('nope', { platform: 'linux', shells: testShellCatalog() }),
    { code: 'desktop_terminal_shell_invalid' },
  );
});

test('terminal manager creates titled tabs with shell launch metadata and bounds', () => {
  const bus = captureBus();
  const spawns = [];
  const spawnProcess = (command, args, options) => {
    const child = fakeChild();
    spawns.push({ command, args, options, child });
    return child;
  };
  const manager = new DesktopTerminalManager({
    eventBus: bus,
    spawnProcess,
    platform: 'linux',
    env: { PATH: '', SHELL: '/bin/bash' },
    detectShells: testShellCatalog,
  });
  assert.deepEqual(manager.listShells().map((shell) => shell.id), ['auto', 'bash', 'sh', 'zsh']);
  assert.equal(manager.listShells()[0].available, true);
  const first = manager.create('ses_a', '/workspace', { shell: 'auto', title: 'Server' });
  assert.equal(first.title, 'Server');
  assert.equal(first.shell, 'bash');
  assert.equal(first.executable, '/bin/bash');
  assert.equal(first.cols, 80);
  assert.equal(first.rows, 24);
  assert.equal(first.sequence, 0);
  assert.equal(spawns[0].command, '/bin/bash');
  assert.deepEqual(spawns[0].args, []);
  assert.equal(spawns[0].options.env.TERM, 'dumb');
  assert.equal(spawns[0].options.env.COLUMNS, '80');
  assert.equal(spawns[0].options.env.LINES, '24');

  const second = manager.create('ses_a', '/workspace');
  assert.equal(second.title, 'Terminal 1');
  const third = manager.create('ses_a', '/workspace', { shell: 'bash' });
  assert.equal(third.title, 'Terminal 2');
  const fourth = manager.create('ses_a', '/workspace', { shell: 'bash' });
  assert.equal(fourth.title, 'Terminal 3');
  assert.throws(() => manager.create('ses_a', '/workspace'), { code: 'desktop_terminal_capacity' });
  assert.throws(() => manager.create('ses_b', '/workspace', { shell: 'zsh' }), { code: 'desktop_terminal_shell_unavailable' });
  assert.throws(() => manager.create('ses_b', '/workspace', { shell: 'nope' }), { code: 'desktop_terminal_shell_invalid' });
  assert.throws(() => manager.create('ses_b', '/workspace', { title: 'bad\nline' }), { code: 'desktop_terminal_title_invalid' });
  assert.equal(normalizeTerminalTitle('  Build  '), 'Build');
  assert.equal(normalizeTerminalTitle(''), null);
});

test('terminal endpoints list shells, manage tabs, frame output, and close processes safely', async (t) => {
  const children = [];
  const spawned = [];
  const spawnProcess = (command, args, options) => {
    const child = fakeChild();
    children.push(child);
    spawned.push({ command, args, options });
    return child;
  };
  const fx = await startTerminalFixture(t, { spawnProcess });
  const sessionId = fx.session.id;
  const base = `/api/sessions/${sessionId}/terminals`;
  const unauthenticated = await fetch(`${fx.base}${base}`);
  assert.equal(unauthenticated.status, 401);
  const shells = await fx.api('GET', `${base}/shells`);
  assert.equal(shells.status, 200);
  assert.equal(shells.value.shells[0].id, 'auto');
  assert.equal(shells.value.shells.find((shell) => shell.id === 'zsh').available, false);
  assert.equal((await fx.api('POST', `${base}/shells`, {})).status, 405);
  assert.equal((await fx.api('PUT', base, {})).status, 405);

  for (const body of [{ extra: true }, { shell: 4 }, { shell: 'nope' }, { shell: 'zsh' }, { title: 4 }, { title: 'bad\nline' }]) {
    const response = await fx.api('POST', base, body);
    assert.equal(response.status, 400);
  }
  assert.equal((await fx.api('POST', base, { extra: true })).value.error.code, 'desktop_terminal_request_invalid');
  assert.equal((await fx.api('POST', base, { shell: 'nope' })).value.error.code, 'desktop_terminal_shell_invalid');
  assert.equal((await fx.api('POST', base, { shell: 'zsh' })).value.error.code, 'desktop_terminal_shell_unavailable');
  assert.equal((await fx.api('POST', base, { title: 4 })).value.error.code, 'desktop_terminal_title_invalid');

  const created = await fx.api('POST', base, { shell: 'bash', title: ' Build ' });
  assert.equal(created.status, 201);
  const firstId = created.value.terminal.id;
  assert.equal(created.value.terminal.title, 'Build');
  assert.equal(created.value.terminal.shell, 'bash');
  assert.equal(spawned[0].command, '/bin/bash');
  assert.deepEqual(spawned[0].args, []);
  assert.equal(spawned[0].options.cwd, fx.projectDir);
  const second = await fx.api('POST', base, {});
  assert.equal(second.status, 201);
  const secondId = second.value.terminal.id;
  assert.equal(second.value.terminal.title, 'Terminal 1');
  assert.equal(second.value.terminal.shell, 'bash');
  assert.equal((await fx.api('GET', base)).value.terminals.length, 2);

  const events = [];
  const originalPublish = fx.service.eventBus.publish.bind(fx.service.eventBus);
  fx.service.eventBus.publish = (type, payload) => {
    events.push({ type, payload });
    return originalPublish(type, payload);
  };

  const input = await fx.api('POST', `${base}/${firstId}/input`, { data: 'echo hello\n' });
  assert.equal(input.status, 200);
  assert.deepEqual(children[0].written, ['echo hello\n']);
  const large = 'a'.repeat(9_000);
  children[0].stdout.write(large);
  const frames = events.filter((event) => event.type === 'terminal.output' && event.payload.terminalId === firstId);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].payload.data.length, 8_192);
  assert.equal(frames[1].payload.data.length, 808);
  assert.ok(frames[1].payload.sequence > frames[0].payload.sequence);
  assert.equal((await fx.api('GET', `${base}/${firstId}`)).value.terminal.buffer, large);

  const cleared = await fx.api('POST', `${base}/${firstId}/clear`, {});
  assert.equal(cleared.status, 200);
  assert.equal(cleared.value.terminal.buffer, '');
  assert.equal((await fx.api('GET', `${base}/${firstId}`)).value.terminal.buffer, '');
  assert.ok(events.some((event) => event.type === 'terminal.cleared' && event.payload.terminalId === firstId));

  const renamed = await fx.api('POST', `${base}/${firstId}/rename`, { title: '  Dev server  ' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.value.terminal.title, 'Dev server');
  assert.ok(events.some((event) => event.type === 'terminal.updated' && event.payload.terminal.title === 'Dev server'));
  for (const title of ['', ' ', 'a'.repeat(81), 'bad\tname', 7]) {
    const invalid = await fx.api('POST', `${base}/${firstId}/rename`, { title });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.value.error.code, 'desktop_terminal_title_invalid');
  }

  const resized = await fx.api('POST', `${base}/${firstId}/resize`, { cols: 120, rows: 40 });
  assert.equal(resized.status, 200);
  assert.equal(resized.value.terminal.cols, 120);
  assert.equal(resized.value.terminal.rows, 40);
  for (const body of [{ cols: 0, rows: 24 }, { cols: 1_001, rows: 24 }, { cols: 80, rows: 501 }, { cols: '80', rows: 24 }, { cols: 80 }]) {
    const invalid = await fx.api('POST', `${base}/${firstId}/resize`, body);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.value.error.code, 'desktop_terminal_resize_invalid');
  }

  const stopped = await fx.api('POST', `${base}/${firstId}/stop`, {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.value.terminal.status, 'stopped');
  assert.equal(children[0].killCount, 1);
  const exitEvent = events.find((event) => event.type === 'terminal.exit' && event.payload.terminalId === firstId);
  assert.equal(exitEvent.payload.status, 'stopped');
  const closedInput = await fx.api('POST', `${base}/${firstId}/input`, { data: 'after\n' });
  assert.equal(closedInput.status, 400);
  assert.equal(closedInput.value.error.code, 'desktop_terminal_closed');

  const closed = await fx.api('DELETE', `${base}/${secondId}`, {});
  assert.equal(closed.status, 200);
  assert.equal(closed.value.closed, true);
  assert.equal(children[1].killCount, 1);
  assert.ok(events.some((event) => event.type === 'terminal.closed' && event.payload.terminalId === secondId));
  const missing = await fx.api('GET', `${base}/${secondId}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.value.error.code, 'desktop_terminal_missing');
  const method = await fx.api('PUT', `${base}/${firstId}`, {});
  assert.equal(method.status, 405);

  const third = await fx.api('POST', base, { shell: 'sh' });
  assert.equal(third.status, 201);
  await fx.service.close();
  assert.ok(children[2].killCount >= 1);
});

test('terminal manager streams input and exit from a real process and kills on shutdown', async (t) => {
  const bus = captureBus();
  const script = [
    "const readline = require('node:readline');",
    "process.stdout.write('ready\\n');",
    "const rl = readline.createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    "  if (line === 'quit') { rl.close(); process.stdout.write('bye\\n', () => process.exit(0)); return; }",
    "  process.stdout.write('echo:' + line + '\\n');",
    '});',
  ].join('\n');
  const spawnProcess = (command, args, options) => spawn(process.execPath, ['-e', script], options);
  const manager = new DesktopTerminalManager({
    eventBus: bus,
    spawnProcess,
    platform: process.platform,
    detectShells: () => [
      { id: 'auto', name: 'Auto', executable: 'node', available: true },
      { id: 'sh', name: 'Shell', executable: 'node', available: true },
    ],
  });
  t.after(() => manager.closeAll());
  const terminal = manager.create('ses_real', process.cwd(), { shell: 'sh' });
  await waitFor(() => bus.events.find((event) => event.type === 'terminal.output' && event.payload.data.includes('ready')));
  manager.input('ses_real', terminal.id, 'ping\n');
  await waitFor(() => bus.events.find((event) => event.type === 'terminal.output' && event.payload.data.includes('echo:ping')));
  manager.input('ses_real', terminal.id, 'quit\n');
  const exit = await waitFor(() => bus.events.find((event) => event.type === 'terminal.exit'));
  assert.equal(exit.payload.code, 0);
  assert.equal(exit.payload.status, 'exited');
  const transcript = manager.transcript('ses_real', terminal.id);
  assert.equal(transcript.status, 'exited');
  assert.match(transcript.buffer, /bye/u);
  const sequences = bus.events.filter((event) => event.payload.sequence !== undefined)
    .map((event) => event.payload.sequence);
  assert.deepEqual(sequences, [...sequences].sort((left, right) => left - right));

  let stoppedChild = null;
  const longManager = new DesktopTerminalManager({
    eventBus: captureBus(),
    spawnProcess: (command, args, options) => {
      stoppedChild = spawn(process.execPath, ['-e', "process.stdout.write('up\\n'); setInterval(() => {}, 1000);"], options);
      return stoppedChild;
    },
    platform: process.platform,
    detectShells: testShellCatalog,
  });
  t.after(() => longManager.closeAll());
  longManager.create('ses_long', process.cwd(), { shell: 'sh' });
  await waitFor(() => stoppedChild && stoppedChild.pid);
  const exitPromise = new Promise((resolve) => stoppedChild.once('exit', resolve));
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('process did not exit')), 5_000);
  });
  longManager.closeAll();
  await Promise.race([exitPromise, timeout]);
  clearTimeout(timer);
});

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
      this._firstChild = null;
    }

    appendChild(child) {
      this.children.push(child);
      this._firstChild = this.children[0] ?? null;
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      this._firstChild = this.children[0] ?? null;
      return child;
    }

    get firstChild() {
      return this._firstChild;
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
    querySelector: () => null,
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

test('terminal client actions persist tabs, rename/clear/copy/resize, and route events', async () => {
  const dom = createFakeDom();
  const storage = new Map();
  const previousWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
  };
  const priorTerminal = { ...state.terminal };
  const priorRight = { ...state.right };
  const priorSelected = state.selectedId;
  const priorNewSession = state.newSession;
  try {
    state.selectedId = 'ses_t1';
    state.newSession = null;
    Object.assign(state.right, { tab: 'terminal', terminals: null });
    Object.assign(state.terminal, {
      activeId: null, output: '', shells: [], shellsLoaded: false, shell: 'auto',
      lastSequence: 0, renamingId: null, renameDraft: '',
    });
    state.sessions = [];
    storage.set('nna.desktop.terminalActive:ses_t1', 'terminal_2');
    const calls = [];
    const responses = new Map();
    const toasts = [];
    let renderCount = 0;
    const api = {
      async get(path) {
        calls.push({ method: 'GET', path });
        const value = responses.get(`GET ${path}`);
        if (value instanceof Error) throw value;
        return value;
      },
      async post(path, body) {
        calls.push({ method: 'POST', path, body });
        const value = responses.get(`POST ${path}`);
        if (value instanceof Error) throw value;
        return value;
      },
      async delete(path, body) {
        calls.push({ method: 'DELETE', path, body });
        const value = responses.get(`DELETE ${path}`);
        if (value instanceof Error) throw value;
        return value;
      },
    };
    const app = {
      state,
      api,
      renderRightPanel() {
        renderCount += 1;
      },
    };
    const actions = {
      toast(message, tone) {
        toasts.push({ message, tone });
      },
    };
    installTerminalActions(app, actions);
    const base = '/api/sessions/ses_t1/terminals';
    responses.set(`GET ${base}/shells`, { shells: testShellCatalog() });
    responses.set(`GET ${base}`, {
      terminals: [
        { id: 'terminal_1', title: 'Build', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 2 },
        { id: 'terminal_2', title: 'Server', shell: 'auto', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 5 },
      ],
    });
    responses.set(`GET ${base}/terminal_2`, {
      terminal: { id: 'terminal_2', title: 'Server', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 5, buffer: 'saved output' },
    });
    await actions.loadTerminals();
    assert.equal(state.terminal.activeId, 'terminal_2');
    assert.equal(state.terminal.output, 'saved output');
    assert.equal(state.terminal.lastSequence, 5);
    assert.equal(state.terminal.shells.length, 4);

    actions.setTerminalShell('bash');
    assert.equal(state.terminal.shell, 'bash');
    assert.equal(storage.get('nna.desktop.terminalShell'), 'bash');

    responses.set(`POST ${base}`, {
      terminal: { id: 'terminal_3', title: 'Terminal 1', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 0 },
    });
    const created = await actions.createTerminal();
    assert.equal(created.id, 'terminal_3');
    assert.equal(state.terminal.activeId, 'terminal_3');
    assert.equal(storage.get('nna.desktop.terminalActive:ses_t1'), 'terminal_3');
    assert.deepEqual(calls.at(-1).body, { shell: 'bash' });

    responses.set(`GET ${base}/terminal_1`, {
      terminal: { id: 'terminal_1', title: 'Build', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 2, buffer: 'old' },
    });
    await actions.selectTerminal('terminal_1');
    assert.equal(state.terminal.activeId, 'terminal_1');
    assert.equal(state.terminal.output, 'old');
    assert.equal(state.terminal.lastSequence, 2);
    actions.appendTerminalOutput({ sessionId: 'ses_t1', terminalId: 'terminal_1', data: 'dup', sequence: 2 });
    assert.equal(state.terminal.output, 'old');
    actions.appendTerminalOutput({ sessionId: 'ses_t1', terminalId: 'terminal_1', data: 'abc', sequence: 3 });
    assert.equal(state.terminal.output, 'oldabc');
    assert.equal(state.terminal.lastSequence, 3);
    state.terminal.output = 'x'.repeat(200_000);
    actions.appendTerminalOutput({ sessionId: 'ses_t1', terminalId: 'terminal_1', data: 'Z', sequence: 4 });
    assert.equal(state.terminal.output.length, 200_000);
    assert.ok(state.terminal.output.endsWith('Z'));

    actions.beginRenameTerminal('terminal_1');
    assert.equal(state.terminal.renamingId, 'terminal_1');
    assert.equal(state.terminal.renameDraft, 'Build');
    actions.setTerminalRenameDraft('Dev server');
    assert.equal(state.terminal.renameDraft, 'Dev server');
    responses.set(`POST ${base}/terminal_1/rename`, {
      terminal: { id: 'terminal_1', title: 'Dev server', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 4 },
    });
    await actions.renameTerminal('terminal_1', 'Dev server');
    assert.equal(state.terminal.renamingId, null);
    assert.equal(state.right.terminals.find((item) => item.id === 'terminal_1').title, 'Dev server');
    responses.set(`POST ${base}/terminal_1/rename`, new Error('Title invalid.'));

    responses.set(`POST ${base}/terminal_1/clear`, {
      terminal: { id: 'terminal_1', title: 'Dev server', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 5, buffer: '' },
    });
    assert.equal(await actions.clearTerminal('terminal_1'), true);
    assert.equal(state.terminal.output, '');
    assert.equal(state.terminal.lastSequence, 5);

    responses.set(`POST ${base}/terminal_1/resize`, {
      terminal: { id: 'terminal_1', title: 'Dev server', shell: 'bash', status: 'running', exitCode: null, cols: 100, rows: 40, sequence: 5 },
    });
    await actions.resizeTerminal(100, 40, 'terminal_1');
    assert.equal(state.right.terminals.find((item) => item.id === 'terminal_1').cols, 100);

    const copied = [];
    const previousNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText: async (text) => copied.push(text) } },
    });
    state.terminal.output = 'copy me';
    assert.equal(await actions.copyTerminalOutput(), true);
    assert.deepEqual(copied, ['copy me']);
    state.terminal.output = '';
    assert.equal(await actions.copyTerminalOutput(), false);
    assert.equal(toasts.at(-1).tone, 'warning');
    if (previousNavigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: previousNavigator });

    responses.set(`POST ${base}/terminal_1/input`, { accepted: true });
    await actions.terminalInput('echo hi');
    assert.deepEqual(calls.at(-1).body, { data: 'echo hi\n' });

    responses.set(`POST ${base}/terminal_1/stop`, {
      terminal: { id: 'terminal_1', title: 'Dev server', shell: 'bash', status: 'stopped', exitCode: null, cols: 100, rows: 40, sequence: 6 },
    });
    await actions.stopTerminal('terminal_1');
    assert.equal(state.right.terminals.find((item) => item.id === 'terminal_1').status, 'stopped');

    const listBeforeClose = state.right.terminals;
    responses.set(`DELETE ${base}/terminal_1`, { closed: true, terminalId: 'terminal_1' });
    responses.set(`GET ${base}/terminal_2`, {
      terminal: { id: 'terminal_2', title: 'Server', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 5, buffer: 'saved output' },
    });
    assert.equal(await actions.closeTerminal('terminal_1'), true);
    assert.equal(state.terminal.activeId, 'terminal_2');
    assert.equal(state.right.terminals.length, listBeforeClose.length - 1);
    responses.set(`DELETE ${base}/terminal_2`, { closed: true, terminalId: 'terminal_2' });
    assert.equal(await actions.closeTerminal('terminal_2'), true);
    assert.equal(state.terminal.activeId, 'terminal_3');
    responses.set(`DELETE ${base}/terminal_3`, { closed: true, terminalId: 'terminal_3' });
    assert.equal(await actions.closeTerminal('terminal_3'), true);
    assert.equal(state.terminal.activeId, null);
    assert.equal(state.terminal.output, '');

    state.right.terminals = [
      { id: 'terminal_1', title: 'Build', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 2 },
      { id: 'terminal_2', title: 'Server', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 3 },
    ];
    state.terminal.activeId = 'terminal_1';
    state.terminal.output = 'live';
    const routeApp = {
      state,
      renderRightPanel() {
        renderCount += 1;
      },
      actions: { appendTerminalOutput: actions.appendTerminalOutput, selectTerminal: actions.selectTerminal },
    };
    routeEvent(routeApp, 'terminal.exit', { sessionId: 'ses_t1', terminalId: 'terminal_1', code: 0, signal: null, status: 'stopped', sequence: 4 });
    assert.equal(state.right.terminals.find((item) => item.id === 'terminal_1').status, 'stopped');
    assert.equal(state.right.terminals.find((item) => item.id === 'terminal_1').exitCode, 0);
    routeEvent(routeApp, 'terminal.updated', {
      sessionId: 'ses_t1', terminalId: 'terminal_1',
      terminal: { id: 'terminal_1', title: 'Renamed', shell: 'bash', status: 'stopped', exitCode: 0, cols: 90, rows: 30, sequence: 4 },
    });
    assert.equal(state.right.terminals.find((item) => item.id === 'terminal_1').title, 'Renamed');
    routeEvent(routeApp, 'terminal.cleared', { sessionId: 'ses_t1', terminalId: 'terminal_1', sequence: 5 });
    assert.equal(state.terminal.output, '');
    assert.equal(state.terminal.lastSequence, 5);
    let selectedNext = null;
    routeApp.actions.selectTerminal = async (terminalId) => {
      selectedNext = terminalId;
    };
    routeEvent(routeApp, 'terminal.closed', { sessionId: 'ses_t1', terminalId: 'terminal_1', sequence: 6 });
    assert.equal(selectedNext, 'terminal_2');
    assert.equal(state.right.terminals.length, 1);

    state.right.terminals = [
      { id: 'terminal_1', title: 'Build', shell: 'bash', status: 'running', exitCode: null, cols: 80, rows: 24, sequence: 2 },
      { id: 'terminal_2', title: 'Server', shell: 'auto', status: 'exited', exitCode: 0, cols: 80, rows: 24, sequence: 3 },
    ];
    state.terminal.activeId = 'terminal_1';
    state.terminal.output = 'hello output';
    state.terminal.shells = testShellCatalog();
    state.terminal.shell = 'bash';
    state.terminal.renamingId = 'terminal_1';
    state.terminal.renameDraft = 'Build';
    const panelActions = {
      setTerminalShell() {},
      createTerminal() {},
      beginRenameTerminal() {},
      clearTerminal() {},
      copyTerminalOutput() {},
      stopTerminal() {},
      closeTerminal() {},
      selectTerminal() {},
      renameTerminal() {},
      cancelRenameTerminal() {},
      setTerminalRenameDraft() {},
      terminalInput() {},
    };
    const panel = renderTerminal({ state, actions: panelActions });
    const panelText = textOf(panel);
    assert.match(panelText, /Build/u);
    assert.match(panelText, /Server/u);
    assert.match(panelText, /exit 0/u);
    assert.match(panelText, /Rename/u);
    assert.match(panelText, /Clear/u);
    assert.match(panelText, /Copy/u);
    assert.match(panelText, /New terminal/u);
    assert.match(panelText, /hello output/u);
    assert.equal(findAll(panel, (node) => node.tagName === 'option').length, 3);
    assert.ok(findAll(panel, (node) => node.className.includes('terminal-rename-input')).length === 1);
    assert.equal(terminalStatusLabel({ status: 'stopped' }), 'stopped');
    assert.ok(renderCount > 0);
  } finally {
    dom.restore();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    Object.assign(state.terminal, priorTerminal);
    Object.assign(state.right, priorRight);
    state.selectedId = priorSelected;
    state.newSession = priorNewSession;
  }
});
