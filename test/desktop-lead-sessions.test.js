// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { applySessionRolePolicy, leadGuidance, normalizeSessionRole } from '../src/session-roles.js';
import { LEAD_DELEGATE_TOOL_NAME, leadDelegateDefinition } from '../src/lead-session-tool.js';
import { ToolRegistry } from '../src/tool-registry.js';
import { classify } from '../src/reviewer-classification.js';
import {
  MAX_LEAD_CHILDREN, archiveLeadChild, createLeadChild, listLeadChildren, setSessionRole,
} from '../src/desktop/service/lead-delegation.js';
import {
  isLeadSession, sessionRoleLabel, sessionRoleToggleLabel,
} from '../src/desktop/client/js/sidebar-model.js';
import { renderSidebar } from '../src/desktop/client/js/sidebar.js';
import { renderNewSession } from '../src/desktop/client/js/new-session.js';
import { installSessionRoleActions } from '../src/desktop/client/js/actions-session.js';
import { installNewSessionActions } from '../src/desktop/client/js/actions-core.js';
import { state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine, isOperatorUserMessage } from './typed-provider-fixture.js';

function leadProvider(capture) {
  return () => ({
    async *stream(request) {
      const messages = request.messages ?? [];
      const tools = (request.tools ?? []).map((item) => item.function?.name);
      const lastUserIndex = messages.findLastIndex(isOperatorUserMessage);
      const lastUser = String(messages[lastUserIndex]?.content ?? '');
      const hasTool = messages.slice(lastUserIndex + 1).some((message) => message.role === 'tool');
      const isLead = tools.includes(LEAD_DELEGATE_TOOL_NAME);
      capture.requests.push({
        tools, lastUser, hasTool,
        system: messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n'),
        messages: structuredClone(messages),
      });
      if (isLead && lastUser.includes('DELEGATE') && !hasTool) {
        yield toolCall('call_lead_create', {
          action: 'create', title: 'Child work', prompt: 'COBALT investigate',
        });
        yield { type: 'terminal', finishReason: 'tool_calls' };
        return;
      }
      if (isLead && lastUser.includes('DELEGATE') && hasTool) {
        yield { type: 'text', text: 'Delegated to child.' };
        yield { type: 'terminal' };
        return;
      }
      if (isLead && lastUser.includes('LIST') && !hasTool) {
        yield toolCall('call_lead_list', { action: 'list' });
        yield { type: 'terminal', finishReason: 'tool_calls' };
        return;
      }
      if (isLead && lastUser.includes('LIST') && hasTool) {
        yield { type: 'text', text: 'Listed children.' };
        yield { type: 'terminal' };
        return;
      }
      if (isLead && lastUser.includes('ARCHIVE') && !hasTool) {
        yield toolCall('call_lead_archive', { action: 'archive', session_id: capture.childId });
        yield { type: 'terminal', finishReason: 'tool_calls' };
        return;
      }
      if (isLead && lastUser.includes('ARCHIVE') && hasTool) {
        yield { type: 'text', text: 'Archived child.' };
        yield { type: 'terminal' };
        return;
      }
      if (!isLead && lastUser.includes('COBALT')) {
        yield { type: 'text', text: 'Child finished cobalt.' };
        yield { type: 'terminal' };
        return;
      }
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

function toolCall(id, args) {
  return {
    type: 'tool_fragment',
    fragments: [{ index: 0, id, function: { name: LEAD_DELEGATE_TOOL_NAME, arguments: JSON.stringify(args) } }],
  };
}

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t, prefix = 'nna-desktop-lead-') {
  const root = await createScratch(prefix);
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

async function connect(t, paths, providerFactory = replyProvider()) {
  const semanticReviewer = {
    async review() {
      return { outcome: 'approve', confidence: 1, reason_code: 'intent_match', authority_anchors: [1] };
    },
  };
  const service = await startDesktopService({
    paths, port: 0, providerFactory, engineClass: TypedSessionEngine, semanticReviewer,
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

async function waitFor(check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was not met before timeout');
}

function findToolResult(request, callId) {
  const message = request.messages.find((item) => item.role === 'tool' && item.tool_call_id === callId);
  assert.ok(message, `tool result ${callId} was not present`);
  const envelope = JSON.parse(message.content);
  return JSON.parse(envelope.content);
}

test('session role guidance, lead tool schema, registry visibility, and review classification', async () => {
  assert.equal(normalizeSessionRole(undefined), 'session');
  assert.equal(normalizeSessionRole('lead'), 'lead');
  assert.throws(() => normalizeSessionRole('chair'), { code: 'desktop_session_invalid' });
  assert.match(leadGuidance(), /Session role: Lead/u);
  assert.match(leadGuidance(), /lead_delegate/u);
  const base = Object.freeze({ applicationPolicy: 'Base policy.' });
  const plain = applySessionRolePolicy(base, 'session');
  assert.equal(plain, base);
  const lead = applySessionRolePolicy(base, 'lead');
  assert.match(lead.applicationPolicy, /Base policy\./u);
  assert.match(lead.applicationPolicy, /Session role: Lead/u);
  assert.equal(base.applicationPolicy, 'Base policy.');

  const calls = [];
  const control = {
    async create(args) { calls.push(['create', args]); return { session_id: 'ses_child', prompt_accepted: true }; },
    async list() { calls.push(['list']); return { children: [], total: 0, truncated: false }; },
    async archive(sessionId) { calls.push(['archive', sessionId]); return { session_id: sessionId, archived: true }; },
  };
  const definition = leadDelegateDefinition(control);
  assert.deepEqual((await definition.validate({ action: 'create', prompt: '  Do work  ', title: ' Child ' })).args, {
    action: 'create', prompt: 'Do work', title: 'Child',
  });
  assert.deepEqual((await definition.validate({ action: 'list' })).args, { action: 'list' });
  assert.deepEqual((await definition.validate({ action: 'archive', session_id: 'ses_child' })).args, {
    action: 'archive', session_id: 'ses_child',
  });
  const invalidArgs = [
    null, { action: 'bad' }, { action: 'create' }, { action: 'create', prompt: '   ' },
    { action: 'create', prompt: 'x'.repeat(16_001) }, { action: 'create', prompt: 'x', title: 'bad\u0001' },
    { action: 'create', prompt: 'x', session_id: 'ses_child' }, { action: 'list', prompt: 'x' },
    { action: 'archive' }, { action: 'archive', session_id: 'bad id' }, { action: 'archive', session_id: 'ses_child', title: 'x' },
  ];
  for (const args of invalidArgs) {
    await assert.rejects(definition.validate(args), { code: 'tool_schema_invalid' });
  }
  const created = await definition.executor({ args: { action: 'create', prompt: 'Do work' } }, new AbortController().signal);
  assert.deepEqual(JSON.parse(created.content), { session_id: 'ses_child', prompt_accepted: true });
  assert.deepEqual(created.metadata, { action: 'create' });
  await definition.executor({ args: { action: 'list' } }, new AbortController().signal);
  await definition.executor({ args: { action: 'archive', session_id: 'ses_child' } }, new AbortController().signal);
  assert.deepEqual(calls.map((item) => item[0]), ['create', 'list', 'archive']);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(definition.executor({ args: { action: 'list' } }, aborted.signal), { code: 'tool_cancelled' });
  assert.deepEqual(classify({ toolName: LEAD_DELEGATE_TOOL_NAME, args: {} }, definition), {
    risk: 'review_required', reason: 'session_delegation', effect: 'reversible',
    scope: 'session_delegation', complexity: 'simple',
  });

  const plainRegistry = new ToolRegistry(process.cwd());
  const leadRegistry = new ToolRegistry(process.cwd(), { leadControl: control });
  await plainRegistry.initialize();
  await leadRegistry.initialize();
  try {
    assert.equal(plainRegistry.snapshot().some((tool) => tool.name === LEAD_DELEGATE_TOOL_NAME), false);
    assert.equal(plainRegistry.providerDefinitions().some((tool) => tool.function.name === LEAD_DELEGATE_TOOL_NAME), false);
    assert.equal(leadRegistry.snapshot().some((tool) => tool.name === LEAD_DELEGATE_TOOL_NAME), true);
    assert.equal(leadRegistry.providerDefinitions().some((tool) => tool.function.name === LEAD_DELEGATE_TOOL_NAME), true);
  } finally {
    await plainRegistry.close();
    await leadRegistry.close();
  }
});

function fakeLeadHost(sessions, overrides = {}) {
  const host = {
    sessions: {
      list: () => sessions.map((item) => ({ ...item })),
      get: (id) => {
        const found = sessions.find((item) => item.id === id);
        if (!found) throw Object.assign(new Error('missing'), { code: 'desktop_session_missing' });
        return { ...found };
      },
    },
    describe: (session) => ({ ...session, status: 'idle', waiting: [] }),
    sessionCreator: null,
    submitPrompt: async () => ({ accepted: true }),
    deleteSession: async () => undefined,
    archive: async (id) => {
      const target = sessions.find((item) => item.id === id);
      target.archivedAt = 123;
      return { ...target, archivedAt: 123 };
    },
    evictIdleContext: async () => undefined,
    patchSessionMetadata: async (id, changes) => {
      const target = sessions.find((item) => item.id === id);
      Object.assign(target, changes);
      return { ...target };
    },
    ...overrides,
  };
  return { host, sessions };
}

test('lead delegation bounds child capacity, cleans up failed dispatch, and archives only direct children', async () => {
  const children = Array.from({ length: MAX_LEAD_CHILDREN + 9 }, (_, index) => ({
    id: `ses_child_${index}`, title: `Child ${index}`, role: 'session', parentSessionId: 'ses_lead',
    archivedAt: null, lastActivityAt: index, workState: 'open', createdAt: index,
  }));
  const full = fakeLeadHost([
    { id: 'ses_lead', title: 'Lead', role: 'lead', destination: { kind: 'chats' }, model: null, reviewPosture: 'auto-review' },
    ...children,
  ]);
  await assert.rejects(createLeadChild(full.host, 'ses_lead', { prompt: 'Next task' }), {
    code: 'desktop_lead_capacity',
  });
  const fullList = listLeadChildren(full.host, 'ses_lead');
  assert.equal(fullList.total, MAX_LEAD_CHILDREN + 9);
  assert.equal(fullList.children.length, 32);
  assert.equal(fullList.truncated, true);
  await assert.rejects(archiveLeadChild(full.host, 'ses_lead', 'ses_other'), {
    code: 'desktop_lead_child_missing',
  });

  const sessions = [
    { id: 'ses_lead', title: 'Lead', role: 'lead', destination: { kind: 'chats' }, model: null, reviewPosture: 'auto-review' },
  ];
  const deleted = [];
  const createdBodies = [];
  const submissions = [];
  const host = fakeLeadHost(sessions, {
    sessionCreator: async (body) => {
      createdBodies.push(body);
      const child = {
        id: 'ses_child', title: body.title, role: 'session', parentSessionId: body.parentSessionId,
        archivedAt: null, lastActivityAt: 10, workState: 'open', createdAt: 10,
      };
      sessions.push(child);
      return { ...child, status: 'idle', waiting: [] };
    },
    submitPrompt: async (sessionId, input) => {
      submissions.push([sessionId, input]);
      return { accepted: true };
    },
    deleteSession: async (sessionId) => { deleted.push(sessionId); },
  });
  const created = await createLeadChild(host.host, 'ses_lead', { prompt: 'Do the work', title: 'Child task' });
  assert.deepEqual(created, {
    session_id: 'ses_child', title: 'Child task', parent_session_id: 'ses_lead', prompt_accepted: true,
  });
  assert.equal(createdBodies[0].parentSessionId, 'ses_lead');
  assert.equal(createdBodies[0].role, 'session');
  assert.deepEqual(submissions, [['ses_child', { content: 'Do the work' }]]);
  const listed = listLeadChildren(host.host, 'ses_lead');
  assert.equal(listed.total, 1);
  assert.equal(listed.children[0].session_id, 'ses_child');
  const archived = await archiveLeadChild(host.host, 'ses_lead', 'ses_child');
  assert.equal(archived.archived, true);
  assert.equal(archived.archived_at, 123);

  sessions.splice(1, 1);
  let createCount = 0;
  host.host.sessionCreator = async () => {
    createCount += 1;
    const child = {
      id: 'ses_failed', title: 'Failed child', role: 'session', parentSessionId: 'ses_lead',
      archivedAt: null, workState: 'open', createdAt: 20, lastActivityAt: 20,
    };
    sessions.push(child);
    return { ...child, status: 'idle', waiting: [] };
  };
  host.host.submitPrompt = async () => { throw new Error('dispatch unavailable'); };
  await assert.rejects(createLeadChild(host.host, 'ses_lead', { prompt: 'Fail dispatch' }), /dispatch unavailable/u);
  assert.equal(createCount, 1);
  assert.deepEqual(deleted, ['ses_failed']);
  await assert.rejects(createLeadChild(host.host, 'ses_missing', { prompt: 'x' }), {
    code: 'desktop_session_missing',
  });
  assert.equal(createdBodies[0].reviewPosture, 'auto-review');
  assert.equal(createdBodies[0].destination.kind, 'chats');
});

test('lead sessions get guidance and delegate child sessions through reviewed ingress with journals', async (t) => {
  const { paths } = await createPaths(t);
  const capture = { requests: [], childId: null };
  const first = await connect(t, paths, leadProvider(capture));
  const createdLead = await first.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, title: 'Lead session', role: 'lead',
  });
  assert.equal(createdLead.status, 201);
  const lead = createdLead.value.session;
  assert.equal(lead.role, 'lead');
  const createdPlain = await first.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, title: 'Plain session',
  });
  const plain = createdPlain.value.session;
  assert.equal(plain.role, 'session');
  const invalidRole = await first.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, role: 'chair',
  });
  assert.equal(invalidRole.status, 400);
  assert.equal(invalidRole.value.error.code, 'desktop_session_invalid');
  const unauthenticated = await fetch(`${first.base}/api/sessions/${lead.id}/role`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  assert.equal((await first.api('GET', `/api/sessions/${lead.id}/role`)).status, 405);
  assert.equal((await first.api('POST', '/api/sessions/ses_missing/role', { role: 'lead' })).value.error.code,
    'desktop_session_missing');
  assert.equal((await first.api('POST', `/api/sessions/${lead.id}/role`, { role: 'chair' })).value.error.code,
    'desktop_session_invalid');

  await first.api('PUT', `/api/sessions/${lead.id}/posture`, { posture: 'prompt' });
  await first.api('POST', `/api/sessions/${lead.id}/prompt`, { content: 'DELEGATE the task' });
  const waiting = await waitFor(async () => {
    const response = await first.api('GET', `/api/sessions/${lead.id}/waiting`);
    return response.value.waiting[0]?.kind === 'permission' ? response.value.waiting : null;
  });
  assert.equal(waiting[0].tool, LEAD_DELEGATE_TOOL_NAME);
  assert.equal(waiting[0].reasonCode, 'prompt_posture_operator_decision');
  const decision = await first.api('POST', `/api/sessions/${lead.id}/waiting/${waiting[0].id}/decision`, {
    choice: 'allow_once', tool_request_id: waiting[0].toolRequestId,
  });
  assert.equal(decision.status, 200);
  const leadFinished = await waitFor(async () => {
    const messages = await first.api('GET', `/api/sessions/${lead.id}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns.at(-1)?.finalAnswer?.content === 'Delegated to child.'
      ? messages.value : null;
  });
  assert.equal(leadFinished.turns.at(-1).calls[0].tool, LEAD_DELEGATE_TOOL_NAME);
  const sessions = await first.api('GET', '/api/sessions');
  const children = sessions.value.sessions.filter((item) => item.parentSessionId === lead.id);
  assert.equal(children.length, 1);
  const child = children[0];
  capture.childId = child.id;
  assert.equal(child.role, 'session');
  assert.equal(child.title, 'Child work');
  assert.equal(child.destination.kind, 'chats');
  const childMessages = await waitFor(async () => {
    const response = await first.api('GET', `/api/sessions/${child.id}/messages`);
    return response.value.session.status === 'idle' && response.value.turns.at(-1)?.finalAnswer?.content === 'Child finished cobalt.'
      ? response.value : null;
  });
  assert.equal(childMessages.turns[0].prompt.content, 'COBALT investigate');
  const childJournal = await readFile(join(paths.sessions, `${child.id}.journal.ndjson`), 'utf8');
  assert.match(childJournal, /turn_accepted/u);
  const leadReviewer = await readFile(join(paths.reviewerLedger, `${lead.id}.review.journal.ndjson`), 'utf8');
  assert.match(leadReviewer, /lead_delegate/u);

  const leadRequest = capture.requests.find((request) => request.lastUser === 'DELEGATE the task');
  assert.equal(leadRequest.tools.includes(LEAD_DELEGATE_TOOL_NAME), true);
  assert.match(leadRequest.system, /Session role: Lead/u);
  await first.api('POST', `/api/sessions/${plain.id}/prompt`, { content: 'Plain question' });
  await waitFor(async () => {
    const response = await first.api('GET', `/api/sessions/${plain.id}/messages`);
    return response.value.session.status === 'idle' && response.value.turns.at(-1)?.finalAnswer?.content === 'Fixture reply.'
      ? response.value : null;
  });
  const plainRequest = capture.requests.find((request) => request.lastUser === 'Plain question');
  assert.equal(plainRequest.tools.includes(LEAD_DELEGATE_TOOL_NAME), false);
  assert.doesNotMatch(plainRequest.system, /Session role: Lead/u);

  await first.api('PUT', `/api/sessions/${lead.id}/posture`, { posture: 'auto-review' });
  await first.api('POST', `/api/sessions/${lead.id}/prompt`, { content: 'LIST children' });
  await waitFor(async () => {
    const response = await first.api('GET', `/api/sessions/${lead.id}/messages`);
    return response.value.session.status === 'idle' && response.value.turns.at(-1)?.finalAnswer?.content === 'Listed children.'
      ? response.value : null;
  });
  const listRequest = capture.requests.findLast((request) => request.lastUser === 'LIST children' && request.hasTool);
  const listed = findToolResult(listRequest, 'call_lead_list');
  assert.equal(listed.total, 1);
  assert.equal(listed.children[0].session_id, child.id);
  assert.equal(listed.children[0].status, 'idle');

  await first.api('POST', `/api/sessions/${lead.id}/prompt`, { content: 'ARCHIVE the child' });
  await waitFor(async () => {
    const response = await first.api('GET', `/api/sessions/${lead.id}/messages`);
    return response.value.session.status === 'idle' && response.value.turns.at(-1)?.finalAnswer?.content === 'Archived child.'
      ? response.value : null;
  });
  const archivedChild = await first.api('GET', `/api/sessions/${child.id}`);
  assert.ok(archivedChild.value.session.archivedAt > 0);

  const toggled = await first.api('POST', `/api/sessions/${plain.id}/role`, { role: 'lead' });
  assert.equal(toggled.status, 200);
  assert.equal(toggled.value.session.role, 'lead');
  assert.equal(first.service.eventBus.events.some((event) => (
    event.type === 'session.updated' && event.sessionId === plain.id && event.session?.role === 'lead'
  )), true);
  const busyHost = fakeLeadHost([
    { id: 'ses_lead', title: 'Lead', role: 'lead', destination: { kind: 'chats' }, model: null, reviewPosture: 'auto-review' },
  ]);
  busyHost.host.evictIdleContext = async () => {
    throw Object.assign(new Error('busy'), { code: 'desktop_session_busy' });
  };
  await assert.rejects(setSessionRole(busyHost.host, 'ses_lead', 'session'), { code: 'desktop_session_busy' });

  await first.service.close();
  const second = await connect(t, paths, replyProvider());
  const reloaded = await second.api('GET', '/api/sessions');
  assert.equal(reloaded.value.sessions.find((item) => item.id === plain.id).role, 'lead');
  assert.equal(reloaded.value.sessions.find((item) => item.id === lead.id).role, 'lead');
  assert.equal(reloaded.value.sessions.find((item) => item.id === child.id).parentSessionId, lead.id);
  assert.equal(reloaded.value.sessions.find((item) => item.id === child.id).archivedAt, archivedChild.value.session.archivedAt);
});

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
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

test('lead role controls, sidebar marker, and new-session role option map to role endpoints', async () => {
  const leadSession = {
    id: 'ses_lead', title: 'Lead chat', role: 'lead', destination: { kind: 'chats' },
    workState: 'open', archivedAt: null, lastActivityAt: 10, updatedAt: 10,
  };
  assert.equal(isLeadSession(leadSession), true);
  assert.equal(isLeadSession({ role: 'session' }), false);
  assert.equal(sessionRoleLabel('lead'), 'Lead');
  assert.equal(sessionRoleLabel('session'), 'Session');
  assert.equal(sessionRoleToggleLabel(leadSession), 'Use as session');
  assert.equal(sessionRoleToggleLabel({ role: 'session' }), 'Make lead');

  const prior = {
    selectedId: state.selectedId, newSession: state.newSession, sessions: state.sessions,
    projects: state.projects, folders: state.folders, trash: state.trash,
    sidebar: state.sidebar, composer: state.composer, providers: state.providers,
  };
  const dom = createFakeDom();
  try {
    state.selectedId = null;
    state.newSession = null;
    state.sessions = [leadSession];
    state.projects = [];
    state.folders = [];
    state.trash = [];
    state.sidebar = { ...state.sidebar, mobileOpen: false, searchQuery: '', collapsedSections: new Set(), collapsedProjects: new Set() };
    const sidebarRoot = document.createElement('aside');
    renderSidebar(sidebarRoot, {
      state,
      actions: { selectSession() {}, setPinned() {}, setDone() {}, trackSession() {}, openSessionMenu() {} },
    });
    assert.equal(findAll(sidebarRoot, (node) => node.className === 'session-lead-mark').length, 1);
    assert.match(textOf(sidebarRoot), /Lead chat/u);

    const calls = { post: [], toasts: [], renderAll: 0, menuClosed: 0 };
    const plainSession = { ...leadSession, id: 'ses_plain', role: 'session' };
    state.sessions = [leadSession, plainSession];
    const app = {
      state,
      api: {
        async post(path, body) {
          calls.post.push({ path, body });
          if (body.role === 'fail') throw new Error('role write failed');
          return { session: { ...leadSession, id: path.includes('ses_plain') ? 'ses_plain' : 'ses_lead', role: body.role } };
        },
      },
      actions: { toast: (message, tone = 'neutral') => calls.toasts.push({ message, tone }) },
      closeSessionMenu() { calls.menuClosed += 1; },
      renderAll() { calls.renderAll += 1; },
    };
    const actions = {
      toast: (message, tone = 'neutral') => calls.toasts.push({ message, tone }),
    };
    installSessionRoleActions(app, actions);
    await actions.setRole('ses_lead', 'session');
    assert.deepEqual(calls.post[0], { path: '/api/sessions/ses_lead/role', body: { role: 'session' } });
    assert.equal(state.sessions.find((item) => item.id === 'ses_lead').role, 'session');
    assert.equal(calls.menuClosed, 1);
    assert.equal(calls.toasts.at(-1).message, 'Session role is now session.');
    await actions.setRole('ses_plain', 'fail');
    assert.deepEqual(calls.toasts.at(-1), { message: 'role write failed', tone: 'error' });

    const draftSession = {
      id: 'ses_draft', title: 'New chat', role: 'session', destination: { kind: 'chats' },
      reviewPosture: 'auto-review', model: null,
    };
    state.newSession = { id: 'ses_draft', session: draftSession, goal: '', goalOpen: false, sending: false };
    state.providers = { profiles: [], primary: { providerId: null, model: null }, providerless: true };
    state.composer = {
      drafts: new Map([['ses_draft', '']]), attachments: new Map([['ses_draft', []]]),
      modes: new Map(), attachmentNotice: null, skills: null,
    };
    const draftCalls = [];
    const draftActions = {
      setDraftRole(role) { draftCalls.push(['role', role]); return Promise.resolve(); },
      setDraftDestination() { return Promise.resolve(); },
      setDraftPosture() { return Promise.resolve(); },
      setDraftModel() { return Promise.resolve(); },
      removeAttachment() {},
      discardDraft() { return Promise.resolve(); },
      uploadFiles() { return Promise.resolve(); },
      openAddProjectDialog() {},
      openCreateWorktreeDialog() {},
    };
    const draftApp = { state, actions: draftActions, renderAll() {} };
    const landingRoot = document.createElement('div');
    renderNewSession(landingRoot, draftApp);
    const roleSelect = findAll(landingRoot, (node) => node.attributes?.['aria-label'] === 'Session role')[0];
    assert.ok(roleSelect, 'new session landing lacks a role selector');
    assert.equal(roleSelect.value, 'session');
    assert.equal(findAll(roleSelect, (node) => node.tagName === 'option').map((node) => textOf(node)).join(','), 'Session,Lead');
    roleSelect.listeners.get('change')({ target: { value: 'lead' } });
    assert.deepEqual(draftCalls, [['role', 'lead']]);

    const draftPost = [];
    state.newSession = { id: 'ses_draft', session: draftSession, goal: '', goalOpen: false, sending: false };
    const draftInstallApp = {
      state,
      api: {
        async post(path, body) {
          draftPost.push({ path, body });
          return { session: { ...draftSession, role: body.role } };
        },
        async put() { return { session: draftSession }; },
        async patch() { return { session: draftSession }; },
        async delete() { return {}; },
      },
      actions: { toast() {} },
      renderAll() {},
    };
    const installed = {};
    installNewSessionActions(draftInstallApp, installed);
    await installed.setDraftRole('lead');
    assert.deepEqual(draftPost[0], { path: '/api/sessions/ses_draft/role', body: { role: 'lead' } });
    assert.equal(state.newSession.session.role, 'lead');
  } finally {
    dom.restore();
    state.selectedId = prior.selectedId;
    state.newSession = prior.newSession;
    state.sessions = prior.sessions;
    state.projects = prior.projects;
    state.folders = prior.folders;
    state.trash = prior.trash;
    state.sidebar = prior.sidebar;
    state.composer = prior.composer;
    state.providers = prior.providers;
  }
});
