// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import {
  buildTrajectoryEvidence, classifyTrajectoryType, normalizeTrajectoryQuery, TRAJECTORY_LIMITS,
} from '../src/desktop/service/trajectory-evidence.js';
import {
  decisionLabel, decisionTone, latencySummaryText, mergeTrajectoryPage, renderTrajectoryView,
  selectedEvidenceItems, trajectoryExportFilename, trajectoryExportText, trajectoryFamilyLabel,
  trajectoryQueryString, trajectoryTokenSummaryText,
} from '../src/desktop/client/js/trajectory.js';
import { downloadTextFile, installTrajectoryActions, TRAJECTORY_PAGE_LIMIT } from '../src/desktop/client/js/actions-trajectory.js';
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
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cache_read_tokens: 40 },
      };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t) {
  const root = await createScratch('nna-desktop-trajectory-');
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

async function connectService(t, paths) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory: toolProvider(), engineClass: TypedSessionEngine,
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

async function sendAndWait(api, sessionId, content) {
  const prompt = await api('POST', `/api/sessions/${sessionId}/prompt`, { content });
  assert.equal(prompt.status, 202);
  return waitFor(async () => {
    const messages = await api('GET', `/api/sessions/${sessionId}/messages`);
    const last = messages.value.turns.at(-1);
    if (messages.value.session.status === 'idle' && last?.finalAnswer?.content === 'Read notes.') return messages.value;
    return null;
  });
}

function sampleRecords() {
  return [
    { sequence: 1, type: 'session_created', payload: { session_id: 'ses_x', created_at: '2026-12-17T00:00:00.000Z' } },
    { sequence: 2, type: 'turn_accepted', payload: { turnId: 'turn_1', requestId: 'req_turn' } },
    { sequence: 3, type: 'message', payload: { role: 'user', content: 'Read secret note password=hunter2', turnId: 'turn_1' } },
    { sequence: 4, type: 'tool_request', payload: { turnId: 'turn_1', requestId: 'req_1', toolName: 'fs_read', args: { path: 'notes.txt' } } },
    {
      sequence: 5, type: 'tool_result',
      payload: { turnId: 'turn_1', requestId: 'req_1', toolName: 'fs_read', content: 'alpha', elapsedMs: 125, metadata: { exact: [1, 2, 3] } },
    },
    { sequence: 6, type: 'review_status', payload: { turn_id: 'turn_1', outcome: 'approve', reason_code: 'read_only_reviewed' } },
    { sequence: 7, type: 'compaction', payload: { omitted: 2, summary: 'Compacted context' } },
    { sequence: 8, type: 'recovery_decision', payload: { outcome: 'retry', reason: 'provider_timeout' } },
    {
      sequence: 9, type: 'turn_outcome',
      payload: {
        turn_id: 'turn_1', outcome: 'completed',
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cache_read_tokens: 25 },
      },
    },
    { sequence: 10, type: 'custom_unknown', payload: { value: 42 } },
  ];
}

function sampleReviewerAudit() {
  return [{
    request_id: 'req_1', tool: 'fs_read', decision: 'approve', reason: 'read_only',
    result: 'succeeded', elapsed_ms: 40, target_fingerprint: 'abc',
  }];
}

function sampleGovernanceAudit() {
  return [{
    id: 'gov_1', domain: 'action_authorization', outcome: 'deny_with_guidance',
    reasonCode: 'missing_evidence', terminal: null, attributes: { tool_name: 'fs_write', nested: { exact: true } },
  }];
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
      this.style = {};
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

test('trajectory evidence classifies families, filters, searches, pages, and preserves raw evidence', () => {
  const records = sampleRecords();
  const reviewerAudit = sampleReviewerAudit();
  const governanceAudit = sampleGovernanceAudit();
  const evidence = buildTrajectoryEvidence({ records, reviewerAudit, governanceAudit, query: { limit: 50 } });
  assert.equal(evidence.total, 12);
  assert.equal(evidence.matched, 12);
  assert.equal(evidence.families.all, 12);
  assert.equal(evidence.families.turn, 4);
  assert.equal(evidence.families.tool, 2);
  assert.equal(evidence.families.review, 3);
  assert.equal(evidence.families.recovery, 1);
  assert.equal(evidence.families.compaction, 1);
  assert.equal(evidence.families.other, 1);
  assert.equal(evidence.items[0].id, 'journal:10');
  assert.equal(evidence.items[0].family, 'other');
  const outcome = evidence.items.find((item) => item.id === 'journal:9');
  assert.equal(outcome.family, 'turn');
  assert.equal(outcome.tokens.total, 120);
  assert.equal(outcome.tokens.cacheHitPercent, 20);
  assert.deepEqual(outcome.payload, records[8].payload);
  const message = evidence.items.find((item) => item.id === 'journal:3');
  assert.match(message.summary, /hunter2/u);
  const toolResult = evidence.items.find((item) => item.id === 'journal:5');
  assert.equal(toolResult.family, 'tool');
  assert.equal(toolResult.toolName, 'fs_read');
  assert.equal(toolResult.elapsedMs, 125);
  assert.deepEqual(toolResult.payload.metadata, { exact: [1, 2, 3] });
  const reviewStatus = evidence.items.find((item) => item.id === 'journal:6');
  assert.equal(reviewStatus.family, 'review');
  assert.equal(reviewStatus.decision, 'approve');
  assert.equal(reviewStatus.decisionReason, 'read_only_reviewed');
  const reviewer = evidence.items.find((item) => item.id === 'reviewer:req_1');
  assert.equal(reviewer.source, 'reviewer');
  assert.equal(reviewer.decision, 'approve');
  assert.equal(reviewer.elapsedMs, 40);
  assert.deepEqual(reviewer.entry, reviewerAudit[0]);
  const governance = evidence.items.find((item) => item.id === 'governance:gov_1');
  assert.equal(governance.source, 'governance');
  assert.equal(governance.decision, 'deny_with_guidance');
  assert.equal(governance.decisionReason, 'missing_evidence');
  assert.deepEqual(governance.entry, governanceAudit[0]);
  assert.equal(evidence.tokens.turnsReported, 1);
  assert.equal(evidence.tokens.total, 120);
  assert.equal(evidence.tokens.cacheRead, 25);
  assert.equal(evidence.latency.toolCallsMeasured, 1);
  assert.equal(evidence.latency.toolMsTotal, 125);
  assert.equal(evidence.latency.toolMsAverage, 125);
  assert.equal(evidence.latency.reviewerDecisionsMeasured, 1);
  assert.equal(evidence.latency.reviewerMsTotal, 40);
  assert.equal(evidence.bounds.recordsTotal, 10);
  assert.equal(evidence.bounds.recordsTruncated, false);

  const firstToolPage = buildTrajectoryEvidence({ records, reviewerAudit, governanceAudit, query: { family: 'tool', limit: 1 } });
  assert.equal(firstToolPage.matched, 2);
  assert.equal(firstToolPage.items.length, 1);
  assert.equal(firstToolPage.items[0].id, 'journal:5');
  assert.equal(firstToolPage.nextCursor, '1');
  const secondToolPage = buildTrajectoryEvidence({
    records, reviewerAudit, governanceAudit, query: { family: 'tool', limit: 1, cursor: firstToolPage.nextCursor },
  });
  assert.equal(secondToolPage.items.length, 1);
  assert.equal(secondToolPage.items[0].id, 'journal:4');
  assert.equal(secondToolPage.nextCursor, null);

  const search = buildTrajectoryEvidence({ records, reviewerAudit, governanceAudit, query: { q: 'HUNTER2' } });
  assert.equal(search.matched, 1);
  assert.equal(search.items[0].id, 'journal:3');
  const multiToken = buildTrajectoryEvidence({ records, reviewerAudit, governanceAudit, query: { q: 'fs_read read_only' } });
  assert.equal(multiToken.matched, 1);
  assert.equal(multiToken.items[0].id, 'reviewer:req_1');
  const nested = buildTrajectoryEvidence({ records, reviewerAudit, governanceAudit, query: { q: 'nested exact' } });
  assert.equal(nested.matched, 1);
  assert.equal(nested.items[0].id, 'governance:gov_1');
  const pastEnd = buildTrajectoryEvidence({ records, reviewerAudit, governanceAudit, query: { cursor: 500 } });
  assert.deepEqual(pastEnd.items, []);
  assert.equal(pastEnd.nextCursor, null);
});

test('trajectory evidence bounds scans, audits, and validates query parameters', () => {
  const records = Array.from({ length: 2_005 }, (_, index) => ({
    sequence: index + 1, type: 'turn_accepted', payload: { turnId: `turn_${index + 1}` },
  }));
  const reviewerAudit = Array.from({ length: 205 }, (_, index) => ({
    request_id: `req_${index + 1}`, tool: 'fs_read', decision: 'approve', reason: 'ok',
  }));
  const evidence = buildTrajectoryEvidence({ records, reviewerAudit, governanceAudit: [] });
  assert.equal(evidence.bounds.recordsTotal, 2_005);
  assert.equal(evidence.bounds.recordsScanned, TRAJECTORY_LIMITS.maxScanRecords);
  assert.equal(evidence.bounds.recordsTruncated, true);
  assert.equal(evidence.bounds.reviewerScanned, TRAJECTORY_LIMITS.maxAudits);
  assert.equal(evidence.bounds.reviewerAuditTruncated, true);
  assert.equal(evidence.total, 2_200);
  assert.equal(evidence.families.turn, 2_000);
  assert.equal(evidence.families.review, 200);
  assert.equal(evidence.items[0].id, `journal:${2_005}`);
  assert.equal(evidence.items[49].id, 'journal:1956');
  assert.equal(evidence.nextCursor, '50');
  const auditPage = buildTrajectoryEvidence({
    records, reviewerAudit, governanceAudit: [], query: { limit: 200, cursor: 2_000 },
  });
  assert.equal(auditPage.items.length, 200);
  assert.equal(auditPage.items[0].id, 'reviewer:req_205');
  assert.equal(auditPage.items[199].id, 'reviewer:req_6');
  assert.equal(auditPage.nextCursor, null);
  for (const type of ['message', 'tool_result', 'review_status', 'recovery_decision', 'compaction']) {
    assert.equal(classifyTrajectoryType(type), type === 'message' ? 'turn'
      : type === 'tool_result' ? 'tool'
        : type === 'review_status' ? 'review'
          : type === 'recovery_decision' ? 'recovery' : 'compaction');
  }
  assert.equal(classifyTrajectoryType('unheard_type'), 'other');
  assert.equal(normalizeTrajectoryQuery({}).limit, TRAJECTORY_LIMITS.defaultLimit);
  assert.deepEqual(normalizeTrajectoryQuery({ family: 'review', q: '  deny  ', limit: 200, cursor: '5' }), {
    family: 'review', query: 'deny', limit: 200, cursor: 5,
  });
  const invalidQueries = [
    { family: 'bogus' },
    { q: 'a'.repeat(201) },
    { q: 'bad\u0000text' },
    { limit: 0 },
    { limit: 201 },
    { cursor: -1 },
    { cursor: 'abc' },
    { cursor: TRAJECTORY_LIMITS.maxCursor + 1 },
  ];
  for (const query of invalidQueries) {
    assert.throws(() => normalizeTrajectoryQuery(query), { code: 'desktop_trajectory_invalid' });
  }
});

test('trajectory endpoint requires auth, validates query, filters, and pages bounded evidence', async (t) => {
  const { paths } = await createPaths(t);
  const fx = await connectService(t, paths);
  const created = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Trajectory session' });
  const sessionId = created.value.session.id;
  const unauthenticated = await fetch(`${fx.base}/api/sessions/${sessionId}/trajectory`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await fx.api('POST', `/api/sessions/${sessionId}/trajectory`, {})).status, 405);
  const missing = await fx.api('GET', '/api/sessions/ses_missing/trajectory');
  assert.equal(missing.status, 404);
  assert.equal(missing.value.error.code, 'desktop_session_missing');
  for (const path of [
    '?family=bogus', `?q=${'a'.repeat(201)}`, '?q=%00',
  ]) {
    const response = await fx.api('GET', `/api/sessions/${sessionId}/trajectory${path}`);
    assert.equal(response.status, 400, path);
    assert.equal(response.value.error.code, 'desktop_trajectory_invalid', path);
  }
  for (const path of ['?limit=0', '?limit=201', '?limit=abc', '?cursor=abc']) {
    const response = await fx.api('GET', `/api/sessions/${sessionId}/trajectory${path}`);
    assert.equal(response.status, 400, path);
    assert.equal(response.value.error.code, 'query_invalid', path);
  }
  const empty = await fx.api('GET', `/api/sessions/${sessionId}/trajectory`);
  assert.equal(empty.status, 200);
  assert.equal(empty.value.evidence.tokens.turnsReported, 0);
  assert.equal(Array.isArray(empty.value.records), true);
  await mkdir(created.value.session.directory, { recursive: true });
  await writeFile(join(created.value.session.directory, 'notes.txt'), 'alpha\nbeta\n');
  await sendAndWait(fx.api, sessionId, 'Read notes.txt');
  const firstPage = await fx.api('GET', `/api/sessions/${sessionId}/trajectory?limit=2`);
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.value.outcome.outcome, 'completed');
  assert.equal(firstPage.value.evidence.items.length, 2);
  assert.equal(firstPage.value.evidence.total > 2, true);
  assert.equal(firstPage.value.evidence.limit, 2);
  assert.equal(typeof firstPage.value.evidence.nextCursor, 'string');
  assert.equal(firstPage.value.evidence.tokens.turnsReported, 1);
  assert.equal(firstPage.value.evidence.tokens.input, 120);
  assert.equal(firstPage.value.evidence.tokens.output, 30);
  assert.equal(firstPage.value.evidence.tokens.total, 150);
  assert.equal(firstPage.value.evidence.tokens.cacheRead, 40);
  const secondPage = await fx.api('GET', `/api/sessions/${sessionId}/trajectory?limit=2&cursor=${firstPage.value.evidence.nextCursor}`);
  assert.equal(secondPage.status, 200);
  assert.equal(secondPage.value.evidence.items.length, 2);
  const firstIds = new Set(firstPage.value.evidence.items.map((item) => item.id));
  assert.equal(secondPage.value.evidence.items.some((item) => firstIds.has(item.id)), false);
  const toolFiltered = await fx.api('GET', `/api/sessions/${sessionId}/trajectory?family=tool`);
  assert.equal(toolFiltered.status, 200);
  assert.equal(toolFiltered.value.evidence.family, 'tool');
  assert.equal(toolFiltered.value.evidence.matched > 0, true);
  assert.equal(toolFiltered.value.evidence.items.every((item) => item.family === 'tool'), true);
  assert.equal(toolFiltered.value.evidence.items.some((item) => item.type === 'tool_request'), true);
  assert.equal(toolFiltered.value.evidence.items.some((item) => item.type === 'tool_result'), true);
  const searched = await fx.api('GET', `/api/sessions/${sessionId}/trajectory?q=fs_read&limit=200`);
  assert.equal(searched.status, 200);
  assert.equal(searched.value.evidence.matched > 0, true);
  assert.equal(searched.value.evidence.items.every((item) => JSON.stringify(item).toLowerCase().includes('fs_read')), true);
  const reviewDirect = await fx.service.host.trajectory(sessionId, { family: 'review', limit: 10 });
  assert.equal(reviewDirect.evidence.family, 'review');
  assert.equal(reviewDirect.evidence.items.every((item) => item.family === 'review'), true);
});

test('trajectory client helpers preserve evidence and map export, filters, and tones', () => {
  assert.equal(trajectoryFamilyLabel('tool'), 'Tool');
  assert.equal(trajectoryFamilyLabel('unknown'), 'Other');
  assert.equal(decisionLabel('deny_with_guidance'), 'deny with guidance');
  assert.equal(decisionTone('approve'), 'success');
  assert.equal(decisionTone('deny_with_guidance'), 'warning');
  assert.equal(decisionTone('hard_deny'), 'error');
  assert.equal(decisionTone('escalate_to_operator'), 'info');
  assert.equal(decisionTone('other'), 'subtle');
  assert.equal(trajectoryQueryString({ family: 'all', query: '   ', limit: 50 }), '?limit=50');
  assert.equal(trajectoryQueryString({ family: 'tool', query: ' fs_read ', limit: 10, cursor: '20' }),
    '?family=tool&q=fs_read&limit=10&cursor=20');
  assert.equal(latencySummaryText(null), 'not reported');
  assert.match(latencySummaryText({
    toolCallsMeasured: 2, toolMsTotal: 150, toolMsAverage: 75,
    reviewerDecisionsMeasured: 1, reviewerMsTotal: 40, reviewerMsAverage: 40,
  }), /2 tool calls · 150ms total · 75ms avg · 1 reviewer decisions · 40ms total · 40ms avg/u);
  assert.equal(trajectoryTokenSummaryText(null), 'not reported');
  assert.match(trajectoryTokenSummaryText({
    turnsReported: 1, input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0,
    total: 120, cacheHitPercent: null,
  }), /100 in · 20 out · 120 total across 1 turns/u);
  const item = {
    id: 'journal:5', source: 'journal', family: 'tool', sequence: 5, type: 'tool_result',
    summary: 'fs_read · req_1', payload: { exact: { nested: [1, 'two'] } }, entry: null, elapsedMs: 125,
  };
  const page = { evidence: { items: [item], nextCursor: '1', matched: 2, families: { all: 2 } }, records: [] };
  const next = {
    evidence: {
      items: [{ ...item }, { id: 'journal:4', payload: { exact: 'second' } }],
      nextCursor: null, matched: 2, families: { all: 2 },
    },
    records: [],
  };
  const merged = mergeTrajectoryPage(page, next);
  assert.deepEqual(merged.evidence.items.map((entry) => entry.id), ['journal:5', 'journal:4']);
  assert.equal(merged.evidence.nextCursor, null);
  assert.equal(selectedEvidenceItems(merged, new Set(['journal:4'])).length, 1);
  assert.equal(selectedEvidenceItems(merged, new Set(['journal:4']))[0].id, 'journal:4');
  const exported = trajectoryExportText({
    sessionId: 'ses_x', family: 'tool', query: 'fs_read', items: [item], exportedAt: 1_700_000_000_000,
  });
  const parsed = JSON.parse(exported);
  assert.equal(parsed.format, 'nna.trajectory.evidence.v1');
  assert.equal(parsed.exportedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(parsed.sessionId, 'ses_x');
  assert.deepEqual(parsed.filter, { family: 'tool', query: 'fs_read' });
  assert.equal(parsed.count, 1);
  assert.deepEqual(parsed.entries, [item]);
  assert.equal(trajectoryExportFilename('ses/x y'), 'trajectory-ses_x_y.json');
});

test('trajectory view renders loading, error, empty, populated, filter, selection, and load-more states', (t) => {
  const dom = createFakeDom();
  t.after(() => dom.restore());
  const session = {
    id: 'ses_traj', title: 'Trajectory session', destination: { kind: 'chats' },
    directory: 'D:/work/traj', model: null, reviewPosture: 'auto-review',
    lastActivityAt: 1_000, updatedAt: 1_000,
  };
  const data = newSessionData(session);
  const previous = {
    selectedId: state.selectedId, view: state.view, sessionData: state.sessionData,
    sessions: state.sessions, newSession: state.newSession,
  };
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.view = previous.view;
    state.sessionData = previous.sessionData;
    state.sessions = previous.sessions;
    state.newSession = previous.newSession;
  });
  state.selectedId = session.id;
  state.view = 'trajectory';
  state.sessions = [session];
  state.sessionData = new Map([[session.id, data]]);
  state.newSession = null;
  const calls = [];
  const app = {
    state,
    actions: {
      loadTrajectory: (options) => calls.push(['load', options]),
      applyTrajectorySearch: (value) => calls.push(['search', value]),
      setTrajectoryFilter: (family) => calls.push(['filter', family]),
      toggleTrajectorySelection: (id) => calls.push(['select', id]),
      selectLoadedTrajectory: () => calls.push(['selectLoaded']),
      copyTrajectorySelection: () => calls.push(['copy']),
      exportTrajectorySelection: () => calls.push(['export']),
      clearTrajectorySelection: () => calls.push(['clear']),
    },
  };
  let container = document.createElement('div');
  renderTrajectoryView(container, app);
  assert.match(textOf(container), /Loading trajectory…/u);
  data.trajectoryError = 'trajectory unavailable';
  container = document.createElement('div');
  renderTrajectoryView(container, app);
  assert.match(textOf(container), /trajectory unavailable/u);
  data.trajectoryError = null;
  data.trajectory = {
    session, outcome: null, reviewerAudit: [], governanceAudit: [], records: [],
    evidence: {
      items: [], families: { all: 0, turn: 0, tool: 0, review: 0, recovery: 0, compaction: 0, other: 0 },
      total: 0, matched: 0, limit: 50, offset: 0, nextCursor: null, family: 'all', query: '',
      tokens: { turnsReported: 0 }, latency: {}, bounds: { recordsTotal: 0, recordsScanned: 0, recordsTruncated: false },
    },
  };
  data.trajectoryLoaded = true;
  container = document.createElement('div');
  renderTrajectoryView(container, app);
  assert.match(textOf(container), /This session has no journal records yet\./u);
  const toolItems = [{
    id: 'journal:5', source: 'journal', family: 'tool', sequence: 5, type: 'tool_result',
    summary: 'fs_read · req_1', payload: { exact: true }, entry: null, elapsedMs: 125,
    decision: null, decisionReason: null, turnId: 'turn_1', toolName: 'fs_read', tokens: null,
  }];
  data.trajectory = {
    session, outcome: { outcome: 'completed', turn_id: 'turn_1', usage: { total_tokens: 120 } },
    reviewerAudit: [sampleReviewerAudit()[0]], governanceAudit: [sampleGovernanceAudit()[0]], records: [],
    evidence: {
      items: [
        toolItems[0],
        {
          id: 'reviewer:req_1', source: 'reviewer', family: 'review', sequence: null, type: 'reviewer_audit',
          summary: 'fs_read · approve · read_only', payload: null, entry: sampleReviewerAudit()[0],
          decision: 'approve', decisionReason: 'read_only', elapsedMs: 40, tokens: null, turnId: null, toolName: 'fs_read',
        },
        {
          id: 'governance:gov_1', source: 'governance', family: 'review', sequence: null, type: 'governance_audit',
          summary: 'action_authorization · deny_with_guidance', payload: null, entry: sampleGovernanceAudit()[0],
          decision: 'deny_with_guidance', decisionReason: 'missing_evidence', elapsedMs: null, tokens: null,
          turnId: null, toolName: 'fs_write',
        },
      ],
      families: { all: 3, turn: 0, tool: 1, review: 2, recovery: 0, compaction: 0, other: 0 },
      total: 3, matched: 3, limit: 50, offset: 0, nextCursor: '3', family: 'all', query: '',
      tokens: {
        turnsReported: 1, input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0,
        total: 120, cacheHitPercent: null,
      },
      latency: {
        toolCallsMeasured: 1, toolMsTotal: 125, toolMsMax: 125, toolMsAverage: 125,
        reviewerDecisionsMeasured: 1, reviewerMsTotal: 40, reviewerMsMax: 40, reviewerMsAverage: 40,
      },
      bounds: { recordsTotal: 5, recordsScanned: 5, recordsTruncated: false },
    },
  };
  data.trajectorySelected = new Set(['reviewer:req_1']);
  container = document.createElement('div');
  renderTrajectoryView(container, app);
  const rendered = textOf(container);
  assert.match(rendered, /Evidence entries/u);
  assert.match(rendered, /Evidence summary/u);
  assert.match(rendered, /100 in · 20 out/u);
  assert.match(rendered, /Decision: approve/u);
  assert.match(rendered, /Decision: deny with guidance/u);
  assert.match(rendered, /fs_read · req_1/u);
  assert.match(rendered, /1 selected/u);
  assert.match(rendered, /Load more evidence \(3 of 3\)/u);
  const approvedRow = findAll(container, (node) => node.dataset?.evidenceId === 'reviewer:req_1')[0];
  assert.ok(approvedRow);
  assert.match(approvedRow.className, /decision-success/u);
  const governanceRow = findAll(container, (node) => node.dataset?.evidenceId === 'governance:gov_1')[0];
  assert.match(governanceRow.className, /decision-warning/u);
  const filterButton = findButton(container, 'Tool (1)');
  assert.ok(filterButton);
  filterButton.click();
  assert.deepEqual(calls.at(-1), ['filter', 'tool']);
  const loadMore = findButton(container, 'Load more evidence');
  assert.ok(loadMore);
  loadMore.click();
  assert.deepEqual(calls.at(-1), ['load', { append: true }]);
  const copyButton = findButton(container, 'Copy selected');
  assert.ok(copyButton);
  copyButton.click();
  assert.deepEqual(calls.at(-1), ['copy']);
  const exportButton = findButton(container, 'Export selected');
  exportButton.click();
  assert.deepEqual(calls.at(-1), ['export']);
  const selectBoxes = findAll(container, (node) => node.tagName === 'input' && node.className === 'evidence-select');
  assert.equal(selectBoxes.length, 3);
  selectBoxes[0].click();
  assert.deepEqual(calls.at(-1), ['select', 'journal:5']);
  const searchInput = findAll(container, (node) => node.className.includes('trajectory-search-input'))[0];
  searchInput.value = 'needle';
  const form = findAll(container, (node) => node.tagName === 'form')[0];
  form.listeners.get('submit')({ preventDefault() {} });
  assert.deepEqual(calls.at(-1), ['search', 'needle']);
});

test('trajectory actions load, filter, search, page, select, copy, export, and report failures', async (t) => {
  const session = {
    id: 'ses_act', title: 'Action session', destination: { kind: 'chats' },
    directory: 'D:/work/act', model: null, reviewPosture: 'auto-review',
    lastActivityAt: 1_000, updatedAt: 1_000,
  };
  const item1 = { id: 'journal:2', source: 'journal', family: 'turn', sequence: 2, type: 'message', summary: 'user: alpha', payload: { text: 'alpha' } };
  const item2 = { id: 'journal:1', source: 'journal', family: 'tool', sequence: 1, type: 'tool_result', summary: 'fs_read', payload: { exact: 1 } };
  const page1 = {
    session, outcome: null, records: [], reviewerAudit: [], governanceAudit: [],
    evidence: {
      items: [item1], families: { all: 2, turn: 1, tool: 1 }, total: 2, matched: 2, limit: 50,
      offset: 0, nextCursor: '1', family: 'all', query: '', tokens: null, latency: null, bounds: {},
    },
  };
  const page2 = {
    ...page1,
    evidence: {
      ...page1.evidence, items: [item2], offset: 1, nextCursor: null,
    },
  };
  const pageError = { error: new Error('trajectory failed') };
  const paths = [];
  let mode = 'page1';
  const data = newSessionData(session);
  const previous = {
    selectedId: state.selectedId, view: state.view, sessionData: state.sessionData,
    sessions: state.sessions, newSession: state.newSession,
  };
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalDocument = globalThis.document;
  const previousToasts = state.toasts;
  t.after(() => {
    state.selectedId = previous.selectedId;
    state.view = previous.view;
    state.sessionData = previous.sessionData;
    state.sessions = previous.sessions;
    state.newSession = previous.newSession;
    state.toasts = previousToasts;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });
  state.selectedId = session.id;
  state.view = 'trajectory';
  state.sessions = [session];
  state.sessionData = new Map([[session.id, data]]);
  state.newSession = null;
  state.toasts = [];
  let copiedText = null;
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { async writeText(text) { copiedText = text; } } },
    configurable: true,
  });
  const toasts = [];
  const actions = {};
  const app = {
    state,
    api: {
      async get(path) {
        paths.push(path);
        if (mode === 'page1') return page1;
        if (mode === 'page2') return page2;
        if (mode === 'filtered') {
          return {
            ...page1,
            evidence: { ...page1.evidence, items: [item2], family: 'tool', matched: 1, nextCursor: null },
          };
        }
        if (mode === 'searched') {
          return {
            ...page1,
            evidence: { ...page1.evidence, items: [item1], query: 'alpha', matched: 1, nextCursor: null },
          };
        }
        throw pageError.error;
      },
    },
    renderCenterView() {},
    renderTopbar() {},
    renderToasts() {},
  };
  app.actions = actions;
  installTrajectoryActions(app, actions);
  actions.toast = (message, tone) => toasts.push([message, tone]);
  await actions.loadTrajectory();
  assert.deepEqual(paths, [`/api/sessions/ses_act/trajectory?limit=${TRAJECTORY_PAGE_LIMIT}`]);
  assert.equal(data.trajectoryLoaded, true);
  assert.equal(data.trajectory.evidence.items.length, 1);
  await actions.loadTrajectory();
  assert.equal(paths.length, 1);
  actions.toggleTrajectorySelection('journal:2');
  assert.equal(data.trajectorySelected.has('journal:2'), true);
  actions.toggleTrajectorySelection('journal:2');
  assert.equal(data.trajectorySelected.has('journal:2'), false);
  actions.selectLoadedTrajectory();
  assert.equal(data.trajectorySelected.has('journal:2'), true);
  actions.selectLoadedTrajectory();
  assert.equal(data.trajectorySelected.size, 0);
  actions.toggleTrajectorySelection('journal:2');
  mode = 'page2';
  await actions.loadTrajectory({ append: true });
  assert.equal(paths.at(-1), `/api/sessions/ses_act/trajectory?limit=${TRAJECTORY_PAGE_LIMIT}&cursor=1`);
  assert.deepEqual(data.trajectory.evidence.items.map((item) => item.id), ['journal:2', 'journal:1']);
  assert.equal(data.trajectorySelected.has('journal:2'), true);
  assert.equal(await actions.copyTrajectorySelection(), true);
  const copied = JSON.parse(copiedText);
  assert.equal(copied.sessionId, 'ses_act');
  assert.deepEqual(copied.entries, [item1]);
  assert.deepEqual(toasts.at(-1), ['Copied 1 evidence entry.', 'success']);
  let clicked = null;
  let appended = null;
  globalThis.document = {
    createElement: () => ({
      style: {},
      click() { clicked = this; },
      remove() {},
    }),
    body: { appendChild(node) { appended = node; } },
  };
  assert.equal(actions.exportTrajectorySelection(), true);
  assert.equal(clicked.download, 'trajectory-ses_act.json');
  assert.equal(appended, clicked);
  assert.deepEqual(toasts.at(-1), ['Exported 1 evidence entry.', 'success']);
  mode = 'filtered';
  await actions.setTrajectoryFilter('tool');
  assert.equal(paths.at(-1), '/api/sessions/ses_act/trajectory?family=tool&limit=50');
  assert.equal(data.trajectoryFamily, 'tool');
  assert.equal(data.trajectorySelected.size, 0);
  assert.equal(data.trajectory.evidence.items[0].id, 'journal:1');
  mode = 'searched';
  await actions.applyTrajectorySearch('  alpha  ');
  assert.equal(paths.at(-1), '/api/sessions/ses_act/trajectory?family=tool&q=alpha&limit=50');
  assert.equal(data.trajectoryQuery, 'alpha');
  mode = 'error';
  await actions.loadTrajectory({ force: true });
  assert.equal(data.trajectoryError, 'trajectory failed');
  assert.equal(data.trajectoryLoading, false);
  assert.deepEqual(toasts.at(-1), ['trajectory failed', 'error']);
  const link = { style: {}, click() { this.clicked = true; }, remove() {} };
  const fakeDoc = { createElement: () => link, body: { appendChild() {} } };
  assert.equal(downloadTextFile('{}', 'evidence.json', { document: fakeDoc, url: {} }), true);
  assert.equal(link.download, 'evidence.json');
  assert.equal(link.clicked, true);
  assert.equal(downloadTextFile('{}', 'evidence.json', { document: null, url: {} }), false);
});
