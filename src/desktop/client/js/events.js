// SPDX-License-Identifier: Apache-2.0
import {
  ensureSessionData, upsertSession, removeSession, saveTerminalActive,
  isArchivedSession, reconcileSelectedSession,
} from './state.js';
import { applyWorkSnapshot } from './actions-work.js';
import { phaseForTool, statusTone } from './transcript-groups.js';
import { handleAttentionEvent } from './notifications.js';

const EVENT_TYPES = [
  'resync', 'session.created', 'session.updated', 'session.deleted', 'session.error',
  'engine.output', 'waiting.changed', 'turn.completed', 'transcript.invalidated',
  'terminal.output', 'terminal.exit', 'terminal.updated', 'terminal.cleared', 'terminal.closed',
  'config.changed', 'projects.changed', 'preferences.changed',
  'scheduled.changed', 'queue.changed', 'folders.changed', 'snippets.changed', 'themes.changed',
  'context.pins.changed', 'goal.loop.changed', 'work.changed', 'workspace.changed',
  'project.actions.changed', 'project.action.output', 'project.action.exit', 'attention.changed',
];
const EDIT_TOOLS = new Set(['fs_write_text', 'fs_edit_text', 'fs_edit_lines', 'fs_delete_file']);
const STATE_LABELS = new Map([
  ['preparing', 'Preparing'], ['invoking_model', 'Thinking'], ['reasoning', 'Reasoning'],
  ['streaming_model', 'Responding'], ['recovering', 'Recovering'], ['evaluating_completion', 'Wrapping up'],
]);

export function connectEventStream(app, sourceFactory = (path) => new EventSource(path)) {
  const source = sourceFactory('/api/events');
  const handle = (type, event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    routeEvent(app, type, payload);
  };
  for (const type of EVENT_TYPES) {
    source.addEventListener(type, (event) => handle(type, event));
  }
  source.onopen = () => {
    const reconnected = app.state.connection !== 'connecting';
    app.state.connection = 'connected';
    renderConnectionState(app);
    if (reconnected) void resyncWorkspace(app);
  };
  source.onerror = () => {
    app.state.connection = 'reconnecting';
    renderConnectionState(app);
  };
  return source;
}

function renderConnectionState(app) {
  app.renderSidebar?.();
  if (!app.state.selectedId && !app.state.newSession) app.renderCenterView?.();
}

export async function resyncWorkspace(app, options = {}) {
  const { state, actions } = app;
  const refreshers = [
    () => actions.refreshSessions?.(),
    () => actions.refreshProjects?.(),
    () => actions.refreshFolders?.(),
    () => actions.refreshProviders?.(),
    () => actions.refreshSnippets?.(),
    () => actions.refreshThemes?.(),
    () => actions.refreshPreferences?.(),
    () => actions.refreshTrash?.(),
  ];
  const results = await Promise.allSettled(refreshers.map((refresh) => Promise.resolve().then(refresh)));
  reconcileSelectedSession();
  app.renderSidebar?.();
  app.applyPreferences?.();
  app.renderAll?.();
  if (state.dialogs?.type === 'scheduled') void actions.refreshScheduledTasks?.();
  if (state.right?.open && state.right.tab === 'actions') void actions.refreshProjectActions?.();
  if (state.dialogs?.type === 'settings') app.renderDialogs?.();
  if (options.reloadTranscript !== false && state.selectedId && !state.newSession) {
    await actions.loadSession?.(state.selectedId, { silent: true });
  }
  scheduleOverviewRefresh(app);
  return { ok: results.every((result) => result.status === 'fulfilled'), failed: results.filter((result) => result.status === 'rejected').length };
}

export function routeEvent(app, type, event) {
  const { state } = app;
  if (type === 'resync') return handleResync(app);
  if (type === 'session.created' || type === 'session.updated') {
    const session = event.session;
    const sessionId = session?.id ?? event.sessionId;
    const effective = session ? upsertSession(session) ?? session : null;
    if (session && state.sidebar.selectedSessionIds instanceof Set && isArchivedSession(session)) {
      state.sidebar.selectedSessionIds.delete(session.id);
    }
    if (state.newSession && session?.id === state.newSession.id) state.newSession.session = effective;
    if (session && isArchivedSession(session) && state.selectedId === sessionId && reconcileSelectedSession()) {
      app.renderAll();
      scheduleOverviewRefresh(app);
      return;
    }
    const selected = state.selectedId === sessionId;
    const data = state.selectedId ? state.sessionData.get(state.selectedId) : null;
    if (selected && effective && data) {
      const priorStatus = data.status;
      data.session = effective;
      if (Array.isArray(effective.waiting)) data.waiting = effective.waiting;
      if (typeof effective.status === 'string') data.status = effective.status;
      if (priorStatus !== data.status) {
        app.renderComposer();
        app.renderWaitingDock();
      }
    }
    app.renderSidebar();
    app.renderTopbar();
    if (state.newSession && state.newSession.id === session?.id) app.renderLanding();
    scheduleOverviewRefresh(app);
    return;
  }
  if (type === 'session.deleted') {
    if (state.sidebar.selectedSessionIds instanceof Set) {
      state.sidebar.selectedSessionIds.delete(event.sessionId);
    }
    const selectedDeleted = state.selectedId === event.sessionId;
    const draftDeleted = state.newSession?.id === event.sessionId;
    if (draftDeleted) state.newSession = null;
    removeSession(event.sessionId);
    if (selectedDeleted) state.contextPopoverOpen = false;
    if (selectedDeleted || draftDeleted) app.renderAll();
    else app.renderSidebar();
    void app.actions.refreshTrash().then(() => app.renderSidebar()).catch(() => undefined);
    scheduleOverviewRefresh(app);
    return;
  }
  if (type === 'session.error') return showSessionError(app, event);
  if (type === 'engine.output') {
    handleEngineOutput(app, event);
    return;
  }
  if (type === 'waiting.changed') {
    const data = ensureSessionData(event.sessionId);
    data.waiting = event.waiting ?? [];
    if (state.selectedId === event.sessionId) {
      if (data.optimisticPrompt && !data.live && (event.waiting?.length ?? 0) > 0) {
        data.live = { turnId: `waiting_${Date.now()}`, blocks: [], statusText: 'Waiting for you', outcome: null };
        app.scheduleTranscriptRender();
      }
      app.renderWaitingDock();
      app.renderTopbar();
    }
    return;
  }
  if (type === 'transcript.invalidated' || type === 'turn.completed') {
    if (state.selectedId === event.sessionId && !state.newSession) {
      app.actions.scheduleSessionReload(event.sessionId);
    }
    return;
  }
  if (type.startsWith('terminal.')) {
    routeTerminalEvent(app, type, event);
    return;
  }
  if (type === 'config.changed') {
    if (event.providers) state.providers = event.providers;
    if (event.settings) state.configSettings = event.settings;
    void app.actions.refreshProviders().then(() => {
      if (state.dialogs?.type === 'settings') app.renderDialogs();
    }).catch(() => undefined);
    scheduleOverviewRefresh(app);
    return;
  }
  if (type === 'projects.changed') {
    state.projects = event.projects ?? state.projects;
    app.renderAll();
    scheduleOverviewRefresh(app);
    return;
  }
  if (type === 'folders.changed') {
    state.folders = event.folders ?? state.folders;
    app.renderSidebar();
    return;
  }
  routeAuxiliaryEvent(app, type, event);
}

function routeAuxiliaryEvent(app, type, event) {
  const { state } = app;
  if (type === 'attention.changed') {
    const effective = event.session ? upsertSession(event.session) ?? event.session : null;
    const data = state.sessionData.get(event.sessionId);
    if (data && effective) data.session = effective;
    app.renderSidebar();
    app.renderTopbar();
    handleAttentionEvent(app, event);
    scheduleOverviewRefresh(app);
    return;
  }
  if (type === 'project.action.output') {
    app.actions.appendProjectActionOutput(event);
    return;
  }
  if (type === 'project.action.exit') {
    app.actions.applyProjectActionExit(event);
    return;
  }
  if (type === 'project.actions.changed') {
    app.actions.applyProjectActionsChanged(event);
    return;
  }
  if (type === 'preferences.changed') {
    state.preferences = event.preferences ?? state.preferences;
    app.applyPreferences();
    app.renderAll();
    return;
  }
  if (type === 'scheduled.changed') {
    if (state.dialogs?.type === 'scheduled' || state.scheduledTasks.loaded) {
      void app.actions.refreshScheduledTasks();
    }
    scheduleOverviewRefresh(app);
    return;
  }
  if (type === 'queue.changed') {
    const data = state.sessionData.get(event.sessionId);
    if (data) data.queue = event.queue?.items ?? [];
    if (state.selectedId === event.sessionId && !state.newSession) app.renderComposer();
    return;
  }
  if (type === 'snippets.changed') {
    state.snippets = event.snippets ?? state.snippets;
    if (state.dialogs?.type === 'settings') app.renderDialogs();
    return;
  }
  if (type === 'themes.changed') {
    state.themes = event.themes ?? state.themes;
    app.applyPreferences();
    app.renderAll();
    return;
  }
  if (type === 'context.pins.changed') {
    const data = state.sessionData.get(event.sessionId);
    if (data?.context) data.context = { ...data.context, pins: event.pins ?? [] };
    if (data?.sources) data.sources = { ...data.sources, pins: { count: (event.pins ?? []).length } };
    if (state.selectedId === event.sessionId && !state.newSession) {
      if (state.view === 'context') app.renderCenterView();
      app.renderTranscript();
      if (state.contextPopoverOpen) app.renderPopover();
    }
    return;
  }
  if (type === 'goal.loop.changed') {
    const session = state.sessions.find((item) => item.id === event.sessionId);
    if (session) session.goalLoop = event.goalLoop;
    const data = state.sessionData.get(event.sessionId);
    if (data?.session) data.session.goalLoop = event.goalLoop;
    if (state.selectedId === event.sessionId && !state.newSession) {
      if (state.view === 'context') app.renderCenterView();
      if (state.contextPopoverOpen) app.renderPopover();
    }
    return;
  }
  if (type === 'work.changed') {
    applyWorkSnapshot(app, event.sessionId, event.work ?? null);
  }
  if (type === 'workspace.changed') {
    if (state.selectedId === event.sessionId && !state.newSession
      && state.right.tab === 'changes' && state.right.changes) {
      void app.actions.refreshChanges();
    }
  }
}

function routeTerminalEvent(app, type, event) {
  if (type === 'terminal.output') {
    app.actions.appendTerminalOutput(event);
    return;
  }
  if (type === 'terminal.exit') {
    applyTerminalExit(app, event);
    return;
  }
  if (type === 'terminal.updated') {
    applyTerminalUpdated(app, event);
    return;
  }
  if (type === 'terminal.cleared') {
    applyTerminalCleared(app, event);
    return;
  }
  if (type === 'terminal.closed') applyTerminalClosed(app, event);
}

function applyTerminalExit(app, event) {
  const { state } = app;
  if (state.selectedId !== event.sessionId) return;
  const terminal = (state.right.terminals ?? []).find((item) => item.id === event.terminalId);
  if (terminal) {
    terminal.status = event.status ?? (event.error || (event.code === null && !event.signal) ? 'failed' : 'exited');
    terminal.exitCode = event.code ?? null;
    terminal.exitSignal = event.signal ?? null;
    terminal.error = event.error && typeof event.error === 'object'
      ? {
        code: typeof event.error.code === 'string' ? event.error.code : null,
        message: typeof event.error.message === 'string' ? event.error.message : '',
      }
      : null;
    if (Number.isFinite(event.sequence)) terminal.sequence = Math.max(terminal.sequence ?? 0, event.sequence);
  }
  if (state.right.tab === 'terminal') app.renderRightPanel();
}

function applyTerminalUpdated(app, event) {
  const { state } = app;
  if (state.selectedId !== event.sessionId || !event.terminal) return;
  const list = state.right.terminals ?? [];
  const index = list.findIndex((item) => item.id === event.terminalId);
  if (index >= 0) {
    state.right.terminals = list.map((item, position) => (
      position === index ? { ...item, ...event.terminal } : item
    ));
  }
  if (state.right.tab === 'terminal') app.renderRightPanel();
}

function applyTerminalCleared(app, event) {
  const { state } = app;
  if (state.selectedId !== event.sessionId) return;
  const terminal = (state.right.terminals ?? []).find((item) => item.id === event.terminalId);
  if (terminal && Number.isFinite(event.sequence)) terminal.sequence = Math.max(terminal.sequence ?? 0, event.sequence);
  if (state.terminal.activeId === event.terminalId) {
    state.terminal.output = '';
    state.terminal.scrollToBottom = true;
    if (Number.isFinite(event.sequence)) state.terminal.lastSequence = Math.max(state.terminal.lastSequence, event.sequence);
  }
  if (state.right.tab === 'terminal') app.renderRightPanel();
}

function applyTerminalClosed(app, event) {
  const { state } = app;
  if (state.selectedId !== event.sessionId) return;
  const list = state.right.terminals ?? [];
  if (!list.some((item) => item.id === event.terminalId)) return;
  const index = list.findIndex((item) => item.id === event.terminalId);
  const remaining = list.filter((item) => item.id !== event.terminalId);
  state.right.terminals = remaining;
  if (state.terminal.activeId !== event.terminalId) {
    if (state.right.tab === 'terminal') app.renderRightPanel();
    return;
  }
  const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ?? null;
  if (next) {
    void app.actions.selectTerminal(next.id, { focus: false });
    return;
  }
  state.terminal.activeId = null;
  state.terminal.output = '';
  state.terminal.inputDraft = '';
  state.terminal.scrollToBottom = false;
  state.terminal.lastSequence = 0;
  saveTerminalActive(state.selectedId, '');
  if (state.right.tab === 'terminal') app.renderRightPanel();
}

function handleResync(app) {
  void resyncWorkspace(app);
}

function scheduleOverviewRefresh(app) {
  app.actions.scheduleOverviewRefresh?.();
}

function showSessionError(app, event) {
  app.actions.toast(event.error?.message || event.error?.code || 'Session error', 'error');
}

function handleEngineOutput(app, event) {
  const { state } = app;
  const sessionId = event.sessionId;
  if (sessionId !== state.selectedId) return;
  const record = event.output;
  if (!record || typeof record !== 'object') return;
  const data = ensureSessionData(sessionId);
  if (record.type === 'stream_delta') {
    if (record.delta_type !== 'text' && record.delta_type !== 'recovery_attention' && record.delta_type !== 'recovery_explanation') return;
    ensureLive(data, record.turn_id);
    const blocks = data.live.blocks;
    const last = blocks.at(-1);
    if (last?.type === 'message' && last.role === 'assistant') {
      last.content += record.text ?? '';
    } else if (typeof record.text === 'string' && record.text) {
      blocks.push({ type: 'message', role: 'assistant', content: record.text, itemIndex: -1 });
    }
    app.scheduleTranscriptRender();
    return;
  }
  if (record.type === 'tool_status') {
    ensureLive(data, record.turn_id);
    updateLiveTool(data.live, record);
    app.scheduleTranscriptRender();
    return;
  }
  if (record.type === 'review_status') {
    if (!data.live) return;
    const call = findLiveCall(data.live, record.tool_request_id) ?? findLiveCall(data.live, record.provider_call_id);
    if (call) {
      call.result = { ...(call.result ?? {}), reviewOutcome: record.outcome ?? null, reasonCode: record.reason_code ?? null };
      call.status = record.outcome === 'escalate_to_operator' ? 'review_pending' : call.status === 'requested' ? 'review_pending' : call.status;
      app.scheduleTranscriptRender();
    }
    return;
  }
  if (record.type === 'state_status') {
    ensureLive(data, record.turn_id);
    data.live.statusText = STATE_LABELS.get(record.semantic_state) ?? 'Working';
    app.scheduleTranscriptRender();
    return;
  }
  if (record.type === 'turn_result') {
    if (data.live) data.live.outcome = { outcome: record.outcome };
    data.status = 'idle';
    app.scheduleTranscriptRender();
    app.renderComposer();
    app.renderWaitingDock();
    app.renderTopbar();
    return;
  }
  if (record.type === 'context_status' || record.type === 'context_usage') {
    if (data.context) data.context.contextUsage = data.context.contextUsage ?? null;
  }
}

function ensureLive(data, turnId) {
  const id = turnId || data.live?.turnId || 'live';
  if (!data.live || data.live.turnId !== id) {
    data.live = { turnId: id, blocks: [], statusText: data.live?.statusText ?? 'Working', outcome: null };
  }
}

function updateLiveTool(live, record) {
  // Why: live call identity prefers the sealed tool request id so it matches the replayed transcript call.
  const id = record.tool_request_id ?? record.provider_call_id ?? `${record.tool}:${Date.now()}`;
  let call = findLiveCall(live, record.tool_request_id) ?? findLiveCall(live, record.provider_call_id) ?? findLiveCall(live, id);
  if (!call && !record.tool_request_id && !record.provider_call_id) call = findUnidentifiedLiveCall(live, record.tool);
  if (!call) {
    call = {
      id, tool: record.tool ?? 'tool', phase: phaseForTool(record.tool),
      arguments: record.arguments ?? null, status: record.status ?? 'requested',
      target: record.target ?? null, result: null, changedFiles: [], itemIndex: -1,
    };
    live.blocks.push({ type: 'tool', call });
  }
  if (record.tool_request_id) call.toolRequestId = record.tool_request_id;
  if (record.provider_call_id) call.providerCallId = record.provider_call_id;
  if (record.arguments) call.arguments = record.arguments;
  if (record.target) call.target = record.target;
  if (record.status) call.status = record.status;
  if (record.review_path) call.reviewPath = record.review_path;
  if (record.display_content || record.reason_code || record.outcome) {
    call.result = {
      ...(call.result ?? {}),
      ...(record.display_content ? { content: record.display_content } : {}),
      ...(record.reason_code ? { reasonCode: record.reason_code } : {}),
      ...(record.review_outcome ? { reviewOutcome: record.review_outcome } : {}),
      ...(Number.isFinite(record.elapsed_ms) ? { elapsedMs: record.elapsed_ms } : {}),
    };
  }
  const tone = statusTone(call.status);
  if (tone === 'success' && EDIT_TOOLS.has(call.tool)) call.changedFiles = liveChangedFiles(call);
  else if (tone === 'error') call.changedFiles = [];
}

function findLiveCall(live, id) {
  if (!id) return null;
  for (const block of live.blocks) {
    if (block.type === 'tool' && (block.call.id === id || block.call.toolRequestId === id || block.call.providerCallId === id)) return block.call;
  }
  return null;
}

function findUnidentifiedLiveCall(live, tool) {
  for (const block of live.blocks) {
    if (block.type !== 'tool') continue;
    const call = block.call;
    if (call.tool === tool && !call.toolRequestId && !call.providerCallId) return call;
  }
  return null;
}

function liveChangedFiles(call) {
  const args = call.arguments;
  if (!args || typeof args !== 'object') return [];
  const path = args.path || args.file_path || args.filePath || args.file;
  if (!path) return [];
  if (call.tool === 'fs_write_text') return [{ path: String(path).replaceAll('\\', '/'), additions: lineCount(args.content), deletions: 0, operations: [call.tool] }];
  if (call.tool === 'fs_edit_text') {
    return [{
      path: String(path).replaceAll('\\', '/'),
      additions: lineCount(args.new_text ?? args.newText ?? args.content),
      deletions: lineCount(args.old_text ?? args.oldText ?? args.find ?? args.search),
      operations: [call.tool],
    }];
  }
  return [{ path: String(path).replaceAll('\\', '/'), additions: 0, deletions: 0, operations: [call.tool] }];
}

function lineCount(value) {
  if (typeof value !== 'string' || value.length === 0) return 0;
  const lines = value.replace(/\r\n/gu, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}
