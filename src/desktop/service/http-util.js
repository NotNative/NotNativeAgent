// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../../ids.js';

const CONFLICT_CODES = new Set([
  'desktop_session_busy', 'desktop_service_running', 'session_locked', 'compaction_busy',
  'desktop_revert_busy', 'work_revision_conflict', 'provider_revision_conflict', 'manifest_revision_conflict',
  'desktop_scheduled_task_busy', 'desktop_scheduled_task_target_archived', 'desktop_queue_busy',
  'desktop_project_action_busy', 'desktop_project_action_not_running',
  'desktop_theme_exists',
]);
const NOT_FOUND_CODES = new Set([
  'desktop_session_missing', 'desktop_project_missing', 'desktop_trash_missing', 'provider_missing',
  'question_unknown', 'permission_stale', 'desktop_revert_none', 'desktop_file_missing',
  'desktop_queue_item_missing', 'desktop_snippet_missing', 'desktop_project_action_missing',
  'desktop_bundle_missing', 'desktop_scheduled_task_missing', 'desktop_theme_missing',
]);

export class HttpError extends ContractError {
  constructor(status, code, message) {
    super(code, message);
    this.httpStatus = status;
  }
}

export async function readJsonBody(request, limit = 1_500_000) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > limit) {
      throw new HttpError(413, 'request_body_too_large', 'request body exceeds its bound');
    }
    chunks.push(bytes);
  }
  if (total === 0) return {};
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'request_json_invalid', 'request body must be valid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'request_json_invalid', 'request body must be a JSON object');
  }
  return value;
}

export function sendJson(response, status, value, headers = {}) {
  if (response.headersSent || response.writableEnded) return;
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(body);
}

export function sendFailure(response, error) {
  if (response.headersSent || response.writableEnded) return;
  const code = typeof error?.code === 'string' && error.code ? error.code : 'desktop_request_failed';
  const message = typeof error?.message === 'string' && error.message ? error.message : 'request failed';
  const status = statusFor(error, code);
  sendJson(response, status, { error: { code, message, retryable: error?.retryable === true } });
}

export function statusFor(error, code) {
  if (Number.isInteger(error?.httpStatus) && error.httpStatus >= 400 && error.httpStatus <= 599) {
    return error.httpStatus;
  }
  if (CONFLICT_CODES.has(code)) return 409;
  if (NOT_FOUND_CODES.has(code)) return 404;
  if (/not_found|missing|unknown/.test(code) && !/invalid/.test(code)) return 404;
  return 400;
}

export function methodNotAllowed(methods) {
  return new HttpError(405, 'method_not_allowed', `use ${methods.join(' or ')} for this endpoint`);
}

export function queryInteger(url, name, fallback, minimum, maximum) {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/u.test(raw)) throw new HttpError(400, 'query_invalid', `${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new HttpError(400, 'query_invalid', `${name} is outside its supported range`);
  }
  return value;
}
