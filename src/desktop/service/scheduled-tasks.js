// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';
import { normalizeModel } from './session-create.js';
import { appendCheckContext, checkOutcome, runScheduledCheck } from './scheduled-check.js';
import {
  boundedError,
  copyTask,
  MAX_HISTORY,
  MAX_TARGET_LENGTH,
  MAX_TASKS,
  requireBodyFields,
  validateDestination,
  validateEnabled,
  validatePosture,
  validateRunInWorktree,
  validateStoredApprovals,
  validateStoredTask,
  validateWorktreeChoice,
} from './scheduled-task-model.js';
import { discoverScheduledLoops, readLoopFile, setLoopFileEnabled } from './scheduled-loops.js';
import {
  computeNextRunAt,
  MAX_TASK_CHECK,
  MAX_TASK_NAME,
  MAX_TASK_PROMPT,
  sameSchedule,
  validateSchedule,
  validateTaskCheck,
  validateTaskName,
  validateTaskPrompt,
} from './scheduled-schedule.js';

const MAX_FILE_BYTES = 4_194_304;
const DEFAULT_POLL_MS = 30_000;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/u;

export class DesktopScheduledTasks {
  #tail = Promise.resolve();
  #timer = null;
  #activeTick = null;
  #pendingCleanups = new Set();
  tickError = null;

  constructor(options) {
    this.path = options.path;
    this.clock = options.clock ?? (() => Date.now());
    this.pollMs = Number.isSafeInteger(options.pollMs) && options.pollMs >= 10 ? options.pollMs : DEFAULT_POLL_MS;
    this.projects = options.projects;
    this.sessions = options.sessions;
    this.host = options.host;
    this.paths = options.paths ?? null;
    this.createSession = options.createSession;
    this.eventBus = options.eventBus;
    this.runCheck = options.runCheck ?? runScheduledCheck;
    this.checkTimeoutMs = options.checkTimeoutMs;
    this.worktreeCleanupTimeoutMs = Number.isSafeInteger(options.worktreeCleanupTimeoutMs)
      && options.worktreeCleanupTimeoutMs > 0 ? options.worktreeCleanupTimeoutMs : 300_000;
    this.loopsRoot = options.loopsRoot ?? join(dirname(this.path), 'loops');
    this.tasks = [];
    this.loopApprovals = {};
  }

  async initialize() {
    await this.#load();
    await this.#syncLoops();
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

  async refresh() {
    await this.#syncLoops();
    return this.list();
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
    await this.#updateLoopMaybe(id, body);
    const updated = await this.#mutate(() => this.#updateTask(id, body, now));
    this.#publish(updated.id);
    return copyTask(updated);
  }

  async remove(id) {
    const removed = await this.#mutate(async () => {
      const index = this.tasks.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_scheduled_task_missing', 'scheduled task was not found');
      if (this.tasks[index].lastStatus === 'running') {
        throw new ContractError('desktop_scheduled_task_busy', 'scheduled task is running and cannot be deleted');
      }
      const task = this.tasks[index];
      if (task.loopFile) {
        await rm(task.loopFile, { force: true });
        delete this.loopApprovals[task.loopFile];
      }
      this.tasks.splice(index, 1);
      await this.#save();
      return copyTask(task);
    });
    await this.#syncLoops();
    this.#publish(removed.id);
    return removed;
  }

  async runNow(id) {
    const result = await this.#execute(id, true);
    return result ?? this.get(id);
  }

  async tick() {
    await this.#syncLoops();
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
    const target = body.targetSessionId === undefined ? null : this.#validateTargetSession(body.targetSessionId);
    const targetSession = target ? this.sessions.get(target) : null;
    const destination = targetSession
      ? validateDestination(targetSession.destination, this.projects, false)
      : validateDestination(body.destination ?? { kind: 'chats' }, this.projects, true);
    const runInWorktree = validateRunInWorktree(body.runInWorktree ?? false);
    validateWorktreeChoice(runInWorktree, target, destination);
    const task = Object.freeze({
      id: newId('sch'),
      name: validateTaskName(body.name),
      prompt: validateTaskPrompt(body.prompt),
      schedule,
      destination,
      targetSessionId: target,
      check: validateTaskCheck(body.check ?? null),
      model: normalizeModel(body.model ?? null),
      reviewPosture: validatePosture(body.reviewPosture ?? 'auto-review'),
      runInWorktree,
      enabled,
      loopFile: null,
      loopScope: null,
      loopApproval: null,
      createdAt: now,
      updatedAt: now,
      nextRunAt: enabled ? computeNextRunAt(schedule, now) : null,
      lastRunAt: null,
      lastStatus: 'never',
      lastError: null,
      lastSessionId: null,
      history: [],
    });
    this.tasks.push(task);
    await this.#save();
    return task;
  }

  async #updateTask(id, body, now) {
    const index = this.tasks.findIndex((item) => item.id === id);
    if (index < 0) throw new ContractError('desktop_scheduled_task_missing', 'scheduled task was not found');
    const prior = this.tasks[index];
    if (prior.loopFile && Object.keys(body).some((key) => key !== 'enabled')) {
      throw new ContractError('desktop_scheduled_task_invalid', 'loop task fields come from its markdown file');
    }
    const next = { ...prior };
    if (Object.hasOwn(body, 'name')) next.name = validateTaskName(body.name);
    if (Object.hasOwn(body, 'prompt')) next.prompt = validateTaskPrompt(body.prompt);
    if (Object.hasOwn(body, 'destination')) {
      next.destination = validateDestination(body.destination, this.projects, true);
    }
    if (Object.hasOwn(body, 'targetSessionId')) {
      next.targetSessionId = this.#validateTargetSession(body.targetSessionId);
      if (next.targetSessionId) {
        const targetSession = this.sessions.get(next.targetSessionId);
        next.destination = validateDestination(targetSession.destination, this.projects, false);
      }
    }
    if (Object.hasOwn(body, 'check')) next.check = validateTaskCheck(body.check);
    if (Object.hasOwn(body, 'model')) next.model = normalizeModel(body.model);
    if (Object.hasOwn(body, 'reviewPosture')) next.reviewPosture = validatePosture(body.reviewPosture);
    if (Object.hasOwn(body, 'runInWorktree')) next.runInWorktree = validateRunInWorktree(body.runInWorktree);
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
      if (prior.loopFile) next.loopApproval = await this.#loopApprovalFor(prior, enabled);
    }
    validateWorktreeChoice(next.runInWorktree === true, next.targetSessionId, next.destination);
    next.updatedAt = now;
    const frozen = Object.freeze(next);
    this.tasks[index] = frozen;
    await this.#save();
    return frozen;
  }

  async #loopApprovalFor(prior, enabled) {
    if (prior.loopScope !== 'project' || !enabled) return null;
    const current = await readLoopFile(prior.loopFile).catch(() => null);
    if (current) this.loopApprovals[prior.loopFile] = current.fingerprint;
    return null;
  }

  async #updateLoopMaybe(id, body) {
    const task = this.tasks.find((item) => item.id === id);
    if (!task?.loopFile) return;
    if (Object.keys(body).some((key) => key !== 'enabled')) return;
    if (!Object.hasOwn(body, 'enabled')) return;
    const enabled = validateEnabled(body.enabled);
    try {
      await setLoopFileEnabled(task.loopFile, enabled);
    } catch (error) {
      throw new ContractError('desktop_scheduled_task_invalid', error?.message || 'loop file could not be updated');
    }
    if (task.loopScope === 'project') {
      if (enabled) {
        const current = await readLoopFile(task.loopFile);
        this.loopApprovals[task.loopFile] = current.fingerprint;
      } else {
        delete this.loopApprovals[task.loopFile];
      }
    }
  }

  async #execute(id, manual) {
    const now = this.clock();
    const claimed = await this.#claimRun(id, manual, now);
    if (!claimed) return null;
    this.#publish(claimed.id);
    let outcome;
    try {
      const outcomeValue = await this.#dispatch(claimed);
      outcome = outcomeValue;
    } catch (error) {
      outcome = { lastStatus: 'error', lastSessionId: null, lastError: boundedError(error) };
    }
    const entry = {
      runAt: now,
      status: outcome.lastStatus,
      sessionId: outcome.lastSessionId ?? null,
      error: outcome.lastError ?? null,
      durationMs: Math.max(0, this.clock() - now),
      trigger: manual ? 'manual' : 'scheduled',
    };
    return this.#finishRun(id, outcome, entry);
  }

  async #dispatch(claimed) {
    const target = claimed.targetSessionId ? this.#requireTarget(claimed.targetSessionId) : null;
    const cwd = target ? target.directory : this.#checkDirectory(claimed.destination);
    let prompt = claimed.prompt;
    if (claimed.check) {
      if (claimed.loopFile && claimed.loopScope === 'project' && claimed.loopApproval) {
        throw new ContractError('desktop_scheduled_task_loop_unapproved', 'approve this loop on this machine before its check can run');
      }
      const result = await this.runCheck(claimed.check, {
        cwd,
        ...(Number.isSafeInteger(this.checkTimeoutMs) ? { timeoutMs: this.checkTimeoutMs } : {}),
      });
      const evaluated = checkOutcome(result);
      if (evaluated.status === 'skipped') {
        return { lastStatus: 'skipped', lastSessionId: null, lastError: evaluated.message };
      }
      if (evaluated.status === 'error') {
        return { lastStatus: 'error', lastSessionId: null, lastError: evaluated.message };
      }
      prompt = appendCheckContext(prompt, evaluated.context);
    }
    if (target) {
      const submitted = await this.host.submitPrompt(target.id, { content: prompt });
      if (submitted?.accepted === false) {
        throw new ContractError('desktop_scheduled_task_rejected', 'scheduled prompt was not accepted');
      }
      return { lastStatus: 'sent', lastSessionId: target.id, lastError: null };
    }
    const session = await this.createSession({
      destination: claimed.destination,
      title: claimed.name,
      model: claimed.model,
      reviewPosture: claimed.reviewPosture,
      ...(claimed.runInWorktree ? { worktree: true } : {}),
    });
    const submitted = await this.host.submitPrompt(session.id, { content: prompt });
    if (submitted?.accepted === false) {
      throw new ContractError('desktop_scheduled_task_rejected', 'scheduled prompt was not accepted');
    }
    if (claimed.runInWorktree && session.worktree) this.#launchWorktreeCleanup(session.id);
    return { lastStatus: 'sent', lastSessionId: session.id, lastError: null };
  }

  #launchWorktreeCleanup(sessionId) {
    const cleanup = (async () => {
      try {
        const idle = await this.host.waitForTurnIdle(sessionId, this.worktreeCleanupTimeoutMs);
        if (!idle) return;
        await this.host.removeWorktree(sessionId, { force: true, deleteBranch: true });
      } catch (error) {
        this.tickError = boundedError(error);
      }
    })();
    this.#pendingCleanups.add(cleanup);
    void cleanup.finally(() => this.#pendingCleanups.delete(cleanup));
  }

  #checkDirectory(destination) {
    if (destination?.kind === 'project') return this.projects.get(destination.projectId).directory;
    return this.paths?.desktopChats ?? this.paths?.desktop ?? dirname(this.path);
  }

  #requireTarget(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session.archivedAt !== null) {
      throw new ContractError('desktop_scheduled_task_target_archived', 'target session is archived');
    }
    const described = this.host.detail(sessionId);
    if (described.status !== 'idle') {
      throw new ContractError('desktop_session_busy', 'target session is busy');
    }
    return session;
  }

  #validateTargetSession(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_TARGET_LENGTH || CONTROL_PATTERN.test(value)) {
      throw new ContractError('desktop_scheduled_task_invalid', 'target session id is invalid');
    }
    const session = this.sessions.get(value);
    if (session.archivedAt !== null) {
      throw new ContractError('desktop_scheduled_task_target_archived', 'target session is archived');
    }
    return session.id;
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

  #finishRun(id, outcome, entry) {
    return this.#mutate(async () => {
      const index = this.tasks.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_scheduled_task_missing', 'scheduled task was not found');
      const history = [...(this.tasks[index].history ?? []), entry].slice(-MAX_HISTORY);
      const next = Object.freeze({ ...this.tasks[index], ...outcome, history, updatedAt: this.clock() });
      this.tasks[index] = next;
      await this.#save();
      return copyTask(next);
    }).then((finished) => {
      this.#publish(finished.id);
      return finished;
    });
  }

  async #syncLoops() {
    let discovered;
    try {
      discovered = await discoverScheduledLoops({
        userRoot: this.loopsRoot,
        projects: this.projects.list(),
      });
    } catch {
      return;
    }
    const now = this.clock();
    const malformed = new Set(discovered.malformed.map((item) => item.filePath));
    const bindingsById = new Map(discovered.bindings.map((binding) => [binding.id, binding]));
    const malformedIds = new Set();
    for (const task of this.tasks) {
      if (task.loopFile && malformed.has(task.loopFile)) malformedIds.add(task.id);
    }
    let dirty = false;
    const changed = [];
    const nextTasks = this.tasks.filter((task) => {
      if (!task.loopFile || malformedIds.has(task.id) || bindingsById.has(task.id)) return true;
      delete this.loopApprovals[task.loopFile];
      changed.push(task.id);
      dirty = true;
      return false;
    });
    this.tasks = nextTasks;
    for (const binding of discovered.bindings) {
      const result = this.#applyLoopBinding(binding, now);
      if (result.changed) {
        dirty = true;
        changed.push(result.task.id);
      }
    }
    if (dirty) {
      await this.#save();
      this.#publish(changed[0] ?? null);
    }
  }

  #applyLoopBinding(binding, now) {
    const { definition } = binding;
    let approval = null;
    let approved = true;
    if (binding.scope === 'project') {
      const fingerprint = this.loopApprovals[binding.filePath] ?? null;
      approved = fingerprint === binding.fingerprint;
      if (definition.enabled && !approved) approval = fingerprint ? 'outdated' : 'required';
    }
    const enabled = definition.enabled && approved;
    const schedule = validateSchedule(definition.schedule, now);
    const index = this.tasks.findIndex((item) => item.id === binding.id);
    const adoptIndex = index >= 0 ? -1 : this.tasks.findIndex((item) => !item.loopFile && item.name === definition.name);
    const existing = index >= 0 ? this.tasks[index] : (adoptIndex >= 0 ? this.tasks[adoptIndex] : null);
    const base = existing ?? {
      id: binding.id, createdAt: now, lastRunAt: null, lastStatus: 'never',
      lastError: null, lastSessionId: null, reviewPosture: 'auto-review', history: [],
    };
    const scheduleChanged = !sameSchedule(base.schedule, schedule);
    let nextRunAt = base.nextRunAt ?? null;
    if (!enabled) nextRunAt = null;
    else if (nextRunAt === null || scheduleChanged) nextRunAt = computeNextRunAt(schedule, now);
    const next = {
      ...base,
      id: index >= 0 ? existing.id : binding.id,
      name: definition.name,
      prompt: definition.prompt,
      schedule,
      destination: binding.destination,
      targetSessionId: null,
      check: definition.check,
      model: definition.model,
      reviewPosture: base.reviewPosture ?? 'auto-review',
      runInWorktree: base.runInWorktree === true,
      enabled,
      loopFile: binding.filePath,
      loopScope: binding.scope,
      loopApproval: approval,
      updatedAt: base.updatedAt ?? now,
      nextRunAt,
    };
    const fingerprint = JSON.stringify(next);
    if (existing && JSON.stringify(existing) === fingerprint) {
      return { task: existing, changed: false };
    }
    next.updatedAt = now;
    const frozen = Object.freeze(next);
    if (index >= 0) this.tasks[index] = frozen;
    else if (adoptIndex >= 0) this.tasks[adoptIndex] = frozen;
    else this.tasks.push(frozen);
    return { task: frozen, changed: true };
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
        this.loopApprovals = {};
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
    this.loopApprovals = validateStoredApprovals(value.loopApprovals);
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
    const stored = { version: 1, tasks: this.tasks, loopApprovals: this.loopApprovals };
    await writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

export const SCHEDULED_TASK_LIMITS = Object.freeze({
  maxTasks: MAX_TASKS,
  maxNameLength: MAX_TASK_NAME,
  maxPromptLength: MAX_TASK_PROMPT,
  maxCheckLength: MAX_TASK_CHECK,
  maxHistory: MAX_HISTORY,
});
