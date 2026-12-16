// SPDX-License-Identifier: Apache-2.0
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ContractError } from '../../ids.js';
import { restoreSessionRecords } from '../../persistence/session-history.js';
import { recoverJournal } from '../../store.js';

export const MAX_SEARCH_QUERY = 200;
export const MAX_SEARCH_LIMIT = 50;
export const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SCAN_SESSIONS = 150;
const MAX_JOURNAL_BYTES = 8_388_608;
const MAX_TOTAL_JOURNAL_BYTES = 33_554_432;
const MAX_MESSAGE_CHARS = 131_072;
const MAX_SNIPPET_CHARS = 240;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/u;

export function validateSearchQuery(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_search_invalid', 'search query must be bounded text');
  }
  const query = value.trim();
  if (!query || query.length > MAX_SEARCH_QUERY || /[\u0000-\u001f\u007f]/u.test(query)) {
    throw new ContractError('desktop_search_invalid', 'search query must be printable text up to 200 characters');
  }
  const tokens = query.toLowerCase().split(/\s+/u).filter(Boolean);
  return { query, tokens };
}

export async function searchDesktop(input) {
  const parsed = validateSearchQuery(input.query);
  const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    throw new ContractError('desktop_search_invalid', 'search limit must be between 1 and 50');
  }
  const projects = new Map((input.projects ?? []).map((project) => [project.id, project]));
  const sessionHits = sessionSearchResults(input.sessions ?? [], projects, parsed, limit);
  const messageResult = await messageSearchResults(input.sessions ?? [], input.paths?.sessions, parsed, limit);
  return {
    query: parsed.query,
    sessions: sessionHits.results,
    messages: messageResult.results,
    scanned: messageResult.scanned,
    truncated: sessionHits.truncated || messageResult.truncated,
  };
}

function sessionSearchResults(sessions, projects, parsed, limit) {
  const matches = [];
  for (const session of sessions) {
    const destination = describeDestination(session.destination, projects);
    const titleLower = typeof session.title === 'string' ? session.title.toLowerCase() : '';
    const destinationLower = destination.toLowerCase();
    const haystack = `${titleLower}\n${destinationLower}`;
    if (!parsed.tokens.every((token) => haystack.includes(token))) continue;
    const titleMatch = parsed.tokens.every((token) => titleLower.includes(token));
    const destinationMatch = parsed.tokens.every((token) => destinationLower.includes(token));
    matches.push({
      score: titleMatch ? (titleLower.includes(parsed.query.toLowerCase()) ? 3 : 2) : destinationMatch ? 1 : 1,
      offset: session.lastActivityAt ?? session.updatedAt ?? 0,
      session: {
        id: session.id,
        title: session.title,
        destination: session.destination,
        archivedAt: Number.isSafeInteger(session.archivedAt) ? session.archivedAt : null,
        workState: session.workState ?? 'open',
        draft: session.draft === true,
        lastActivityAt: session.lastActivityAt ?? session.updatedAt ?? 0,
        updatedAt: session.updatedAt ?? session.lastActivityAt ?? 0,
      },
    });
  }
  matches.sort((left, right) => right.score - left.score || right.offset - left.offset
    || String(left.session.title).localeCompare(String(right.session.title)));
  return {
    results: matches.slice(0, limit).map((match) => match.session),
    truncated: matches.length > limit,
  };
}

async function messageSearchResults(sessions, sessionsRoot, parsed, limit) {
  if (typeof sessionsRoot !== 'string' || !sessionsRoot) {
    return { results: [], scanned: 0, truncated: false };
  }
  const ordered = [...sessions].sort((left, right) => (
    (right.lastActivityAt ?? right.updatedAt ?? 0) - (left.lastActivityAt ?? left.updatedAt ?? 0)
  ));
  const candidates = ordered.slice(0, MAX_SCAN_SESSIONS);
  const results = [];
  let scanned = 0;
  let totalBytes = 0;
  let truncated = ordered.length > candidates.length;
  for (const session of candidates) {
    if (results.length > limit) {
      truncated = true;
      break;
    }
    if (typeof session.id !== 'string' || !SAFE_SESSION_ID.test(session.id)) continue;
    const journalPath = join(sessionsRoot, `${session.id}.journal.ndjson`);
    let bytes = 0;
    try {
      const info = await stat(journalPath);
      if (!info.isFile()) continue;
      bytes = info.size;
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      truncated = true;
      continue;
    }
    if (bytes > MAX_JOURNAL_BYTES || totalBytes + bytes > MAX_TOTAL_JOURNAL_BYTES) {
      truncated = true;
      continue;
    }
    totalBytes += bytes;
    const transcript = await readSearchableTranscript(journalPath);
    if (!transcript) {
      truncated = true;
      continue;
    }
    scanned += 1;
    collectMessageHits(transcript, session, parsed, limit, results);
  }
  if (results.length > limit) truncated = true;
  return { results: results.slice(0, limit), scanned, truncated };
}

async function readSearchableTranscript(journalPath) {
  try {
    const recovered = await recoverJournal(journalPath, { maxBytes: MAX_JOURNAL_BYTES });
    return restoreSessionRecords(recovered.records).transcript;
  } catch {
    return null;
  }
}

function collectMessageHits(transcript, session, parsed, limit, results) {
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    if (results.length > limit) return;
    const item = transcript[index];
    if (!item || item.type !== 'message' || !['user', 'assistant'].includes(item.role)) continue;
    if (typeof item.content !== 'string' || !item.content.trim()) continue;
    const bounded = item.content.length > MAX_MESSAGE_CHARS
      ? item.content.slice(0, MAX_MESSAGE_CHARS) : item.content;
    const lower = bounded.toLowerCase();
    if (!parsed.tokens.every((token) => lower.includes(token))) continue;
    results.push({
      sessionId: session.id,
      sessionTitle: session.title,
      destination: session.destination,
      archivedAt: Number.isSafeInteger(session.archivedAt) ? session.archivedAt : null,
      turnId: typeof item.turnId === 'string' && item.turnId ? item.turnId : null,
      role: item.role,
      snippet: buildSnippet(bounded, lower, parsed.tokens),
    });
  }
}

function buildSnippet(text, lower, tokens) {
  let matchIndex = -1;
  for (const token of tokens) {
    const index = lower.indexOf(token);
    if (index >= 0 && (matchIndex < 0 || index < matchIndex)) matchIndex = index;
  }
  const anchor = matchIndex < 0 ? 0 : matchIndex;
  const start = Math.max(0, anchor - 64);
  const end = Math.min(text.length, anchor + 176);
  const raw = text.slice(start, end).replace(/\s+/gu, ' ').trim();
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return clipSnippet(`${prefix}${raw}${suffix}`);
}

function clipSnippet(value) {
  if (value.length <= MAX_SNIPPET_CHARS) return value;
  return `${[...value].slice(0, MAX_SNIPPET_CHARS - 1).join('').trimEnd()}…`;
}

function describeDestination(destination, projects) {
  if (destination?.kind === 'project') {
    const project = projects.get(destination.projectId);
    if (!project) return 'Project';
    return `${project.name ?? ''} ${project.directory ?? ''}`.trim();
  }
  return 'Chats projectless chat';
}
