// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';

export const MAX_TASK_NAME = 80;
export const MAX_TASK_PROMPT = 20_000;
export const MAX_INTERVAL_MINUTES = 10_080;

const MAX_TIMESTAMP = 8_640_000_000_000_000;
const DAILY_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/u;

export function validateTaskName(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_scheduled_task_invalid', 'task name must be text');
  }
  const name = value.trim();
  if (!name || name.length > MAX_TASK_NAME || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new ContractError('desktop_scheduled_task_invalid', 'task name must be printable text up to 80 characters');
  }
  return name;
}

export function validateTaskPrompt(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_scheduled_task_invalid', 'task prompt must be text');
  }
  const prompt = value.trim();
  if (!prompt || prompt.length > MAX_TASK_PROMPT) {
    throw new ContractError('desktop_scheduled_task_invalid', 'task prompt must be text up to 20000 characters');
  }
  return prompt;
}

export function validateSchedule(value, now = Date.now(), options = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'schedule must be an object');
  }
  if (value.kind === 'interval') return validateIntervalSchedule(value);
  if (value.kind === 'daily') return validateDailySchedule(value);
  if (value.kind === 'once') return validateOnceSchedule(value, now, options.requireFuture === true);
  throw new ContractError('desktop_scheduled_task_schedule_invalid', 'schedule kind must be once, interval, or daily');
}

function validateIntervalSchedule(value) {
  if (!Number.isSafeInteger(value.minutes) || value.minutes < 1 || value.minutes > MAX_INTERVAL_MINUTES) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'interval schedule requires minutes from 1 to 10080');
  }
  return Object.freeze({ kind: 'interval', minutes: value.minutes });
}

function validateDailySchedule(value) {
  if (typeof value.time !== 'string' || !DAILY_PATTERN.test(value.time)) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'daily schedule requires HH:MM time');
  }
  return Object.freeze({ kind: 'daily', time: value.time });
}

function validateOnceSchedule(value, now, requireFuture) {
  if (!Number.isSafeInteger(value.at) || value.at <= 0 || value.at > MAX_TIMESTAMP) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'once schedule requires a valid timestamp');
  }
  if (requireFuture && value.at <= now) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'once schedule must be in the future');
  }
  return Object.freeze({ kind: 'once', at: value.at });
}

export function sameSchedule(left, right) {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === 'interval') return left.minutes === right.minutes;
  if (left.kind === 'daily') return left.time === right.time;
  return left.at === right.at;
}

export function computeNextRunAt(schedule, fromMs) {
  if (schedule.kind === 'interval') return fromMs + schedule.minutes * 60_000;
  if (schedule.kind === 'once') return schedule.at;
  return nextDailyRunAt(schedule.time, fromMs);
}

function nextDailyRunAt(time, fromMs) {
  const [hour, minute] = time.split(':').map(Number);
  const candidate = new Date(fromMs);
  candidate.setHours(hour, minute, 0, 0);
  if (candidate.getTime() <= fromMs) {
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(hour, minute, 0, 0);
  }
  return candidate.getTime();
}
