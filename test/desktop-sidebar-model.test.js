// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { sidebarModel } from '../src/desktop/client/js/sidebar-model.js';

function session(id, destination, workState, extra = {}) {
  return {
    id,
    title: id,
    destination,
    workState,
    archivedAt: null,
    lastActivityAt: extra.lastActivityAt ?? 100,
    updatedAt: extra.updatedAt ?? 100,
    ...extra,
  };
}

test('sidebar shows each session in one section and keeps project chats active until completed', () => {
  const projects = [
    { id: 'project_a', name: 'Alpha', directory: '/alpha' },
    { id: 'project_b', name: 'Beta', directory: '/beta' },
  ];
  const sessions = [
    session('alpha_active', { kind: 'project', projectId: 'project_a' }, 'open', { lastActivityAt: 300 }),
    session('alpha_done', { kind: 'project', projectId: 'project_a' }, 'done', { lastActivityAt: 200 }),
    session('beta_active', { kind: 'project', projectId: 'project_b' }, 'open', { lastActivityAt: 400 }),
    session('chat_open', { kind: 'chats' }, 'open', { lastActivityAt: 500 }),
    session('chat_done', { kind: 'chats' }, 'done', { lastActivityAt: 600 }),
    session('archived_project', { kind: 'project', projectId: 'project_a' }, 'done', { archivedAt: 700 }),
    session('archived_chat', { kind: 'chats' }, 'open', { archivedAt: 800 }),
  ];
  const model = sidebarModel(sessions, projects);
  assert.deepEqual(model.active.map((item) => item.id), ['beta_active', 'alpha_active']);
  assert.deepEqual(model.chats.map((item) => item.id), ['chat_open', 'chat_done']);
  assert.deepEqual(model.projectGroups.map((group) => [group.project.id, group.sessions.map((item) => item.id)]), [
    ['project_a', ['alpha_done']],
    ['project_b', []],
  ]);
  assert.deepEqual(model.archived.map((item) => item.id), ['archived_chat', 'archived_project']);
  const visibleIds = [
    ...model.active, ...model.chats, ...model.projectGroups.flatMap((group) => group.sessions),
  ].map((item) => item.id);
  assert.equal(new Set(visibleIds).size, visibleIds.length);
});

test('a completed project chat stays filed until it is explicitly tracked back to Active', () => {
  const projects = [{ id: 'project_a', name: 'Alpha', directory: '/alpha' }];
  const done = session('alpha_chat', { kind: 'project', projectId: 'project_a' }, 'done');
  assert.equal(sidebarModel([done], projects).active.length, 0);
  assert.equal(sidebarModel([done], projects).projectGroups[0].sessions.length, 1);
  const reopened = { ...done, workState: 'open' };
  assert.deepEqual(sidebarModel([reopened], projects).active.map((item) => item.id), ['alpha_chat']);
  assert.equal(sidebarModel([reopened], projects).projectGroups[0].sessions.length, 0);
});
