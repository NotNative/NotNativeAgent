// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { buildContextSources, desktopContextSources } from '../src/desktop/service/context-sources.js';
import {
  contextSourcesSummaryText, mcpStateLabel, mcpStateTone, outcomeTokenBreakdown,
  tokenBreakdown, tokenSummaryText, turnSourceSummaryText, workspaceLabel,
} from '../src/desktop/client/js/context-details.js';
import { renderContext, renderContextPopover } from '../src/desktop/client/js/views.js';
import { installViewActions } from '../src/desktop/client/js/actions-session.js';
import { newSessionData, state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function toolProvider() {
  return () => ({
    async *stream(request) {
      const lastUserIndex = request.messages.findLastIndex((message) => message.role === 'user');
      const hasTool = request.messages.slice(lastUserIndex + 1).some((message) => message.role === 'tool');
      if (!hasTool) {
        yield {
          type: 'tool_fragment',
          fragments: [{
            index: 0, id: 'call_read',
            function: { name: 'fs_read', arguments: JSON.stringify({ path: 'notes.txt' }) },
          }],
        };
        yield { type: 'terminal', finishReason: 'tool_calls' };
        return;
      }
      yield { type: 'text', text: 'Read notes.' };
      yield {
        type: 'usage',
        usage: {
          prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cache_read_tokens: 40,
        },
      };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t, manifestExtras = {}) {
  const root = await createScratch('nna-desktop-context-sources-');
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
  return { root, projectDir, paths };
}

async function connect(t, paths, providerFactory = toolProvider()) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory, engineClass: TypedSessionEngine,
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

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met before timeout');
}

async function sendAndWait(api, sessionId, content, expected = 'Read notes.') {
  const prompt = await api('POST', `/api/sessions/${sessionId}/prompt`, { content });
  assert.equal(prompt.status, 202);
  return waitFor(async () => {
    const messages = await api('GET', `/api/sessions/${sessionId}/messages`);
    const last = messages.value.turns.at(-1);
    if (messages.value.session.status === 'idle' && last?.finalAnswer?.content === expected) return messages.value;
    return null;
  });
}

function toolExchange(turnId, requestId, name, args, result = {}) {
  const status = result.status ?? 'succeeded';
  return [
    { type: 'tool_request', turnId, requestId, toolName: name, args },
    {
      type: 'tool_result', turnId, requestId, toolName: name, toolLifecycleStatus: status,
      content: result.content ?? '', metadata: result.metadata ?? null,
    },
  ];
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
      this.innerHTML = '';
      this.value = '';
      this.style = { setProperty() {} };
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

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    click() {
      const handler = this.listeners.get('click');
      if (handler) handler({ target: this, currentTarget: this });
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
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

test('context source projection extracts per-turn sources, redacts secrets, and bounds lists', () => {
  const transcript = [
    { type: 'message', role: 'user', turnId: 'turn_1', content: 'Read the config', attachmentDisplay: [{ filename: 'token=abc123.txt', mime: 'text/plain' }] },
    ...toolExchange('turn_1', 'read_1', 'fs_read', { path: 'src/notes.txt' }, { metadata: { path: 'src/notes.txt' } }),
    ...toolExchange('turn_1', 'read_2', 'fs_read', { path: 'src/notes.txt' }, { metadata: { path: 'src/notes.txt' } }),
    ...toolExchange('turn_1', 'read_3', 'fs_read', { path: 'token=pathsecret' }),
    ...toolExchange('turn_1', 'read_fail', 'fs_read', { path: 'missing.txt' }, { status: 'failed' }),
    ...toolExchange('turn_1', 'skill_ok', 'skill_load', { id: 'review' }, { metadata: { id: 'review', version: '1.2.3', source: 'bundled://token=skillsecret' } }),
    ...toolExchange('turn_1', 'skill_fail', 'skill_load', { id: 'broken' }, { status: 'failed' }),
    ...toolExchange('turn_1', 'agent_1', 'agent_run', { type: 'explore', task: 'Inspect auth password=hunter2secret' }, {
      metadata: {
        agent_id: 'ses_child', type: 'explore', outcome: 'completed',
        token_accounting: { accounted_total_tokens: 321, accounted_input_tokens: 200, accounted_output_tokens: 121, measured_total_tokens: 321 },
      },
    }),
    ...toolExchange('turn_1', 'lead_1', 'lead_delegate', { action: 'create', title: 'Child title token=leadsecret', prompt: 'do it' }, {
      content: JSON.stringify({ session_id: 'ses_lead_child', title: 'Child' }), metadata: { action: 'create' },
    }),
    ...toolExchange('turn_1', 'mcp_1', 'mcp_docs_search', { query: 'context' }),
    {
      type: 'turn_outcome', turn_id: 'turn_1', outcome: 'completed',
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 25 } },
      context_usage: { total_tokens: 80 },
    },
    { type: 'message', role: 'user', turnId: 'turn_2', content: 'Follow up' },
    { type: 'attachment_fact', id: 'att_old', sourceName: 'old.txt', mimeType: 'text/plain', state: 'admitted', size: 4 },
    { type: 'attachment_fact', id: 'att_old', sourceName: 'token=attsecret.txt', mimeType: 'text/plain', state: 'admitted', size: 9 },
    { type: 'attachment_fact', id: 'att_bad', sourceName: 'bad.txt', mimeType: 'text/plain', state: 'rejected', size: 1 },
  ];
  const turns = [];
  let current = null;
  for (const item of transcript) {
    if (item.type === 'message' && item.role === 'user') {
      current = { id: item.turnId, index: turns.length, prompt: { content: item.content, attachments: item.attachmentDisplay ?? [] }, calls: [] };
      turns.push(current);
    } else if (item.type === 'turn_outcome' && current) {
      current.latestOutcome = item;
    } else if (item.type === 'tool_request' && current) {
      current.calls.push({ id: item.requestId, tool: item.toolName, args: item.args, status: 'requested', result: null });
    } else if (item.type === 'tool_result' && current) {
      const call = current.calls.find((entry) => entry.id === item.requestId);
      call.status = item.toolLifecycleStatus;
      call.result = { content: item.content, metadata: item.metadata };
    }
  }
  const sources = buildContextSources({
    session: {
      id: 'ses_ctx', directory: 'D:/work/project',
      worktree: { branch: 'nna/ctx' },
    },
    transcript,
    turns,
    skills: [
      { id: 'review', version: '1.2.3', invocation: 'agent', source: 'bundled' },
      { id: 'troubleshoot', version: '1.0.0', invocation: 'user', source: 'bundled://token=catalogsecret' },
    ],
    activeSkills: [{ id: 'review', version: '1.2.3', source: 'bundled://token=catalogsecret' }],
    mcpConfigs: [
      {
        id: 'docs', transport: 'http', endpoint: 'https://user:verysecretpass@example/mcp', enabled: true,
        trusted: true, credential: { source: 'secret', secretId: 'sec_1' },
      },
      { id: 'local', transport: 'stdio', command: 'run --token=commandsecret', enabled: false, trusted: false },
      { id: 'broken', transport: 'http', enabled: true },
    ],
    mcpStatuses: [
      { id: 'docs', state: 'ready', capabilities: { tools: true, prompts: true }, endpoint: 'https://secret.internal', lastError: null },
      { id: 'broken', state: 'failed', lastError: 'token=lastsecret' },
    ],
    toolSourceFor: (name) => (name === 'mcp_docs_search' ? 'mcp:docs' : null),
    pinnedCount: 2,
    generatedAt: 1_000,
  });
  assert.equal(sources.sessionId, 'ses_ctx');
  assert.equal(sources.generatedAt, 1_000);
  assert.deepEqual(sources.workspace, { directory: 'D:/work/project', worktreeBranch: 'nna/ctx' });
  assert.equal(sources.pins.count, 2);
  assert.equal(sources.summary.turnsTotal, 2);
  assert.equal(sources.summary.turnsLoaded, 2);
  assert.equal(sources.summary.filesRead, 2);
  assert.equal(sources.summary.skillsLoaded, 1);
  assert.equal(sources.summary.subagents, 2);
  assert.equal(sources.summary.mcpTotal, 3);
  assert.equal(sources.summary.mcpReady, 1);
  assert.equal(sources.turns.length, 2);
  assert.equal(sources.turns[0].id, 'turn_2');
  const first = sources.turns[1];
  assert.equal(first.id, 'turn_1');
  assert.equal(first.promptPreview, 'Read the config');
  assert.deepEqual(first.attachments, [{ name: 'token=[redacted]', mime: 'text/plain' }]);
  assert.equal(first.counts.filesRead, 2);
  assert.equal(first.filesRead.find((file) => file.path === 'src/notes.txt').reads, 2);
  assert.match(first.filesRead.map((file) => file.path).join('|'), /token=\[redacted\]/u);
  assert.equal(first.filesRead.some((file) => file.path === 'missing.txt'), false);
  const tools = new Map(first.tools.map((tool) => [tool.name, tool]));
  assert.equal(tools.get('fs_read').calls, 4);
  assert.equal(tools.get('fs_read').failed, 1);
  assert.equal(tools.get('skill_load').failed, 1);
  assert.equal(tools.get('mcp_docs_search').mcpServerId, 'docs');
  assert.equal(first.skills.length, 1);
  assert.equal(first.skills[0].source, 'bundled://token=[redacted]');
  assert.equal(first.subagents.length, 2);
  assert.equal(first.subagents[0].kind, 'subagent');
  assert.equal(first.subagents[0].id, 'ses_child');
  assert.equal(first.subagents[0].outcome, 'completed');
  assert.equal(first.subagents[0].tokens.total, 321);
  assert.match(first.subagents[0].task, /password=\[redacted\]/u);
  assert.equal(first.subagents[1].kind, 'child');
  assert.equal(first.subagents[1].id, 'ses_lead_child');
  assert.equal(first.subagents[1].outcome, 'created');
  assert.equal(first.outcome.outcome, 'completed');
  assert.equal(first.outcome.tokens.total, 120);
  assert.equal(first.outcome.tokens.cacheRead, 25);
  assert.equal(first.outcome.tokens.cacheHitPercent, 20);
  assert.equal(first.outcome.contextTokens.total, 80);
  assert.equal(sources.skills.catalogTotal, 2);
  assert.equal(sources.skills.loadedTotal, 1);
  assert.equal(sources.mcp.servers[0].state, 'ready');
  assert.equal(sources.mcp.servers[0].capabilities.tools, true);
  assert.equal(sources.mcp.servers[0].capabilities.resources, false);
  assert.equal(sources.mcp.servers[1].state, 'disabled');
  assert.equal(sources.mcp.servers[2].state, 'failed');
  assert.deepEqual(Object.keys(sources.mcp.servers[0]).sort(), ['capabilities', 'enabled', 'id', 'state', 'transport', 'trusted']);
  assert.equal(sources.attachments.total, 2);
  const oldAttachment = sources.attachments.items.find((item) => item.id === 'att_old');
  assert.equal(oldAttachment.name, 'token=[redacted]');
  assert.equal(oldAttachment.size, 9);
  const serialized = JSON.stringify(sources);
  for (const secret of [
    'abc123', 'pathsecret', 'skillsecret', 'hunter2secret', 'leadsecret',
    'verysecretpass', 'commandsecret', 'lastsecret', 'catalogsecret', 'secret.internal',
  ]) {
    assert.equal(serialized.includes(secret), false, `secret leaked: ${secret}`);
  }
});

test('context source projection bounds turns, items, catalog, and loaded skills', () => {
  const transcript = [];
  for (let turnIndex = 0; turnIndex < 70; turnIndex += 1) {
    transcript.push({ type: 'message', role: 'user', turnId: `t_${turnIndex}`, content: `Prompt ${turnIndex}` });
    const fileCount = turnIndex === 69 ? 10 : 1;
    for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
      const requestId = `read_${turnIndex}_${fileIndex}`;
      const path = `file_${turnIndex}_${fileIndex}.txt`;
      transcript.push(...toolExchange(`t_${turnIndex}`, requestId, 'fs_read', { path }));
    }
    if (turnIndex >= 52) {
      transcript.push(...toolExchange(
        `t_${turnIndex}`, `skill_${turnIndex}`, 'skill_load', { id: `skill_${turnIndex}` },
        { metadata: { id: `skill_${turnIndex}`, version: '1.0.0', source: 'bundled' } },
      ));
    }
  }
  const turns = [];
  let current = null;
  for (const item of transcript) {
    if (item.type === 'message' && item.role === 'user') {
      current = { id: item.turnId, index: turns.length, prompt: { content: item.content, attachments: [] }, calls: [] };
      turns.push(current);
    } else if (item.type === 'tool_request' && current) {
      current.calls.push({ id: item.requestId, tool: item.toolName, args: item.args, status: 'requested', result: null });
    } else if (item.type === 'tool_result' && current) {
      const call = current.calls.find((entry) => entry.id === item.requestId);
      call.status = item.toolLifecycleStatus;
      call.result = { content: item.content, metadata: item.metadata };
    }
  }
  const catalog = Array.from({ length: 13 }, (_, index) => ({
    id: `catalog_${index}`, version: '1.0.0', invocation: 'agent', source: 'bundled',
  }));
  const sources = buildContextSources({ transcript, turns, skills: catalog, mcpConfigs: [], mcpStatuses: [] });
  assert.equal(sources.turns.length, 16);
  assert.equal(sources.bounds.turnsTruncated, true);
  assert.equal(sources.bounds.maxTurns, 16);
  assert.equal(sources.bounds.maxItems, 8);
  assert.equal(sources.summary.turnsTotal, 70);
  assert.equal(sources.summary.turnsScanned, 64);
  assert.equal(sources.summary.summaryTruncated, true);
  assert.equal(sources.turns[0].id, 't_69');
  assert.equal(sources.turns[0].filesRead.length, 8);
  assert.equal(sources.turns[0].counts.filesRead, 10);
  assert.equal(sources.turns[0].truncated.filesRead, true);
  assert.equal(sources.skills.catalog.length, 12);
  assert.equal(sources.skills.catalogTotal, 13);
  assert.equal(sources.skills.catalogTruncated, true);
  assert.equal(sources.skills.loadedTotal, 18);
  assert.equal(sources.skills.loaded.length, 16);
  assert.equal(sources.skills.loadedTruncated, true);
  assert.equal(sources.mcp.total, 0);
  assert.equal(sources.mcp.servers.length, 0);
});

test('context sources endpoint requires auth, stays GET-only, and returns bounded redacted evidence', async (t) => {
  const { paths } = await createPaths(t, {
    mcp_servers: [{
      id: 'docs', transport: 'stdio', command: 'mcp-server --token=commandsecret', enabled: false,
    }],
  });
  const first = await connect(t, paths);
  const created = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Context sources' });
  const sessionId = created.value.session.id;
  const unauthenticated = await fetch(`${first.base}/api/sessions/${sessionId}/context-sources`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await first.api('POST', `/api/sessions/${sessionId}/context-sources`, {})).status, 405);
  const missing = await first.api('GET', '/api/sessions/ses_missing/context-sources');
  assert.equal(missing.status, 404);
  assert.equal(missing.value.error.code, 'desktop_session_missing');
  const empty = await first.api('GET', `/api/sessions/${sessionId}/context-sources`);
  assert.equal(empty.status, 200);
  assert.equal(empty.value.summary.turnsTotal, 0);
  assert.deepEqual(empty.value.turns, []);
  assert.equal(empty.value.summary.mcpTotal, 1);
  assert.equal(empty.value.summary.mcpReady, 0);
  assert.equal(empty.value.mcp.servers[0].id, 'docs');
  assert.equal(empty.value.mcp.servers[0].state, 'disabled');
  assert.equal(JSON.stringify(empty.value).includes('commandsecret'), false);
  await mkdir(created.value.session.directory, { recursive: true });
  await writeFile(join(created.value.session.directory, 'notes.txt'), 'alpha\nbeta\n');
  await sendAndWait(first.api, sessionId, 'Read notes.txt');
  const populated = await first.api('GET', `/api/sessions/${sessionId}/context-sources`);
  assert.equal(populated.status, 200);
  assert.equal(populated.value.summary.turnsTotal, 1);
  assert.equal(populated.value.summary.turnsLoaded, 1);
  assert.equal(populated.value.summary.filesRead, 1);
  assert.equal(populated.value.turns[0].filesRead[0].path, 'notes.txt');
  assert.equal(populated.value.turns[0].tools.some((tool) => tool.name === 'fs_read'), true);
  assert.equal(populated.value.turns[0].outcome.outcome, 'completed');
  assert.equal(populated.value.turns[0].outcome.tokens.total, 150);
  assert.equal(populated.value.turns[0].outcome.tokens.input, 120);
  assert.equal(populated.value.turns[0].outcome.tokens.output, 30);
  assert.equal(populated.value.turns[0].outcome.tokens.cacheRead, 40);
  assert.equal(populated.value.skills.catalogTotal >= 0, true);
  assert.equal(Array.isArray(populated.value.skills.catalog), true);
  assert.equal(JSON.stringify(populated.value).includes('fixture-model'), false);
  const direct = await desktopContextSources(first.service.host, sessionId);
  assert.equal(direct.summary.turnsLoaded, 1);
});

test('context details and popover render loading, error, empty, populated states and load lazily', async (t) => {
  const tokens = tokenBreakdown({
    prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    completion_tokens_details: { reasoning_tokens: 5 }, prompt_tokens_details: { cached_tokens: 25 },
  });
  assert.equal(tokens.reasoning, 5);
  assert.equal(tokens.cacheRead, 25);
  assert.equal(tokens.cacheHitPercent, 20);
  assert.equal(tokenBreakdown(null), null);
  assert.equal(tokenSummaryText(tokens), '100 in · 20 out · 5 reasoning · cache 25 read / 0 write · 20.0% hit');
  assert.equal(tokenSummaryText(outcomeTokenBreakdown({ usage: { total_tokens: 9 } })), '0 in · 0 out');
  assert.equal(mcpStateLabel('restart_required'), 'Restart required');
  assert.equal(mcpStateTone('ready'), 'success');
  assert.equal(mcpStateTone('failed'), 'error');
  assert.equal(workspaceLabel({ worktree: { branch: 'nna/x' } }), 'Worktree · nna/x');
  assert.equal(turnSourceSummaryText({ counts: { toolCalls: 2, filesRead: 1, subagents: 1 } }), '1 file · 2 tools · 1 subagent');
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const session = {
    id: 'ses_ctx', title: 'Context session', destination: { kind: 'chats' },
    directory: 'D:/work/ctx', model: null, reviewPosture: 'auto-review',
    lastActivityAt: 1_000, updatedAt: 1_000,
  };
  const context = {
    pins: [], warnings: [], work: { tasks: [] }, measurement: { tokens: 500, windowTokens: 2_000 },
    session, model: null, route: null, transcriptItems: 4,
  };
  const data = {
    session, status: 'idle', contextLoaded: true, context,
    sources: null, sourcesLoaded: false, sourcesLoading: true, sourcesError: null,
  };
  const previous = {
    selectedId: state.selectedId, view: state.view, sessionData: state.sessionData,
    sessions: state.sessions, contextPopoverOpen: state.contextPopoverOpen, newSession: state.newSession,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.view = previous.view;
    state.sessionData = previous.sessionData;
    state.sessions = previous.sessions;
    state.contextPopoverOpen = previous.contextPopoverOpen;
    state.newSession = previous.newSession;
  });
  state.selectedId = session.id;
  state.view = 'context';
  state.sessions = [session];
  state.sessionData = new Map([[session.id, data]]);
  state.contextPopoverOpen = false;
  state.newSession = null;
  let retried = 0;
  const app = {
    state, actions: { loadContext() {}, loadContextSources() { retried += 1; } },
  };
  let container = document.createElement('div');
  renderContext(container, app);
  assert.match(textOf(container), /Loading context sources…/u);
  data.sourcesLoading = false;
  data.sourcesError = 'sources unavailable';
  container = document.createElement('div');
  renderContext(container, app);
  assert.match(textOf(container), /sources unavailable/u);
  const retry = findButton(container, 'Retry sources');
  assert.ok(retry);
  retry.click();
  assert.equal(retried, 1);
  data.sourcesError = null;
  data.sources = {
    sessionId: session.id, workspace: { directory: 'D:/work/ctx', worktreeBranch: null }, pins: { count: 1 },
    summary: { turnsTotal: 1, turnsLoaded: 1, turnsScanned: 1, turnsTruncated: false, summaryTruncated: false, toolCalls: 1, filesRead: 1, attachments: 0, skillsLoaded: 1, subagents: 1, mcpReady: 1, mcpTotal: 2, skillsCatalog: 1 },
    skills: { catalogTotal: 1, catalogTruncated: false, catalog: [], loadedTotal: 1, loadedTruncated: false, loaded: [{ id: 'review', version: '1.0.0', source: 'bundled' }] },
    mcp: { total: 2, ready: 1, truncated: false, servers: [
      { id: 'docs', transport: 'http', enabled: true, trusted: true, state: 'ready', capabilities: { tools: true, resources: false, prompts: false } },
      { id: 'broken', transport: 'stdio', enabled: true, trusted: false, state: 'failed', capabilities: { tools: false, resources: false, prompts: false } },
    ] },
    attachments: { total: 1, truncated: false, items: [{ id: 'att_1', name: 'shot.png', mime: 'image/png', state: 'admitted', size: 12 }] },
    turns: [{
      id: 'turn_1', index: 0, promptPreview: 'Read notes.txt',
      outcome: { outcome: 'completed', tokens, contextTokens: null },
      attachments: [], filesRead: [{ path: 'notes.txt', reads: 1 }],
      tools: [{ name: 'fs_read', calls: 1, failed: 0, mcpServerId: null }],
      skills: [{ id: 'review', version: '1.0.0', source: 'bundled' }],
      subagents: [{ kind: 'subagent', id: 'ses_child', type: 'explore', task: 'Inspect auth', status: 'succeeded', outcome: 'completed', tokens: { total: 50 } }],
      counts: { toolCalls: 1, filesRead: 1, attachments: 0, skills: 1, subagents: 1 },
      truncated: { calls: false, filesRead: false, tools: false, attachments: false, skills: false, subagents: false },
    }],
    bounds: { maxTurns: 16, maxItems: 8, turnsTruncated: false, summaryTruncated: false },
  };
  data.sourcesLoaded = true;
  container = document.createElement('div');
  renderContext(container, app);
  const rendered = textOf(container);
  assert.match(rendered, /Latest turn token breakdown/u);
  assert.match(rendered, /100 in · 20 out/u);
  assert.match(rendered, /Per-turn context/u);
  assert.match(rendered, /Turn 1 · Read notes\.txt/u);
  assert.match(rendered, /notes\.txt/u);
  assert.match(rendered, /fs_read/u);
  assert.match(rendered, /Subagent · explore/u);
  assert.match(rendered, /MCP servers/u);
  assert.match(rendered, /Ready/u);
  assert.match(rendered, /shot\.png/u);
  const popover = document.createElement('div');
  renderContextPopover(popover, app);
  const popoverText = textOf(popover);
  assert.match(popoverText, /Workspace/u);
  assert.match(popoverText, /D:\/work\/ctx/u);
  assert.match(popoverText, /Latest tokens/u);
  assert.match(popoverText, /Context sources/u);
  assert.match(popoverText, /1 turn · 1 tool call · 1 file read · 1 skill load · 1 subagent · MCP 1\/2/u);
  assert.match(popoverText, /25% used/u);
  data.sources = null;
  data.sourcesLoaded = false;
  data.sourcesLoading = true;
  const loadingPopover = document.createElement('div');
  renderContextPopover(loadingPopover, app);
  assert.match(textOf(loadingPopover), /Loading context sources…/u);
  data.sources = {
    sessionId: session.id, workspace: { directory: 'D:/work/ctx', worktreeBranch: null }, pins: { count: 0 },
    summary: { turnsTotal: 0, turnsLoaded: 0, turnsScanned: 0, turnsTruncated: false, summaryTruncated: false, toolCalls: 0, filesRead: 0, attachments: 0, skillsLoaded: 0, subagents: 0, mcpReady: 0, mcpTotal: 0, skillsCatalog: 0 },
    skills: { catalogTotal: 0, catalogTruncated: false, catalog: [], loadedTotal: 0, loadedTruncated: false, loaded: [] },
    mcp: { total: 0, ready: 0, truncated: false, servers: [] },
    attachments: { total: 0, truncated: false, items: [] },
    turns: [], bounds: { maxTurns: 16, maxItems: 8, turnsTruncated: false, summaryTruncated: false },
  };
  data.sourcesLoading = false;
  container = document.createElement('div');
  renderContext(container, app);
  const emptyText = textOf(container);
  assert.match(emptyText, /No MCP servers configured\./u);
  assert.match(emptyText, /No attachment records in this session\./u);
  assert.match(emptyText, /No turns yet\./u);
  const calls = [];
  let fail = false;
  let renders = 0;
  const toasts = [];
  const fresh = newSessionData(session);
  fresh.contextLoaded = true;
  fresh.context = context;
  state.sessionData = new Map([[session.id, fresh]]);
  state.selectedId = session.id;
  state.view = 'chat';
  const actions = { toast(message) { toasts.push(message); } };
  installViewActions({
    state,
    api: {
      async get(path) {
        calls.push(path);
        if (fail) throw new Error('sources failed');
        return data.sources;
      },
    },
    renderCenterView() { renders += 1; },
    renderTopbar() {},
    renderWorkPanel() {},
    renderPopover() { renders += 1; },
  }, actions);
  actions.setView('context');
  await waitFor(() => fresh.sourcesLoaded === true);
  assert.deepEqual(calls, [`/api/sessions/${session.id}/context-sources`]);
  assert.equal(fresh.sources, data.sources);
  assert.equal(fresh.sourcesLoading, false);
  assert.equal(renders > 0, true);
  await actions.loadContextSources();
  assert.equal(calls.length, 1);
  await actions.loadContextSources(true);
  assert.equal(calls.length, 2);
  fail = true;
  await actions.loadContextSources(true);
  assert.equal(fresh.sourcesError, 'sources failed');
  assert.equal(fresh.sources, data.sources);
  assert.equal(toasts.at(-1), 'sources failed');
  const toastCount = toasts.length;
  await actions.loadContextSources(true, true);
  assert.equal(toasts.length, toastCount);
});
