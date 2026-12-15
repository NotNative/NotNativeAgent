// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';
import { isReviewPosture } from '../../review-posture.js';
import { normalizeModel } from './session-create.js';
import {
  computeNextRunAt,
  MAX_TASK_NAME,
  MAX_TASK_PROMPT,
  sameSchedule,
  validateSchedule,
  validateTaskName,
  validateTaskPrompt,
} from './scheduled-schedule.js';

const MAX_TASKS = 200;
const MAX_FILE_BYTES = 4_194_304;
const DEFAULT_POLL_MS = 30_000;
const MAX_ERROR_LENGTH = 1_000;
const ALLOWED_FIELDS = new Set(['name', 'prompt', 'schedule', 'destination', 'model', 'reviewPosture', 'enabled']);
const LAST_STATUSES = new Set(['never', 'running', 'sent', 'error']);

export class DesktopScheduledTasks {
  #tail = Promise.resolve();
  #timer = null;
  #activeTick = null;
  tickError = null;

  constructor(options) {
    this.path = options.path;
    this.clock = options.clock ?? (() => Date.now());
    this.pollMs = Number.isSafeInteger(options.pollMs) && options.pollMs >= 10 ? options.pollMs : DEFAULT_POLL_MS;
    this.projects = options.projects;
    this.host = options.host;
    this.createSession = options.createSession;
    this.eventBus = options.eventBus;
    this.tasks = [];
  }

  async initialize() {
    await this.#load();
    return this;
  }

  start() {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => this.#runTick(), this.pollMs);
    this.#timer.unref?.();
  }

  async stop() {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#activeTick) await this.#activeTick;
  }

  list() {
    return this.tasks.map(copyTask);
  }

  get(id) {
    const task = this.tasks.find((item) => item.id === id);
    if (!task) throw new ContractError('desktop_scheduled_task_missing', 'scheduled task was not found');
    return copyTask(task);
  }

  async create(body) {
    requireBodyFields(body, true);
    const now = this.clock();
    const task = await this.#mutate(() => this.#createTask(body, now));
    this.#publish(task.id);
    return copyTask(task);
  }

  async update(id, body) {
    requireBodyFields(body, false);
    const now = this.clock();
    const updated = await this.#mutate(() => this.#updateTask(id, body, now));
    this.#publish(updated.id);
    return copyTask(updated);
  }

  async remove(id) {
    const removed = await this.#mutate(() => {
      const index = this.tasks.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_scheduled_task_missing', 'scheduled task was not found');
      if (this.tasks[index].lastStatus === 'running') {
        throw new ContractError('desktop_scheduled_task_busy', 'scheduled task is running and cannot be deleted');
      }
      const [task] = this.tasks.splice(index, 1);
      return this.#save().then(() => copyTask(task));
    });
    this.#publish(removed.id);
    return removed;
  }

  async runNow(id) {
    const result = await this.#execute(id, true);
    return result ?? this.get(id);
  }

  async tick() {
    const now = this.clock();
    const due = this.tasks
      .filter((task) => task.enabled && task.nextRunAt !== null && task.nextRunAt <= now && task.lastStatus !== 'running')
      .slice(0, MAX_TASKS);
    for (const task of due) {
      try {
        await this.#execute(task.id, false);
      } catch (error) {
        this.tickError = boundedError(error);
      }
    }
  }

  #runTick() {
    if (this.#activeTick) return;
    this.#activeTick = this.tick()
      .catch((error) => {
        this.tickError = boundedError(error);
      })
      .finally(() => {
        this.#activeTick = null;
      });
  }

  async #createTask(body, now) {
    if (this.tasks.length >= MAX_TASKS) {
      throw new ContractError('desktop_scheduled_tasks_capacity', 'scheduled task limit reached', false, { httpStatus: 429 });
    }
    const schedule = validateSchedule(body.schedule, now, { requireFuture: true });
    const enabled = validateEnabled(body.enabled ?? true);
    const task = Object.freeze({
      id: newId('sch'),
      name: validateTaskName(body.name),
      prompt: validateTaskPrompt(body.prompt),
      schedule,
      destination: validateDestination(body.destination ?? { kind: 'chats' }, this.projects, true),
      model: normalizeModel(body.model ?? null),
      reviewPosture: validatePosture(body.reviewPosture ?? 'auto-review'),
      enabled,
      createdAt: now,
      updatedAt: now,
      nextRunAt: enabled ? computeNextRunAt(schedule, now) : null,
      lastRunAt: null,
      lastStatus: 'never',
      lastError: null,
      lastSessionId: null,
    });
    this.tasks.push(task);
    await this.#save();
    return task;
  }

  async #updateTask(id, body, now) {
    const index = this.tasks.findIndex((item) => item.id === id);
    if (index < 0) throw new ContractError('desktop_scheduled_task_missing', 'scheduled task was not found');
    const prior = this.tasks[index];
    const next = { ...prior };
    if (Object.hasOwn(body, 'name')) next.name = validateTaskName(body.name);
    if (Object.hasOwn(body, 'prompt')) next.prompt = validateTaskPrompt(body.prompt);
    if (Object.hasOwn(body, 'destination')) {
      next.destination = validateDestination(body.destination, this.projects, true);
    }
    if (Object.hasOwn(body, 'model')) next.model = normalizeModel(body.model);
    if (Object.hasOwn(body, 'reviewPosture')) next.reviewPosture = validatePosture(body.reviewPosture);
    if (Object.hasOwn(body, 'schedule')) {
      const candidate = validateSchedule(body.schedule, now);
      const unchanged = sameSchedule(candidate, prior.schedule);
      if (!unchanged && candidate.kind === 'once' && candidate.at <= now) {
        throw new ContractError('desktop_scheduled_task_schedule_invalid', 'once schedule must be in the future');
      }
      next.schedule = candidate;
      if (!unchanged) next.nextRunAt = next.enabled ? computeNextRunAt(next.schedule, now) : null;
    }
    if (Object.hasOwn(body, 'enabled')) {
      const enabled = validateEnabled(body.enabled);
      if (enabled && next.nextRunAt === null) next.nextRunAt = computeNextRunAt(next.schedule, now);
      if (!enabled) next.nextRunAt = null;
      next.enabled = enabled;
    }
    next.updatedAt = now;
    const frozen = Object.freeze(next);
    this.tasks[index] = frozen;
    await this.#save();
    return frozen;
  }

  async #execute(id, manual) {
    const now = this.clock();
    const claimed = await this.#claimRun(id, manual, now);
    if (!claimed) return null;
    this.#publish(claimed.id);
    let outcome;
    try {
      const session = await this.createSession({
        destination: claimed.destination,
        title: claimed.name,
        model: claimed.model,
        reviewPosture: claimed.reviewPosture,
      });
      const submitted = await this.host.submitPrompt(session.id, { content: claimed.prompt });
      if (submitted?.accepted === false) {
        throw new ContractError('desktop_scheduled_task_rejected', 'scheduled prompt was not accepted');
      }
      outcome = { lastStatus: 'sent', lastSessionId: session.id, lastError: null };
    } catch (error) {
      outcome = { lastStatus: 'error', lastSessionId: null, lastError: boundedError(error) };
    }
    return this.#finishRun(id, outcome);
  }

  #claimRun(id, manual, now) {
    return this.#mutate(() => {
      const index = this.tasks.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_scheduled_task_missing', 'scheduled task was not found');
      const task = this.tasks[index];
      if (task.lastStatus === 'running') {
        if (manual) throw new ContractError('desktop_scheduled_task_busy', 'scheduled task is already running');
        return null;
      }
      if (!manual && (!task.enabled || task.nextRunAt === null || task.nextRunAt > now)) return null;
      const next = {
        ...task,
        lastRunAt: now,
        lastStatus: 'running',
        lastError: null,
        lastSessionId: null,
        updatedAt: now,
      };
      if (!manual && task.schedule.kind === 'once') {
        next.nextRunAt = null;
        next.enabled = false;
      } else if (!manual) {
        next.nextRunAt = computeNextRunAt(task.schedule, now);
      }
      const frozen = Object.freeze(next);
      this.tasks[index] = frozen;
      return this.#save().then(() => frozen);
    });
  }

  #finishRun(id, outcome) {
    return this.#mutate(async () => {
      const index = this.tasks.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_scheduled_task_missing', 'scheduled task was not found');
      const next = Object.freeze({ ...this.tasks[index], ...outcome, updatedAt: this.clock() });
      this.tasks[index] = next;
      await this.#save();
      return copyTask(next);
    }).then((finished) => {
      this.#publish(finished.id);
      return finished;
    });
  }

  #mutate(operation) {
    const task = this.#tail.then(operation);
    this.#tail = task.catch(() => undefined);
    return task;
  }

  #publish(taskId) {
    this.eventBus?.publish('scheduled.changed', { taskId });
  }

  async #load() {
    let bytes;
    try {
      bytes = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.tasks = [];
        return;
      }
      throw error;
    }
    if (Buffer.byteLength(bytes, 'utf8') > MAX_FILE_BYTES) {
      throw new ContractError('desktop_scheduled_tasks_invalid', 'scheduled task store exceeds its bound');
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw new ContractError('desktop_scheduled_tasks_invalid', 'scheduled task store is not valid JSON');
    }
    if (!value || value.version !== 1 || !Array.isArray(value.tasks) || value.tasks.length > MAX_TASKS) {
      throw new ContractError('desktop_scheduled_tasks_invalid', 'scheduled task store has an invalid shape');
    }
    let recovered = false;
    this.tasks = value.tasks.map((task) => validateStoredTask(task, this.clock())).map((task) => {
      if (task.lastStatus !== 'running') return Object.freeze(task);
      recovered = true;
      return Object.freeze({
        ...task,
        lastStatus: 'error',
        lastError: 'The service stopped before the run finished.',
        updatedAt: this.clock(),
      });
    });
    if (recovered) await this.#save();
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(temporary, `${JSON.stringify({ version: 1, tasks: this.tasks }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

function requireBodyFields(body, required) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError('desktop_scheduled_task_invalid', 'task body must be an object');
  }
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new ContractError('desktop_scheduled_task_invalid', 'task body requires at least one field');
  }
  if (keys.some((key) => !ALLOWED_FIELDS.has(key))) {
    throw new ContractError('desktop_scheduled_task_invalid', 'task body contains an unknown field');
  }
  if (required && (!Object.hasOwn(body, 'name') || !Object.hasOwn(body, 'prompt') || !Object.hasOwn(body, 'schedule'))) {
    throw new ContractError('desktop_scheduled_task_invalid', 'task requires name, prompt, and schedule');
  }
}

function validateEnabled(value) {
  if (typeof value !== 'boolean') {
    throw new ContractError('desktop_scheduled_task_invalid', 'task enabled must be boolean');
  }
  return value;
}

function validatePosture(value) {
  if (typeof value !== 'string' || !isReviewPosture(value)) {
    throw new ContractError('review_posture_invalid', 'review posture is invalid');
  }
  return value;
}

function validateDestination(value, projects, checkProject) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_destination_invalid', 'session destination is invalid');
  }
  if (value.kind === 'chats') return Object.freeze({ kind: 'chats' });
  if (value.kind === 'project' && typeof value.projectId === 'string' && value.projectId.length > 0) {
    if (checkProject) projects.get(value.projectId);
    return Object.freeze({ kind: 'project', projectId: value.projectId });
  }
  throw new ContractError('desktop_destination_invalid', 'session destination is invalid');
}

function validateStoredTask(value, now) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored scheduled task is invalid');
  }
  if (typeof value.id !== 'string' || !value.id || value.id.length > 128) {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored scheduled task id is invalid');
  }
  if (typeof value.enabled !== 'boolean') {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored scheduled task enabled flag is invalid');
  }
  return {
    id: value.id,
    name: validateTaskName(value.name),
    prompt: validateTaskPrompt(value.prompt),
    schedule: validateSchedule(value.schedule),
    destination: validateDestination(value.destination, null, false),
    model: normalizeModel(value.model ?? null),
    reviewPosture: validatePosture(value.reviewPosture ?? 'auto-review'),
    enabled: value.enabled,
    createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : now,
    updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : now,
    nextRunAt: Number.isSafeInteger(value.nextRunAt) ? value.nextRunAt : null,
    lastRunAt: Number.isSafeInteger(value.lastRunAt) ? value.lastRunAt : null,
    lastStatus: LAST_STATUSES.has(value.lastStatus) ? value.lastStatus : 'never',
    lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, MAX_ERROR_LENGTH) : null,
    lastSessionId: typeof value.lastSessionId === 'string' ? value.lastSessionId : null,
  };
}

function boundedError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : null;
  const message = typeof error?.message === 'string' && error.message ? error.message : String(error ?? 'run failed');
  const text = (code ? `${code}: ${message}` : message).replace(/\s+/gu, ' ').trim();
  return text.slice(0, MAX_ERROR_LENGTH) || 'scheduled run failed';
}

function copyTask(task) {
  return structuredClone(task);
}

export const SCHEDULED_TASK_LIMITS = Object.freeze({
  maxTasks: MAX_TASKS,
  maxNameLength: MAX_TASK_NAME,
  maxPromptLength: MAX_TASK_PROMPT,
});
