// SPDX-License-Identifier: Apache-2.0
import { buildFolderTree } from './folders-model.js';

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
  const stack = [...model.folderGroups].reverse();
  while (stack.length > 0) {
    const group = stack.pop();
    for (const session of group.sessions ?? []) push(session);
    const children = group.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  for (const session of model.active) push(session);
  for (const session of model.chats) push(session);
  for (const group of model.projectGroups) {
    for (const session of group.sessions) push(session);
  }
  return ordered;
}

export function isPinnedSession(session) {
  return Number.isSafeInteger(session?.pinnedAt) && session.pinnedAt > 0;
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
  const folderIds = new Set(folderList.map((folder) => folder.id));
  const visible = sessions.filter((session) => session.archivedAt === null || session.archivedAt === undefined);
  const archived = sessions
    .filter((session) => session.archivedAt !== null && session.archivedAt !== undefined)
    .sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0));
  const pinned = visible.filter(isPinnedSession).sort(comparePinned);
  const unpinned = visible.filter((session) => !isPinnedSession(session));
  const filed = unpinned.filter((session) => folderIds.has(session.folderId));
  const unfiled = unpinned.filter((session) => !folderIds.has(session.folderId));
  const folderGroups = attachFolderSessions(buildFolderTree(folderList), filed);
  const projectSessions = unfiled.filter((session) => session.destination?.kind === 'project');
  const active = sortSessions(projectSessions.filter((session) => session.workState !== 'done'));
  const chats = sortSessions(unfiled.filter((session) => session.destination?.kind === 'chats'));
  const projectGroups = projects.map((project) => ({
    project,
    sessions: sortSessions(projectSessions.filter((session) => (
      session.destination.projectId === project.id && session.workState === 'done'
    ))),
  }));
  return { pinned, folderGroups, active, chats, projectGroups, archived };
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
