// SPDX-License-Identifier: Apache-2.0
import { redactText } from '../../redaction.js';

export const CONTEXT_SOURCE_LIMITS = Object.freeze({
  maxTurns: 16,
  maxSummaryTurns: 64,
  maxItems: 8,
  maxMcpServers: 12,
  maxCatalogSkills: 12,
  maxLoadedSkills: 16,
  maxCallsPerTurn: 128,
  maxText: 200,
});

const READ_TOOLS = new Set(['fs_read', 'fs_read_lines', 'fs_read_text', 'image_inspect']);
const FAILED_STATUSES = new Set([
  'failed', 'denied', 'cancelled', 'timed_out', 'invalid_request', 'unknown_effect', 'completed_nonzero',
]);
const MCP_STATES = new Set([
  'connecting', 'authenticating', 'ready', 'reconnecting', 'degraded', 'failed', 'closed', 'disabled', 'restart_required',
]);

export async function desktopContextSources(host, sessionId) {
  const ctx = await host.ensureContext(sessionId);
  const session = host.sessions.get(sessionId);
  const engine = ctx.engine;
  const turns = projectSourcesTurns(engine.transcript, engine.latestTurnOutcome);
  return buildContextSources({
    session,
    transcript: engine.transcript,
    turns,
    skills: typeof engine.skills?.catalog === 'function' ? engine.skills.catalog() : [],
    activeSkills: typeof engine.skills?.active === 'function' ? engine.skills.active() : [],
    mcpConfigs: engine.config.mcpServers ?? [],
    mcpStatuses: typeof engine.mcp?.status === 'function' ? engine.mcp.status() : [],
    toolSourceFor: (name) => engine.tools?.definition?.(name)?.source ?? null,
    pinnedCount: Array.isArray(session.contextPins) ? session.contextPins.length : 0,
  });
}

export function buildContextSources(input = {}) {
  const turns = Array.isArray(input.turns) ? input.turns : [];
  const toolSourceFor = typeof input.toolSourceFor === 'function' ? input.toolSourceFor : null;
  const scanned = turns.slice(-CONTEXT_SOURCE_LIMITS.maxSummaryTurns)
    .map((turn) => buildTurnSources(turn, toolSourceFor));
  const detail = scanned.slice(-CONTEXT_SOURCE_LIMITS.maxTurns).reverse();
  const mcp = summarizeMcp(input.mcpConfigs, input.mcpStatuses);
  const skills = summarizeSkills(input.skills, input.activeSkills, scanned);
  const attachments = summarizeAttachmentFacts(input.transcript);
  return {
    sessionId: boundedText(input.session?.id ?? '', 120),
    generatedAt: Number.isFinite(input.generatedAt) ? input.generatedAt : Date.now(),
    workspace: summarizeWorkspace(input.session),
    pins: { count: safeCount(input.pinnedCount) },
    summary: summarizeScannedTurns(turns.length, scanned, mcp, skills),
    skills,
    mcp,
    attachments,
    turns: detail,
    bounds: {
      maxTurns: CONTEXT_SOURCE_LIMITS.maxTurns,
      maxItems: CONTEXT_SOURCE_LIMITS.maxItems,
      turnsTruncated: turns.length > detail.length,
      summaryTruncated: turns.length > scanned.length,
    },
  };
}

function projectSourcesTurns(transcript, latestOutcome = null) {
  if (!Array.isArray(transcript)) return [];
  const turns = [];
  let current = null;
  for (let index = 0; index < transcript.length; index += 1) {
    const item = transcript[index];
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && item.role === 'user') {
      const continueTurn = current && item.steeringId && current.id === item.turnId;
      if (!continueTurn) {
        current = newTurn(item.turnId ?? `turn_local_${turns.length}`, item, turns.length);
        turns.push(current);
      }
      continue;
    }
    if (!current) {
      current = newTurn(`turn_local_${turns.length}`, null, turns.length);
      turns.push(current);
    }
    appendSourcesItem(current, item, index);
  }
  if (plainRecord(latestOutcome)) {
    const turnId = latestOutcome.turn_id ?? latestOutcome.turnId ?? null;
    const target = turnId === null
      ? turns.at(-1) ?? null
      : [...turns].reverse().find((turn) => turn.id === turnId) ?? turns.at(-1) ?? null;
    if (target) target.latestOutcome = latestOutcome;
  }
  return turns;
}

function newTurn(turnId, userMessage, index) {
  return {
    id: turnId,
    index,
    prompt: userMessage ? {
      content: userMessage.content ?? '',
      attachments: Array.isArray(userMessage.attachmentDisplay) ? userMessage.attachmentDisplay : [],
    } : null,
    calls: [],
    latestOutcome: null,
  };
}

function appendSourcesItem(turn, item) {
  if (item.type === 'tool_request') {
    if (item.toolName === 'turn_finish') return;
    turn.calls.push({
      id: item.requestId ?? item.providerCallId ?? `call_${turn.calls.length}`,
      tool: item.toolName ?? 'tool',
      args: item.args ?? null,
      status: 'requested',
      result: null,
    });
    return;
  }
  if (item.type === 'tool_result') {
    if (item.toolName === 'turn_finish') return;
    const call = findOpenCall(turn.calls, item);
    if (!call) return;
    call.status = item.toolLifecycleStatus ?? 'failed';
    call.result = {
      content: item.content ?? '',
      metadata: item.metadata ?? null,
    };
    return;
  }
  if (item.type === 'turn_outcome') {
    turn.latestOutcome = item;
  }
}

function findOpenCall(calls, item) {
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (call.result) continue;
    if (item.requestId && call.id === item.requestId) return call;
    if (!item.requestId && call.tool === item.toolName) return call;
  }
  return null;
}

function buildTurnSources(turn, toolSourceFor) {
  const prompt = turn?.prompt ?? null;
  const callsAll = Array.isArray(turn?.calls) ? turn.calls : [];
  const calls = callsAll.slice(0, CONTEXT_SOURCE_LIMITS.maxCallsPerTurn);
  const files = new Map();
  const tools = new Map();
  const skills = new Map();
  const subagents = [];
  for (const call of calls) collectCallSources(call, toolSourceFor, { files, tools, skills, subagents });
  const attachments = promptAttachmentRows(prompt);
  const outcome = turnOutcomeSummary(turn?.latestOutcome ?? null);
  return {
    id: boundedText(turn?.id ?? '', 120) || null,
    index: Number.isSafeInteger(turn?.index) ? turn.index : null,
    promptPreview: boundedText(prompt?.content ?? '', 160, true),
    outcome,
    attachments: attachments.items,
    filesRead: collectFileRows(files),
    tools: collectToolRows(tools),
    skills: collectSkillRows(skills),
    subagents: collectSubagentRows(subagents),
    counts: {
      toolCalls: callsAll.length,
      filesRead: files.size,
      attachments: attachments.total,
      skills: skills.size,
      subagents: subagents.length,
    },
    truncated: {
      calls: callsAll.length > calls.length,
      filesRead: files.size > CONTEXT_SOURCE_LIMITS.maxItems,
      tools: tools.size > CONTEXT_SOURCE_LIMITS.maxItems,
      attachments: attachments.total > attachments.items.length,
      skills: skills.size > CONTEXT_SOURCE_LIMITS.maxItems,
      subagents: subagents.length > CONTEXT_SOURCE_LIMITS.maxItems,
    },
  };
}

function collectCallSources(call, toolSourceFor, bucket) {
  if (!call || typeof call !== 'object') return;
  const rawName = typeof call.tool === 'string' && call.tool ? call.tool : 'tool';
  const name = boundedText(rawName, 80);
  const source = toolSourceFor ? toolSourceFor(rawName) : null;
  const mcpServerId = typeof source === 'string' && source.startsWith('mcp:')
    ? boundedText(source.slice(4), 64) : null;
  const entry = bucket.tools.get(name) ?? { name, calls: 0, failed: 0, mcpServerId };
  entry.calls += 1;
  if (FAILED_STATUSES.has(call.status)) entry.failed += 1;
  bucket.tools.set(name, entry);
  collectReadFile(call, rawName, bucket.files);
  collectLoadedSkill(call, rawName, bucket.skills);
  collectSubagent(call, rawName, bucket.subagents);
}

function collectReadFile(call, toolName, files) {
  if (!READ_TOOLS.has(toolName) || call.status !== 'succeeded') return;
  const args = plainRecord(call.args) ? call.args : {};
  const metadata = plainRecord(call.result?.metadata) ? call.result.metadata : {};
  const path = firstText([args.path, args.file_path, args.filePath, args.file, args.target, metadata.path], 240);
  if (!path) return;
  const existing = files.get(path);
  if (existing) existing.reads += 1;
  else files.set(path, { path, reads: 1 });
}

function collectLoadedSkill(call, toolName, skills) {
  if (toolName !== 'skill_load' || call.status !== 'succeeded') return;
  const metadata = plainRecord(call.result?.metadata) ? call.result.metadata : {};
  const args = plainRecord(call.args) ? call.args : {};
  const id = firstText([metadata.id, args.id], 120);
  if (!id) return;
  if (skills.has(id)) return;
  skills.set(id, {
    id,
    version: boundedText(metadata.version ?? '', 64) || null,
    source: boundedText(metadata.source ?? '', 160) || null,
  });
}

function collectSubagent(call, toolName, subagents) {
  const args = plainRecord(call.args) ? call.args : {};
  const metadata = plainRecord(call.result?.metadata) ? call.result.metadata : {};
  if (toolName === 'agent_run') {
    subagents.push({
      kind: 'subagent',
      id: boundedText(metadata.agent_id ?? '', 120) || null,
      type: boundedText(metadata.type ?? args.type ?? 'subagent', 80) || 'subagent',
      task: boundedText(args.task ?? '', 140, true),
      status: boundedText(call.status ?? 'unknown', 40) || 'unknown',
      outcome: boundedText(metadata.outcome ?? outcomeForStatus(call.status), 40) || outcomeForStatus(call.status),
      tokens: subagentTokens(metadata.token_accounting),
    });
    return;
  }
  if (toolName === 'lead_delegate' && args.action === 'create') {
    const content = parseJsonObject(call.result?.content);
    subagents.push({
      kind: 'child',
      id: boundedText(content?.session_id ?? metadata.session_id ?? '', 120) || null,
      type: 'lead_delegate',
      task: boundedText(args.title ?? args.prompt ?? '', 140, true),
      status: boundedText(call.status ?? 'unknown', 40) || 'unknown',
      outcome: outcomeForStatus(call.status, 'created'),
      tokens: null,
    });
  }
}

function outcomeForStatus(status, success = 'completed') {
  return status === 'succeeded' ? success : typeof status === 'string' ? status : 'unknown';
}

function subagentTokens(value) {
  if (!plainRecord(value)) return null;
  const total = safeNumber(value.accounted_total_tokens ?? value.measured_total_tokens);
  const measured = safeNumber(value.measured_total_tokens);
  const estimated = safeNumber(value.estimated_unreported_tokens);
  const input = safeNumber(value.accounted_input_tokens);
  const output = safeNumber(value.accounted_output_tokens);
  if ([total, measured, estimated, input, output].every((item) => item === null)) return null;
  return {
    ...(total === null ? {} : { total }),
    ...(measured === null ? {} : { measured }),
    ...(estimated === null ? {} : { estimated }),
    ...(input === null ? {} : { input }),
    ...(output === null ? {} : { output }),
  };
}

function promptAttachmentRows(prompt) {
  const source = Array.isArray(prompt?.attachments) ? prompt.attachments : [];
  const items = source.slice(0, CONTEXT_SOURCE_LIMITS.maxItems).map((item) => ({
    name: boundedText(item?.filename ?? '', 120, true),
    mime: boundedText(item?.mime ?? '', 80),
  }));
  return { total: source.length, items };
}

function collectFileRows(files) {
  return [...files.values()].slice(0, CONTEXT_SOURCE_LIMITS.maxItems);
}

function collectToolRows(tools) {
  return [...tools.values()].slice(0, CONTEXT_SOURCE_LIMITS.maxItems);
}

function collectSkillRows(skills) {
  return [...skills.values()].slice(0, CONTEXT_SOURCE_LIMITS.maxItems);
}

function collectSubagentRows(subagents) {
  return subagents.slice(0, CONTEXT_SOURCE_LIMITS.maxItems);
}

function turnOutcomeSummary(outcome) {
  if (!plainRecord(outcome)) return null;
  const usage = plainRecord(outcome.usage) ? outcome.usage : null;
  const contextUsage = plainRecord(outcome.context_usage) ? outcome.context_usage : null;
  return {
    outcome: boundedText(outcome.outcome ?? 'unknown', 40) || 'unknown',
    tokens: tokenSummary(usage),
    contextTokens: tokenSummary(contextUsage),
  };
}

function summarizeScannedTurns(totalTurns, scanned, mcp, skills) {
  let toolCalls = 0;
  let filesRead = 0;
  let attachments = 0;
  let skillsLoaded = 0;
  let subagents = 0;
  for (const turn of scanned) {
    toolCalls += turn.counts.toolCalls;
    filesRead += turn.counts.filesRead;
    attachments += turn.counts.attachments;
    skillsLoaded += turn.counts.skills;
    subagents += turn.counts.subagents;
  }
  return {
    turnsTotal: totalTurns,
    turnsScanned: scanned.length,
    turnsLoaded: Math.min(scanned.length, CONTEXT_SOURCE_LIMITS.maxTurns),
    summaryTruncated: totalTurns > scanned.length,
    turnsTruncated: totalTurns > CONTEXT_SOURCE_LIMITS.maxTurns,
    toolCalls,
    filesRead,
    attachments,
    skillsLoaded,
    subagents,
    skillsCatalog: skills.catalogTotal,
    mcpReady: mcp.ready,
    mcpTotal: mcp.total,
  };
}

function summarizeSkills(catalogInput, activeInput, scanned) {
  const catalog = Array.isArray(catalogInput) ? catalogInput : [];
  const items = catalog.slice(0, CONTEXT_SOURCE_LIMITS.maxCatalogSkills).map((item) => ({
    id: boundedText(item?.id ?? '', 128),
    version: boundedText(item?.version ?? '', 64) || null,
    invocation: boundedText(item?.invocation ?? '', 32) || null,
    source: boundedText(item?.source ?? '', 160) || null,
  }));
  const loaded = new Map();
  for (const skill of Array.isArray(activeInput) ? activeInput : []) {
    const row = safeSkillRow(skill);
    if (row && !loaded.has(row.id)) loaded.set(row.id, row);
  }
  for (const turn of scanned) {
    for (const skill of turn.skills) {
      if (!loaded.has(skill.id)) loaded.set(skill.id, skill);
    }
  }
  const loadedRows = [...loaded.values()];
  return {
    catalogTotal: catalog.length,
    catalogTruncated: catalog.length > items.length,
    catalog: items,
    loadedTotal: loaded.size,
    loadedTruncated: loadedRows.length > CONTEXT_SOURCE_LIMITS.maxLoadedSkills,
    loaded: loadedRows.slice(0, CONTEXT_SOURCE_LIMITS.maxLoadedSkills),
  };
}

function safeSkillRow(skill) {
  const id = boundedText(skill?.id ?? '', 128);
  if (!id) return null;
  return {
    id,
    version: boundedText(skill?.version ?? '', 64) || null,
    source: boundedText(skill?.source ?? '', 160) || null,
  };
}

function summarizeMcp(configInput, statusInput) {
  const configs = Array.isArray(configInput) ? configInput : [];
  const statuses = Array.isArray(statusInput) ? statusInput : [];
  const runtime = new Map();
  for (const item of statuses) {
    if (item && typeof item.id === 'string') runtime.set(item.id, item);
  }
  const all = configs.map((server) => mcpServerRow(server, runtime.get(server?.id)));
  const servers = all.slice(0, CONTEXT_SOURCE_LIMITS.maxMcpServers);
  return {
    total: all.length,
    ready: all.filter((server) => server.state === 'ready').length,
    truncated: all.length > servers.length,
    servers,
  };
}

function mcpServerRow(server, runtime) {
  const capabilities = plainRecord(runtime?.capabilities) ? runtime.capabilities : {};
  const enabled = server?.enabled !== false;
  const state = !enabled ? 'disabled' : normalizeMcpState(runtime?.state ?? runtime?.status);
  return {
    id: boundedText(server?.id ?? '', 64),
    transport: server?.transport === 'stdio' ? 'stdio' : 'http',
    enabled,
    trusted: server?.trusted === true,
    state,
    capabilities: {
      tools: capabilities.tools === true,
      resources: capabilities.resources === true,
      prompts: capabilities.prompts === true,
    },
  };
}

function normalizeMcpState(value) {
  return MCP_STATES.has(value) ? value : 'restart_required';
}

function summarizeAttachmentFacts(transcript) {
  const latest = new Map();
  if (Array.isArray(transcript)) {
    for (const item of transcript) {
      if (item?.type === 'attachment_fact' && typeof item.id === 'string') latest.set(item.id, item);
    }
  }
  const all = [...latest.values()].reverse().map((item) => ({
    id: boundedText(item.id ?? '', 120),
    name: boundedText(item.sourceName ?? '', 120, true),
    mime: boundedText(item.mimeType ?? '', 80),
    state: boundedText(item.state ?? 'unknown', 40) || 'unknown',
    size: safeNumber(item.size),
  }));
  return {
    total: all.length,
    truncated: all.length > CONTEXT_SOURCE_LIMITS.maxItems,
    items: all.slice(0, CONTEXT_SOURCE_LIMITS.maxItems),
  };
}

function summarizeWorkspace(session) {
  return {
    directory: boundedText(session?.directory ?? '', 260),
    worktreeBranch: boundedText(session?.worktree?.branch ?? '', 160) || null,
  };
}

export function tokenSummary(usage) {
  if (!plainRecord(usage)) return null;
  const input = firstNonNegative(usage, ['prompt_tokens', 'input_tokens']);
  const output = firstNonNegative(usage, ['completion_tokens', 'output_tokens']);
  const reasoning = firstNonNegative(usage, ['reasoning_tokens', 'reasoningTokens'])
    ?? nestedNonNegative(usage, 'completion_tokens_details', 'reasoning_tokens');
  const cacheRead = firstNonNegative(usage, ['cache_read_tokens', 'cacheReadTokens', 'prompt_cache_hit_tokens', 'cached_tokens'])
    ?? nestedNonNegative(usage, 'prompt_tokens_details', 'cached_tokens')
    ?? firstNonNegative(usage, ['cache_read_input_tokens']);
  const cacheWrite = firstNonNegative(usage, ['cache_write_tokens', 'cacheWriteTokens', 'cache_creation_input_tokens']);
  const reportedTotal = firstNonNegative(usage, ['total_tokens', 'totalTokens']);
  const total = reportedTotal ?? ((input ?? 0) + (output ?? 0));
  const values = [input, output, reasoning, cacheRead, cacheWrite, reportedTotal];
  if (values.every((item) => item === null)) return null;
  const promptInput = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  const hitRate = promptInput > 0 && cacheRead !== null ? Math.round((cacheRead / promptInput) * 1000) / 10 : null;
  return {
    input: input ?? 0,
    output: output ?? 0,
    reasoning: reasoning ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
    total,
    cacheHitPercent: hitRate,
  };
}

function firstNonNegative(source, keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  return null;
}

function nestedNonNegative(source, parentKey, key) {
  const parent = source?.[parentKey];
  const value = parent && typeof parent === 'object' ? parent[key] : null;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function firstText(values, max) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return boundedText(value, max);
  }
  return '';
}

function parseJsonObject(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 16_384) return null;
  try {
    const parsed = JSON.parse(value);
    return plainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function boundedText(value, max, collapse = false) {
  if (typeof value !== 'string' || value.length === 0) return '';
  const limit = Number.isSafeInteger(max) && max > 0 ? max : CONTEXT_SOURCE_LIMITS.maxText;
  const bounded = value.length > limit + 64 ? value.slice(0, limit + 64) : value;
  let text = redactText(bounded).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '');
  text = collapse ? text.replace(/\s+/gu, ' ').trim() : text.trim();
  return text.length > limit ? `${[...text].slice(0, limit - 1).join('')}…` : text;
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function safeNumber(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function plainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
