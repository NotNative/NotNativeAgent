// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { computeNextRunAt, validateSchedule } from '../src/desktop/service/scheduled-schedule.js';
import { scheduledBodyFromForm, scheduledFormFromTask } from '../src/desktop/client/js/actions-scheduled.js';
import { scheduleSummary, scheduledStatusSummary } from '../src/desktop/client/js/scheduled-format.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

async function createPaths(t) {
  const root = await createScratch('nna-desktop-scheduled-');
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

function intervalTask(extra = {}) {
  return {
    name: 'Daily check',
    prompt: 'Summarize the workspace.',
    schedule: { kind: 'interval', minutes: 60 },
    destination: { kind: 'chats' },
    ...extra,
  };
}

test('schedule validation and next-run computation stay bounded', () => {
  const now = Date.UTC(2026, 0, 5, 10, 0, 0);
  assert.equal(computeNextRunAt(validateSchedule({ kind: 'interval', minutes: 15 }, now), now), now + 900_000);
  assert.equal(computeNextRunAt(validateSchedule({ kind: 'once', at: now + 5000 }, now), now), now + 5000);
  assert.throws(() => validateSchedule({ kind: 'once', at: now }, now, { requireFuture: true }), {
    code: 'desktop_scheduled_task_schedule_invalid',
  });
  assert.throws(() => validateSchedule({ kind: 'interval', minutes: 0 }, now), {
    code: 'desktop_scheduled_task_schedule_invalid',
  });
  assert.throws(() => validateSchedule({ kind: 'daily', time: '25:00' }, now), {
    code: 'desktop_scheduled_task_schedule_invalid',
  });
  const daily = validateSchedule({ kind: 'daily', time: '09:30' }, now);
  const next = computeNextRunAt(daily, now);
  const date = new Date(next);
  assert.equal(date.getHours(), 9);
  assert.equal(date.getMinutes(), 30);
  assert.ok(next > now);
});

test('desktop scheduled task endpoints validate input, persist CRUD, and require auth', async (t) => {
  const { paths, projectDir } = await createPaths(t);
  const fx = await connect(t, paths);
  const project = await fx.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const unauthenticated = await fetch(`${fx.base}/api/scheduled-tasks`);
  assert.equal(unauthenticated.status, 401);
  const created = await fx.api('POST', '/api/scheduled-tasks', intervalTask({
    destination: { kind: 'project', projectId: project.value.project.id },
    reviewPosture: 'unattended',
  }));
  assert.equal(created.status, 201);
  const task = created.value.task;
  assert.equal(task.name, 'Daily check');
  assert.equal(task.enabled, true);
  assert.equal(task.nextRunAt, task.createdAt + 3_600_000);
  assert.equal(task.reviewPosture, 'unattended');
  assert.equal(task.lastStatus, 'never');
  const listed = await fx.api('GET', '/api/scheduled-tasks');
  assert.equal(listed.value.tasks.length, 1);
  assert.equal((await fx.api('GET', `/api/scheduled-tasks/${task.id}`)).value.task.id, task.id);
  const paused = await fx.api('PATCH', `/api/scheduled-tasks/${task.id}`, { enabled: false });
  assert.equal(paused.value.task.enabled, false);
  assert.equal(paused.value.task.nextRunAt, null);
  const renamed = await fx.api('PATCH', `/api/scheduled-tasks/${task.id}`, {
    name: 'Renamed check', enabled: true, schedule: { kind: 'daily', time: '07:15' },
  });
  assert.equal(renamed.value.task.name, 'Renamed check');
  assert.equal(renamed.value.task.schedule.kind, 'daily');
  assert.ok(renamed.value.task.nextRunAt > renamed.value.task.updatedAt);
  const invalidPaths = [
    [{ ...intervalTask(), name: 'x'.repeat(81) }, 'desktop_scheduled_task_invalid'],
    [{ ...intervalTask(), prompt: 'x'.repeat(20_001) }, 'desktop_scheduled_task_invalid'],
    [{ ...intervalTask(), schedule: { kind: 'interval', minutes: 10_081 } }, 'desktop_scheduled_task_schedule_invalid'],
    [{ ...intervalTask(), extra: true }, 'desktop_scheduled_task_invalid'],
    [{ ...intervalTask(), destination: { kind: 'project', projectId: 'missing' } }, 'desktop_project_missing'],
  ];
  for (const [body, code] of invalidPaths) {
    const response = await fx.api('POST', '/api/scheduled-tasks', body);
    assert.equal(response.status >= 400, true);
    assert.equal(response.value.error.code, code);
  }
  const wrongMethod = await fx.api('PUT', `/api/scheduled-tasks/${task.id}`, {});
  assert.equal(wrongMethod.status, 405);
  const missing = await fx.api('GET', '/api/scheduled-tasks/sch_missing');
  assert.equal(missing.status, 404);
  const removed = await fx.api('DELETE', `/api/scheduled-tasks/${task.id}`);
  assert.equal(removed.status, 200);
  assert.equal((await fx.api('GET', '/api/scheduled-tasks')).value.tasks.length, 0);
});

test('run now creates a normal session, submits the prompt, and records failure paths', async (t) => {
  const { paths, projectDir } = await createPaths(t);
  const fx = await connect(t, paths);
  const project = await fx.api('POST', '/api/projects', { directory: projectDir, name: 'Demo' });
  const created = await fx.api('POST', '/api/scheduled-tasks', intervalTask({
    destination: { kind: 'project', projectId: project.value.project.id },
    model: { providerId: 'fixture', model: 'fixture-model' },
    reviewPosture: 'unattended',
  }));
  const task = created.value.task;
  const ran = await fx.api('POST', `/api/scheduled-tasks/${task.id}/run`, {});
  assert.equal(ran.status, 200);
  assert.equal(ran.value.task.lastStatus, 'sent');
  assert.ok(ran.value.task.lastSessionId);
  assert.ok(ran.value.task.lastRunAt > 0);
  const sessionId = ran.value.task.lastSessionId;
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    return messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.equal(finished.value.session.title, 'Daily check');
  assert.equal(finished.value.session.reviewPosture, 'unattended');
  assert.equal(finished.value.session.directory, projectDir);
  assert.equal(finished.value.turns[0].prompt.content, 'Summarize the workspace.');
  assert.equal(finished.value.turns[0].finalAnswer.content, 'Scheduled reply.');
  const removeProject = await fx.api('DELETE', `/api/projects/${project.value.project.id}`);
  assert.equal(removeProject.status, 200);
  const failed = await fx.api('POST', `/api/scheduled-tasks/${task.id}/run`, {});
  assert.equal(failed.status, 200);
  assert.equal(failed.value.task.lastStatus, 'error');
  assert.match(failed.value.task.lastError, /desktop_project_missing/u);
  assert.equal(failed.value.task.lastSessionId, null);
  const missingRun = await fx.api('POST', '/api/scheduled-tasks/sch_missing/run', {});
  assert.equal(missingRun.status, 404);
});

test('due runs dispatch once, advance recurring schedules, and pause one-time tasks', async (t) => {
  const { paths } = await createPaths(t);
  let now = 1_700_000_000_000;
  const fx = await connect(t, paths, { clock: () => now });
  const recurring = await fx.api('POST', '/api/scheduled-tasks', intervalTask({ schedule: { kind: 'interval', minutes: 5 } }));
  const oneTime = await fx.api('POST', '/api/scheduled-tasks', intervalTask({
    name: 'Once check', prompt: 'One time prompt.', schedule: { kind: 'once', at: now + 60_000 },
  }));
  const recurringTask = recurring.value.task;
  const oneTimeTask = oneTime.value.task;
  assert.equal(recurringTask.nextRunAt, now + 300_000);
  assert.equal(oneTimeTask.nextRunAt, now + 60_000);
  now += 60_000;
  const sentOnce = await waitFor(async () => {
    const list = await fx.api('GET', '/api/scheduled-tasks');
    const task = list.value.tasks.find((item) => item.id === oneTimeTask.id);
    return task?.lastStatus === 'sent' ? task : null;
  });
  assert.equal(sentOnce.enabled, false);
  assert.equal(sentOnce.nextRunAt, null);
  assert.ok(sentOnce.lastSessionId);
  const recurringBefore = (await fx.api('GET', `/api/scheduled-tasks/${recurringTask.id}`)).value.task;
  assert.equal(recurringBefore.lastStatus, 'never');
  now += 240_000;
  const sentRecurring = await waitFor(async () => {
    const response = await fx.api('GET', `/api/scheduled-tasks/${recurringTask.id}`);
    return response.value.task.lastStatus === 'sent' ? response.value.task : null;
  });
  assert.equal(sentRecurring.nextRunAt, now + 300_000);
  assert.ok(sentRecurring.lastSessionId);
  const sessions = await fx.api('GET', '/api/sessions');
  assert.equal(sessions.value.sessions.length, 2);
  const finished = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sentRecurring.lastSessionId}/messages`);
    return messages.value.turns[0]?.finalAnswer ? messages : null;
  });
  assert.equal(finished.value.turns[0].prompt.content, 'Summarize the workspace.');
  await fx.api('PATCH', `/api/scheduled-tasks/${recurringTask.id}`, { enabled: false });
  now += 600_000;
  await new Promise((resolve) => setTimeout(resolve, 100));
  const paused = await fx.api('GET', `/api/scheduled-tasks/${recurringTask.id}`);
  assert.equal(paused.value.task.lastStatus, 'sent');
  assert.equal(paused.value.task.lastSessionId, sentRecurring.lastSessionId);
  const manual = await fx.api('POST', `/api/scheduled-tasks/${recurringTask.id}/run`, {});
  assert.equal(manual.value.task.lastStatus, 'sent');
  assert.notEqual(manual.value.task.lastSessionId, sentRecurring.lastSessionId);
});

test('scheduled tasks survive restart and recover a stale running state', async (t) => {
  const { paths } = await createPaths(t);
  const start = 1_700_000_000_000;
  const first = await connect(t, paths, { clock: () => start });
  const created = await first.api('POST', '/api/scheduled-tasks', intervalTask({
    schedule: { kind: 'interval', minutes: 30 },
  }));
  const taskId = created.value.task.id;
  const nextRunAt = created.value.task.nextRunAt;
  await first.service.close();
  const beforeDue = nextRunAt - 1000;
  const second = await connect(t, paths, { clock: () => beforeDue });
  const listed = await second.api('GET', '/api/scheduled-tasks');
  assert.equal(listed.value.tasks.length, 1);
  assert.equal(listed.value.tasks[0].id, taskId);
  assert.equal(listed.value.tasks[0].nextRunAt, nextRunAt);
  await second.service.close();
  const stored = JSON.parse(await readFile(paths.desktopScheduledTasks, 'utf8'));
  stored.tasks[0].lastStatus = 'running';
  stored.tasks[0].lastError = null;
  await writeFile(paths.desktopScheduledTasks, `${JSON.stringify(stored, null, 2)}\n`);
  let restartClock = beforeDue;
  const third = await connect(t, paths, { clock: () => restartClock });
  const recovered = (await third.api('GET', `/api/scheduled-tasks/${taskId}`)).value.task;
  assert.equal(recovered.lastStatus, 'error');
  assert.match(recovered.lastError, /stopped before the run finished/u);
  restartClock = nextRunAt + 1000;
  const sent = await waitFor(async () => {
    const response = await third.api('GET', `/api/scheduled-tasks/${taskId}`);
    return response.value.task.lastStatus === 'sent' ? response.value.task : null;
  });
  assert.ok(sent.lastSessionId);
  assert.equal(sent.nextRunAt, restartClock + 1_800_000);
  await third.service.close();
});

test('scheduled task client form mapping and summaries stay round-trip safe', () => {
  const task = {
    id: 'sch_a',
    name: 'Check',
    prompt: 'Prompt',
    schedule: { kind: 'once', at: Date.now() + 3_600_000 },
    destination: { kind: 'project', projectId: 'project_a' },
    model: { providerId: 'fixture', model: 'fixture-model' },
    reviewPosture: 'auto-review',
    enabled: true,
    nextRunAt: Date.now() + 3_600_000,
    lastRunAt: 1_700_000_000_000,
    lastStatus: 'sent',
    lastError: null,
  };
  const form = scheduledFormFromTask(task);
  const body = scheduledBodyFromForm(form);
  assert.deepEqual(body.destination, task.destination);
  assert.deepEqual(body.model, task.model);
  assert.equal(body.schedule.kind, 'once');
  assert.equal(Math.abs(body.schedule.at - task.schedule.at) < 60_000, true);
  assert.equal(scheduleSummary({ kind: 'interval', minutes: 120 }), 'Every 2 hours');
  assert.equal(scheduleSummary({ kind: 'daily', time: '09:00' }), 'Daily at 09:00');
  assert.match(scheduledStatusSummary(task), /Sent/u);
  assert.throws(() => scheduledBodyFromForm({ ...form, scheduleKind: 'interval', minutes: '0' }), {
    message: /between 1 and 10080/u,
  });
});
