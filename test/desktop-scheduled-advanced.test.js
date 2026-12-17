// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import {
  computeNextRunAt, sameSchedule, validateSchedule, validateTaskCheck,
} from '../src/desktop/service/scheduled-schedule.js';
import {
  appendCheckContext, checkOutcome, runScheduledCheck,
} from '../src/desktop/service/scheduled-check.js';
import { parseLoopMarkdown } from '../src/desktop/service/scheduled-loops.js';
import { scheduledBodyFromForm, scheduledFormFromTask } from '../src/desktop/client/js/actions-scheduled.js';
import { scheduleSummary, scheduledStatusSummary } from '../src/desktop/client/js/scheduled-format.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

async function createPaths(t) {
  const root = await createScratch('nna-desktop-scheduled-advanced-');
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

async function connect(t, paths, options = {}) {
  const provider = () => ({
    async *stream() {
      yield { type: 'text', text: 'Scheduled reply.' };
      yield { type: 'terminal' };
    },
  });
  const service = await startDesktopService({
    paths, port: 0, providerFactory: options.providerFactory ?? provider,
    engineClass: TypedSessionEngine,
    scheduledTasksPollMs: 25,
    ...options,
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
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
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

function baseTask(extra = {}) {
  return {
    name: 'Check task',
    prompt: 'Summarize the workspace.',
    schedule: { kind: 'interval', minutes: 60 },
    destination: { kind: 'chats' },
    ...extra,
  };
}

function localTime(year, month, day, hour, minute = 0, second = 0) {
  return new Date(year, month - 1, day, hour, minute, second, 0).getTime();
}

async function initGitRepo(directory) {
  execFileSync('git', ['init', '-q'], { cwd: directory });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: directory });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: directory });
  await writeFile(join(directory, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: directory });
  execFileSync('git', ['commit', '-q', '-m', 'Initial commit'], { cwd: directory });
}

test('cron schedules validate expressions and compute bounded local occurrences', () => {
  const from = localTime(2026, 1, 5, 10, 7, 30);
  const quarterly = validateSchedule({ kind: 'cron', cron: '*/15 * * * *' }, from);
  assert.equal(computeNextRunAt(quarterly, from), localTime(2026, 1, 5, 10, 15));
  const daily = validateSchedule({ kind: 'cron', cron: '0 9 * * *' }, localTime(2026, 1, 5, 10, 0));
  assert.equal(computeNextRunAt(daily, localTime(2026, 1, 5, 10, 0)), localTime(2026, 1, 6, 9));
  const domOrDow = validateSchedule({ kind: 'cron', cron: '0 12 1 * 0' }, localTime(2026, 1, 5, 10));
  assert.equal(computeNextRunAt(domOrDow, localTime(2026, 1, 5, 10)), localTime(2026, 1, 11, 12));
  const sunday = validateSchedule({ kind: 'cron', cron: '0 8 * * 7' }, localTime(2026, 1, 5, 10));
  assert.equal(computeNextRunAt(sunday, localTime(2026, 1, 5, 10)), localTime(2026, 1, 11, 8));
  assert.equal(sameSchedule(quarterly, { kind: 'cron', cron: '*/15 * * * *' }), true);
  assert.equal(sameSchedule(quarterly, { kind: 'cron', cron: '*/10 * * * *' }), false);
  for (const cron of ['0 9 * *', '60 * * * *', '* 24 * * *', '0 0 31 2 *', '*/0 * * * *']) {
    assert.throws(() => validateSchedule({ kind: 'cron', cron }, from), {
      code: 'desktop_scheduled_task_schedule_invalid',
    });
  }
  assert.equal(validateTaskCheck('  echo ok  '), 'echo ok');
  assert.equal(validateTaskCheck('   '), null);
  assert.throws(() => validateTaskCheck('x'.repeat(4001)), { code: 'desktop_scheduled_task_invalid' });
});

test('scheduled check runner and outcome helpers stay bounded', async () => {
  assert.deepEqual(checkOutcome({ exitCode: 0, stdout: '  context ready \n', stderr: '' }), {
    status: 'pass', context: 'context ready',
  });
  assert.equal(checkOutcome({ exitCode: 0, stdout: '  ', stderr: '' }).status, 'skipped');
  const skipped = checkOutcome({ exitCode: 1, stdout: '', stderr: 'line one\nline two' });
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.message, /exit 1/u);
  assert.match(skipped.message, /line two/u);
  const failed = checkOutcome({ exitCode: 2, stdout: '', stderr: 'boom' });
  assert.equal(failed.status, 'error');
  assert.match(failed.message, /exit 2/u);
  assert.match(checkOutcome({ timedOut: true }).message, /timed out/u);
  assert.match(checkOutcome({ error: new Error('spawn ENOENT') }).message, /Scheduled check failed/u);
  const fenced = appendCheckContext('Prompt', 'has ``` inside');
  assert.match(fenced, /````/u);
  assert.equal(appendCheckContext('Prompt', null), 'Prompt');
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter();
  child.stdout = stdout;
  child.stderr = stderr;
  child.pid = 4242;
  const promise = runScheduledCheck('echo ok', { spawnProcess: () => child, platform: 'linux' });
  stdout.emit('data', Buffer.from('ok'));
  stderr.emit('data', Buffer.from(''));
  child.emit('close', 0, null);
  const result = await promise;
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'ok');
  assert.equal(result.timedOut, false);
});

test('loop markdown parsing validates portable definitions', () => {
  const parsed = parseLoopMarkdown([
    '---',
    'name: "Repo digest"',
    "schedule: '*/30 * * * *'",
    'enabled: true',
    'model: fixture/fixture-model',
    'check: "test -d .git"',
    '---',
    'Summarize repository changes.',
  ].join('\n'));
  assert.equal(parsed.definition.name, 'Repo digest');
  assert.equal(parsed.definition.schedule.kind, 'cron');
  assert.equal(parsed.definition.schedule.cron, '*/30 * * * *');
  assert.equal(parsed.definition.enabled, true);
  assert.deepEqual(parsed.definition.model, { providerId: 'fixture', model: 'fixture-model' });
  assert.equal(parsed.definition.check, 'test -d .git');
  assert.equal(parsed.definition.prompt, 'Summarize repository changes.');
  assert.match(parsed.fingerprint, /^[a-f0-9]{64}$/u);
  assert.throws(() => parseLoopMarkdown('No frontmatter'), /frontmatter/u);
  assert.throws(() => parseLoopMarkdown('---\nname: Broken\nschedule: "0 9 * * *"\nenabled: maybe\n---\nBody'), /enabled/u);
});

test('existing-session target tasks submit through normal ingress and surface target failures', async (t) => {
  const { paths, projectDir } = await createPaths(t);
  const fx = await connect(t, paths);
  const project = await fx.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const projectId = project.value.project.id;
  const target = (await fx.api('POST', '/api/sessions', { destination: { kind: 'project', projectId } })).value.session;
  const created = await fx.api('POST', '/api/scheduled-tasks', baseTask({
    name: 'Target task', prompt: 'Follow up on the report.', targetSessionId: target.id,
  }));
  assert.equal(created.status, 201);
  const task = created.value.task;
  assert.equal(task.targetSessionId, target.id);
  assert.deepEqual(task.destination, { kind: 'project', projectId });
  const ran = await fx.api('POST', `/api/scheduled-tasks/${task.id}/run`, {});
  assert.equal(ran.status, 200);
  assert.equal(ran.value.task.lastStatus, 'sent');
  assert.equal(ran.value.task.lastSessionId, target.id);
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${target.id}/messages`);
    return messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.equal(finished.value.turns[0].prompt.content, 'Follow up on the report.');
  assert.equal(ran.value.task.history.length, 1);
  assert.equal(ran.value.task.history[0].status, 'sent');
  assert.equal(ran.value.task.history[0].sessionId, target.id);
  assert.equal(ran.value.task.history[0].trigger, 'manual');
  const missingTarget = await fx.api('POST', '/api/scheduled-tasks', baseTask({ name: 'Missing target', targetSessionId: 'ses_missing' }));
  assert.equal(missingTarget.status, 404);
  assert.equal(missingTarget.value.error.code, 'desktop_session_missing');
  const invalidTarget = await fx.api('POST', '/api/scheduled-tasks', baseTask({ name: 'Bad target', targetSessionId: 42 }));
  assert.equal(invalidTarget.status, 400);
  assert.equal(invalidTarget.value.error.code, 'desktop_scheduled_task_invalid');
  await fx.api('POST', `/api/sessions/${target.id}/archive`, { archived: true });
  const archivedSave = await fx.api('POST', '/api/scheduled-tasks', baseTask({ name: 'Archived target', targetSessionId: target.id }));
  assert.equal(archivedSave.status, 409);
  const archivedRun = await fx.api('POST', `/api/scheduled-tasks/${task.id}/run`, {});
  assert.equal(archivedRun.value.task.lastStatus, 'error');
  assert.match(archivedRun.value.task.lastError, /desktop_scheduled_task_target_archived/u);
  assert.equal(archivedRun.value.task.history.at(-1).status, 'error');
  await fx.api('POST', `/api/sessions/${target.id}/unarchive`, {});
  const removed = await fx.api('DELETE', `/api/sessions/${target.id}`);
  assert.equal(removed.status, 200);
  const missingRun = await fx.api('POST', `/api/scheduled-tasks/${task.id}/run`, {});
  assert.equal(missingRun.value.task.lastStatus, 'error');
  assert.match(missingRun.value.task.lastError, /desktop_session_missing/u);
});

test('existing-session target tasks report busy target sessions', async (t) => {
  const { paths, projectDir } = await createPaths(t);
  let release;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const provider = () => ({
    async *stream() {
      markStarted();
      await gate;
      yield { type: 'text', text: 'Done.' };
      yield { type: 'terminal' };
    },
  });
  const fx = await connect(t, paths, { providerFactory: provider });
  const project = await fx.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const target = (await fx.api('POST', '/api/sessions', {
    destination: { kind: 'project', projectId: project.value.project.id },
  })).value.session;
  assert.equal((await fx.api('POST', `/api/sessions/${target.id}/prompt`, { content: 'Busy now' })).status, 202);
  await started;
  const created = await fx.api('POST', '/api/scheduled-tasks', baseTask({ name: 'Busy target', targetSessionId: target.id }));
  const ran = await fx.api('POST', `/api/scheduled-tasks/${created.value.task.id}/run`, {});
  assert.equal(ran.value.task.lastStatus, 'error');
  assert.match(ran.value.task.lastError, /desktop_session_busy/u);
  assert.equal(ran.value.task.lastSessionId, null);
  release();
  await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${target.id}/messages`);
    return messages.value.session.status === 'idle' ? messages : null;
  });
});

test('pre-run shell checks pass context, skip runs, fail on errors, and use project directories', async (t) => {
  const { paths, projectDir } = await createPaths(t);
  const calls = [];
  const scheduledCheckRunner = async (command, options) => {
    calls.push({ command, cwd: options.cwd });
    if (command === 'context') return { exitCode: 0, stdout: 'context-ok\n', stderr: '' };
    if (command === 'skip-empty') return { exitCode: 0, stdout: ' ', stderr: '' };
    if (command === 'skip-one') return { exitCode: 1, stdout: '', stderr: 'nothing matched' };
    if (command === 'fail') return { exitCode: 2, stdout: '', stderr: 'boom' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const fx = await connect(t, paths, { scheduledCheckRunner });
  const project = await fx.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const projectId = project.value.project.id;
  const projectTask = (extra) => baseTask({
    destination: { kind: 'project', projectId },
    ...extra,
  });
  const contextTask = await fx.api('POST', '/api/scheduled-tasks', projectTask({ name: 'Context task', check: 'context' }));
  const ranContext = await fx.api('POST', `/api/scheduled-tasks/${contextTask.value.task.id}/run`, {});
  assert.equal(ranContext.value.task.lastStatus, 'sent');
  assert.equal(calls.at(-1).cwd, projectDir);
  const sessionId = ranContext.value.task.lastSessionId;
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    return messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.match(finished.value.turns[0].prompt.content, /Summarize the workspace\.\n\n```\ncontext-ok\n```/u);
  const countBefore = (await fx.api('GET', '/api/sessions')).value.sessions.length;
  const skippedEmpty = await fx.api('POST', '/api/scheduled-tasks', projectTask({ name: 'Empty check', check: 'skip-empty' }));
  const emptyRun = await fx.api('POST', `/api/scheduled-tasks/${skippedEmpty.value.task.id}/run`, {});
  assert.equal(emptyRun.value.task.lastStatus, 'skipped');
  assert.match(emptyRun.value.task.lastError, /no output/u);
  assert.equal(emptyRun.value.task.lastSessionId, null);
  const skippedOne = await fx.api('POST', '/api/scheduled-tasks', projectTask({ name: 'Exit one check', check: 'skip-one' }));
  const oneRun = await fx.api('POST', `/api/scheduled-tasks/${skippedOne.value.task.id}/run`, {});
  assert.equal(oneRun.value.task.lastStatus, 'skipped');
  assert.match(oneRun.value.task.lastError, /exit 1.*nothing matched/su);
  const failing = await fx.api('POST', '/api/scheduled-tasks', projectTask({ name: 'Failing check', check: 'fail' }));
  const failRun = await fx.api('POST', `/api/scheduled-tasks/${failing.value.task.id}/run`, {});
  assert.equal(failRun.value.task.lastStatus, 'error');
  assert.match(failRun.value.task.lastError, /exit 2.*boom/su);
  assert.equal((await fx.api('GET', '/api/sessions')).value.sessions.length, countBefore);
  const target = (await fx.api('POST', '/api/sessions', { destination: { kind: 'project', projectId } })).value.session;
  const targetTask = await fx.api('POST', '/api/scheduled-tasks', baseTask({
    name: 'Target check', targetSessionId: target.id, check: 'context',
  }));
  const targetRun = await fx.api('POST', `/api/scheduled-tasks/${targetTask.value.task.id}/run`, {});
  assert.equal(targetRun.value.task.lastStatus, 'sent');
  assert.equal(calls.at(-1).cwd, projectDir);
});

test('run history stays bounded, persists across restart, and client mapping covers advanced fields', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const created = await first.api('POST', '/api/scheduled-tasks', baseTask({ name: 'History task', schedule: { kind: 'cron', cron: '*/10 * * * *' } }));
  assert.equal(created.status, 201);
  const taskId = created.value.task.id;
  assert.equal(created.value.task.schedule.kind, 'cron');
  for (let index = 0; index < 12; index += 1) {
    const ran = await first.api('POST', `/api/scheduled-tasks/${taskId}/run`, {});
    assert.equal(ran.value.task.lastStatus, 'sent');
  }
  const listed = (await first.api('GET', `/api/scheduled-tasks/${taskId}`)).value.task;
  assert.equal(listed.history.length, 10);
  assert.equal(listed.history.every((entry) => entry.status === 'sent' && entry.trigger === 'manual'), true);
  await first.service.close();
  const second = await connect(t, paths);
  const reloaded = (await second.api('GET', `/api/scheduled-tasks/${taskId}`)).value.task;
  assert.equal(reloaded.history.length, 10);
  assert.equal(reloaded.schedule.cron, '*/10 * * * *');
  const task = {
    id: 'sch_a', name: 'Check', prompt: 'Prompt',
    schedule: { kind: 'cron', cron: '*/15 * * * *' },
    destination: { kind: 'chats' }, targetSessionId: 'ses_target', check: 'test -f README.md',
    model: { providerId: 'fixture', model: 'fixture-model' }, reviewPosture: 'auto-review', enabled: true,
    nextRunAt: Date.now() + 600_000, lastRunAt: 1_700_000_000_000, lastStatus: 'skipped', lastError: null,
  };
  const form = scheduledFormFromTask(task);
  const body = scheduledBodyFromForm(form);
  assert.deepEqual(body.schedule, task.schedule);
  assert.equal(body.targetSessionId, 'ses_target');
  assert.equal(body.check, 'test -f README.md');
  const worktreeForm = scheduledFormFromTask({
    ...task, schedule: { kind: 'interval', minutes: 60 }, targetSessionId: null,
    destination: { kind: 'project', projectId: 'project_a' }, runInWorktree: true,
  });
  assert.equal(worktreeForm.runInWorktree, true);
  assert.equal(scheduledBodyFromForm(worktreeForm).runInWorktree, true);
  const targetWorktreeForm = { ...worktreeForm, targetSessionId: 'ses_target' };
  assert.equal(scheduledBodyFromForm(targetWorktreeForm).runInWorktree, false);
  assert.equal(scheduleSummary(task.schedule), 'Cron · */15 * * * *');
  assert.match(scheduledStatusSummary(task), /Skipped/u);
  assert.throws(() => scheduledBodyFromForm({ ...form, scheduleKind: 'cron', cron: 'bad expr' }), {
    message: /five fields/u,
  });
  const newForm = scheduledFormFromTask({ ...task, targetSessionId: null, check: null, schedule: { kind: 'interval', minutes: 30 } });
  const newBody = scheduledBodyFromForm(newForm);
  assert.equal(newBody.targetSessionId, null);
  assert.equal(newBody.check, null);
});

test('markdown loop files discover with local approval, persist approval, and follow file changes', async (t) => {
  const { paths, projectDir } = await createPaths(t);
  const calls = [];
  const scheduledCheckRunner = async (command, options) => {
    calls.push({ command, cwd: options.cwd });
    return { exitCode: 0, stdout: 'loop-check-ok\n', stderr: '' };
  };
  const first = await connect(t, paths, { scheduledCheckRunner });
  const project = await first.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const projectId = project.value.project.id;
  const loopDir = join(projectDir, '.agents', 'loops');
  await mkdir(loopDir, { recursive: true });
  const loopFile = join(loopDir, 'daily.md');
  const loopText = (prompt, extra = '') => [
    '---',
    'name: Repo digest',
    'schedule: "*/30 * * * *"',
    'enabled: true',
    'model: fixture/fixture-model',
    'check: "test -d .git"',
    extra,
    '---',
    prompt,
  ].filter((line, index) => line !== '' || index < 7).join('\n');
  await writeFile(loopFile, loopText('Summarize repository changes.'));
  const listed = await first.api('GET', '/api/scheduled-tasks');
  const loop = listed.value.tasks.find((item) => item.name === 'Repo digest');
  assert.ok(loop);
  assert.equal(loop.loopScope, 'project');
  assert.equal(loop.loopApproval, 'required');
  assert.equal(loop.enabled, false);
  assert.equal(loop.nextRunAt, null);
  assert.deepEqual(loop.destination, { kind: 'project', projectId });
  assert.equal(loop.schedule.kind, 'cron');
  assert.equal(loop.schedule.cron, '*/30 * * * *');
  assert.equal(loop.check, 'test -d .git');
  assert.deepEqual(loop.model, { providerId: 'fixture', model: 'fixture-model' });
  const unapprovedRun = await first.api('POST', `/api/scheduled-tasks/${loop.id}/run`, {});
  assert.equal(unapprovedRun.value.task.lastStatus, 'error');
  assert.match(unapprovedRun.value.task.lastError, /loop_unapproved/u);
  assert.equal(calls.length, 0);
  const enabled = await first.api('PATCH', `/api/scheduled-tasks/${loop.id}`, { enabled: true });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.value.task.enabled, true);
  assert.equal(enabled.value.task.loopApproval, null);
  assert.ok(enabled.value.task.nextRunAt > 0);
  assert.match(await readFile(loopFile, 'utf8'), /enabled: true/u);
  const ran = await first.api('POST', `/api/scheduled-tasks/${loop.id}/run`, {});
  assert.equal(ran.value.task.lastStatus, 'sent');
  assert.equal(calls.at(-1).cwd, projectDir);
  const finished = await waitFor(async () => {
    const messages = await first.api('GET', `/api/sessions/${ran.value.task.lastSessionId}/messages`);
    return messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.match(finished.value.turns[0].prompt.content, /Summarize repository changes\./u);
  assert.match(finished.value.turns[0].prompt.content, /loop-check-ok/u);
  await writeFile(loopFile, loopText('Updated digest prompt.'));
  const outdated = (await first.api('GET', `/api/scheduled-tasks/${loop.id}`)).value.task;
  assert.equal(outdated.loopApproval, 'outdated');
  assert.equal(outdated.enabled, false);
  assert.equal(outdated.nextRunAt, null);
  const reapproved = await first.api('PATCH', `/api/scheduled-tasks/${loop.id}`, { enabled: true });
  assert.equal(reapproved.value.task.enabled, true);
  assert.equal(reapproved.value.task.loopApproval, null);
  await first.service.close();
  const second = await connect(t, paths, { scheduledCheckRunner });
  const persisted = (await second.api('GET', `/api/scheduled-tasks/${loop.id}`)).value.task;
  assert.equal(persisted.enabled, true);
  assert.equal(persisted.loopApproval, null);
  const brokenFile = join(loopDir, 'broken.md');
  await writeFile(brokenFile, '---\nname: Broken\n---\nBody');
  const userLoopDir = join(paths.desktop, 'loops');
  await mkdir(userLoopDir, { recursive: true });
  await writeFile(join(userLoopDir, 'personal.md'), [
    '---', 'name: Personal loop', 'schedule: "0 6 * * *"', 'enabled: true',
    '---', 'Personal prompt.',
  ].join('\n'));
  const combined = await second.api('GET', '/api/scheduled-tasks');
  const names = combined.value.tasks.map((task) => task.name).sort();
  assert.deepEqual(names, ['Personal loop', 'Repo digest']);
  const personal = combined.value.tasks.find((task) => task.name === 'Personal loop');
  assert.equal(personal.loopScope, 'user');
  assert.equal(personal.enabled, true);
  assert.equal(personal.loopApproval, null);
  const paused = await second.api('PATCH', `/api/scheduled-tasks/${loop.id}`, { enabled: false });
  assert.equal(paused.value.task.enabled, false);
  assert.match(await readFile(loopFile, 'utf8'), /enabled: false/u);
  const removed = await second.api('DELETE', `/api/scheduled-tasks/${loop.id}`);
  assert.equal(removed.status, 200);
  const afterDelete = await second.api('GET', '/api/scheduled-tasks');
  assert.deepEqual(afterDelete.value.tasks.map((task) => task.name), ['Personal loop']);
});

test('worktree isolation creates a managed worktree and cleans it up after the turn settles', async (t) => {
  const { paths, projectDir } = await createPaths(t);
  await initGitRepo(projectDir);
  const fx = await connect(t, paths, { scheduledWorktreeCleanupTimeoutMs: 5000 });
  const project = await fx.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const projectId = project.value.project.id;
  const chatsWorktree = await fx.api('POST', '/api/scheduled-tasks', baseTask({ name: 'Chats worktree', runInWorktree: true }));
  assert.equal(chatsWorktree.status, 400);
  assert.equal(chatsWorktree.value.error.code, 'desktop_scheduled_task_invalid');
  const target = (await fx.api('POST', '/api/sessions', { destination: { kind: 'project', projectId } })).value.session;
  const targetWorktree = await fx.api('POST', '/api/scheduled-tasks', baseTask({
    name: 'Target worktree', targetSessionId: target.id, runInWorktree: true,
  }));
  assert.equal(targetWorktree.status, 400);
  const badType = await fx.api('POST', '/api/scheduled-tasks', baseTask({
    name: 'Bad worktree', destination: { kind: 'project', projectId }, runInWorktree: 'yes',
  }));
  assert.equal(badType.status, 400);
  const created = await fx.api('POST', '/api/scheduled-tasks', baseTask({
    name: 'Isolated run', destination: { kind: 'project', projectId }, runInWorktree: true,
  }));
  assert.equal(created.status, 201);
  assert.equal(created.value.task.runInWorktree, true);
  const ran = await fx.api('POST', `/api/scheduled-tasks/${created.value.task.id}/run`, {});
  assert.equal(ran.value.task.lastStatus, 'sent');
  const sessionId = ran.value.task.lastSessionId;
  const cleaned = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    const session = messages.value.session;
    if (session.worktree !== null || session.directory !== projectDir) return null;
    return messages.value;
  }, 8000);
  assert.equal(cleaned.session.worktree, null);
  assert.equal(cleaned.session.directory, projectDir);
  assert.match(cleaned.turns[0].finalAnswer.content, /Scheduled reply/u);
  let worktreeGone = false;
  try {
    await stat(join(paths.desktopWorktrees, sessionId));
  } catch (error) {
    worktreeGone = error?.code === 'ENOENT';
  }
  assert.equal(worktreeGone, true);
});
