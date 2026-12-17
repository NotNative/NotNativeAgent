// SPDX-License-Identifier: Apache-2.0
const EXPLORE = new Set([
  'fs_read', 'fs_read_lines', 'fs_list', 'fs_search_text', 'fs_glob', 'fs_directory',
  'git_inspect', 'lsp_diagnostics', 'web_search', 'web_fetch', 'webbrowse',
]);
const EDIT = new Set(['fs_write_text', 'fs_edit_text', 'fs_edit_lines', 'fs_delete_file']);
const RUN = new Set(['shell_run', 'process_run', 'project_verify']);
const FINAL_STATUSES = new Set([
  'succeeded', 'failed', 'completed_nonzero', 'cancelled', 'timed_out', 'invalid_request', 'denied', 'unknown_effect',
]);

const TOOL_TITLES = new Map([
  ['fs_read', 'Read file'], ['fs_read_lines', 'Read lines'], ['fs_list', 'Listed directory'],
  ['fs_search_text', 'Searched text'], ['fs_glob', 'Found files'], ['fs_directory', 'Inspected directory'],
  ['fs_write_text', 'Write File'], ['fs_edit_text', 'Edit File'], ['fs_edit_lines', 'Edit File'],
  ['fs_delete_file', 'Delete File'], ['git_inspect', 'Inspected Git'], ['lsp_diagnostics', 'Checked diagnostics'],
  ['shell_run', 'Ran command'], ['process_run', 'Ran process'], ['project_verify', 'Verified project'],
  ['question', 'Asked a question'], ['work_goal', 'Updated goal'], ['work_plan', 'Updated plan'],
  ['work_task_update', 'Updated task'], ['work_status', 'Read work status'], ['agent_run', 'Used subagent'],
  ['web_search', 'Searched web'], ['web_fetch', 'Fetched URL'], ['webbrowse', 'Browsed web'],
  ['memory_save', 'Saved memory'], ['memory_recall', 'Recalled memory'], ['turn_finish', 'Finished turn'],
]);

export function phaseForTool(tool) {
  if (EXPLORE.has(tool)) return 'explore';
  if (EDIT.has(tool)) return 'edit';
  if (RUN.has(tool)) return 'run';
  return 'other';
}

export function isFinalToolStatus(status) {
  return FINAL_STATUSES.has(status);
}

export function statusTone(status) {
  if (status === 'succeeded') return 'success';
  if (['failed', 'denied', 'cancelled', 'timed_out', 'invalid_request', 'unknown_effect', 'completed_nonzero'].includes(status)) return 'error';
  if (['review_pending', 'requested', 'escalation_pending', 'approved'].includes(status)) return 'pending';
  return 'running';
}

export function toolTitle(tool, call) {
  const base = TOOL_TITLES.get(tool) ?? String(tool || 'Tool').replaceAll('_', ' ');
  const filePath = call?.changedFiles?.[0]?.path || argumentPath(call?.arguments);
  if (EDIT.has(tool) && filePath) return `${base} ${filePath}`;
  return base;
}

export function argumentPath(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['path', 'file_path', 'filePath', 'file', 'target']) {
    if (typeof args[key] === 'string' && args[key]) return args[key];
  }
  return '';
}

export function toolTarget(call) {
  if (typeof call?.target === 'string' && call.target) return call.target;
  const args = call?.arguments;
  if (!args || typeof args !== 'object') return '';
  if (typeof args.script === 'string') return clip(args.script.replace(/\s+/gu, ' '), 100);
  if (typeof args.command === 'string') return clip(args.command, 100);
  if (typeof args.query === 'string') return clip(args.query, 80);
  if (typeof args.pattern === 'string') return clip(args.pattern, 80);
  if (typeof args.path === 'string') return clip(args.path, 110);
  if (typeof args.file_path === 'string') return clip(args.file_path, 110);
  if (typeof args.executable === 'string') return clip([args.executable, ...(args.args ?? [])].join(' '), 100);
  if (typeof args.operation === 'string') return args.operation;
  if (typeof args.type === 'string' && typeof args.task === 'string') return `${args.type}: ${clip(args.task, 80)}`;
  return '';
}

export function toolCallKey(call) {
  if (!call || typeof call !== 'object') return '';
  const identity = call.requestId || call.toolRequestId || call.providerCallId || call.id;
  return typeof identity === 'string' ? identity : '';
}

export function buildWorkItems(blocks) {
  const groups = [];
  const seenCalls = new Set();
  let current = null;
  for (const block of blocks) {
    if (block.type === 'message' && block.role === 'assistant') {
      current = null;
      groups.push({ type: 'text', content: block.content, itemIndex: block.itemIndex });
      continue;
    }
    if (block.type === 'compaction') {
      current = null;
      groups.push({ type: 'note', content: block.content, itemIndex: block.itemIndex });
      continue;
    }
    if (block.type === 'tool' && block.call) {
      const identity = toolCallKey(block.call);
      // Invariant: one tool call identity owns one transcript row across live updates and replay.
      if (identity && seenCalls.has(identity)) continue;
      if (identity) seenCalls.add(identity);
      const phase = block.call.phase || phaseForTool(block.call.tool);
      if (!current || current.phase !== phase) {
        current = {
          type: 'tools', phase, items: [block.call],
          key: `group_${identity || `index_${groups.length}`}`,
        };
        groups.push(current);
      } else {
        current.items.push(block.call);
      }
    }
  }
  return absorbExploreGroups(groups);
}

function absorbExploreGroups(groups) {
  const result = [];
  let index = 0;
  while (index < groups.length) {
    const group = groups[index];
    if (group.type === 'tools' && group.phase === 'explore' && group.items.length <= 5) {
      const next = groups[index + 1];
      if (next?.type === 'tools' && ['edit', 'run'].includes(next.phase)) {
        result.push({ ...next, key: group.key, items: [...group.items, ...next.items] });
        index += 2;
        continue;
      }
      const previous = result.at(-1);
      if (previous?.type === 'tools' && ['edit', 'run'].includes(previous.phase)) {
        previous.items.push(...group.items);
        index += 1;
        continue;
      }
    }
    result.push(group);
    index += 1;
  }
  return result;
}

export function aggregateChangedFiles(calls) {
  const files = new Map();
  for (const call of calls) {
    for (const file of call.changedFiles ?? []) {
      const existing = files.get(file.path);
      if (existing) {
        existing.additions += file.additions;
        existing.deletions += file.deletions;
      } else {
        files.set(file.path, {
          path: file.path,
          additions: file.additions,
          deletions: file.deletions,
          operations: [...(file.operations ?? [])],
        });
      }
    }
  }
  return [...files.values()];
}

export function summarizeCalls(calls) {
  const files = aggregateChangedFiles(calls);
  const parts = [];
  if (files.length > 0) {
    const additions = files.reduce((sum, file) => sum + file.additions, 0);
    const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
    parts.push(`Changed ${files.length} file${files.length === 1 ? '' : 's'} +${additions} −${deletions}`);
  }
  const explored = calls.filter((call) => phaseForTool(call.tool) === 'explore').length;
  const ran = calls.filter((call) => phaseForTool(call.tool) === 'run').length;
  const subagent = calls.some((call) => call.tool === 'agent_run');
  if (explored > 0) parts.push('explored');
  if (ran > 0) parts.push(ran === 1 ? 'ran a command' : `ran ${ran} commands`);
  if (subagent) parts.push('used subagent');
  if (parts.length === 0) {
    if (calls.length > 0) parts.push(`used ${calls.length} tool${calls.length === 1 ? '' : 's'}`);
    else parts.push('Thinking');
  }
  return parts.join(' · ');
}

export function groupLabel(group) {
  const calls = group.items ?? [];
  if (group.phase === 'edit') {
    const files = aggregateChangedFiles(calls);
    if (files.length > 0) {
      const additions = files.reduce((sum, file) => sum + file.additions, 0);
      const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
      return `Changed ${files.length} file${files.length === 1 ? '' : 's'} +${additions} −${deletions}`;
    }
    return 'Edited files';
  }
  if (group.phase === 'explore') return 'Explored';
  if (group.phase === 'run') return calls.length === 1 ? 'Ran a command' : `Ran ${calls.length} commands`;
  return calls.length === 1 ? toolTitle(calls[0].tool, calls[0]) : `Used ${calls.length} tools`;
}

function clip(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
