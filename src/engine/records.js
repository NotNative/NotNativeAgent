// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';
import { failureEnvelope } from '../failure-envelope.js';
import { safeToolArguments } from '../tools/presentation.js';
import { redactText } from '../redaction.js';
import { isAbsolute, relative, sep } from 'node:path';
import { durableToolResultState, toolChildState } from '../tools/tool-result-contract.js';

const MAX_TARGET_LENGTH = 512;
/** How much of a result a transcript row may hold for display. */
const MAX_DISPLAY_CONTENT = 4_096;
const MAX_TASK_LENGTH = 180;
const MAX_EXECUTABLE_LENGTH = 128;
const MAX_ARG_COUNT = 64;
const MAX_ARG_LENGTH = 256;
// Why: named non-failure vocabulary — a new lifecycle status must be added here
// deliberately, not silently classified as a failure by an allow-list omission.
const NON_FAILURE_TOOL_STATUSES = ['review_pending', 'approved', 'running', 'succeeded', 'duplicate_ignored'];

export function acceptedRecord(requestId, engine, turnId) {
  return { version: '1.0', type: 'accepted', request_id: requestId, accepted: true, session_id: engine.sessionId, turn_id: turnId };
}

export function userMessage(turnId, content, extra = {}) {
  return { type: 'message', role: 'user', content, trust: 'operator', turnId, partial: false, ...extra };
}

export function submittedUserMessage(turnId, command) {
  // Why: retain only display labels; upload bytes and source paths stay outside the conversation journal.
  const attachmentDisplay = command.attachments?.filter(item => typeof item.filename === 'string')
    .map(item => ({ filename: sanitizedText(item.filename, 256), mime: item.mime_type }));
  return userMessage(turnId, command.content,
    { requestId: command.request_id, ...(attachmentDisplay?.length ? { attachmentDisplay } : {}) });
}

export function assistantMessage(turnId, content, detail) {
  return {
    type: 'message', role: 'assistant', content, trust: 'model', turnId,
    stepId: detail?.stepId ?? null, partial: detail?.partial_data ?? false,
  };
}

export function responseCandidateRecord(turnId, content, stepId) {
  return {
    version: '1.0', type: 'response_candidate', role: 'assistant', content,
    trust: 'model', turnId, stepId, disposition: 'awaiting_obligation_settlement',
  };
}

export function toolRequestRecord(request, turnId, stepId = null) {
  return {
    type: 'tool_request', turnId, stepId, requestId: request.id,
    providerCallId: request.providerCallId, toolName: request.toolName, args: request.publicArgs ?? request.args,
  };
}

export function invalidRequestRecord(call, lifecycleId, turnId, stepId = null) {
  return {
    type: 'tool_request', turnId, stepId, requestId: lifecycleId,
    providerCallId: call.providerCallId, toolName: call.name, args: call.args,
  };
}

export function toolResultRecord(item, turnId, stepId = null) {
  const result = item.result ?? {};
  const state = durableToolResultState(result);
  return {
    type: 'tool_result', turnId, stepId, requestId: result.request_id ?? item.lifecycle?.id ?? null,
    providerCallId: result.provider_call_id, toolName: result.tool_name,
    ...state, content: result.content,
    metadata: result.metadata ?? null,
    reasonCode: result.reason_code ?? null, untrusted: true,
    effectCertainty: result.effect_certainty,
    elapsedMs: result.elapsed_ms, truncated: result.truncated,
  };
}

export function terminalRecord(engine, active, outcome, text, detail, secondaryFailures = []) {
  return {
    version: '1.0', type: 'turn_result', session_id: engine.sessionId,
    turn_id: active.turnId, request_id: active.requestId, outcome,
    text, usage: active.usage,
    // Why a step-window reading rides beside the cumulative one: a transcript meter
    // reads the newest reply's total as the current context fill. The cumulative
    // usage is the turn's billing truth, but a multi-step turn re-sends the whole
    // prompt each step, so its sum overstates the fill many times over.
    context_usage: active.stepUsage ?? null,
    reasoning_bytes: active.reasoningBytes, partial: detail?.partial_data ?? false,
    token_accounting: engine.reliability?.combineTokenAccounting?.([
      active.tokenAccounting, active.delegatedTokenAccounting,
    ]) ?? active.tokenAccounting,
    ...(typeof active.providerResource === 'string' && typeof active.modelName === 'string'
      ? { provider_profile: active.providerResource, model: active.modelName } : {}),
    ...(/^[a-f0-9]{64}$/u.test(active.providerProfileFingerprint ?? '')
      ? { provider_route_fingerprint: active.providerProfileFingerprint } : {}),
    retryable: detail?.retryable ?? false, failure: detail,
    secondary_failures: Object.freeze([...secondaryFailures]),
    recovery: active.recovery?.actions ?? [],
    completion_evidence: active.completionEvidence,
    reviewer_completion: active.reviewerCompletion,
    attachment_admission: active.admission,
  };
}

export function reviewStatus(engine, active, item) {
  return {
    version: '1.0', type: 'review_status', session_id: engine.sessionId,
    turn_id: active.turnId, tool_request_id: item.request.id,
    decision_id: item.decision.id ?? null, outcome: item.decision.outcome,
    reason_code: item.decision.reasonCode,
  };
}

export function toolStatus(engine, active, item, status) {
  const definition = item.request ? engine.tools.definition(item.request.toolName, item.request.definitionVersion) : null;
  const args = item.request?.publicArgs ?? item.request?.args ?? item.call?.args;
  const presentedArgs = args && typeof args === 'object' ? safeToolArguments(args) : null;
  const failed = !NON_FAILURE_TOOL_STATUSES.includes(status);
  const completedNonzero = status === 'completed_nonzero';
  const processSignalExit = item.result?.reason_code === 'process_signal_exit';
  const toolName = item.call?.name ?? item.request?.toolName ?? null;
  const agentRoute = toolName === 'agent_run' ? presentedAgentRoute(engine, presentedArgs) : null;
  const review_path = reviewPath(engine.config?.workspaceRoot, toolName, status, item.request?.resolved);
  return {
    version: '1.0', type: 'tool_status', session_id: engine.sessionId,
    turn_id: active.turnId, tool_request_id: item.request?.id ?? null,
    provider_call_id: item.call?.providerCallId ?? null, tool: toolName, status,
    target: presentedToolTarget(toolName, presentedArgs, item.request?.resolved, agentRoute),
    review_path, review_workspace: review_path ? engine.config?.workspaceRoot : null,
    arguments: presentedArgs,
    agent_route: agentRoute,
    effect: item.request?.resolved?.readOnly === true ? 'read_only' : definition?.sideEffect ?? null,
    scope: definition?.scope ?? null,
    elapsed_ms: item.result?.elapsed_ms ?? null,
    effect_certainty: item.result?.effect_certainty ?? null,
    exit_code: Number.isSafeInteger(item.result?.metadata?.exitCode) ? item.result.metadata.exitCode : null,
    signal: typeof item.result?.metadata?.signal === 'string' ? item.result.metadata.signal : null,
    observation_outcome: status === 'succeeded' ? observationOutcome(item.result?.metadata?.observation_outcome) : null,
    diagnostic_outcome: diagnosticOutcome(item.result?.metadata?.diagnosticOutcome),
    diagnostic_visibility: diagnosticVisibility(item.result?.metadata?.diagnosticVisibility),
    reason_code: failed ? item.result?.reason_code ?? null : null,
    failure_reason: failed && !completedNonzero && !processSignalExit ? boundedFailureReason(item.result?.content) : null,
    // Why a bounded display excerpt: a transcript row is what the operator reads to
    // see what a call did. The excerpt is redacted here — the same credential
    // scrubbing the journal applies — so no consumer downstream can receive the
    // unredacted text, and capped so a large result cannot bloat the event stream.
    // It is display-only: the model's context is built from the journal text
    // pipeline, which does not read this field.
    display_content: displayContentExcerpt(item.result?.content),
  };
}

/** The redacted, capped excerpt a transcript row may show when expanded.
 *  Shared with transcript replay so restored turns build the same display
 *  field as live ones. */
export function displayContentExcerpt(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const redacted = redactText(value.length > MAX_DISPLAY_CONTENT + 64 ? value.slice(0, MAX_DISPLAY_CONTENT + 64) : value)
    .replace(/\s+/gu, ' ').trim();
  if (!redacted) return null;
  return redacted.length > MAX_DISPLAY_CONTENT ? `${boundedText(redacted, MAX_DISPLAY_CONTENT - 1)}…` : redacted;
}

const REVIEWABLE_FILE_TOOLS = new Set(['fs_write_text', 'fs_edit_text', 'fs_edit_lines', 'fs_delete_file']);

function reviewPath(workspaceRoot, toolName, status, resolved) {
  if (status !== 'succeeded' || !REVIEWABLE_FILE_TOOLS.has(toolName)
    || resolved?.insideWorkspace !== true || typeof workspaceRoot !== 'string'
    || typeof resolved.path !== 'string') return null;
  const path = relative(workspaceRoot, resolved.path);
  if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) return null;
  return path.split(sep).join('/');
}

function observationOutcome(value) {
  return [
    'no_matches', 'target_not_found', 'empty_directory', 'target_not_git_repository',
    'connection_test_failed', 'no_turn_available', 'no_failed_session',
    'no_durable_session', 'turn_not_found',
  ].includes(value) ? value : null;
}

function diagnosticOutcome(value) {
  return value === 'stderr_present' ? value : null;
}

function diagnosticVisibility(value) {
  return value === 'reduced_by_script' ? value : null;
}

export function presentedToolTarget(tool, args, resolved = null, agentRoute = null) {
  if (!args || typeof args !== 'object') return null;
  if (tool === 'agent_run') return agentInvocation(args, agentRoute);
  if (tool === 'process_run') return processInvocation(args);
  if (tool === 'shell_run') return shellInvocation(args);
  if (tool === 'project_verify') {
    const commands = Array.isArray(resolved?.commands) ? resolved.commands.map((item) => item?.display).filter(Boolean) : [];
    const invocation = sanitizedText(commands.join(' && '), MAX_TARGET_LENGTH);
    return invocation || `${args.scope ?? 'full'} verification`;
  }
  const candidate = ['path', 'file_path', 'file', 'filename', 'target']
    .find((key) => typeof args[key] === 'string' && args[key].length > 0);
  const path = candidate ? args[candidate] : '';
  // Why: an explicit lookup map instead of a nested ternary, and the selector goes
  // through the same redaction as every other display path — search selectors embed
  // credential-looking segments (URLs with ?token=, .aws/credentials) routinely.
  const selector = SELECTOR_KEYS[tool] ? args[SELECTOR_KEYS[tool]] : null;
  if (typeof selector === 'string') {
    return `${path || '.'} :: ${JSON.stringify(sanitizedText(selector, MAX_TARGET_LENGTH))}`.slice(0, MAX_TARGET_LENGTH);
  }
  return path ? `${candidate === 'path' ? '' : `${candidate}=`}${path}`.slice(0, MAX_TARGET_LENGTH) : null;
}

const SELECTOR_KEYS = { fs_search_text: 'query', fs_list: 'pattern', fs_glob: 'pattern' };

function agentInvocation(args, route) {
  const type = typeof args.type === 'string' ? args.type : 'general';
  const task = typeof args.task === 'string'
    ? sanitizedText(args.task, MAX_TASK_LENGTH)
    : 'delegated task';
  const model = route?.model ? ` · ${route.model}` : '';
  const inherited = route?.inherited ? ' · inherits Primary' : '';
  return `${type}${model}${inherited}: ${task}`.slice(0, MAX_TARGET_LENGTH);
}

function presentedAgentRoute(engine, args) {
  try {
    const route = engine.router?.resolve('subagent');
    if (!route) return null;
    return Object.freeze({
      provider_profile: route.profile?.id ?? null,
      model: route.model ?? null,
      inherited: engine.config?.routes?.subagent?.assigned === false,
      agent_type: typeof args?.type === 'string' ? args.type : 'general',
    });
  } catch {
    return null;
  }
}

function shellInvocation(args) {
  if (typeof args.script !== 'string' || args.script.length === 0) return null;
  const shell = typeof args.shell === 'string' ? args.shell : 'auto';
  // Why: bounded window — only a display prefix is kept, so the redaction pass need
  // not scan a several-hundred-KB script in full.
  const script = sanitizedText(args.script, MAX_TARGET_LENGTH);
  return boundedText(`${shell}: ${script}`, MAX_TARGET_LENGTH);
}

function processInvocation(args) {
  if (typeof args.executable !== 'string' || args.executable.length === 0) return null;
  const executable = sanitizedText(args.executable, MAX_EXECUTABLE_LENGTH);
  const argv = Array.isArray(args.args)
    ? args.args.slice(0, MAX_ARG_COUNT).map((value) => sanitizedText(String(value), MAX_ARG_LENGTH))
    : [];
  return `${executable}${argv.length ? ` ${JSON.stringify(argv)}` : ''}`.slice(0, MAX_TARGET_LENGTH);
}

function boundedFailureReason(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  return sanitizedText(value, MAX_TARGET_LENGTH) || null;
}

function sanitizedText(value, maximum = Number.MAX_SAFE_INTEGER) {
  // Why: bound before the full redaction scan — a several-MB payload must not pay
  // the whole-text redaction passes when only a bounded prefix is displayed. The
  // margin keeps a secret straddling the cut from leaking its shown prefix.
  const bounded = typeof value === 'string' && Number.isSafeInteger(maximum) && value.length > maximum + 64
    ? value.slice(0, maximum + 64) : value;
  return redactText(bounded).replace(/\s+/gu, ' ').trim().slice(0, maximum);
}

/** Why: truncate on code points — a UTF-16 cut inside an astral character would
 *  persist a lone surrogate into re-serialized journal records. */
function boundedText(value, maximum) {
  if (typeof value !== 'string' || value.length <= maximum) return value;
  return [...value].slice(0, maximum).join('');
}

export function toolDecisionState(outcome) {
  if (outcome === 'approve') return 'approved';
  if (outcome === 'deny_with_guidance') return 'denied_with_guidance';
  if (outcome === 'hard_deny') return 'hard_denied';
  if (outcome === 'escalate_to_operator') return 'escalation_pending';
  throw new ContractError('review_outcome_invalid', 'Reviewer returned an unknown decision outcome');
}

export function toolResultState(result) {
  return toolChildState(result);
}

export function normalizeFailure(error, partial, causeId = null) {
  return failureEnvelope(error, { operation: 'turn', partial, causeId });
}

export function failure(code, retryable, partial = false, causeId = null) {
  return failureEnvelope(new ContractError(code, code.replaceAll('_', ' '), retryable), {
    operation: 'turn', partial, causeId,
  });
}
