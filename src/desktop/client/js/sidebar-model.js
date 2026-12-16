// SPDX-License-Identifier: Apache-2.0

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

export function isPinnedSession(session) {
  return Number.isSafeInteger(session?.pinnedAt) && session.pinnedAt > 0;
}

export function pinToggleLabel(session) {
  return isPinnedSession(session) ? 'Unpin session' : 'Pin session';
}

// Why: the sidebar shows each session in exactly one place. Pinned sessions move to Pinned
// until unpinned; project chats stay Active until marked done, then file under their project;
// projectless chats stay under Chats.
export function sidebarModel(sessions, projects) {
  const visible = sessions.filter((session) => session.archivedAt === null || session.archivedAt === undefined);
  const archived = sessions
    .filter((session) => session.archivedAt !== null && session.archivedAt !== undefined)
    .sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0));
  const pinned = visible.filter(isPinnedSession).sort(comparePinned);
  const unpinned = visible.filter((session) => !isPinnedSession(session));
  const projectSessions = unpinned.filter((session) => session.destination?.kind === 'project');
  const active = sortSessions(projectSessions.filter((session) => session.workState !== 'done'));
  const chats = sortSessions(unpinned.filter((session) => session.destination?.kind === 'chats'));
  const projectGroups = projects.map((project) => ({
    project,
    sessions: sortSessions(projectSessions.filter((session) => (
      session.destination.projectId === project.id && session.workState === 'done'
    ))),
  }));
  return { pinned, active, chats, projectGroups, archived };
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
