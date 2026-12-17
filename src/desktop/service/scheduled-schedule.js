// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';

export const MAX_TASK_NAME = 80;
export const MAX_TASK_PROMPT = 20_000;
export const MAX_TASK_CHECK = 4_000;
export const MAX_CRON_EXPRESSION = 120;
export const MAX_INTERVAL_MINUTES = 10_080;

const MAX_TIMESTAMP = 8_640_000_000_000_000;
const DAILY_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/u;
const MAX_CRON_SEARCH_DAYS = 366 * 8;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/u;
const CHECK_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const CRON_SPECS = Object.freeze([
  Object.freeze({ min: 0, max: 59, normalize: null }),
  Object.freeze({ min: 0, max: 23, normalize: null }),
  Object.freeze({ min: 1, max: 31, normalize: null }),
  Object.freeze({ min: 1, max: 12, normalize: null }),
  Object.freeze({ min: 0, max: 7, normalize: (value) => (value === 7 ? 0 : value) }),
]);

export function validateTaskName(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_scheduled_task_invalid', 'task name must be text');
  }
  const name = value.trim();
  if (!name || name.length > MAX_TASK_NAME || CONTROL_PATTERN.test(name)) {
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

export function validateTaskCheck(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new ContractError('desktop_scheduled_task_invalid', 'task check must be a shell command string');
  }
  const check = value.trim();
  if (!check) return null;
  if (check.length > MAX_TASK_CHECK || CHECK_CONTROL_PATTERN.test(check)) {
    throw new ContractError('desktop_scheduled_task_invalid', 'task check must be text up to 4000 characters');
  }
  return check;
}

export function validateSchedule(value, now = Date.now(), options = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'schedule must be an object');
  }
  if (value.kind === 'interval') return validateIntervalSchedule(value);
  if (value.kind === 'daily') return validateDailySchedule(value);
  if (value.kind === 'once') return validateOnceSchedule(value, now, options.requireFuture === true);
  if (value.kind === 'cron') return validateCronSchedule(value, now);
  throw new ContractError('desktop_scheduled_task_schedule_invalid', 'schedule kind must be once, interval, daily, or cron');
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

function validateCronSchedule(value, now) {
  if (typeof value.cron !== 'string') {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'cron schedule requires an expression');
  }
  const cron = normalizeCronExpression(value.cron);
  const fields = parseCronExpression(cron);
  if (nextCronRunAt(fields, now) === null) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'cron schedule has no occurrence');
  }
  return Object.freeze({ kind: 'cron', cron });
}

function normalizeCronExpression(value) {
  if (value.length > MAX_CRON_EXPRESSION || CONTROL_PATTERN.test(value)) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'cron expression is too long or invalid');
  }
  const parts = value.trim().split(/\s+/u).filter(Boolean);
  if (parts.length !== 5) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'cron expression requires five fields');
  }
  return parts.join(' ');
}

function parseCronExpression(expression) {
  const parts = expression.split(' ');
  if (parts.length !== 5) {
    throw new ContractError('desktop_scheduled_task_schedule_invalid', 'cron expression requires five fields');
  }
  const parsed = parts.map((part, index) => parseCronField(part, CRON_SPECS[index]));
  return {
    minutes: parsed[0].values,
    hours: parsed[1].values,
    daysOfMonth: parsed[2].values,
    months: parsed[3].values,
    daysOfWeek: parsed[4].values,
    minutesList: [...parsed[0].values].sort((left, right) => left - right),
    hoursList: [...parsed[1].values].sort((left, right) => left - right),
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

function parseCronField(text, spec) {
  if (!text) throw invalidCron();
  const pieces = text.split('/');
  if (pieces.length > 2) throw invalidCron();
  const step = pieces.length === 2 ? parseCronStep(pieces[1], spec) : 1;
  const range = parseCronRange(pieces[0], spec, pieces.length === 2);
  const values = new Set();
  for (let value = range.start; value <= range.end; value += step) {
    const normalized = spec.normalize ? spec.normalize(value) : value;
    values.add(normalized);
  }
  return { values };
}

function parseCronStep(text, spec) {
  if (!/^\d{1,3}$/u.test(text)) throw invalidCron();
  const step = Number(text);
  if (!Number.isSafeInteger(step) || step < 1 || step > spec.max - spec.min + 1) throw invalidCron();
  return step;
}

function parseCronRange(text, spec, hasStep) {
  if (text === '*') return { start: spec.min, end: spec.max };
  if (text.includes('-')) {
    const bounds = text.split('-');
    if (bounds.length !== 2) throw invalidCron();
    const start = parseCronValue(bounds[0], spec);
    const end = parseCronValue(bounds[1], spec);
    if (start > end) throw invalidCron();
    return { start, end };
  }
  const value = parseCronValue(text, spec);
  return { start: value, end: hasStep ? spec.max : value };
}

function parseCronValue(text, spec) {
  if (!/^\d{1,3}$/u.test(text)) throw invalidCron();
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) throw invalidCron();
  return value;
}

function invalidCron() {
  return new ContractError('desktop_scheduled_task_schedule_invalid', 'cron expression is invalid');
}

export function sameSchedule(left, right) {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === 'interval') return left.minutes === right.minutes;
  if (left.kind === 'daily') return left.time === right.time;
  if (left.kind === 'cron') return left.cron === right.cron;
  return left.at === right.at;
}

export function computeNextRunAt(schedule, fromMs) {
  if (schedule.kind === 'interval') return fromMs + schedule.minutes * 60_000;
  if (schedule.kind === 'cron') return nextCronRunAt(parseCronExpression(schedule.cron), fromMs);
  if (schedule.kind === 'once') return schedule.at;
  return nextDailyRunAt(schedule.time, fromMs);
}

function nextCronRunAt(fields, fromMs) {
  const source = new Date(fromMs);
  const year = source.getFullYear();
  const month = source.getMonth();
  const day = source.getDate();
  for (let offset = 0; offset <= MAX_CRON_SEARCH_DAYS; offset += 1) {
    const date = new Date(year, month, day + offset);
    if (!cronDayMatches(fields, date)) continue;
    const candidate = firstCronMinute(fields, date, fromMs);
    if (candidate !== null) return candidate;
  }
  return null;
}

function cronDayMatches(fields, date) {
  if (!fields.months.has(date.getMonth() + 1)) return false;
  const domMatch = fields.daysOfMonth.has(date.getDate());
  const dowMatch = fields.daysOfWeek.has(date.getDay());
  if (!fields.domRestricted && !fields.dowRestricted) return true;
  if (fields.domRestricted && fields.dowRestricted) return domMatch || dowMatch;
  return fields.domRestricted ? domMatch : dowMatch;
}

function firstCronMinute(fields, date, fromMs) {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  for (const hour of fields.hoursList) {
    for (const minute of fields.minutesList) {
      const candidate = new Date(year, month, day, hour, minute, 0, 0);
      if (candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue;
      if (candidate.getTime() > fromMs) return candidate.getTime();
    }
  }
  return null;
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
