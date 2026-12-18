// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import {
  boundedDiagnosticText, buildDesktopDiagnostics, DIAGNOSTICS_LIMITS,
} from '../src/desktop/service/diagnostics.js';
import {
  diagnosticMcpStateLabel, diagnosticMcpStateTone, diagnosticProviderLabel, diagnosticStatusLabel,
  diagnosticStatusTone, diagnosticsExportTarget, formatDiagnosticBytes, renderDiagnosticsDialog,
} from '../src/desktop/client/js/diagnostics.js';
import {
  diagnosticsTargetSessionId, downloadUrlFile, installDiagnosticsActions,
} from '../src/desktop/client/js/actions-diagnostics.js';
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

async function createPaths(t, manifestExtras = {}) {
  const root = await createScratch('nna-desktop-diagnostics-');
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
    ...manifestExtras,
  }));
  return { root, paths, projectDir };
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
    return { status: response.status, value, headers: response.headers };
  };
  return { service, base, headers, api };
}

function createFakeDom() {
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
    }
  }
  const clickedDownloads = [];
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
      this.style = { setProperty() {} };
      this.disabled = false;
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

    remove() {
      this.removed = true;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    click() {
      if (this.tagName === 'a') clickedDownloads.push({ href: this.href, download: this.download });
      const handler = this.listeners.get('click');
      if (handler) handler({ target: this, currentTarget: this });
    }
  }
  const body = new FakeElement('body');
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    body,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    body,
    clickedDownloads,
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
  if (node.children?.length) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function findButton(root, text) {
  return findAll(root, (node) => node.tagName === 'button' && textOf(node).includes(text))[0] ?? null;
}

test('diagnostics health summary reports bounded, redacted service, provider, MCP, and issue facts', async (t) => {
  const { root } = await createPaths(t);
  const warnings = Array.from({ length: 10 }, (_, index) => `token=warnsecret${index} warning ${index}`);
  const mcpServers = Array.from({ length: 15 }, (_, index) => ({
    id: `server_${index}`, transport: index % 2 === 0 ? 'stdio' : 'streamable_http',
    enabled: index !== 1, trusted: index === 0,
  }));
  const context = {
    paths: { root, support: join(root, 'support') },
    info: () => ({ name: 'NNA Desktop', version: 'test-version', instanceId: 'desktop_test', startedAt: Date.now() - 1000 }),
    host: {
      list: () => [
        { id: 's1', status: 'running', waiting: [] },
        { id: 's2', status: 'waiting', waiting: [{ kind: 'question' }], unread: true },
        { id: 's3', status: 'idle', draft: true, archivedAt: 5, attention: { kind: 'error' } },
      ],
    },
    providers: {
      async list() {
        throw Object.assign(new Error('api_key=providersecret endpoint failed'), { code: 'provider_configuration_invalid' });
      },
      async settings() {
        return { mcpServers, warnings };
      },
    },
    scheduledTasks: {
      tickError: 'tick password=ticksecret failed',
      list: () => [
        { enabled: true, lastStatus: 'error' },
        { enabled: false, lastStatus: 'never' },
      ],
    },
  };
  const diagnostics = await buildDesktopDiagnostics(context);
  assert.equal(diagnostics.status, 'degraded');
  assert.equal(diagnostics.product.name, 'NNA Desktop');
  assert.equal(diagnostics.runtime.node, process.version);
  assert.equal(diagnostics.service.instanceId, 'desktop_test');
  assert.equal(diagnostics.sessions.total, 3);
  assert.equal(diagnostics.sessions.running, 1);
  assert.equal(diagnostics.sessions.waiting, 1);
  assert.equal(diagnostics.sessions.waitingOnOperator, 1);
  assert.equal(diagnostics.sessions.unread, 1);
  assert.equal(diagnostics.sessions.attentionError, 1);
  assert.equal(diagnostics.sessions.drafts, 1);
  assert.equal(diagnostics.sessions.archived, 1);
  assert.equal(diagnostics.providers.available, false);
  assert.equal(diagnostics.providers.status, 'unavailable');
  assert.equal(diagnostics.mcp.total, 15);
  assert.equal(diagnostics.mcp.servers.length, DIAGNOSTICS_LIMITS.maxMcpServers);
  assert.equal(diagnostics.mcp.truncated, true);
  assert.equal(diagnostics.mcp.servers[0].state, 'configured');
  assert.equal(diagnostics.mcp.servers[1].state, 'disabled');
  assert.equal(diagnostics.scheduled.total, 2);
  assert.equal(diagnostics.scheduled.errors, 1);
  const providerIssue = diagnostics.issues.find((item) => item.code === 'provider_configuration_invalid');
  assert.equal(providerIssue.severity, 'error');
  assert.equal(providerIssue.scope, 'provider');
  assert.equal(providerIssue.message.includes('providersecret'), false);
  assert.match(providerIssue.message, /api_key=\[redacted\]/u);
  assert.equal(diagnostics.issues.filter((item) => item.code === 'provider_configuration_warning').length, 8);
  const tickIssue = diagnostics.issues.find((item) => item.code === 'scheduled_tick_failed');
  assert.match(tickIssue.message, /password=\[redacted\]/u);
  assert.equal(diagnostics.issues.some((item) => item.code === 'scheduled_tasks_failed'), true);
  assert.equal(JSON.stringify(diagnostics).includes('warnsecret'), false);
  assert.equal(JSON.stringify(diagnostics).includes('ticksecret'), false);
  assert.equal(diagnostics.checks.find((item) => item.id === 'providers').status, 'unavailable');
  assert.equal(diagnostics.checks.find((item) => item.id === 'scheduled_tasks').status, 'warning');
  assert.equal(boundedDiagnosticText('a'.repeat(400), 20).length <= 21, true);
  assert.equal(boundedDiagnosticText('secret=value', 240), 'secret=[redacted]');
});

test('diagnostics endpoints require auth, bound inputs, create redacted bundles, and serve downloads', async (t) => {
  const { paths } = await createPaths(t, {
    mcp_servers: [
      { id: 'docs', transport: 'stdio', command: 'mcp-server --token=commandsecret', enabled: true, trusted: true },
      { id: 'off', transport: 'streamable_http', endpoint: 'http://127.0.0.1:9/mcp', enabled: false },
    ],
  });
  const fx = await connect(t, paths);
  const unauthenticated = await fetch(`${fx.base}/api/diagnostics`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await fx.api('POST', '/api/diagnostics', {})).status, 405);

  const empty = await fx.api('GET', '/api/diagnostics');
  assert.equal(empty.status, 200);
  assert.equal(empty.value.status, 'ready');
  assert.equal(empty.value.sessions.total, 0);
  assert.equal(empty.value.providers.status, 'ready');
  assert.equal(empty.value.providers.primary.providerId, 'fixture');
  assert.equal(empty.value.mcp.total, 2);
  assert.equal(empty.value.mcp.enabled, 1);
  assert.equal(empty.value.mcp.trusted, 1);
  assert.equal(empty.value.mcp.servers[0].state, 'configured');
  assert.equal(empty.value.mcp.servers[1].state, 'disabled');
  assert.equal(JSON.stringify(empty.value).includes('commandsecret'), false);
  assert.equal(JSON.stringify(empty.value).includes('/mcp'), false);
  assert.equal(Array.isArray(empty.value.checks), true);
  assert.equal(Array.isArray(empty.value.issues), true);

  const requestInvalid = await fx.api('POST', '/api/diagnostics/bundle', { sessionId: 'x', extra: true });
  assert.equal(requestInvalid.status, 400);
  assert.equal(requestInvalid.value.error.code, 'desktop_bundle_request_invalid');
  const noSession = await fx.api('POST', '/api/diagnostics/bundle', {});
  assert.equal(noSession.status, 400);
  assert.equal(noSession.value.error.code, 'desktop_bundle_session_required');

  const created = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Diagnostics session' });
  const sessionId = created.value.session.id;
  const missingSession = await fx.api('POST', '/api/diagnostics/bundle', { sessionId: 'ses_missing' });
  assert.equal(missingSession.status, 404);
  assert.equal(missingSession.value.error.code, 'desktop_session_missing');
  const invalidSession = await fx.api('POST', '/api/diagnostics/bundle', { sessionId: 7 });
  assert.equal(invalidSession.status, 400);
  assert.equal(invalidSession.value.error.code, 'desktop_bundle_request_invalid');

  const bundleResponse = await fx.api('POST', '/api/diagnostics/bundle', { sessionId });
  assert.equal(bundleResponse.status, 201);
  const bundle = bundleResponse.value.bundle;
  assert.match(bundle.filename, /^NotNativeAgent-support-[A-Za-z0-9._-]+\.zip$/u);
  assert.ok(bundle.bytes > 0);
  assert.equal(bundle.session.id, sessionId);
  assert.equal(bundle.session.title, 'Diagnostics session');
  assert.equal(bundle.downloadUrl, `/api/diagnostics/bundle?name=${encodeURIComponent(bundle.filename)}`);
  assert.equal(Array.isArray(bundle.manifest.categories), true);
  assert.equal(bundle.manifest.categories.includes('health'), true);
  const local = await readFile(bundle.savedPath);
  assert.equal(local.length, bundle.bytes);

  const noAuthDownload = await fetch(`${fx.base}${bundle.downloadUrl}`);
  assert.equal(noAuthDownload.status, 401);
  const download = await fetch(`${fx.base}${bundle.downloadUrl}`, { headers: fx.headers });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/zip');
  assert.match(download.headers.get('content-disposition'), /attachment; filename="NotNativeAgent-support-/u);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(bytes.length, bundle.bytes);
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  assert.equal(bytes.includes(Buffer.from('manifest.json')), true);

  const invalidName = await fx.api('GET', '/api/diagnostics/bundle?name=../secret.zip');
  assert.equal(invalidName.status, 400);
  assert.equal(invalidName.value.error.code, 'desktop_bundle_name_invalid');
  const missingBundle = await fx.api('GET', '/api/diagnostics/bundle?name=NotNativeAgent-support-missing.zip');
  assert.equal(missingBundle.status, 404);
  assert.equal(missingBundle.value.error.code, 'desktop_bundle_missing');
  const wrongMethod = await fx.api('DELETE', '/api/diagnostics/bundle');
  assert.equal(wrongMethod.status, 405);

  const fallback = await fx.api('POST', '/api/diagnostics/bundle', {});
  assert.equal(fallback.status, 201);
  assert.equal(fallback.value.bundle.session.id, sessionId);
});

test('diagnostics dialog renders loading, error, health, provider, MCP, and bundle states', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const previous = state.selectedId;
  t.after(() => {
    state.selectedId = previous;
    state.diagnostics = { data: null, loaded: false, loading: false, error: null, sequence: 0, exporting: false, exportResult: null, exportError: null };
  });
  state.selectedId = 'ses_diag';
  assert.equal(diagnosticStatusTone('ready'), 'success');
  assert.equal(diagnosticStatusTone('degraded'), 'error');
  assert.equal(diagnosticStatusLabel('warning'), 'Review');
  assert.equal(diagnosticProviderLabel('needs_setup'), 'Needs setup');
  assert.equal(diagnosticMcpStateLabel('configured'), 'Configured');
  assert.equal(diagnosticMcpStateTone('failed'), 'error');
  assert.equal(formatDiagnosticBytes(512), '512 B');
  assert.equal(formatDiagnosticBytes(2048), '2.0 KB');
  assert.equal(formatDiagnosticBytes(3 * 1024 * 1024), '3.0 MB');
  assert.deepEqual(diagnosticsExportTarget({ selectedId: null, sessions: [] }), { sessionId: null, label: 'Most recent session', selected: false });

  state.sessions = [];
  state.diagnostics = { data: null, loaded: false, loading: true, error: null, sequence: 0, exporting: false, exportResult: null, exportError: null };
  let app = { state, actions: { closeDialog() {}, loadDiagnostics() {}, exportDiagnosticBundle() {}, downloadDiagnosticBundle() {} } };
  assert.match(textOf(renderDiagnosticsDialog(app)), /Collecting diagnostics…/u);

  state.diagnostics = { data: null, loaded: false, loading: false, error: 'health offline', sequence: 0, exporting: false, exportResult: null, exportError: null };
  const errorView = renderDiagnosticsDialog(app);
  assert.match(textOf(errorView), /health offline/u);
  assert.ok(findButton(errorView, 'Retry'));

  state.sessions = [{ id: 'ses_diag', title: 'Diagnostic chat' }];
  state.diagnostics = {
    data: {
      generatedAt: Date.now(), status: 'warning',
      product: { name: 'NNA Desktop', version: '1.0' },
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      service: {
        name: 'NNA Desktop', instanceId: 'desktop_1', startedAt: Date.now() - 5000,
        dataRoot: '/tmp/.nna', dataPermissions: { status: 'unknown', warning: 'checks ACL' },
      },
      sessions: { total: 1, running: 0, waiting: 0, drafts: 0, archived: 0, unread: 0, attentionError: 0 },
      providers: {
        available: true, status: 'needs_setup', providerless: true, primary: null,
        profileCount: 0, profiles: [], profilesTruncated: false, error: null,
      },
      mcp: {
        total: 1, enabled: 1, trusted: 1, truncated: false,
        servers: [{ id: 'docs', transport: 'stdio', enabled: true, trusted: true, state: 'configured' }],
      },
      scheduled: { total: 0, enabled: 0, paused: 0, errors: 0, tickError: null },
      checks: [{ id: 'providers', label: 'Provider configuration', status: 'warning', detail: 'Choose a primary provider and model in Settings.' }],
      issues: [{ severity: 'warning', scope: 'provider', code: 'provider_setup_required', message: 'No primary provider and model are configured.' }],
      bounds: { issuesTruncated: false },
    },
    loaded: true, loading: false, error: null, sequence: 1,
    exporting: false,
    exportResult: {
      filename: 'NotNativeAgent-support-1.zip', bytes: 2048, savedPath: '/tmp/.nna/support/NotNativeAgent-support-1.zip',
      downloadUrl: '/api/diagnostics/bundle?name=NotNativeAgent-support-1.zip', session: { id: 'ses_diag', title: 'Diagnostic chat' },
    },
    exportError: null,
  };
  const view = renderDiagnosticsDialog(app);
  assert.equal(view.attributes.tabindex, '-1');
  const rendered = textOf(view);
  assert.match(rendered, /Health summary/u);
  assert.match(rendered, /No primary provider and model are configured\./u);
  assert.match(rendered, /Provider configuration/u);
  assert.match(rendered, /MCP servers/u);
  assert.match(rendered, /docs/u);
  assert.match(rendered, /Configured/u);
  assert.match(rendered, /Diagnostic chat/u);
  assert.match(rendered, /NotNativeAgent-support-1\.zip/u);
  assert.match(rendered, /2\.0 KB/u);
  assert.ok(findButton(view, 'Download again'));
  assert.equal(findButton(view, 'Export support bundle').disabled, false);

  state.diagnostics.data.sessions.total = 0;
  const noSessionView = renderDiagnosticsDialog(app);
  assert.match(textOf(noSessionView), /No session available/u);
  assert.equal(findButton(noSessionView, 'Export support bundle').disabled, true);
});

test('diagnostics actions load health, export the selected session bundle, and download again', async (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const previous = { ...state };
  const previousSessions = state.sessions;
  const previousDiagnostics = state.diagnostics;
  t.after(() => {
    Object.assign(state, previous);
    state.sessions = previousSessions;
    state.diagnostics = previousDiagnostics;
  });
  state.sessions = [{ id: 'ses_diag', title: 'Diagnostic chat' }];
  state.selectedId = 'ses_diag';
  state.dialogs = null;
  state.diagnostics = { data: null, loaded: false, loading: false, error: null, sequence: 0, exporting: false, exportResult: null, exportError: null };
  const calls = [];
  let renderCount = 0;
  const app = {
    state,
    api: {
      async get(path) {
        calls.push(['GET', path]);
        return { status: 'ready', issues: [], checks: [] };
      },
      async post(path, body) {
        calls.push(['POST', path, body]);
        return {
          bundle: {
            filename: 'NotNativeAgent-support-20261217-1.zip', bytes: 1234, savedPath: '/tmp/.nna/support/NotNativeAgent-support-20261217-1.zip',
            downloadUrl: '/api/diagnostics/bundle?name=NotNativeAgent-support-20261217-1.zip',
            session: { id: body.sessionId, title: 'Diagnostic chat' },
          },
        };
      },
    },
    renderDialogs() {
      renderCount += 1;
    },
  };
  const actions = { toast(message, tone) { actions.toasts.push({ message, tone }); }, toasts: [] };
  installDiagnosticsActions(app, actions);
  assert.equal(diagnosticsTargetSessionId(state), 'ses_diag');
  assert.equal(downloadUrlFile('/x', 'a.zip', { document: null }), false);
  assert.equal(await actions.openDiagnostics(), undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state.dialogs.type, 'diagnostics');
  assert.equal(state.diagnostics.loaded, true);
  assert.deepEqual(calls[0], ['GET', '/api/diagnostics']);
  assert.equal(await actions.exportDiagnosticBundle(), true);
  assert.deepEqual(calls[1], ['POST', '/api/diagnostics/bundle', { sessionId: 'ses_diag' }]);
  assert.equal(state.diagnostics.exportResult.filename, 'NotNativeAgent-support-20261217-1.zip');
  assert.deepEqual(dom.clickedDownloads[0], {
    href: '/api/diagnostics/bundle?name=NotNativeAgent-support-20261217-1.zip',
    download: 'NotNativeAgent-support-20261217-1.zip',
  });
  assert.equal(actions.toasts.at(-1).tone, 'success');
  assert.equal(actions.downloadDiagnosticBundle(), true);
  assert.equal(dom.clickedDownloads.length, 2);
  assert.equal(state.diagnostics.exporting, false);
  assert.ok(renderCount > 0);

  app.api.get = async () => { throw Object.assign(new Error('diagnostics offline'), { code: 'desktop_offline' }); };
  await actions.loadDiagnostics(true);
  assert.equal(state.diagnostics.error, 'diagnostics offline');
  assert.equal(state.diagnostics.loading, false);

  app.api.post = async () => { throw Object.assign(new Error('bundle failed'), { code: 'bundle_redaction_failed' }); };
  assert.equal(await actions.exportDiagnosticBundle(), false);
  assert.equal(state.diagnostics.exportError, 'bundle failed');
  assert.equal(actions.toasts.at(-1).tone, 'error');
  state.selectedId = null;
  state.diagnostics.exportResult = null;
  assert.equal(actions.downloadDiagnosticBundle(), false);
});
