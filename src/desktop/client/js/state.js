// SPDX-License-Identifier: Apache-2.0
import { readSidebarCollapseState } from './sidebar-collapse.js';

const STORAGE = {
  selected: 'nna.desktop.selected',
  view: 'nna.desktop.view',
  rightOpen: 'nna.desktop.rightOpen',
  rightTab: 'nna.desktop.rightTab',
  rightWidth: 'nna.desktop.rightWidth',
  terminalActive: 'nna.desktop.terminalActive',
  terminalShell: 'nna.desktop.terminalShell',
};

const storedSidebarCollapse = readSidebarCollapseState();

export function resetFilePanelState(right = state.right, options = {}) {
  right.openFile = null;
  right.editContent = '';
  right.editDirty = false;
  right.fileError = null;
  right.fileSaving = false;
  right.fileSaveError = null;
  right.fileSaved = false;
  if (options.bumpRequests === true) {
    right.fileRequestId = (right.fileRequestId ?? 0) + 1;
    right.fileSearchRequestId = (right.fileSearchRequestId ?? 0) + 1;
  }
}

export const state = {
  info: null,
  preferences: {
    theme: 'system', customThemeId: null, density: 'comfortable', reduceMotion: false,
    browserNotifications: false, shortcuts: {},
  },
  resolvedThemeDark: false,
  presenceError: null,
  projects: [],
  folders: [],
  snippets: [],
  themes: [],
  sessions: [],
  trash: [],
  providers: { profiles: [], primary: { providerId: null, model: null }, providerless: true },
  configSettings: null,
  selectedId: readStorage(STORAGE.selected, null),
  view: readStorage(STORAGE.view, 'chat'),
  newSession: null,
  contextPopoverOpen: false,
  sessionData: new Map(),
  expandedTurns: new Set(),
  openGroups: new Set(),
  collapsedGroups: new Set(),
  expandedCalls: new Set(),
  expandedDiffs: new Set(),
  diffCache: new Map(),
  sidebar: {
    mobileOpen: false, showArchive: storedSidebarCollapse.archiveExpanded,
    collapsedProjects: storedSidebarCollapse.collapsedProjects,
    collapsedSections: storedSidebarCollapse.collapsedSections,
    searchQuery: '', selectionMode: false, selectedSessionIds: new Set(),
  },
  right: {
    open: readStorage(STORAGE.rightOpen, typeof window !== 'undefined' && window.innerWidth > 1180 ? 'true' : 'false') !== 'false',
    tab: readStorage(STORAGE.rightTab, 'files'),
    width: Number(readStorage(STORAGE.rightWidth, '380')) || 380,
    files: null,
    changes: null,
    changesLoading: false,
    changesError: null,
    changesRequestId: 0,
    terminals: null,
    openFile: null,
    editContent: '',
    editDirty: false,
    fileError: null,
    fileRequestId: 0,
    fileSearchRequestId: 0,
    fileSaving: false,
    fileSaveError: null,
    fileSaved: false,
    diff: null,
    turnReview: null,
    search: '',
    searchResults: null,
    commitMessage: '',
    gitBusy: false,
    gitError: null,
    sourceControl: null,
    sourceControlLoading: false,
    sourceControlError: null,
    projectActions: null,
    projectActionForm: null,
    projectActionLogs: null,
    projectActionError: null,
    devServers: null,
    browser: {
      sessionId: null, url: '', draft: '', error: null, loading: false, reloadToken: 0,
    },
  },
  terminal: {
    activeId: null,
    output: '',
    inputDraft: '',
    scrollToBottom: false,
    status: 'idle',
    shells: [],
    shellsLoaded: false,
    shell: readStorage(STORAGE.terminalShell, 'auto') || 'auto',
    lastSequence: 0,
    renamingId: null,
    renameDraft: '',
  },
  dialogs: null,
  scheduledTasks: {
    tasks: [], loaded: false, loading: false, reload: false,
    editingId: null, form: null, confirmDeleteId: null, error: null, busy: false,
  },
  settingsUi: {
    tab: 'providers', form: null, formError: null, formFieldErrors: {}, models: {},
    message: null, busy: false, editing: null,
    snippets: { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false },
    themes: { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false },
    shortcuts: { recordingId: null, error: null, busy: false },
  },
  toasts: [],
  connection: 'connecting',
  overview: { data: null, loaded: false, loading: false, error: null, sequence: 0 },
  diagnostics: {
    data: null, loaded: false, loading: false, error: null, sequence: 0,
    exporting: false, exportResult: null, exportError: null,
  },
  composer: {
    drafts: new Map(), attachments: new Map(), modes: new Map(),
    failedAttachments: new Map(), references: new Map(),
    attachmentNotice: null, skills: null,
  },
  waitingDock: { selectedId: null, busyId: null, busyAction: null, collapsed: false, questionDrafts: new Map() },
  workPanel: { collapsed: new Set(), editingGoal: new Set(), focusSelector: null },
  palette: {
    open: false, query: '', index: 0, entryCount: 0,
    loading: false, response: null, responseQuery: '', error: null, sequence: 0,
  },
};

export function newSessionData(session = null) {
  return {
    session,
    status: session?.status ?? 'idle',
    waiting: session?.waiting ?? [],
    queue: [],
    turns: [],
    outcome: null,
    loaded: false,
    loading: false,
    live: null,
    steeringEcho: [],
    optimisticPrompt: null,
    reloadRequested: false,
    work: null,
    context: null,
    contextLoaded: false,
    sources: null,
    sourcesLoaded: false,
    sourcesLoading: false,
    sourcesError: null,
    trajectory: null,
    trajectoryLoaded: false,
    trajectoryLoading: false,
    trajectoryError: null,
    trajectoryFamily: 'all',
    trajectoryQuery: '',
    trajectorySelected: new Set(),
    trajectoryRequestSeq: 0,
    error: null,
  };
}

export function ensureSessionData(sessionId) {
  let data = state.sessionData.get(sessionId);
  if (!data) {
    data = newSessionData(findSession(sessionId));
    state.sessionData.set(sessionId, data);
  }
  return data;
}

export function findSession(sessionId) {
  return state.sessions.find((session) => session.id === sessionId) ?? null;
}

export function upsertSession(session) {
  if (!session || !session.id) return null;
  const index = state.sessions.findIndex((item) => item.id === session.id);
  let effective = session;
  if (index >= 0) {
    const existing = state.sessions[index];
    if (isStaleSessionSnapshot(existing, session)) effective = mergeVolatileSessionFields(existing, session);
    state.sessions[index] = effective;
  } else state.sessions.push(session);
  const data = state.sessionData.get(session.id);
  if (data) {
    data.session = effective;
    if (typeof session.status === 'string') data.status = session.status;
    if (Array.isArray(session.waiting)) data.waiting = session.waiting;
  }
  if (state.newSession?.id === session.id) state.newSession.session = effective;
  return effective;
}

function isStaleSessionSnapshot(existing, incoming) {
  return Number.isFinite(existing?.updatedAt) && Number.isFinite(incoming?.updatedAt)
    && existing.updatedAt > incoming.updatedAt;
}

function mergeVolatileSessionFields(existing, incoming) {
  // Why: an in-flight HTTP snapshot must not roll back newer metadata received from another window's event.
  const merged = { ...existing };
  for (const key of ['status', 'waiting', 'contextUsage']) {
    if (Object.hasOwn(incoming, key)) merged[key] = incoming[key];
  }
  return merged;
}

export function removeSession(sessionId) {
  state.sessions = state.sessions.filter((session) => session.id !== sessionId);
  state.sessionData.delete(sessionId);
  clearSessionComposerState(sessionId);
  if (state.sidebar?.selectedSessionIds instanceof Set) state.sidebar.selectedSessionIds.delete(sessionId);
  if (state.selectedId === sessionId) {
    state.selectedId = null;
    state.contextPopoverOpen = false;
    saveStorage(STORAGE.selected, '');
  }
}

export function clearSessionComposerState(sessionId) {
  const composer = state.composer;
  if (!composer) return;
  composer.drafts?.delete?.(sessionId);
  composer.attachments?.delete?.(sessionId);
  if (composer.references instanceof Map) composer.references.delete(sessionId);
  if (composer.failedAttachments instanceof Map) composer.failedAttachments.delete(sessionId);
  if (composer.modes instanceof Map) composer.modes.delete(sessionId);
}

export function isArchivedSession(session) {
  return Boolean(session && Number.isSafeInteger(session.archivedAt) && session.archivedAt > 0);
}

export function reconcileSelectedSession() {
  const selectedId = state.selectedId;
  if (!selectedId) return false;
  const session = findSession(selectedId);
  if (session && !isArchivedSession(session)) return false;
  if (!session) state.sessionData.delete(selectedId);
  if (state.newSession?.id === selectedId) state.newSession = null;
  if (state.sidebar?.selectedSessionIds instanceof Set) state.sidebar.selectedSessionIds.delete(selectedId);
  state.contextPopoverOpen = false;
  selectSessionState(null);
  return true;
}

export function destinationLabel(session) {
  if (!session || session.destination?.kind !== 'project') return 'Chats';
  const project = state.projects.find((item) => item.id === session.destination.projectId);
  return project?.name ?? 'Project';
}

export function modelLabel(model) {
  if (!model) return 'Default model';
  const profile = state.providers.profiles.find((item) => item.providerId === model.providerId || item.profile_id === model.providerId);
  if (!profile) return `${model.providerId} / ${model.model}`;
  const name = profile.displayName || profile.display_name || profile.providerId || profile.profile_id;
  const selectedModel = profile.model || model.model;
  return `${name} · ${selectedModel}`;
}

export function profileFields(profile) {
  return {
    providerId: profile.providerId ?? profile.profile_id,
    model: profile.model ?? profile.model,
    name: profile.displayName ?? profile.display_name ?? profile.providerId ?? profile.profile_id,
    endpoint: profile.endpoint,
    credentialEnv: profile.credential_env ?? profile.credentialEnv ?? '',
    contextLimitBytes: profile.context_limit_bytes ?? profile.contextLimitBytes ?? null,
    outputLimitTokens: profile.output_limit_tokens ?? profile.outputLimitTokens ?? null,
    revision: profile.profile_revision ?? null,
    active: profile.active === true,
  };
}

export function selectSessionState(sessionId) {
  state.selectedId = sessionId;
  saveStorage(STORAGE.selected, sessionId ?? '');
}

export function setView(view) {
  state.view = view;
  saveStorage(STORAGE.view, view);
}

export const persistView = setView;

export function saveRightState() {
  saveStorage(STORAGE.rightOpen, state.right.open ? 'true' : 'false');
  saveStorage(STORAGE.rightTab, state.right.tab);
  saveStorage(STORAGE.rightWidth, String(state.right.width));
}

export function readTerminalActive(sessionId) {
  if (!sessionId) return null;
  return readStorage(`${STORAGE.terminalActive}:${sessionId}`, null) || null;
}

export function saveTerminalActive(sessionId, terminalId) {
  if (!sessionId) return;
  saveStorage(`${STORAGE.terminalActive}:${sessionId}`, terminalId ?? '');
}

export function saveTerminalShell(shellId) {
  saveStorage(STORAGE.terminalShell, shellId || 'auto');
}

export function readStorage(key, fallback) {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

export function saveStorage(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Why: storage may be unavailable in privacy modes; view state is a convenience, not authority.
  }
}
