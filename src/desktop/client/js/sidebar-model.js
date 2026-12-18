// SPDX-License-Identifier: Apache-2.0
import { buildFolderTree, folderAppliesToSession, folderProjectId } from './folders-model.js';

export function filterSidebarSessions(sessions, projects, query) {
  const tokens = typeof query === 'string'
    ? query.trim().toLowerCase().split(/\s+/u).filter(Boolean) : [];
  if (tokens.length === 0) return sessions;
  return sessions.filter((session) => {
    let destination = 'chats projectless';
    if (session.destination?.kind === 'project') {
      const project = projects.find((item) => item.id === session.destination.projectId);
      destination = `${project?.name ?? ''} ${project?.directory ?? ''} project`;
    }
    const haystack = `${session.title ?? ''}\n${destination}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function visibleSidebarSessions(sessions, projects, folders = [], query = '') {
  const filtered = filterSidebarSessions(sessions, projects, query);
  const model = sidebarModel(filtered, projects, folders);
  const ordered = [];
  const seen = new Set();
  const push = (session) => {
    if (session && !seen.has(session.id)) {
      seen.add(session.id);
      ordered.push(session);
    }
  };
  for (const session of model.pinned) push(session);
  pushFolderGroupSessions(model.folderGroups, push);
  for (const session of model.active) push(session);
  for (const session of model.chats) push(session);
  for (const group of model.projectGroups) {
    pushFolderGroupSessions(group.folderGroups ?? [], push);
    for (const session of group.sessions) push(session);
  }
  return ordered;
}

function pushFolderGroupSessions(groups, push) {
  const stack = [...groups].reverse();
  while (stack.length > 0) {
    const group = stack.pop();
    for (const session of group.sessions ?? []) push(session);
    const children = group.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
}

export function isPinnedSession(session) {
  return Number.isSafeInteger(session?.pinnedAt) && session.pinnedAt > 0;
}

export function collectFolderGroupSessions(group) {
  const collected = [];
  const stack = Array.isArray(group) ? [...group].reverse() : [group];
  const visited = new Set();
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    const id = node.folder?.id;
    if (id !== undefined) {
      if (visited.has(id)) continue;
      visited.add(id);
    }
    for (const session of node.sessions ?? []) collected.push(session);
    const children = node.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return collected;
}

export function folderGroupSessionCount(group) {
  return collectFolderGroupSessions(group).length;
}

export function projectGroupSessions(group) {
  const collected = [...(group?.sessions ?? [])];
  const folderGroups = Array.isArray(group?.folderGroups) ? group.folderGroups : [];
  for (const folderGroup of folderGroups) {
    collected.push(...collectFolderGroupSessions(folderGroup));
  }
  return collected;
}

export function projectGroupSessionCount(group) {
  return projectGroupSessions(group).length;
}

// Why: collapsed headers must stay honest about hidden live state. Wait-on-operator outranks
// running work, which outranks unread completions, matching the row status priority.
export function summarizeSidebarActivity(sessions) {
  let waiting = false;
  let running = false;
  let unreadKind = null;
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session) continue;
    if (session.status === 'waiting') waiting = true;
    else if (session.status === 'running') running = true;
    if (session.unread === true) {
      const kind = session.attention?.kind ?? 'ready';
      if (kind === 'waiting') waiting = true;
      else if (unreadKind === null) unreadKind = kind;
    }
  }
  if (waiting) {
    return { kind: 'waiting', label: 'Waiting on you', description: 'contains a session waiting on you' };
  }
  if (running) {
    return { kind: 'running', label: 'Running', description: 'contains a running session' };
  }
  if (unreadKind === 'error') {
    return { kind: 'unread', label: 'Turn needs attention', description: 'contains a session that needs attention' };
  }
  if (unreadKind !== null) {
    return { kind: 'unread', label: 'Turn completed', description: 'contains an unread session' };
  }
  return null;
}

export function pinToggleLabel(session) {
  return isPinnedSession(session) ? 'Unpin session' : 'Pin session';
}

export function sessionWorktreeLabel(session) {
  const branch = session?.worktree?.branch;
  return typeof branch === 'string' && branch ? `Worktree · ${branch}` : null;
}

export function isLeadSession(session) {
  return session?.role === 'lead';
}

export function sessionRoleLabel(role) {
  return role === 'lead' ? 'Lead' : 'Session';
}

export function sessionRoleToggleLabel(session) {
  return isLeadSession(session) ? 'Use as session' : 'Make lead';
}

// Why: the sidebar shows each session in exactly one place. Pinned sessions move to Pinned
// until unpinned; custom folders claim assigned sessions next; remaining project chats stay
// Active until marked done, then file under their project; projectless chats stay under Chats.
export function sidebarModel(sessions, projects, folders = []) {
  const folderList = Array.isArray(folders) ? folders : [];
  const projectList = Array.isArray(projects) ? projects : [];
  const projectIds = new Set(projectList.map((project) => project.id));
  const folderById = new Map(folderList.map((folder) => [folder.id, folder]));
  const visible = sessions.filter((session) => session.archivedAt === null || session.archivedAt === undefined);
  const archived = sessions
    .filter((session) => session.archivedAt !== null && session.archivedAt !== undefined)
    .sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0));
  const pinned = visible.filter(isPinnedSession).sort(comparePinned);
  const unpinned = visible.filter((session) => !isPinnedSession(session));
  const filedIds = new Set();
  for (const session of unpinned) {
    const folder = folderById.get(session.folderId);
    if (!folder || !folderAppliesToSession(folder, session)) continue;
    const scope = folderProjectId(folder);
    if (scope === null || projectIds.has(scope)) filedIds.add(session.id);
  }
  const filed = unpinned.filter((session) => filedIds.has(session.id));
  const unfiled = unpinned.filter((session) => !filedIds.has(session.id));
  const globalFolders = folderList.filter((folder) => folderProjectId(folder) === null);
  const globalFiled = filed.filter((session) => folderProjectId(folderById.get(session.folderId)) === null);
  const folderGroups = attachFolderSessions(buildFolderTree(globalFolders), globalFiled);
  const projectSessions = unfiled.filter((session) => session.destination?.kind === 'project');
  const active = sortSessions(projectSessions.filter((session) => session.workState !== 'done'));
  const chats = sortSessions(unfiled.filter((session) => session.destination?.kind === 'chats'));
  const projectGroups = projectList.map((project) => projectGroup(project, folderList, filed, projectSessions));
  return { pinned, folderGroups, active, chats, projectGroups, archived };
}

function projectGroup(project, folders, filed, projectSessions) {
  const scopedFolders = folders.filter((folder) => folderProjectId(folder) === project.id);
  const scopedFiled = filed.filter((session) => folderProjectId(folderByIdFor(folders, session.folderId)) === project.id);
  return {
    project,
    sessions: sortSessions(projectSessions.filter((session) => (
      session.destination.projectId === project.id && session.workState === 'done'
    ))),
    folderGroups: attachFolderSessions(buildFolderTree(scopedFolders), scopedFiled),
  };
}

function folderByIdFor(folders, folderId) {
  return folders.find((folder) => folder.id === folderId) ?? null;
}

function attachFolderSessions(roots, filed) {
  const byFolder = new Map();
  for (const session of filed) {
    const key = session.folderId;
    if (!byFolder.has(key)) {
      byFolder.set(key, []);
    }
    byFolder.get(key).push(session);
  }
  const stack = [...roots];
  const visited = new Set();
  while (stack.length > 0) {
    const node = stack.pop();
    if (visited.has(node.folder.id)) {
      continue;
    }
    visited.add(node.folder.id);
    node.sessions = sortSessions(byFolder.get(node.folder.id) ?? []);
    for (const child of node.children) {
      stack.push(child);
    }
  }
  return roots;
}

function sortSessions(sessions) {
  return [...sessions].sort((left, right) => {
    if (left.workState !== right.workState) return left.workState === 'done' ? 1 : -1;
    return (right.lastActivityAt ?? right.updatedAt ?? 0) - (left.lastActivityAt ?? left.updatedAt ?? 0);
  });
}

function comparePinned(left, right) {
  const byPin = (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0);
  if (byPin !== 0) return byPin;
  return (right.lastActivityAt ?? right.updatedAt ?? 0) - (left.lastActivityAt ?? left.updatedAt ?? 0);
}
