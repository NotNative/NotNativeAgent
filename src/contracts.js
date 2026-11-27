// SPDX-License-Identifier: Apache-2.0
import { ContractError, requireExternalId } from './ids.js';
import { failureEnvelope } from './failure-envelope.js';
import { physicalWireAllowance } from './reliability/context-budget.js';
import { declaredAttachmentKeys, validAttachmentFilename, validLocalAttachmentPath } from './attachment-descriptor.js';
import { deepFreeze, isRecord } from './values.js';

export const PROTOCOL_VERSION = Object.freeze({ major: 1, minor: 1 });
/** Terminal turn outcomes exposed to protocol consumers and configuration validation. */
export const TURN_OUTCOMES = Object.freeze([
  'completed', 'blocked', 'incomplete', 'needs_input', 'denied', 'cancelled', 'failed', 'limit_reached',
]);
/** Execution roles accepted by manifests and route configuration. */
export const ROLES = Object.freeze(['primary', 'reviewer', 'subagent', 'vision']);

const PROTOCOL_LIMITS = Object.freeze({
  lineBytes: 262_144, contentBytes: 131_072, depth: 24, nodes: 20_000,
  stringChars: 131_072, collectionItems: 4_096, attachments: 16,
  attachmentPathChars: 4_096, mimeTypeChars: 128,
});
// Security: a declared model window may raise the text caps above the protocol
// defaults (a large-window model needs large submits), but never past this absolute
// backstop — a huge or hostile window declaration must not buy unbounded parse sizes.
const ABSOLUTE_TEXT_BYTES = 64 * 1_048_576;
const PERMISSION_CHOICES = Object.freeze(['allow_once', 'allow_session', 'allow_workspace', 'deny', 'cancel']);
const QUESTION_DECLINE_REASONS = Object.freeze(['dismissed', 'cancelled', 'timeout']);
const QUESTION_COMMANDS = new Set(['question_response', 'question_decline']);
const INPUT_TYPES = new Set([
  'initialize', 'submit', 'steer', 'cancel', 'configuration_update', 'shutdown',
  'attachment_retry', 'attachment_remove',
]);

export function parseProtocolLine(line, limits = {}) {
  if (typeof line !== 'string') throw new ContractError('malformed_json', 'input must be a text line');
  limits = isRecord(limits) ? limits : {};
  // Why: the byte/depth/node keys are bounds while every other key is a capability or
  // window flag; passing the whole bag into validateCommand made capability flags act
  // as limits. contextWindowTokens stays in both: validateTree bounds strings with it
  // and validateCommand derives the content allowance from it.
  const { maxLineBytes, maxDepth, maxNodes, ...capabilities } = limits;
  const bounded = { maxLineBytes, maxDepth, maxNodes, contextWindowTokens: limits.contextWindowTokens };
  const maxBytes = boundedProtocolLimit(bounded.maxLineBytes, protocolTextAllowance(bounded.contextWindowTokens, PROTOCOL_LIMITS.lineBytes));
  if (Buffer.byteLength(line, 'utf8') > maxBytes) {
    throw new ContractError('line_too_large', `input exceeds ${maxBytes} bytes`);
  }
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    throw new ContractError('malformed_json', 'input is not valid JSON');
  }
  // Parsed input is bounded and schema-checked below.
  validateTree(value, bounded);
  return validateCommand(value, capabilities);
}

export function validateCommand(value, options = {}) {
  if (!isRecord(value)) throw new ContractError('invalid_command', 'command must be an object');
  requireExternalId(value.request_id);
  const permissionDecision = value.type === 'permission_decision' && options.interactive === true;
  const questionCommand = QUESTION_COMMANDS.has(value.type) && (options.interactive === true || options.questions === true);
  if (!INPUT_TYPES.has(value.type) && !permissionDecision && !questionCommand) {
    throw new ContractError('unknown_control', 'unknown or unsupported control message');
  }
  const version = parseVersion(value.version);
  if (version.major !== PROTOCOL_VERSION.major) {
    throw new ContractError('incompatible_version', 'protocol major version is incompatible');
  }
  if (value.type === 'submit' || value.type === 'steer') validateContent(value.content, options.contextWindowTokens,
    value.type === 'submit' && Array.isArray(value.attachments) && value.attachments.length > 0);
  if (value.type === 'attachment_retry') {
    validateContent(value.content, options.contextWindowTokens);
    validateAttachmentId(value.attachment_id);
  }
  if (value.type === 'attachment_remove') validateAttachmentId(value.attachment_id);
  if (value.type === 'cancel' && value.expected_turn_id !== undefined) requireExternalId(value.expected_turn_id, 'expected_turn_id');
  if (permissionDecision) validatePermissionDecision(value);
  if (value.type === 'question_response') validateQuestionResponse(value);
  if (value.type === 'question_decline') validateQuestionDecline(value);
  if (value.type === 'configuration_update' && !isRecord(value.manifest)) {
    throw new ContractError('configuration_update_invalid', 'configuration update requires a manifest object');
  }
  if (value.type === 'initialize') validateInitialization(value);
  if (value.type === 'submit') validateAttachments(value.attachments);
  // Why: deep-frozen — nested attachments, answers, and manifest objects were only
  // schema-checked, and a mutable reference would let a later consumer change a
  // validated value after the bounds ran (validation as advice, not a guarantee).
  return deepFreeze({ ...value, version: `${version.major}.${version.minor}` });
}

function validateInitialization(value) {
  if (!isRecord(value.manifest)) throw new ContractError('initialization_manifest_invalid', 'initialize requires an execution manifest');
  validateProviderProfileId(value.manifest.provider_profile_id, 'manifest.provider_profile_id');
  validateProviderProfileId(value.provider_profile_id, 'provider_profile_id');
  if (value.manifest.provider_profile_id !== undefined && value.provider_profile_id !== undefined
    && value.manifest.provider_profile_id !== value.provider_profile_id) {
    throw new ContractError('provider_profile_mismatch', 'provider_profile_id must match manifest.provider_profile_id');
  }
  if (value.provider_profile !== undefined && (typeof value.provider_profile !== 'string'
    || value.provider_profile.length === 0 || value.provider_profile.length > 256
    || /[\u0000-\u001f\u007f]/u.test(value.provider_profile))) {
    throw new ContractError('provider_profile_invalid', 'provider_profile must be bounded printable text');
  }
  if (value.execution_manifest_id !== undefined) requireExternalId(value.execution_manifest_id, 'execution_manifest_id');
  if (value.host_origin !== undefined && (typeof value.host_origin !== 'string' || value.host_origin.length > 256
    || /[\u0000-\u001f\u007f]/u.test(value.host_origin))) {
    throw new ContractError('host_origin_invalid', 'host_origin must be bounded printable text');
  }
  if (value.host_identity !== undefined && (!isRecord(value.host_identity)
    || Object.keys(value.host_identity).length > 7)) {
    throw new ContractError('host_identity_invalid', 'host_identity must be a bounded object');
  }
}

function validateProviderProfileId(value, field) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(value)) {
    throw new ContractError('provider_profile_invalid', `${field} must be a stable provider profile id`);
  }
}

function validatePermissionDecision(value) {
  for (const field of ['permission_token', 'tool_request_id']) requireExternalId(value[field]);
  if (!PERMISSION_CHOICES.includes(value.choice)) {
    throw new ContractError('invalid_permission_choice', 'permission choice is invalid');
  }
}

// Question commands carry the broker token identity + row-per-question matrix.
// The token is the wire `que_…` id, hence requireExternalId; no OC parity for
// unknown-prefixed ids here — bounds mirror the permission decision contract.
function validateQuestionResponse(value) {
  // Why: no request_id check — validateCommand already required it for every command
  // type; only the question-specific token and matrix are checked here.
  requireExternalId(value.question_token);
  const answers = value.answers;
  if (!Array.isArray(answers) || answers.length < 1 || answers.length > 8) {
    throw new ContractError('question_request_invalid', 'answers must be a non-empty matrix of at most 8 rows');
  }
  for (const row of answers) {
    if (!Array.isArray(row) || row.length < 1 || row.length > 16
      || row.some((label) => typeof label !== 'string' || label.trim().length === 0 || label.length > 256)) {
      throw new ContractError('question_request_invalid', 'answers rows must be 1 to 16 bounded label strings');
    }
  }
}

function validateQuestionDecline(value) {
  requireExternalId(value.question_token);
  if (value.reason !== undefined && !QUESTION_DECLINE_REASONS.includes(value.reason)) {
    throw new ContractError('question_request_invalid', 'decline reason is invalid');
  }
}

function validateAttachmentId(value) {
  if (typeof value !== 'string' || !/^attachment_[A-Za-z0-9-]+$/u.test(value)) {
    throw new ContractError('invalid_attachment_id', 'attachment_id is invalid');
  }
}

function validateAttachments(value) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > PROTOCOL_LIMITS.attachments) {
    throw new ContractError('invalid_attachments', 'attachments must be an array of at most sixteen items');
  }
  for (const item of value) {
    const localPath = validLocalAttachmentPath(item?.path, PROTOCOL_LIMITS.attachmentPathChars)
      && item.upload_id === undefined;
    const nativeUpload = typeof item?.upload_id === 'string' && item.path === undefined
      && /^[A-Za-z0-9_-]{1,128}$/u.test(item.upload_id);
    if (!isRecord(item) || !declaredAttachmentKeys(item) || !(localPath || nativeUpload)
      || typeof item.mime_type !== 'string' || item.mime_type.length > PROTOCOL_LIMITS.mimeTypeChars
      || !validAttachmentFilename(item.filename)) {
      throw new ContractError('invalid_attachment', 'attachment descriptors require a bounded path or native upload ID and MIME type');
    }
  }
}

export function safeError(error, operation) {
  const envelope = failureEnvelope(error, { operation, boundary: operation });
  return { ...envelope, operation, next_action: nextAction(envelope.code, envelope.retryable) };
}

function nextAction(code, retryable) {
  const parts = new Set(String(code).split('_'));
  if (parts.has('credential') || parts.has('credentials')) return 'Configure the referenced credential and retry.';
  if (parts.has('permission') || parts.has('permissions')) return 'Review the request in an authenticated interactive session.';
  if (parts.has('config') || parts.has('configuration') || parts.has('manifest')) return 'Correct the configuration and initialize again.';
  if (retryable) return 'Retry after checking the affected dependency.';
  return 'Inspect local health and diagnostics using the stable error code.';
}

function parseVersion(value) {
  // Why: bounded digits and safe integers — an unbounded minor like 1e20 stringified
  // back into the frozen command as '1.1e+20', a non-canonical version identity.
  if (typeof value !== 'string' || !/^\d{1,6}\.\d{1,6}$/u.test(value)) {
    throw new ContractError('invalid_version', 'version must be major.minor');
  }
  const [major, minor] = value.split('.').map(Number);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) {
    throw new ContractError('invalid_version', 'version must be major.minor');
  }
  return { major, minor };
}

function validateContent(value, contextWindowTokens = null, allowEmpty = false) {
  // Why: explicit parentheses — the intended semantics are (empty && !allowEmpty), and
  // the message names the content channel rather than one command, since steer and
  // attachment_retry reach the same check.
  if (typeof value !== 'string' || (value.length === 0 && !allowEmpty)) {
    throw new ContractError('invalid_content', 'content must be non-empty text');
  }
  if (Buffer.byteLength(value, 'utf8') > protocolTextAllowance(contextWindowTokens, PROTOCOL_LIMITS.contentBytes)) {
    throw new ContractError('content_too_large', 'submit content exceeds token-derived input allowance');
  }
}

function validateTree(root, limits = {}) {
  const maxDepth = boundedProtocolLimit(limits.maxDepth, PROTOCOL_LIMITS.depth);
  const maxNodes = boundedProtocolLimit(limits.maxNodes, PROTOCOL_LIMITS.nodes);
  const maxStringChars = protocolTextAllowance(limits.contextWindowTokens, PROTOCOL_LIMITS.stringChars);
  const stack = [{ value: root, depth: 0 }];
  const visited = new WeakSet();
  let count = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (item.value && typeof item.value === 'object') {
      if (visited.has(item.value)) continue;
      visited.add(item.value);
    }
    count += 1;
    if (count > maxNodes || item.depth > maxDepth) {
      throw new ContractError('structure_too_large', 'input structure exceeds bounds');
    }
    if (typeof item.value === 'string' && item.value.length > maxStringChars) {
      throw new ContractError('string_too_large', 'input string exceeds bound');
    }
    if (Array.isArray(item.value)) pushChildren(stack, item.value, item.depth);
    else if (isRecord(item.value)) {
      const keys = Object.keys(item.value);
      // Why: keys are walked explicitly, not just Object.values: key strings escaped
      // every bound before, and prototype-like keys survived into the returned command
      // where any later merge or spread could pollute Object.prototype.
      if (keys.length > PROTOCOL_LIMITS.collectionItems) {
        throw new ContractError('collection_too_large', 'collection exceeds bound');
      }
      for (const key of keys) {
        count += 1;
        if (count > maxNodes) throw new ContractError('structure_too_large', 'input structure exceeds bounds');
        if (RESERVED_COMMAND_KEYS.has(key)) {
          throw new ContractError('reserved_key', 'input object uses a reserved key');
        }
        if (key.length > maxStringChars) throw new ContractError('string_too_large', 'input string exceeds bound');
        stack.push({ value: item.value[key], depth: item.depth + 1 });
      }
    }
  }
}

const RESERVED_COMMAND_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function boundedProtocolLimit(value, ceiling) {
  if (!Number.isSafeInteger(value) || value < 1) return ceiling;
  return Math.min(value, ceiling);
}

function protocolTextAllowance(contextWindowTokens, fallback) {
  // Security: the token-derived allowance may raise the protocol default (pinned by
  // headless-validation.test.js: a large-window model needs large submits), but never
  // past ABSOLUTE_TEXT_BYTES — the window's trust basis is the runtime's measured model
  // window, and the backstop keeps a hostile or mis-measured window from buying
  // multi-hundred-MB parse sizes. Node, depth and collection bounds stay absolute.
  return Number.isSafeInteger(contextWindowTokens) && contextWindowTokens > 0
    ? Math.min(physicalWireAllowance(contextWindowTokens), Math.max(fallback, ABSOLUTE_TEXT_BYTES))
    : fallback;
}

function pushChildren(stack, values, depth) {
  if (values.length > PROTOCOL_LIMITS.collectionItems) throw new ContractError('collection_too_large', 'collection exceeds bound');
  for (const value of values) stack.push({ value, depth: depth + 1 });
}

