// SPDX-License-Identifier: Apache-2.0

// Why: the sidebar shows each session in exactly one place. Project chats stay Active
// until marked done, then file under their project; projectless chats stay under Chats.
export function sidebarModel(sessions, projects) {
  const visible = sessions.filter((session) => session.archivedAt === null || session.archivedAt === undefined);
  const archived = sessions
    .filter((session) => session.archivedAt !== null && session.archivedAt !== undefined)
    .sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0));
  const projectSessions = visible.filter((session) => session.destination?.kind === 'project');
  const active = sortSessions(projectSessions.filter((session) => session.workState !== 'done'));
  const chats = sortSessions(visible.filter((session) => session.destination?.kind === 'chats'));
  const projectGroups = projects.map((project) => ({
    project,
    sessions: sortSessions(projectSessions.filter((session) => (
      session.destination.projectId === project.id && session.workState === 'done'
    ))),
  }));
  return { active, chats, projectGroups, archived };
}

function sortSessions(sessions) {
  return [...sessions].sort((left, right) => {
    if (left.workState !== right.workState) return left.workState === 'done' ? 1 : -1;
    return (right.lastActivityAt ?? right.updatedAt ?? 0) - (left.lastActivityAt ?? left.updatedAt ?? 0);
  });
}
