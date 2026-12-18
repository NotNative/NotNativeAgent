// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';

async function startWorkspaceFixture(t, options = {}) {
  const root = await createScratch('nna-desktop-workspace-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'durable', workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  const service = await startDesktopService({ paths, port: 0, ...options });
  t.after(() => service.close());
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

test('workspace file endpoints list, read, edit, search, preview images, and reject path traversal', async (t) => {
  const fx = await startWorkspaceFixture(t, {
    providerFactory: () => ({ async *stream() { yield { type: 'text', text: 'ok' }; yield { type: 'terminal' }; } }),
  });
  const id = fx.session.id;
  await mkdir(join(fx.projectDir, 'src'), { recursive: true });
  await writeFile(join(fx.projectDir, 'README.md'), '# Hello\nNeedle text here\n');
  await writeFile(join(fx.projectDir, 'src', 'app.js'), 'export const answer = 42;\n');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l1kM5AAAAABJRU5ErkJggg==', 'base64');
  await writeFile(join(fx.projectDir, 'dot.png'), png);
  const listed = await fx.api('GET', `/api/sessions/${id}/files`);
  assert.deepEqual(listed.value.entries.map((entry) => entry.name), ['src', 'dot.png', 'README.md']);
  const nested = await fx.api('GET', `/api/sessions/${id}/files?path=src`);
  assert.equal(nested.value.entries[0].path, 'src/app.js');
  const read = await fx.api('GET', `/api/sessions/${id}/file?path=README.md`);
  assert.equal(read.value.kind, 'text');
  assert.match(read.value.content, /Needle text here/u);
  const image = await fx.api('GET', `/api/sessions/${id}/file?path=dot.png`);
  assert.equal(image.value.kind, 'image');
  assert.equal(image.value.mime, 'image/png');
  assert.equal(image.value.base64, png.toString('base64'));
  const written = await fx.api('PUT', `/api/sessions/${id}/file`, { path: 'src/new.txt', content: 'created\n' });
  assert.equal(written.value.size, 8);
  const search = await fx.api('GET', `/api/sessions/${id}/files?search=needle`);
  assert.equal(search.value.results[0].path, 'README.md');
  assert.equal(search.value.results[0].line, 2);
  const pathSearch = await fx.api('GET', `/api/sessions/${id}/files?search=app`);
  const fileMatch = pathSearch.value.results.find((result) => result.kind === 'path' && result.path === 'src/app.js');
  assert.equal(fileMatch.type, 'file');
  const folderSearch = await fx.api('GET', `/api/sessions/${id}/files?search=sr`);
  const folderMatch = folderSearch.value.results.find((result) => result.kind === 'path' && result.path === 'src');
  assert.equal(folderMatch.type, 'dir');
  const traversal = await fx.api('GET', `/api/sessions/${id}/file?path=${encodeURIComponent('../../outside.txt')}`);
  assert.equal(traversal.status, 400);
  assert.equal(traversal.value.error.code, 'desktop_path_invalid');
  const missing = await fx.api('GET', `/api/sessions/${id}/file?path=missing.md`);
  assert.equal(missing.status, 404);
});

test('workspace changes expose read-only git status, per-file diff, log, and NNA-recorded changes', async (t) => {
  const fx = await startWorkspaceFixture(t, {
    providerFactory: () => ({ async *stream() { yield { type: 'text', text: 'ok' }; yield { type: 'terminal' }; } }),
  });
  await writeFile(join(fx.projectDir, 'README.md'), '# Base\n');
  const git = (args) => spawnSync('git', args, { cwd: fx.projectDir, encoding: 'utf8' });
  assert.equal(git(['init', '-q']).status, 0);
  git(['config', 'user.email', 'desktop@example.test']);
  git(['config', 'user.name', 'Desktop Test']);
  git(['add', '.']);
  assert.equal(git(['commit', '-qm', 'initial commit']).status, 0);
  await writeFile(join(fx.projectDir, 'README.md'), '# Base\nAdded line\n');
  await writeFile(join(fx.projectDir, 'untracked.txt'), 'fresh\n');
  const id = fx.session.id;
  const changes = await fx.api('GET', `/api/sessions/${id}/changes`);
  assert.equal(changes.value.repository, true);
  const modified = changes.value.files.find((file) => file.path === 'README.md');
  assert.equal(modified.status, 'M');
  assert.equal(modified.additions, 1);
  const untracked = changes.value.files.find((file) => file.path === 'untracked.txt');
  assert.equal(untracked.status, '??');
  assert.equal(untracked.additions, 1);
  const diff = await fx.api('GET', `/api/sessions/${id}/git/diff?path=README.md`);
  assert.match(diff.value.diff, /\+Added line/u);
  const untrackedDiff = await fx.api('GET', `/api/sessions/${id}/git/diff?path=untracked.txt`);
  assert.equal(untrackedDiff.value.untracked, true);
  assert.match(untrackedDiff.value.diff, /\+fresh/u);
  const log = await fx.api('GET', `/api/sessions/${id}/git/log`);
  assert.equal(log.value.commits[0].subject, 'initial commit');
  const recorded = await fx.api('GET', `/api/sessions/${id}/recorded/diff?path=README.md`);
  assert.equal(recorded.status, 200);
});

test('streaming shell console runs through child_process and publishes output events', async (t) => {
  const children = [];
  const spawnProcess = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.written = [];
    child.stdin = {
      destroyed: false,
      write: (data) => child.written.push(data),
    };
    child.kill = () => {
      child.emit('close', 0, null);
    };
    children.push(child);
    return child;
  };
  const fx = await startWorkspaceFixture(t, { spawnProcess, platform: 'linux', providerFactory: () => ({ async *stream() { yield { type: 'text', text: 'ok' }; yield { type: 'terminal' }; } }) });
  const id = fx.session.id;
  const empty = await fx.api('GET', `/api/sessions/${id}/terminals`);
  assert.deepEqual(empty.value.terminals, []);
  const created = await fx.api('POST', `/api/sessions/${id}/terminals`);
  assert.equal(created.status, 201);
  const terminalId = created.value.terminal.id;
  assert.equal(children.length, 1);
  const events = [];
  const unsubscribe = fx.service.eventBus;
  const originalPublish = unsubscribe.publish.bind(unsubscribe);
  unsubscribe.publish = (type, payload) => {
    events.push({ type, payload });
    return originalPublish(type, payload);
  };
  await fx.api('POST', `/api/sessions/${id}/terminals/${terminalId}/input`, { data: 'echo hello\n' });
  assert.deepEqual(children[0].written, ['echo hello\n']);
  children[0].stdout.write('hello\n');
  const output = events.find((event) => event.type === 'terminal.output');
  assert.equal(output.payload.data, 'hello\n');
  const transcript = await fx.api('GET', `/api/sessions/${id}/terminals/${terminalId}`);
  assert.equal(transcript.value.terminal.buffer, 'hello\n');
  const stopped = await fx.api('POST', `/api/sessions/${id}/terminals/${terminalId}/stop`);
  assert.equal(stopped.status, 200);
  assert.equal((await fx.api('GET', `/api/sessions/${id}/terminals`)).value.terminals[0].status, 'stopped');
});
