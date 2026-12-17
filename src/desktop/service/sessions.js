// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';
import { isReviewPosture } from '../../review-posture.js';
import { validateStoredContextPins } from './context-pins.js';
import { defaultGoalLoop, validateStoredGoalLoop } from './goal-loop-policy.js';
import { validateWorktreeMetadata } from './workspace-worktree.js';
import { normalizeSessionRole } from '../../session-roles.js';

const MAX_SESSIONS = 2_000;
const MAX_TRASH = 500;
const MAX_INDEX_BYTES = 4_194_304;
const REVIEW_POSTURES = new Set(['prompt', 'auto-review', 'unattended']);

export class DesktopSessionStore {
  #tail = Promise.resolve();

  constructor(options) {
    this.path = options.sessionsPath;
    this.trashRoot = options.trashRoot;
    this.sessions = [];
  }

  async initialize() {
    await this.#load();
    return this;
  }

  list() {
    return this.sessions.map(copySession);
  }

  get(id) {
    const session = this.sessions.find((item) => item.id === id);
    if (!session) throw new ContractError('desktop_session_missing', 'session was not found');
    return copySession(session);
  }

  has(id) {
    return this.sessions.some((item) => item.id === id);
  }

  create(input) {
    return this.#mutate(async () => {
      if (this.sessions.length >= MAX_SESSIONS) {
        throw new ContractError('desktop_session_capacity', 'session index is full');
      }
      const id = input.id ?? newId('ses');
      if (this.has(id)) throw new ContractError('desktop_session_exists', 'session already exists');
      const parentSessionId = input.parentSessionId ?? null;
      if (parentSessionId !== null && (typeof parentSessionId !== 'string' || !this.has(parentSessionId))) {
        throw new ContractError('desktop_session_invalid', 'parent session was not found');
      }
      const now = Date.now();
      const session = Object.freeze({
        id,
        title: validatedTitle(input.title ?? 'New chat'),
        destination: validatedDestination(input.destination),
        directory: input.directory,
        worktree: validateWorktreeMetadata(input.worktree ?? null),
        model: validatedModel(input.model ?? null),
        reviewPosture: validatedPosture(input.reviewPosture ?? 'auto-review'),
        role: normalizeSessionRole(input.role ?? 'session'),
        workState: 'open',
        activeAt: null,
        archivedAt: null,
        pinnedAt: null,
        folderId: null,
        unread: false,
        attention: null,
        contextPins: validateStoredContextPins(input.contextPins ?? []),
        goalLoop: defaultGoalLoop(now),
        draft: true,
        parentSessionId,
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
      });
      this.sessions.push(session);
      await this.#save();
      return copySession(session);
    });
  }

  patch(id, changes) {
    return this.#mutate(() => this.#patchWork(id, changes));
  }

  async #patchWork(id, changes) {
    const index = this.sessions.findIndex((item) => item.id === id);
    if (index < 0) throw new ContractError('desktop_session_missing', 'session was not found');
    const prior = this.sessions[index];
    const next = { ...prior };
    if (Object.hasOwn(changes, 'title')) next.title = validatedTitle(changes.title);
    if (Object.hasOwn(changes, 'destination')) next.destination = validatedDestination(changes.destination);
    if (Object.hasOwn(changes, 'directory')) next.directory = changes.directory;
    if (Object.hasOwn(changes, 'worktree')) next.worktree = validateWorktreeMetadata(changes.worktree);
    if (Object.hasOwn(changes, 'model')) next.model = validatedModel(changes.model);
    if (Object.hasOwn(changes, 'reviewPosture')) next.reviewPosture = validatedPosture(changes.reviewPosture);
    if (Object.hasOwn(changes, 'role')) next.role = normalizeSessionRole(changes.role);
    if (Object.hasOwn(changes, 'workState')) next.workState = validatedWorkState(changes.workState);
    if (Object.hasOwn(changes, 'archivedAt')) {
      if (changes.archivedAt !== null && !Number.isSafeInteger(changes.archivedAt)) {
        throw new ContractError('desktop_session_invalid', 'archivedAt must be a timestamp or null');
      }
      next.archivedAt = changes.archivedAt;
    }
    if (Object.hasOwn(changes, 'pinnedAt')) {
      if (changes.pinnedAt !== null && !Number.isSafeInteger(changes.pinnedAt)) {
        throw new ContractError('desktop_session_invalid', 'pinnedAt must be a timestamp or null');
      }
      next.pinnedAt = changes.pinnedAt;
    }
    if (Object.hasOwn(changes, 'folderId')) {
      if (changes.folderId !== null && !isFolderId(changes.folderId)) {
        throw new ContractError('desktop_session_invalid', 'folderId must be a folder identifier or null');
      }
      next.folderId = changes.folderId;
    }
    if (Object.hasOwn(changes, 'unread')) {
      if (typeof changes.unread !== 'boolean') {
        throw new ContractError('desktop_session_invalid', 'unread must be boolean');
      }
      next.unread = changes.unread;
    }
    if (Object.hasOwn(changes, 'attention')) {
      next.attention = validateStoredAttention(changes.attention, true);
    }
    if (Object.hasOwn(changes, 'contextPins')) {
      next.contextPins = validateStoredContextPins(changes.contextPins);
    }
    if (Object.hasOwn(changes, 'goalLoop')) {
      next.goalLoop = validateStoredGoalLoop(changes.goalLoop);
    }
    if (Object.hasOwn(changes, 'draft')) next.draft = changes.draft === true;
    if (Object.hasOwn(changes, 'activeAt')) next.activeAt = changes.activeAt;
    if (Object.hasOwn(changes, 'lastActivityAt')) next.lastActivityAt = changes.lastActivityAt;
    next.updatedAt = Date.now();
    this.sessions[index] = Object.freeze(next);
    await this.#save();
    return copySession(next);
  }

  updateGoalLoop(id, transform) {
    return this.#mutate(async () => {
      const index = this.sessions.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_session_missing', 'session was not found');
      const prior = this.sessions[index];
      const candidate = validateStoredGoalLoop(
        transform(structuredClone(prior.goalLoop), copySession(prior)),
      );
      if (JSON.stringify(candidate) === JSON.stringify(prior.goalLoop)) {
        return { session: copySession(prior), changed: false };
      }
      const next = Object.freeze({ ...prior, goalLoop: candidate, updatedAt: Date.now() });
      this.sessions[index] = next;
      await this.#save();
      return { session: copySession(next), changed: true };
    });
  }

  removeToTrash(id) {
    return this.#mutate(async () => {
      const index = this.sessions.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_session_missing', 'session was not found');
      const [session] = this.sessions.splice(index, 1);
      const record = { version: 1, deletedAt: Date.now(), session: copySession(session) };
      const trashPath = this.#trashPath(id);
      await mkdir(dirname(trashPath), { recursive: true, mode: 0o700 });
      await writeAtomic(trashPath, `${JSON.stringify(record, null, 2)}\n`);
      await this.#save();
      return record;
    });
  }

  async listTrash() {
    let names;
    try {
      names = await readdir(join(this.trashRoot, 'sessions'));
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const records = [];
    for (const name of names.filter((item) => item.endsWith('.json')).sort().slice(0, MAX_TRASH)) {
      try {
        const value = JSON.parse(await readFile(join(this.trashRoot, 'sessions', name), 'utf8'));
        if (value?.version === 1 && value.session?.id) records.push(value);
      } catch {
        // Why: one malformed trash record must not make other recoverable sessions unreachable.
      }
    }
    return records.sort((left, right) => right.deletedAt - left.deletedAt);
  }

  restoreFromTrash(id) {
    return this.#mutate(async () => {
      if (this.has(id)) throw new ContractError('desktop_session_exists', 'session already exists');
      if (this.sessions.length >= MAX_SESSIONS) {
        throw new ContractError('desktop_session_capacity', 'session index is full');
      }
      const trashPath = this.#trashPath(id);
      let record;
      try {
        record = JSON.parse(await readFile(trashPath, 'utf8'));
      } catch (error) {
        if (error?.code === 'ENOENT') throw new ContractError('desktop_trash_missing', 'trashed session was not found');
        throw new ContractError('desktop_trash_invalid', 'trashed session metadata is invalid');
      }
      const session = copySession(record.session);
      this.sessions.push(Object.freeze({ ...session, updatedAt: Date.now() }));
      await rm(trashPath, { force: true });
      await this.#save();
      return copySession(session);
    });
  }

  #trashPath(id) {
    return join(this.trashRoot, 'sessions', `${id}.json`);
  }

  #mutate(operation) {
    const task = this.#tail.then(operation);
    this.#tail = task.catch(() => undefined);
    return task;
  }

  async #load() {
    let bytes;
    try {
      bytes = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.sessions = [];
        return;
      }
      throw error;
    }
    if (Buffer.byteLength(bytes, 'utf8') > MAX_INDEX_BYTES) {
      throw new ContractError('desktop_sessions_invalid', 'session index exceeds its bound');
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw new ContractError('desktop_sessions_invalid', 'session index is not valid JSON');
    }
    if (!value || value.version !== 1 || !Array.isArray(value.sessions) || value.sessions.length > MAX_SESSIONS) {
      throw new ContractError('desktop_sessions_invalid', 'session index has an invalid shape');
    }
    this.sessions = value.sessions.map(validateStoredSession).map((session) => Object.freeze(session));
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await writeAtomic(this.path, `${JSON.stringify({ version: 1, sessions: this.sessions }, null, 2)}\n`);
  }
}

async function writeAtomic(path, content) {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, path);
}

function validateStoredSession(value) {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string'
    || typeof value.title !== 'string' || typeof value.directory !== 'string') {
    throw new ContractError('desktop_sessions_invalid', 'session index entry is invalid');
  }
  return {
    id: value.id,
    title: validatedTitle(value.title),
    destination: validatedDestination(value.destination),
    directory: value.directory,
    worktree: validateWorktreeMetadata(value.worktree ?? null),
    model: validatedModel(value.model ?? null),
    reviewPosture: validatedPosture(value.reviewPosture ?? 'auto-review'),
    role: normalizeSessionRole(value.role ?? 'session'),
    workState: validatedWorkState(value.workState ?? 'open'),
    activeAt: Number.isSafeInteger(value.activeAt) ? value.activeAt : null,
    archivedAt: Number.isSafeInteger(value.archivedAt) ? value.archivedAt : null,
    pinnedAt: Number.isSafeInteger(value.pinnedAt) ? value.pinnedAt : null,
    folderId: isFolderId(value.folderId) ? value.folderId : null,
    unread: value.unread === true,
    attention: validateStoredAttention(value.attention, false),
    contextPins: validateStoredContextPins(value.contextPins),
    goalLoop: validateStoredGoalLoop(value.goalLoop),
    draft: value.draft !== false,
    parentSessionId: typeof value.parentSessionId === 'string' ? value.parentSessionId : null,
    createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : Date.now(),
    updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : Date.now(),
    lastActivityAt: Number.isSafeInteger(value.lastActivityAt) ? value.lastActivityAt : Date.now(),
  };
}

function copySession(session) {
  return structuredClone(session);
}

function validatedTitle(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ContractError('desktop_session_title_invalid', 'session title must be bounded printable text');
  }
  return value.trim();
}

function validatedDestination(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_destination_invalid', 'session destination is invalid');
  }
  if (value.kind === 'chats') return { kind: 'chats' };
  if (value.kind === 'project' && typeof value.projectId === 'string' && value.projectId.length > 0) {
    return { kind: 'project', projectId: value.projectId };
  }
  throw new ContractError('desktop_destination_invalid', 'session destination is invalid');
}

function validatedModel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)
    || typeof value.providerId !== 'string' || !value.providerId
    || typeof value.model !== 'string' || !value.model) {
    throw new ContractError('desktop_model_invalid', 'session model selection is invalid');
  }
  return { providerId: value.providerId, model: value.model };
}

function validatedPosture(value) {
  if (!REVIEW_POSTURES.has(value) || !isReviewPosture(value)) {
    throw new ContractError('review_posture_invalid', 'review posture is invalid');
  }
  return value;
}

function validatedWorkState(value) {
  if (!['open', 'done'].includes(value)) {
    throw new ContractError('desktop_session_invalid', 'session work state is invalid');
  }
  return value;
}

function isFolderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
}

const ATTENTION_KINDS = new Set(['ready', 'waiting', 'error']);

function validateStoredAttention(value, strict) {
  if (value === null || value === undefined) return null;
  const valid = typeof value === 'object' && !Array.isArray(value)
    && ATTENTION_KINDS.has(value.kind) && Number.isSafeInteger(value.at) && value.at >= 0
    && Object.keys(value).every((key) => ['kind', 'at'].includes(key));
  if (!valid) {
    if (strict) throw new ContractError('desktop_session_invalid', 'session attention state is invalid');
    return null;
  }
  return { kind: value.kind, at: value.at };
}
