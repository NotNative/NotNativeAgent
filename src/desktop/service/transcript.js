// SPDX-License-Identifier: Apache-2.0
const EXPLORE_TOOLS = new Set([
  'fs_read', 'fs_read_lines', 'fs_list', 'fs_search_text', 'fs_glob', 'fs_directory',
  'git_inspect', 'lsp_diagnostics', 'web_search', 'web_fetch', 'webbrowse',
]);
const EDIT_TOOLS = new Set(['fs_write_text', 'fs_edit_text', 'fs_edit_lines', 'fs_delete_file']);
const RUN_TOOLS = new Set(['shell_run', 'process_run', 'project_verify']);
const SUCCESS_STATUSES = new Set(['succeeded', 'completed_nonzero']);

export function toolPhase(toolName) {
  if (EXPLORE_TOOLS.has(toolName)) return 'explore';
  if (EDIT_TOOLS.has(toolName)) return 'edit';
  if (RUN_TOOLS.has(toolName)) return 'run';
  return 'other';
}

export function projectTranscript(transcript, latestOutcome, activeTurnId = null) {
  const turns = [];
  let current = null;
  for (let index = 0; index < transcript.length; index += 1) {
    const item = transcript[index];
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && item.role === 'user') {
      const continueTurn = current && item.steeringId && current.id === item.turnId;
      if (!continueTurn) {
        current = newTurn(item.turnId ?? `turn_local_${turns.length}`, item, turns.length, index);
        turns.push(current);
      } else {
        current.blocks.push({
          type: 'message',
          role: 'user',
          content: item.content,
          steering: true,
          itemIndex: index,
        });
      }
      continue;
    }
    if (!current) {
      current = newTurn(`turn_local_${turns.length}`, null, turns.length);
      turns.push(current);
    }
    appendItem(current, item, index);
  }
  for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
    finalizeTurn(turns[turnIndex], turnIndex, turns.length, latestOutcome, activeTurnId);
  }
  return turns;
}

function newTurn(turnId, userMessage, index, itemIndex = -1) {
  return {
    id: turnId,
    index,
    prompt: userMessage ? {
      content: userMessage.content ?? '',
      attachments: Array.isArray(userMessage.attachmentDisplay) ? userMessage.attachmentDisplay : [],
      requestId: userMessage.requestId ?? null,
      itemIndex,
    } : null,
    blocks: [],
    calls: [],
    changedFiles: [],
    finalAnswer: null,
    state: 'closed',
    outcome: null,
  };
}

function appendItem(turn, item, index) {
  if (item.type === 'message' && item.role === 'assistant') {
    turn.blocks.push({
      type: 'message',
      role: 'assistant',
      content: item.content ?? '',
      stepId: item.stepId ?? null,
      partial: item.partial === true,
      itemIndex: index,
    });
    return;
  }
  if (item.type === 'tool_request') {
    if (item.toolName === 'turn_finish') return;
    const call = {
      id: item.requestId ?? item.providerCallId ?? `call_${index}`,
      requestId: item.requestId ?? null,
      providerCallId: item.providerCallId ?? null,
      tool: item.toolName ?? 'tool',
      phase: toolPhase(item.toolName ?? 'tool'),
      arguments: item.args ?? null,
      status: 'requested',
      result: null,
      changedFiles: [],
      itemIndex: index,
    };
    turn.calls.push(call);
    turn.blocks.push({ type: 'tool', call });
    return;
  }
  if (item.type === 'tool_result') {
    if (item.toolName === 'turn_finish') return;
    const call = findCall(turn, item);
    if (call) {
      call.status = item.toolLifecycleStatus ?? 'failed';
      call.result = {
        content: item.content ?? '',
        reviewOutcome: item.reviewOutcome ?? null,
        reasonCode: item.reasonCode ?? null,
        metadata: item.metadata ?? null,
        effectCertainty: item.effectCertainty ?? null,
        elapsedMs: item.elapsedMs ?? null,
        truncated: item.truncated === true,
      };
      call.changedFiles = SUCCESS_STATUSES.has(call.status) ? changedFilesForCall(call) : [];
      mergeChangedFiles(turn.changedFiles, call.changedFiles);
    }
    return;
  }
  if (item.type === 'compaction') {
    turn.blocks.push({ type: 'compaction', content: item.content ?? 'Conversation compacted', itemIndex: index });
  }
}

function findCall(turn, item) {
  for (let index = turn.calls.length - 1; index >= 0; index -= 1) {
    const call = turn.calls[index];
    if (!call.result) {
      if (item.requestId && call.requestId === item.requestId) return call;
      if (item.providerCallId && call.providerCallId === item.providerCallId) return call;
      if (!item.requestId && !item.providerCallId && call.tool === item.toolName) return call;
    }
  }
  return null;
}

function finalizeTurn(turn, turnIndex, total, latestOutcome, activeTurnId) {
  const assistantBlocks = turn.blocks.filter((block) => block.type === 'message' && block.role === 'assistant');
  const lastAssistant = assistantBlocks.at(-1) ?? null;
  const isLatest = turnIndex === total - 1;
  const outcome = isLatest && latestOutcome?.turn_id === turn.id ? latestOutcome : null;
  turn.outcome = outcome ? {
    outcome: outcome.outcome,
    text: typeof outcome.text === 'string' ? outcome.text : '',
    failure: outcome.failure ?? null,
    contextUsage: outcome.context_usage ?? null,
    tokenAccounting: outcome.token_accounting ?? null,
    usage: outcome.usage ?? null,
    model: outcome.model ?? null,
  } : null;
  if (isLatest && activeTurnId === turn.id) turn.state = 'active';
  else if (isLatest && !outcome && activeTurnId === null && !outcome) {
    turn.state = total > 1 || turn.calls.length > 0 || assistantBlocks.length > 0 ? 'closed' : 'draft';
  } else turn.state = 'closed';
  const finalEligible = turn.state === 'closed';
  if (finalEligible && lastAssistant) {
    turn.finalAnswer = {
      content: lastAssistant.content,
      itemIndex: lastAssistant.itemIndex,
    };
    lastAssistant.final = true;
  }
  if (outcome && typeof outcome.text === 'string' && outcome.text.length > 0 && !lastAssistant) {
    turn.finalAnswer = { content: outcome.text, itemIndex: -1 };
  }
}

function mergeChangedFiles(target, incoming) {
  for (const file of incoming) {
    const existing = target.find((entry) => entry.path === file.path);
    if (existing) {
      existing.additions += file.additions;
      existing.deletions += file.deletions;
      existing.operations = [...new Set([...existing.operations, file.operation])];
    } else {
      target.push({
        path: file.path,
        additions: file.additions,
        deletions: file.deletions,
        operations: [file.operation],
      });
    }
  }
}

function changedFilesForCall(call) {
  if (!EDIT_TOOLS.has(call.tool) || !call.arguments || typeof call.arguments !== 'object') return [];
  const path = firstString(call.arguments, ['path', 'file_path', 'filePath', 'file']);
  if (!path) return [];
  const normalized = path.replaceAll('\\', '/');
  const stats = editStats(call.tool, call.arguments);
  return [{
    path: normalized,
    additions: stats.additions,
    deletions: stats.deletions,
    operation: call.tool,
  }];
}

function editStats(tool, args) {
  if (tool === 'fs_write_text') return { additions: lineCount(args.content), deletions: 0 };
  if (tool === 'fs_edit_text') {
    return {
      additions: lineCount(firstString(args, ['new_text', 'newText', 'content', 'replacement'])),
      deletions: lineCount(firstString(args, ['old_text', 'oldText', 'find', 'search'])),
    };
  }
  if (tool === 'fs_edit_lines') {
    return { additions: lineCount(firstString(args, ['content', 'new_text', 'replacement'])), deletions: 0 };
  }
  if (tool === 'fs_delete_file') return { additions: 0, deletions: 0 };
  return { additions: 0, deletions: 0 };
}

function lineCount(value) {
  if (typeof value !== 'string' || value.length === 0) return 0;
  const lines = value.replace(/\r\n/gu, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}

function firstString(object, keys) {
  for (const key of keys) {
    if (typeof object[key] === 'string' && object[key].length > 0) return object[key];
  }
  return '';
}
