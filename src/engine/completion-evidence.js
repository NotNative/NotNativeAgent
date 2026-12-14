// SPDX-License-Identifier: Apache-2.0
import { READ_TOOLS } from '../reliability/context-pressure.js';
import { toolLifecycleStatus } from '../tools/tool-result-contract.js';

// Why: business identifiers live in named constants so a rename cannot partially
// update the evidence counts. READ_TOOLS is shared with context-pressure — one
// exhaustive read surface, so a new granular reader cannot silently under-count.
const TERMINAL_TOOL = 'turn_finish';
const VERIFY_TOOL = 'project_verify';

const EMPTY_EVIDENCE = Object.freeze({
  schema: 'nna.completion-evidence.v1', tool_requests: 0, tool_results: 0,
  succeeded: 0, non_success: 0, unique_files_read: 0, project_verifications: 0,
  tool_names: Object.freeze([]),
});

export function completionEvidence(transcript, turnId) {
  // Why: a nullish turn id must not aggregate every record with a missing turn id
  // into one turn's authoritative counts.
  if (turnId === null || turnId === undefined) return EMPTY_EVIDENCE;
  const records = Array.isArray(transcript) ? transcript.filter((item) => turnIdentity(item) === turnId) : [];
  const requests = records.filter((item) => item.type === 'tool_request' && item.toolName !== TERMINAL_TOOL);
  const results = pairToolResults(records);
  const successful = requests.filter((request) => lifecycle(results.get(request)) === 'succeeded');
  // Compatibility: new sealed requests store canonical path, while durable journals written
  // before shared argument normalization may still contain file_path.
  const filesRead = new Set(successful.filter((request) => READ_TOOLS.has(request.toolName))
    .map((request) => pathOf(request)).filter((path) => path !== null));
  const toolNames = [...new Set(requests.map((item) => item.toolName))].sort();
  return Object.freeze({
    schema: 'nna.completion-evidence.v1', tool_requests: requests.length,
    tool_results: results.size,
    succeeded: successful.length, non_success: requests.length - successful.length,
    unique_files_read: filesRead.size,
    project_verifications: successful.filter((request) => request.toolName === VERIFY_TOOL).length,
    tool_names: Object.freeze(toolNames),
  });
}

function pathOf(request) {
  const canonical = request.args?.path;
  // Why: nonempty() like the identity helpers — a present-but-blank path is not a
  // file observation, and a non-string canonical path must still try the legacy key.
  if (typeof canonical === 'string' && canonical.length > 0) return canonical;
  const legacy = request.args?.file_path;
  return typeof legacy === 'string' && legacy.length > 0 ? legacy : null;
}

function pairToolResults(records) {
  const byRequestId = new Map();
  const byCall = new Map();
  const paired = new Map();
  for (const record of records) {
    if (record.toolName === TERMINAL_TOOL) continue;
    if (record.type === 'tool_request') {
      enqueue(byRequestId, nonempty(record.requestId), record);
      enqueue(byCall, callKey(record), record);
    } else if (record.type === 'tool_result') {
      const request = nonempty(record.requestId)
        ? dequeue(byRequestId, record.requestId, paired, record.toolName)
        : dequeue(byCall, callKey(record), paired, record.toolName);
      if (request) paired.set(request, record);
    }
  }
  return paired;
}

function enqueue(map, key, request) {
  if (key === null) return;
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(request);
}

function dequeue(map, key, paired, toolName) {
  if (key === null) return null;
  const queue = map.get(key);
  while (queue?.length) {
    const request = queue[0];
    if (paired.has(request)) {
      queue.shift();
      continue;
    }
    if (request.toolName !== toolName) return null;
    queue.shift();
    return request;
  }
  return null;
}

function callKey(record) {
  const id = nonempty(record.providerCallId);
  return id === null ? null : JSON.stringify([record.stepId ?? null, id, record.toolName]);
}

function nonempty(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function completionEvidenceHint(evidence) {
  // Why: this bounded ledger gives the final response exact mechanical counts without trying
  // to infer nuanced prose. The model remains responsible for conclusions, not event totals.
  return `Machine-derived completion evidence (authoritative event counts; do not inflate or contradict them):\n${JSON.stringify(evidence)}\nCounts prove recorded activity, not task correctness. Use them when reporting scope. Explain which checks support the conclusion and identify unverified requirements.`;
}

function turnIdentity(item) {
  return item?.turnId ?? item?.turn_id ?? null;
}
// Compatibility: toolLifecycleStatus also honors the snake_case fallback and the
// legacy review outcomes of pre-normalization durable records.
function lifecycle(item) {
  return toolLifecycleStatus(item);
}
