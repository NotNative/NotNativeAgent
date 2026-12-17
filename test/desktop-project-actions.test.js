// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopProjectActionStore } from '../src/desktop/service/project-actions.js';
import { DesktopActionRunner } from '../src/desktop/service/action-runner.js';
import {
  DesktopDevServerDiscovery, parseLsofListeners, parseNetstatListeners, probeLoopbackPort, selectListeners,
} from '../src/desktop/service/dev-servers.js';
import {
  actionStatusLabel, installProjectActionActions, selectedActionProjectId,
} from '../src/desktop/client/js/actions-project-actions.js';
import { renderActions } from '../src/desktop/client/js/panels.js';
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

async function startActionFixture(t, options = {}) {
  const root = await createScratch('nna-desktop-actions-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'durable', workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  const service = await startDesktopService({ paths, port: 0, providerFactory: replyProvider(), ...options });
  t.after(() => service.close().catch(() => undefined));
  const client = await exchangeApi(service);
  const project = await client.api('POST', '/api/projects', { directory: projectDir, name: 'Workspace' });
  return { root, paths, projectDir, service, client, project: project.value.project };
}

async function exchangeApi(service) {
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
  return { base, headers, api };
}

function captureEvents(fx) {
  const events = [];
  const originalPublish = fx.service.eventBus.publish.bind(fx.service.eventBus);
  fx.service.eventBus.publish = (type, payload) => {
    events.push({ type, payload });
    return originalPublish(type, payload);
  };
  return events;
}

async function waitFor(predicate, timeoutMs = 6_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('timed out waiting for condition');
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function fakeProcess() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit('close', null, 'SIGTERM');
  };
  return child;
}

test('project action store and endpoints validate, persist, restart, and check trust', async (t) => {
  const fx = await startActionFixture(t);
  const events = captureEvents(fx);
  const projectId = fx.project.id;
  const basePath = `/api/projects/${projectId}/actions`;
  const unauthenticated = await fetch(`${fx.client.base}${basePath}`);
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await fx.client.api('PUT', basePath, {});
  assert.equal(wrongMethod.status, 405);
  for (const body of [{}, { name: 'Dev' }, { name: 'Dev', command: 'npm run dev', extra: true }]) {
    const response = await fx.client.api('POST', basePath, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_project_action_invalid');
  }
  const created = await fx.client.api('POST', basePath, { name: ' Dev server ', command: ' npm run dev ' });
  assert.equal(created.status, 201);
  const action = created.value.action;
  assert.equal(action.name, 'Dev server');
  assert.equal(action.command, 'npm run dev');
  assert.equal(created.value.actions[0].state.status, 'idle');
  const duplicate = await fx.client.api('POST', basePath, { name: 'dev server', command: 'other' });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.value.error.code, 'desktop_project_action_exists');
  const unknownProject = await fx.client.api('POST', '/api/projects/project_missing/actions', { name: 'X', command: 'echo x' });
  assert.equal(unknownProject.status, 404);
  const missing = await fx.client.api('PATCH', `${basePath}/action_missing`, { name: 'Renamed' });
  assert.equal(missing.status, 404);
  assert.equal(missing.value.error.code, 'desktop_project_action_missing');
  const updated = await fx.client.api('PATCH', `${basePath}/${action.id}`, { name: 'Dev', command: 'npm run dev -- --host' });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.action.name, 'Dev');
  const logs = await fx.client.api('GET', `${basePath}/${action.id}/logs`);
  assert.equal(logs.status, 200);
  assert.equal(logs.value.log.status, 'idle');
  assert.equal(logs.value.log.output, '');
  assert.ok(events.some((event) => event.type === 'project.actions.changed' && event.payload.projectId === projectId));

  fx.service.projects.projects = fx.service.projects.projects.map((project) => (
    project.id === projectId ? { ...project, trusted: false } : project
  ));
  const untrusted = await fx.client.api('POST', `${basePath}/${action.id}/run`, {});
  assert.equal(untrusted.status, 403);
  assert.equal(untrusted.value.error.code, 'desktop_workspace_untrusted');
  fx.service.projects.projects = fx.service.projects.projects.map((project) => (
    project.id === projectId ? { ...project, trusted: true } : project
  ));

  await fx.service.close();
  const replacement = await startDesktopService({ paths: fx.paths, port: 0, providerFactory: replyProvider() });
  t.after(() => replacement.close().catch(() => undefined));
  const client = await exchangeApi(replacement);
  const restored = await client.api('GET', basePath);
  assert.equal(restored.status, 200);
  assert.equal(restored.value.actions.length, 1);
  assert.equal(restored.value.actions[0].command, 'npm run dev -- --host');
  const removed = await client.api('DELETE', `${basePath}/${action.id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.value.actions.length, 0);
  const afterDelete = await client.api('GET', `${basePath}/${action.id}/logs`);
  assert.equal(afterDelete.status, 404);
});

test('project action store enforces per-project bounds and rejects corrupt stores', async (t) => {
  const root = await createScratch('nna-desktop-action-store-');
  t.after(() => disposeScratch(root));
  const actionPath = join(root, 'project-actions.json');
  const store = await new DesktopProjectActionStore({ path: actionPath }).initialize();
  assert.deepEqual(store.list('project_a'), []);
  for (let index = 0; index < 32; index += 1) {
    await store.create('project_a', { name: `Action ${index}`, command: `echo ${index}` });
  }
  await assert.rejects(
    store.create('project_a', { name: 'Overflow', command: 'echo over' }),
    { code: 'desktop_project_action_capacity' },
  );
  const other = await store.create('project_b', { name: 'Action 0', command: 'echo other' });
  assert.equal(other.projectId, 'project_b');
  await assert.rejects(
    store.update('project_a', other.id, { name: 'Renamed' }),
    { code: 'desktop_project_action_missing' },
  );
  assert.equal(await store.removeProject('project_b'), 1);
  await writeFile(actionPath, JSON.stringify({
    version: 1,
    actions: [
      { id: 'action_dup', projectId: 'project_a', name: 'Same', command: 'echo a', createdAt: 1, updatedAt: 1 },
      { id: 'action_dup2', projectId: 'project_a', name: 'same', command: 'echo b', createdAt: 1, updatedAt: 1 },
    ],
  }));
  await assert.rejects(
    new DesktopProjectActionStore({ path: actionPath }).initialize(),
    { code: 'desktop_project_actions_invalid' },
  );
  await writeFile(actionPath, '{not json');
  const badStore = new DesktopProjectActionStore({ path: actionPath });
  await assert.rejects(badStore.initialize(), { code: 'desktop_project_actions_invalid' });
});

test('project action runner streams bounded logs, exits, stops, and kills processes on shutdown', async (t) => {
  const fx = await startActionFixture(t);
  const events = captureEvents(fx);
  const projectId = fx.project.id;
  const basePath = `/api/projects/${projectId}/actions`;
  const quick = await fx.client.api('POST', basePath, {
    name: 'Quick', command: `node -e "console.log('alpha'); console.log('beta')"`,
  });
  const quickId = quick.value.action.id;
  const quickRun = await fx.client.api('POST', `${basePath}/${quickId}/run`, {});
  assert.equal(quickRun.status, 202);
  const quickLog = await waitFor(async () => {
    const response = await fx.client.api('GET', `${basePath}/${quickId}/logs`);
    return response.value.log.status === 'exited' ? response.value.log : null;
  });
  assert.equal(quickLog.exitCode, 0);
  assert.match(quickLog.output, /alpha/u);
  assert.match(quickLog.output, /beta/u);
  assert.ok(events.some((event) => event.type === 'project.action.output' && event.payload.actionId === quickId));
  assert.ok(events.some((event) => event.type === 'project.action.exit' && event.payload.actionId === quickId));

  const nonzero = await fx.client.api('POST', basePath, { name: 'Nonzero', command: 'node -e "process.exit(3)"' });
  const nonzeroId = nonzero.value.action.id;
  await fx.client.api('POST', `${basePath}/${nonzeroId}/run`, {});
  const failedLog = await waitFor(async () => {
    const response = await fx.client.api('GET', `${basePath}/${nonzeroId}/logs`);
    return response.value.log.status === 'exited' ? response.value.log : null;
  });
  assert.equal(failedLog.exitCode, 3);

  const longCommand = 'node -e "console.log(process.pid); setInterval(() => {}, 250)"';
  const long = await fx.client.api('POST', basePath, { name: 'Long', command: longCommand });
  const longId = long.value.action.id;
  const longRun = await fx.client.api('POST', `${basePath}/${longId}/run`, {});
  assert.equal(longRun.status, 202);
  const busy = await fx.client.api('POST', `${basePath}/${longId}/run`, {});
  assert.equal(busy.status, 409);
  assert.equal(busy.value.error.code, 'desktop_project_action_busy');
  const runningLog = await waitFor(async () => {
    const response = await fx.client.api('GET', `${basePath}/${longId}/logs`);
    return /^\d+/u.test(response.value.log.output.trim()) ? response.value.log : null;
  });
  const firstPid = Number.parseInt(runningLog.output.trim().split(/\r?\n/u)[0], 10);
  assert.ok(Number.isInteger(firstPid));
  const stopped = await fx.client.api('POST', `${basePath}/${longId}/stop`, {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.value.state.status, 'stopped');
  const stoppedAgain = await fx.client.api('POST', `${basePath}/${longId}/stop`, {});
  assert.equal(stoppedAgain.status, 409);
  assert.equal(stoppedAgain.value.error.code, 'desktop_project_action_not_running');
  await waitFor(() => !processAlive(firstPid));

  await fx.client.api('POST', `${basePath}/${longId}/run`, {});
  const secondRun = await waitFor(async () => {
    const response = await fx.client.api('GET', `${basePath}/${longId}/logs`);
    const text = response.value.log.output.trim();
    if (response.value.log.status !== 'running' || !/^\d+/u.test(text)) return null;
    const pid = Number.parseInt(text.split(/\r?\n/u)[0], 10);
    return pid !== firstPid ? pid : null;
  });
  assert.ok(processAlive(secondRun));
  await fx.service.close();
  await waitFor(() => !processAlive(secondRun));
});

test('project action runner bounds output and handles fake spawn failure paths', async () => {
  const events = [];
  const eventBus = { publish(type, payload) { events.push({ type, payload }); } };
  const children = [];
  const spawnProcess = () => {
    const child = fakeProcess();
    children.push(child);
    return child;
  };
  const runner = new DesktopActionRunner({
    eventBus, spawnProcess, platform: 'linux', terminate: (child) => child.kill(),
  });
  const project = { id: 'project_a', directory: '/tmp/project' };
  const action = { id: 'action_a', projectId: 'project_a', command: 'echo hi' };
  const started = runner.run(project, action);
  assert.equal(started.status, 'running');
  assert.equal(actionStatusLabel(started), 'Running · pid 4242');
  children[0].stdout.emit('data', Buffer.from('x'.repeat(70_000)));
  const clipped = runner.logs('project_a', 'action_a');
  assert.equal(clipped.output.length, 65_536);
  assert.equal(clipped.truncated, true);
  assert.equal(events.find((event) => event.type === 'project.action.output').payload.data.length, 16_384);
  children[0].emit('close', 0, null);
  assert.equal(runner.logs('project_a', 'action_a').status, 'exited');

  const errorChild = fakeProcess();
  errorChild.pid = 99;
  let errorSpawned = false;
  const errorRunner = new DesktopActionRunner({
    eventBus,
    platform: 'linux',
    terminate: (child) => child.kill(),
    spawnProcess: () => {
      if (errorSpawned) return errorChild;
      errorSpawned = true;
      const child = fakeProcess();
      child.pid = 100;
      process.nextTick(() => {
        const error = Object.assign(new Error('boom'), { code: 'ENOENT' });
        child.emit('error', error);
        child.emit('close', null, null);
      });
      return child;
    },
  });
  errorRunner.run(project, { id: 'action_b', projectId: 'project_a', command: 'bad' });
  await new Promise((resolve) => setImmediate(resolve));
  const failed = errorRunner.logs('project_a', 'action_b');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'ENOENT');
  assert.equal(failed.error.message, 'boom');
  const failedExits = events.filter((event) => event.type === 'project.action.exit' && event.payload.actionId === 'action_b');
  assert.equal(failedExits.length, 1);

  const throwingRunner = new DesktopActionRunner({
    eventBus, platform: 'linux', spawnProcess: () => { throw new Error('no shell'); },
  });
  const thrown = throwingRunner.run(project, { id: 'action_c', projectId: 'project_a', command: 'x' });
  assert.equal(thrown.status, 'failed');
  assert.equal(thrown.error.code, 'desktop_project_action_spawn_failed');
  await errorRunner.closeAll();
  assert.equal(errorChild.killed, false);
  await runner.closeAll();
  assert.equal(runner.logs('project_a', 'action_a').status, 'idle');
  await throwingRunner.closeAll();
});

test('dev server parsers, readiness probes, discovery, and endpoint handle success and failure', async (t) => {
  const netstat = [
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4321',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4322',
    '  TCP    192.168.1.9:4000       0.0.0.0:0              LISTENING       4323',
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       9999',
    '  TCP    127.0.0.1:9229         0.0.0.0:0              LISTENING       4324',
    '  UDP    0.0.0.0:5353           *:*                                    4325',
  ].join('\r\n');
  assert.deepEqual(parseNetstatListeners(netstat), [
    { port: 3000, pid: 4322, command: '' },
    { port: 5173, pid: 4321, command: '' },
    { port: 9229, pid: 4324, command: '' },
  ]);
  const lsof = ['p200', 'cnode', 'n*:5173', 'n127.0.0.1:3000', 'n192.168.1.9:4000', 'n127.0.0.1:5173', 'p201', 'cother', 'n[::1]:8080'].join('\n');
  assert.deepEqual(parseLsofListeners(lsof), [
    { port: 3000, pid: 200, command: 'node' },
    { port: 5173, pid: 200, command: 'node' },
    { port: 8080, pid: 201, command: 'other' },
  ]);
  assert.deepEqual(selectListeners(parseNetstatListeners(netstat), { ownPorts: [3000], ownPids: [4324] }), [
    { port: 5173, pid: 4321, command: '' },
  ]);

  const httpServer = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<html><head><title> Dev Fixture </title></head><body>ok</body></html>');
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => httpServer.close(resolve)));
  const openPort = httpServer.address().port;
  const readyProbe = await probeLoopbackPort(openPort, { timeoutMs: 2_000 });
  assert.deepEqual(readyProbe, { ready: true, statusCode: 200, title: 'Dev Fixture' });

  let spawnMode = 'ok';
  let scanOutput = '';
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (spawnMode === 'fail') {
        child.emit('error', new Error('missing netstat'));
        return;
      }
      if (scanOutput) child.stdout.emit('data', Buffer.from(scanOutput));
      child.emit('close', 0);
    });
    return child;
  };
  const discovery = new DesktopDevServerDiscovery({
    spawnProcess: fakeSpawn,
    platform: 'win32',
    timeoutMs: 2_000,
    probeTimeoutMs: 2_000,
    getOwnPorts: () => [3000],
    getOwnPids: () => [],
  });
  scanOutput = [
    `  TCP    127.0.0.1:${openPort}         0.0.0.0:0              LISTENING       5001`,
    '  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       5002',
    '  TCP    127.0.0.1:9229         0.0.0.0:0              LISTENING       5003',
  ].join('\n');
  const discovered = await discovery.list();
  assert.equal(discovered.ok, true);
  assert.equal(discovered.servers.length, 1);
  assert.equal(discovered.servers[0].port, openPort);
  assert.equal(discovered.servers[0].url, `http://localhost:${openPort}/`);
  assert.equal(discovered.servers[0].ready, true);
  assert.equal(discovered.servers[0].title, 'Dev Fixture');
  assert.equal(discovered.truncated, false);
  spawnMode = 'fail';
  const failedDiscovery = await discovery.list();
  assert.deepEqual(failedDiscovery, { ok: false, reason: 'netstat-unavailable' });

  spawnMode = 'ok';
  const fx = await startActionFixture(t, {
    platform: 'win32',
    devServerSpawnProcess: fakeSpawn,
    devServerTimeoutMs: 2_000,
    devServerProbeTimeoutMs: 2_000,
  });
  scanOutput = `  TCP    127.0.0.1:${openPort}         0.0.0.0:0              LISTENING       5001`;
  const unauthenticated = await fetch(`${fx.client.base}/api/dev-servers`);
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await fx.client.api('PUT', '/api/dev-servers', {});
  assert.equal(wrongMethod.status, 405);
  const listed = await fx.client.api('GET', '/api/dev-servers');
  assert.equal(listed.status, 200);
  assert.equal(listed.value.servers.length, 1);
  assert.equal(listed.value.servers[0].port, openPort);
  assert.equal(listed.value.servers[0].ready, true);
  assert.equal(listed.value.truncated, false);
  spawnMode = 'fail';
  const unavailable = await fx.client.api('GET', '/api/dev-servers');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.value.error.code, 'desktop_dev_servers_unavailable');
});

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

test('project action client actions, events, and panel render running state and dev servers', async () => {
  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, sessions: state.sessions,
    projects: state.projects, sessionData: state.sessionData, dialogs: state.dialogs,
    right: { ...state.right },
  };
  const dom = createFakeDom();
  try {
    state.selectedId = 'ses_p1';
    state.newSession = null;
    state.sessions = [{
      id: 'ses_p1', title: 'Project chat', destination: { kind: 'project', projectId: 'p1' },
      workState: 'open', lastActivityAt: 10, archivedAt: null,
    }];
    state.projects = [{ id: 'p1', name: 'Project', directory: '/repo' }];
    state.sessionData = new Map();
    assert.equal(selectedActionProjectId(state), 'p1');
    state.sessions = [{ ...state.sessions[0], destination: { kind: 'chats' } }];
    assert.equal(selectedActionProjectId(state), null);
    state.sessions = [{ ...state.sessions[0], destination: { kind: 'project', projectId: 'p1' } }];
    Object.assign(state.right, {
      tab: 'actions', projectActions: null, projectActionForm: null, projectActionLogs: null,
      projectActionError: null, devServers: null,
    });
    const calls = [];
    const responses = new Map();
    const toasts = [];
    let renderCount = 0;
    const app = {
      state,
      api: {
        get(path) {
          calls.push({ method: 'GET', path });
          return settleResponse(responses.get(`GET ${path}`));
        },
        post(path, body) {
          calls.push({ method: 'POST', path, body });
          return settleResponse(responses.get(`POST ${path}`));
        },
        patch(path, body) {
          calls.push({ method: 'PATCH', path, body });
          return settleResponse(responses.get(`PATCH ${path}`));
        },
        delete(path, body) {
          calls.push({ method: 'DELETE', path, body });
          return settleResponse(responses.get(`DELETE ${path}`));
        },
      },
      renderRightPanel() { renderCount += 1; },
    };
    const actions = { toast(message, tone) { toasts.push({ message, tone }); } };
    installProjectActionActions(app, actions);
    const action = {
      id: 'action_1', projectId: 'p1', name: 'Dev', command: 'npm run dev',
      state: { actionId: 'action_1', status: 'idle' },
    };
    responses.set('GET /api/projects/p1/actions', { actions: [action] });
    responses.set('GET /api/dev-servers', {
      servers: [{ port: 5173, pid: 10, command: '', url: 'http://localhost:5173/', ready: true, statusCode: 200, title: 'Fixture' }],
      truncated: false,
    });
    await actions.refreshProjectActions();
    assert.equal(state.right.projectActions.projectId, 'p1');
    assert.equal(state.right.projectActions.actions.length, 1);
    assert.equal(state.right.devServers.servers[0].ready, true);
    assert.ok(renderCount > 0);

    actions.beginCreateProjectAction();
    assert.equal(state.right.projectActionForm.mode, 'create');
    actions.setProjectActionFormField('name', 'Build');
    actions.setProjectActionFormField('command', 'npm run build');
    responses.set('POST /api/projects/p1/actions', {
      action: { ...action, id: 'action_2', name: 'Build', command: 'npm run build' },
      actions: [action],
    });
    const saved = await actions.saveProjectActionForm();
    assert.equal(saved.name, 'Build');
    assert.deepEqual(calls.find((call) => call.method === 'POST' && call.path === '/api/projects/p1/actions').body, {
      name: 'Build', command: 'npm run build',
    });
    assert.equal(state.right.projectActionForm, null);
    assert.equal(toasts.at(-1).message, 'Action saved.');

    actions.beginEditProjectAction('action_1');
    responses.set('PATCH /api/projects/p1/actions/action_1', { action, actions: [action] });
    await actions.saveProjectActionForm();
    assert.deepEqual(calls.find((call) => call.method === 'PATCH').body, {
      name: 'Dev', command: 'npm run dev',
    });

    const running = { actionId: 'action_1', projectId: 'p1', runId: 'run_1', status: 'running', pid: 321, exitCode: null, truncated: false, error: null };
    responses.set('POST /api/projects/p1/actions/action_1/run', {
      action, state: running, actions: [{ ...action, state: running }],
    });
    responses.set('GET /api/projects/p1/actions/action_1/logs', {
      log: { ...running, output: 'boot\n' }, action,
    });
    await actions.runProjectAction('action_1');
    assert.equal(state.right.projectActions.actions[0].state.status, 'running');
    assert.equal(state.right.projectActionLogs.actionId, 'action_1');
    assert.equal(state.right.projectActionLogs.log.output, 'boot\n');

    actions.appendProjectActionOutput({ projectId: 'p1', actionId: 'action_1', data: 'next\n' });
    assert.equal(state.right.projectActionLogs.log.output, 'boot\nnext\n');
    actions.appendProjectActionOutput({ projectId: 'other', actionId: 'action_1', data: 'ignored\n' });
    assert.equal(state.right.projectActionLogs.log.output, 'boot\nnext\n');

    const panelApp = { state, actions };
    const panel = renderActions(panelApp);
    const panelText = textOf(panel);
    assert.match(panelText, /Dev/u);
    assert.match(panelText, /Running · pid 321/u);
    assert.match(panelText, /boot\s+next/u);
    assert.match(panelText, /Fixture/u);
    assert.match(panelText, /ready/u);
    const stopButton = findAll(panel, (node) => node.attributes['aria-label'] === 'Stop Dev')[0];
    assert.ok(stopButton);
    responses.set('POST /api/projects/p1/actions/action_1/stop', {
      action, state: { ...running, status: 'stopped' }, actions: [{ ...action, state: { ...running, status: 'stopped' } }],
    });
    stopButton.listeners.get('click')();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.right.projectActions.actions[0].state.status, 'stopped');
    assert.equal(state.right.projectActionLogs.log.status, 'stopped');

    responses.set('GET /api/projects/p1/actions/action_1/logs', {
      log: { ...running, status: 'exited', exitCode: 0, output: 'final\n' }, action,
    });
    actions.applyProjectActionExit({
      projectId: 'p1', actionId: 'action_1',
      state: { ...running, status: 'exited', exitCode: 0 },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(state.right.projectActions.actions[0].state.status, 'exited');
    assert.match(state.right.projectActionLogs.log.output, /final/u);

    actions.applyProjectActionsChanged({
      projectId: 'p1',
      actions: [{ ...action, state: { actionId: 'action_1', status: 'idle' } }],
    });
    assert.equal(state.right.projectActions.actions[0].state.status, 'idle');

    actions.beginCreateProjectAction();
    actions.setProjectActionFormField('name', '');
    assert.equal(await actions.saveProjectActionForm(), null);
    assert.equal(state.right.projectActionError, 'Enter an action name and command.');
    actions.cancelProjectActionForm();

    responses.set('DELETE /api/projects/p1/actions/action_1', { removed: action, actions: [] });
    assert.equal(await actions.deleteProjectAction('action_1'), true);
    assert.equal(state.right.projectActions.actions.length, 0);
    assert.equal(toasts.at(-1).message, 'Action deleted.');
    assert.equal(actionStatusLabel({ status: 'failed', error: { message: 'x' } }), 'Failed');

    const routeApp = { state, actions: {
      appendProjectActionOutput(event) { actions.appendProjectActionOutput(event); },
      applyProjectActionExit(event) { actions.applyProjectActionExit(event); },
      applyProjectActionsChanged(event) { actions.applyProjectActionsChanged(event); },
      appendTerminalOutput() {},
    } };
    routeEvent(routeApp, 'project.actions.changed', { projectId: 'p1', actions: [action] });
    assert.equal(state.right.projectActions.actions.length, 1);
  } finally {
    dom.restore();
    Object.assign(state, {
      selectedId: prior.selectedId, newSession: prior.newSession, sessions: prior.sessions,
      projects: prior.projects, sessionData: prior.sessionData, dialogs: prior.dialogs,
    });
    Object.assign(state.right, prior.right);
  }
});

function settleResponse(value) {
  if (value instanceof Error) return Promise.reject(value);
  return Promise.resolve(value);
}
