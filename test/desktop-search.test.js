// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';
import {
  PALETTE_MESSAGE_LIMIT, PALETTE_RECENT_LIMIT, buildPaletteEntries,
  filterPaletteCommands, matchesPaletteQuery, recentPaletteSessions,
} from '../src/desktop/client/js/palette-model.js';
import { filterSidebarSessions } from '../src/desktop/client/js/sidebar-model.js';

function replyProvider(label = 'Fixture reply.') {
  return () => ({
    async *stream() {
      yield { type: 'text', text: label };
      yield { type: 'terminal' };
    },
  });
}

async function connectSearch(t, reply = 'Assistant cobalt lantern reply.') {
  const root = await createScratch('nna-desktop-search-');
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
  const service = await startDesktopService({
    paths, port: 0, providerFactory: replyProvider(reply), engineClass: TypedSessionEngine,
  });
  t.after(() => service.close());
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
  return { root, projectDir, paths, service, base, headers, api };
}

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition was not met before timeout');
}

test('search endpoint validates bounds and authentication', async (t) => {
  const fx = await connectSearch(t);
  const unauthenticated = await fetch(`${fx.base}/api/search?q=cobalt`);
  assert.equal(unauthenticated.status, 401);
  for (const path of ['/api/search', '/api/search?q=%20', '/api/search?q=%00', `/api/search?q=${'a'.repeat(201)}`]) {
    const response = await fx.api('GET', path);
    assert.equal(response.status, 400, path);
    assert.equal(response.value.error.code, 'desktop_search_invalid', path);
  }
  for (const limit of ['0', '51', 'abc']) {
    const response = await fx.api('GET', `/api/search?q=cobalt&limit=${limit}`);
    assert.equal(response.status, 400, limit);
    assert.equal(response.value.error.code, 'query_invalid', limit);
  }
  const wrongMethod = await fx.api('POST', '/api/search?q=cobalt', {});
  assert.equal(wrongMethod.status, 405);
  const empty = await fx.api('GET', '/api/search?q=nothing-matches-this-text');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.value.sessions, []);
  assert.deepEqual(empty.value.messages, []);
  assert.equal(empty.value.truncated, false);
});

test('search finds session titles, destinations, transcript snippets, and tolerates missing journals', async (t) => {
  const fx = await connectSearch(t);
  const project = await fx.api('POST', '/api/projects', { directory: fx.projectDir, name: 'Cobalt Lab' });
  const projectSession = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id }, title: 'Unrelated Project Chat',
  });
  const literal = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, title: 'Release [v2].* (final)',
  });
  const chat = await fx.api('POST', '/api/sessions', { destination: { kind: 'chats' }, title: 'Orion Notes' });
  const orphan = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, title: 'Quiet Orphan Marker',
  });
  const destinationHit = await fx.api('GET', `/api/search?q=${encodeURIComponent('cobalt lab')}`);
  assert.equal(destinationHit.status, 200);
  assert.ok(destinationHit.value.sessions.some((session) => session.id === projectSession.value.session.id));
  const special = await fx.api('GET', `/api/search?q=${encodeURIComponent('[v2].*')}`);
  assert.equal(special.status, 200);
  assert.equal(special.value.sessions[0].id, literal.value.session.id);
  const orphanHit = await fx.api('GET', `/api/search?q=${encodeURIComponent('quiet orphan marker')}`);
  assert.equal(orphanHit.status, 200);
  assert.equal(orphanHit.value.sessions[0].id, orphan.value.session.id);
  assert.equal(orphanHit.value.messages.some((hit) => hit.sessionId === orphan.value.session.id), false);

  const sessionId = chat.value.session.id;
  const prompt = await fx.api('POST', `/api/sessions/${sessionId}/prompt`, {
    content: 'Please inspect the Cobalt lantern [v2].*',
  });
  assert.equal(prompt.status, 202);
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.match(finished.value.turns[0].finalAnswer.content, /cobalt lantern/u);
  const found = await fx.api('GET', `/api/search?q=${encodeURIComponent('COBALT lantern')}`);
  assert.equal(found.status, 200);
  assert.ok(found.value.messages.length >= 2);
  const roles = new Set(found.value.messages.map((hit) => hit.role));
  assert.deepEqual([...roles].sort(), ['assistant', 'user']);
  for (const hit of found.value.messages) {
    assert.equal(hit.sessionId, sessionId);
    assert.equal(hit.sessionTitle, 'Orion Notes');
    assert.match(hit.snippet.toLowerCase(), /cobalt/u);
    assert.ok(hit.snippet.length <= 240);
    assert.equal(typeof hit.turnId, 'string');
  }
  const literalMessage = await fx.api('GET', `/api/search?q=${encodeURIComponent('[v2].*')}`);
  assert.ok(literalMessage.value.messages.some((hit) => hit.role === 'user'
    && hit.snippet.includes('[v2].*')));
  const limited = await fx.api('GET', '/api/search?q=cobalt&limit=1');
  assert.equal(limited.status, 200);
  assert.equal(limited.value.messages.length, 1);
  assert.equal(limited.value.truncated, true);
  const maxLimit = await fx.api('GET', '/api/search?q=cobalt&limit=50');
  assert.equal(maxLimit.status, 200);
});

test('palette model ranks commands, sessions, and bounded message hits', () => {
  const projects = [{ id: 'p1', name: 'Alpha', directory: '/work/alpha' }];
  const commands = [
    { id: 'new-session', label: 'New session', icon: 'plus', hint: 'Ctrl+N', keywords: 'create' },
    { id: 'settings', label: 'Open settings', icon: 'settings', keywords: 'providers config' },
    { id: 'view-chat', label: 'View: Chat', icon: 'chat', keywords: 'transcript' },
  ];
  const sessions = Array.from({ length: 12 }, (_, index) => ({
    id: `s${index}`,
    title: index === 3 ? 'Deploy Alpha release' : `Session ${index}`,
    destination: index === 4 ? { kind: 'project', projectId: 'p1' } : { kind: 'chats' },
    archivedAt: index === 5 ? 100 : null,
    draft: false,
    lastActivityAt: 1000 - index,
    updatedAt: 1000 - index,
  }));
  assert.equal(matchesPaletteQuery('Open settings', 'sett'), true);
  assert.equal(matchesPaletteQuery('[literal].* (v2)', '[literal].*'), true);
  assert.equal(matchesPaletteQuery('anything', ''), true);
  const recent = recentPaletteSessions(sessions);
  assert.equal(recent.length, PALETTE_RECENT_LIMIT);
  assert.equal(recent.some((session) => session.id === 's5'), false);
  assert.deepEqual(filterPaletteCommands(commands, 'providers').map((item) => item.id), ['settings']);
  const empty = buildPaletteEntries({ query: '', commands, sessions, projects, search: null, searchQuery: '' });
  assert.equal(empty.filter((entry) => entry.kind === 'command').length, 3);
  assert.equal(empty.filter((entry) => entry.kind === 'session').length, PALETTE_RECENT_LIMIT);
  assert.ok(empty.every((entry, index) => index === 0 || entry.group !== 'Actions' || empty[index - 1].group === 'Actions'));

  const local = buildPaletteEntries({ query: 'alpha', commands, sessions, projects, search: null, searchQuery: '' });
  assert.equal(local.some((entry) => entry.kind === 'session' && entry.sessionId === 's3'), true);
  assert.equal(local.some((entry) => entry.kind === 'session' && entry.sessionId === 's4'), true);
  const response = {
    sessions: [{ id: 's4', title: 'Unrelated Project Chat', destination: { kind: 'project', projectId: 'p1' }, archivedAt: null }],
    messages: Array.from({ length: 12 }, (_, index) => ({
      sessionId: 's4', sessionTitle: 'Unrelated Project Chat', destination: { kind: 'project', projectId: 'p1' },
      archivedAt: null, turnId: `turn_${index}`, role: index % 2 ? 'assistant' : 'user',
      snippet: `${'x'.repeat(300)} alpha`,
    })),
    truncated: true,
  };
  const searched = buildPaletteEntries({
    query: 'alpha', commands, sessions, projects, search: response, searchQuery: 'alpha',
  });
  const messages = searched.filter((entry) => entry.kind === 'message');
  assert.equal(messages.length, PALETTE_MESSAGE_LIMIT);
  assert.equal(messages[0].sessionId, 's4');
  assert.equal(messages[0].subtitle, 'Alpha');
  assert.ok(messages[0].snippet.length <= 240);
  assert.equal(searched.some((entry) => entry.kind === 'session' && entry.sessionId === 's4'), true);
});

test('sidebar filter matches title and destination with literal tokens', () => {
  const projects = [{ id: 'p1', name: 'Alpha', directory: '/work/alpha' }];
  const sessions = [
    { id: 'a', title: 'Deploy Alpha release', destination: { kind: 'project', projectId: 'p1' } },
    { id: 'b', title: 'Plain chat', destination: { kind: 'chats' } },
    { id: 'c', title: 'Literal [v2].* title', destination: { kind: 'chats' } },
  ];
  assert.equal(filterSidebarSessions(sessions, projects, '').length, 3);
  assert.deepEqual(filterSidebarSessions(sessions, projects, 'alpha').map((item) => item.id), ['a']);
  assert.deepEqual(filterSidebarSessions(sessions, projects, 'deploy release').map((item) => item.id), ['a']);
  assert.deepEqual(filterSidebarSessions(sessions, projects, 'projectless').map((item) => item.id), ['b', 'c']);
  assert.deepEqual(filterSidebarSessions(sessions, projects, '[v2].*').map((item) => item.id), ['c']);
  assert.deepEqual(filterSidebarSessions(sessions, projects, '/work/alpha').map((item) => item.id), ['a']);
  assert.deepEqual(filterSidebarSessions(sessions, projects, 'missing'), []);
});
