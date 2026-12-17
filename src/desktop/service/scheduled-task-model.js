// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';
import { isReviewPosture } from '../../review-posture.js';
import { normalizeModel } from './session-create.js';
import {
  validateSchedule,
  validateTaskCheck,
  validateTaskName,
  validateTaskPrompt,
} from './scheduled-schedule.js';

export const MAX_TASKS = 200;
export const MAX_HISTORY = 10;
export const MAX_ERROR_LENGTH = 1_000;
export const MAX_TARGET_LENGTH = 128;

const ALLOWED_FIELDS = new Set([
  'name', 'prompt', 'schedule', 'destination', 'targetSessionId', 'check',
  'model', 'reviewPosture', 'runInWorktree', 'enabled',
]);
const LAST_STATUSES = new Set(['never', 'running', 'sent', 'error', 'skipped']);
const LOOP_APPROVALS = new Set(['required', 'outdated']);

export function requireBodyFields(body, required) {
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

export function validateEnabled(value) {
  if (typeof value !== 'boolean') {
    throw new ContractError('desktop_scheduled_task_invalid', 'task enabled must be boolean');
  }
  return value;
}

export function validatePosture(value) {
  if (typeof value !== 'string' || !isReviewPosture(value)) {
    throw new ContractError('review_posture_invalid', 'review posture is invalid');
  }
  return value;
}

export function validateRunInWorktree(value) {
  if (typeof value !== 'boolean') {
    throw new ContractError('desktop_scheduled_task_invalid', 'task runInWorktree must be boolean');
  }
  return value;
}

export function validateWorktreeChoice(runInWorktree, targetSessionId, destination) {
  if (!runInWorktree) return;
  if (targetSessionId) {
    throw new ContractError('desktop_scheduled_task_invalid', 'worktree isolation applies only to new-session project tasks');
  }
  if (!destination || destination.kind !== 'project') {
    throw new ContractError('desktop_scheduled_task_invalid', 'worktree isolation requires a project destination');
  }
}

export function validateDestination(value, projects, checkProject) {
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

export function validateStoredApprovals(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored loop approvals are invalid');
  }
  const entries = Object.entries(value);
  if (entries.length > 500) {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored loop approvals exceed their bound');
  }
  const approvals = {};
  for (const [key, fingerprint] of entries) {
    if (typeof key !== 'string' || !key || key.length > 4096
      || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(fingerprint)) {
      throw new ContractError('desktop_scheduled_tasks_invalid', 'stored loop approval is invalid');
    }
    approvals[key] = fingerprint;
  }
  return approvals;
}

export function validateStoredHistory(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored scheduled task history is invalid');
  }
  const entries = [];
  for (const item of value.slice(-MAX_HISTORY)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    entries.push({
      runAt: Number.isSafeInteger(item.runAt) ? item.runAt : 0,
      status: LAST_STATUSES.has(item.status) ? item.status : 'error',
      sessionId: typeof item.sessionId === 'string' ? item.sessionId : null,
      error: typeof item.error === 'string' ? item.error.slice(0, MAX_ERROR_LENGTH) : null,
      durationMs: Number.isSafeInteger(item.durationMs) && item.durationMs >= 0 ? item.durationMs : 0,
      trigger: item.trigger === 'manual' ? 'manual' : 'scheduled',
    });
  }
  return entries;
}

export function validateStoredTask(value, now) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored scheduled task is invalid');
  }
  if (typeof value.id !== 'string' || !value.id || value.id.length > 128) {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored scheduled task id is invalid');
  }
  if (typeof value.enabled !== 'boolean') {
    throw new ContractError('desktop_scheduled_tasks_invalid', 'stored scheduled task enabled flag is invalid');
  }
  const targetSessionId = typeof value.targetSessionId === 'string' && value.targetSessionId
    ? value.targetSessionId.slice(0, MAX_TARGET_LENGTH) : null;
  const loopFile = typeof value.loopFile === 'string' && value.loopFile ? value.loopFile.slice(0, 4096) : null;
  return {
    id: value.id,
    name: validateTaskName(value.name),
    prompt: validateTaskPrompt(value.prompt),
    schedule: validateSchedule(value.schedule),
    destination: validateDestination(value.destination, null, false),
    targetSessionId,
    check: validateTaskCheck(value.check ?? null),
    model: normalizeModel(value.model ?? null),
    reviewPosture: validatePosture(value.reviewPosture ?? 'auto-review'),
    runInWorktree: value.runInWorktree === true,
    enabled: value.enabled,
    loopFile,
    loopScope: loopFile && (value.loopScope === 'project' || value.loopScope === 'user') ? value.loopScope : null,
    loopApproval: loopFile && LOOP_APPROVALS.has(value.loopApproval) ? value.loopApproval : null,
    createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : now,
    updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : now,
    nextRunAt: Number.isSafeInteger(value.nextRunAt) ? value.nextRunAt : null,
    lastRunAt: Number.isSafeInteger(value.lastRunAt) ? value.lastRunAt : null,
    lastStatus: LAST_STATUSES.has(value.lastStatus) ? value.lastStatus : 'never',
    lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, MAX_ERROR_LENGTH) : null,
    lastSessionId: typeof value.lastSessionId === 'string' ? value.lastSessionId : null,
    history: validateStoredHistory(value.history),
  };
}

export function boundedError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : null;
  const message = typeof error?.message === 'string' && error.message ? error.message : String(error ?? 'run failed');
  const text = (code ? `${code}: ${message}` : message).replace(/\s+/gu, ' ').trim();
  return text.slice(0, MAX_ERROR_LENGTH) || 'scheduled run failed';
}

export function copyTask(task) {
  return structuredClone(task);
}
