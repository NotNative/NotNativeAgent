// SPDX-License-Identifier: Apache-2.0
export const PALETTE_RECENT_LIMIT = 8;
export const PALETTE_ACTION_LIMIT = 12;
export const PALETTE_SESSION_LIMIT = 8;
export const PALETTE_MESSAGE_LIMIT = 8;
export const PALETTE_ENTRY_LIMIT = 30;

export function queryTokens(query) {
  return typeof query === 'string'
    ? query.trim().toLowerCase().split(/\s+/u).filter(Boolean) : [];
}

export function matchesPaletteQuery(text, query) {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return true;
  const haystack = String(text ?? '').toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function destinationName(session, projects = []) {
  if (session?.destination?.kind !== 'project') return 'Chats';
  const project = projects.find((item) => item.id === session.destination.projectId);
  return project?.name ?? 'Project';
}

export function recentPaletteSessions(sessions, limit = PALETTE_RECENT_LIMIT) {
  return [...(sessions ?? [])]
    .filter((session) => session.archivedAt === null || session.archivedAt === undefined)
    .sort((left, right) => (
      (right.lastActivityAt ?? right.updatedAt ?? 0) - (left.lastActivityAt ?? left.updatedAt ?? 0)
    ))
    .slice(0, limit);
}

export function filterPaletteCommands(commands, query, limit = PALETTE_ACTION_LIMIT) {
  const list = commands ?? [];
  const tokens = queryTokens(query);
  if (tokens.length === 0) return list.slice(0, limit);
  return list.filter((command) => (
    matchesPaletteQuery(`${command.label ?? ''} ${command.keywords ?? ''}`, query)
  )).slice(0, limit);
}

export function localSessionMatches(sessions, projects, query, limit = PALETTE_SESSION_LIMIT) {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const matches = [];
  for (const session of sessions ?? []) {
    const destination = destinationName(session, projects);
    const title = typeof session.title === 'string' ? session.title : '';
    const haystack = `${title}\n${destination}`.toLowerCase();
    if (!tokens.every((token) => haystack.includes(token))) continue;
    const titleMatch = tokens.every((token) => title.toLowerCase().includes(token));
    matches.push({ session, titleMatch, offset: session.lastActivityAt ?? session.updatedAt ?? 0 });
  }
  matches.sort((left, right) => Number(right.titleMatch) - Number(left.titleMatch)
    || right.offset - left.offset || String(left.session.title).localeCompare(String(right.session.title)));
  return matches.slice(0, limit).map((match) => match.session);
}

export function buildPaletteEntries(input) {
  const query = typeof input.query === 'string' ? input.query : '';
  const trimmed = query.trim();
  const projects = input.projects ?? [];
  const commands = filterPaletteCommands(input.commands ?? [], trimmed);
  const entries = commands.map((command) => ({
    kind: 'command',
    id: `command:${command.id}`,
    group: 'Actions',
    commandId: command.id,
    label: command.label,
    hint: command.hint ?? '',
    icon: command.icon ?? 'spark',
  }));
  if (!trimmed) {
    for (const session of recentPaletteSessions(input.sessions ?? [], PALETTE_RECENT_LIMIT)) {
      entries.push(sessionEntry(session, projects));
    }
    return entries.slice(0, PALETTE_ENTRY_LIMIT);
  }
  const search = input.search && input.searchQuery === trimmed ? input.search : null;
  const sessions = search?.sessions ?? localSessionMatches(input.sessions ?? [], projects, trimmed);
  for (const session of sessions.slice(0, PALETTE_SESSION_LIMIT)) {
    entries.push(sessionEntry(session, projects));
  }
  const messages = (search?.messages ?? []).slice(0, PALETTE_MESSAGE_LIMIT);
  for (let index = 0; index < messages.length; index += 1) {
    const hit = messages[index];
    entries.push({
      kind: 'message',
      id: `message:${hit.sessionId}:${hit.turnId ?? 'turn'}:${index}`,
      group: 'Messages',
      sessionId: hit.sessionId,
      sessionTitle: hit.sessionTitle ?? 'Conversation',
      turnId: hit.turnId ?? null,
      role: hit.role === 'user' ? 'user' : 'assistant',
      snippet: boundedText(hit.snippet ?? '', 240),
      subtitle: destinationName({ destination: hit.destination }, projects),
      archived: hit.archivedAt !== null && hit.archivedAt !== undefined,
    });
  }
  return entries.slice(0, PALETTE_ENTRY_LIMIT);
}

function sessionEntry(session, projects) {
  return {
    kind: 'session',
    id: `session:${session.id}`,
    group: 'Sessions',
    sessionId: session.id,
    title: session.title ?? 'New chat',
    subtitle: destinationName(session, projects),
    archived: session.archivedAt !== null && session.archivedAt !== undefined,
    draft: session.draft === true,
    destinationKind: session.destination?.kind === 'chats' ? 'chats' : 'project',
  };
}

function boundedText(value, maximum) {
  const text = String(value ?? '');
  if (text.length <= maximum) return text;
  return `${[...text].slice(0, maximum - 1).join('').trimEnd()}…`;
}
