// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';

const MAX_FOLDERS = 100;
const MAX_FOLDER_DEPTH = 8;
const MAX_NAME_LENGTH = 80;
const MAX_NAME_INPUT = 200;
const MAX_FILE_BYTES = 131_072;
const FOLDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export class DesktopFolderStore {
  #tail = Promise.resolve();

  constructor(options) {
    this.path = options.path;
    this.folders = [];
  }

  async initialize() {
    await this.#load();
    return this;
  }

  list() {
    return this.folders.map(copyFolder);
  }

  has(id) {
    return this.folders.some((folder) => folder.id === id);
  }

  get(id) {
    return copyFolder(this.folders[this.#findIndex(id)]);
  }

  create(name, parentId = null, projectId = null) {
    return this.#mutate(async () => {
      if (this.folders.length >= MAX_FOLDERS) {
        throw new ContractError('desktop_folder_capacity', 'folder limit is reached', { httpStatus: 429 });
      }
      const validated = validatedFolderName(name);
      const parent = validatedFolderId(parentId);
      const requestedScope = validatedProjectId(projectId);
      let scope = requestedScope;
      if (parent !== null) {
        const parentFolder = this.folders[this.#findById(parent)];
        const parentScope = parentFolder.projectId ?? null;
        if (requestedScope !== null && requestedScope !== parentScope) {
          throw new ContractError('desktop_folder_scope', 'parent folder belongs to a different project scope');
        }
        scope = parentScope;
      }
      assertUniqueName(this.folders, validated, null, scope);
      const levels = computeFolderLevels(this.folders, STORED_HIERARCHY_CODES);
      const level = parent === null ? 1 : levels.get(parent) + 1;
      if (level > MAX_FOLDER_DEPTH) {
        throw new ContractError('desktop_folder_depth', 'folder nesting limit is reached');
      }
      const now = Date.now();
      const folder = Object.freeze({
        id: newId('fld'),
        name: validated,
        parentId: parent,
        projectId: scope,
        createdAt: now,
        updatedAt: now,
      });
      this.folders.push(folder);
      await this.#save();
      return copyFolder(folder);
    });
  }

  rename(id, name) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const prior = this.folders[index];
      const validated = validatedFolderName(name);
      if (prior.name === validated) return copyFolder(prior);
      assertUniqueName(this.folders, validated, id, prior.projectId ?? null);
      const next = Object.freeze({ ...prior, name: validated, updatedAt: Date.now() });
      this.folders[index] = next;
      await this.#save();
      return copyFolder(next);
    });
  }

  setParent(id, parentId) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const prior = this.folders[index];
      const parent = validatedFolderId(parentId);
      if (parent === null) {
        if (prior.parentId === null) {
          return { moved: false, folder: copyFolder(prior), folders: this.list() };
        }
      } else {
        const parentFolder = this.folders[this.#findById(parent)];
        if ((parentFolder.projectId ?? null) !== (prior.projectId ?? null)) {
          throw new ContractError('desktop_folder_scope', 'parent folder belongs to a different project scope');
        }
        if (parent === prior.parentId) {
          return { moved: false, folder: copyFolder(prior), folders: this.list() };
        }
      }
      const nextFolder = Object.freeze({ ...prior, parentId: parent, updatedAt: Date.now() });
      const next = [...this.folders];
      next[index] = nextFolder;
      computeFolderLevels(next, {
        missing: 'desktop_folder_missing',
        cycle: 'desktop_folder_cycle',
        depth: 'desktop_folder_depth',
        scope: 'desktop_folder_scope',
      });
      this.folders = next;
      await this.#save();
      return { moved: true, folder: copyFolder(nextFolder), folders: this.list() };
    });
  }

  remove(id) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const subtree = subtreeIds(this.folders, id);
      const removed = copyFolder(this.folders[index]);
      const removedIds = this.folders.filter((folder) => subtree.has(folder.id)).map((folder) => folder.id);
      this.folders = this.folders.filter((folder) => !subtree.has(folder.id));
      await this.#save();
      return { removed, removedIds };
    });
  }

  move(id, direction) {
    return this.#mutate(async () => {
      if (direction !== 'up' && direction !== 'down') {
        throw new ContractError('desktop_folder_invalid', 'folder move direction must be up or down');
      }
      const index = this.#findIndex(id);
      const folder = this.folders[index];
      const scope = folder.projectId ?? null;
      const siblings = this.folders.filter((item) => (
        item.parentId === folder.parentId && (item.projectId ?? null) === scope
      ));
      const siblingIndex = siblings.findIndex((item) => item.id === id);
      const targetSibling = siblingIndex + (direction === 'up' ? -1 : 1);
      if (targetSibling < 0 || targetSibling >= siblings.length) {
        return { moved: false, folders: this.list() };
      }
      const targetIndex = this.#findIndex(siblings[targetSibling].id);
      const next = [...this.folders];
      next[index] = this.folders[targetIndex];
      next[targetIndex] = this.folders[index];
      this.folders = next;
      await this.#save();
      return { moved: true, folders: this.list() };
    });
  }

  place(id, placement) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const folder = this.folders[index];
      const scope = folder.projectId ?? null;
      const parentId = validatedFolderId(placement.parentId);
      const beforeId = validatedBeforeId(placement.beforeId);
      if (parentId !== null) {
        const parent = this.folders[this.#findById(parentId)];
        if ((parent.projectId ?? null) !== scope) {
          throw new ContractError('desktop_folder_scope', 'parent folder belongs to a different project scope');
        }
      }
      if (parentId === id) {
        throw new ContractError('desktop_folder_cycle', 'folder nesting contains a cycle');
      }
      if (beforeId !== null) {
        const before = this.folders[this.#findIndex(beforeId)];
        if (beforeId === id) {
          throw new ContractError('desktop_folder_invalid', 'beforeId must identify a different folder');
        }
        if ((before.parentId ?? null) !== parentId || (before.projectId ?? null) !== scope) {
          throw new ContractError('desktop_folder_invalid', 'beforeId must share the target parent');
        }
      }
      const priorParent = folder.parentId ?? null;
      const nextFolder = priorParent === parentId
        ? folder : Object.freeze({ ...folder, parentId, updatedAt: Date.now() });
      const next = this.folders.filter((item) => item.id !== id);
      if (beforeId === null) {
        next.push(nextFolder);
      } else {
        const beforeIndex = next.findIndex((item) => item.id === beforeId);
        next.splice(beforeIndex, 0, nextFolder);
      }
      const priorScope = this.folders.filter((item) => (item.projectId ?? null) === scope);
      const nextScope = next.filter((item) => (item.projectId ?? null) === scope);
      if (sameFolderOrder(priorScope, nextScope)) {
        return { moved: false, folder: copyFolder(folder), folders: this.list() };
      }
      computeFolderLevels(next, {
        missing: 'desktop_folder_missing',
        cycle: 'desktop_folder_cycle',
        depth: 'desktop_folder_depth',
        scope: 'desktop_folder_scope',
      });
      this.folders = next;
      await this.#save();
      return { moved: true, folder: copyFolder(nextFolder), folders: this.list() };
    });
  }

  removeProject(projectId) {
    return this.#mutate(async () => {
      const scope = validatedProjectId(projectId);
      if (scope === null) {
        return { removedIds: [] };
      }
      const removedIds = this.folders
        .filter((folder) => (folder.projectId ?? null) === scope)
        .map((folder) => folder.id);
      if (removedIds.length === 0) {
        return { removedIds };
      }
      this.folders = this.folders.filter((folder) => (folder.projectId ?? null) !== scope);
      await this.#save();
      return { removedIds };
    });
  }

  #findById(id) {
    const index = this.folders.findIndex((folder) => folder.id === id);
    if (index < 0) throw new ContractError('desktop_folder_missing', 'folder was not found');
    return index;
  }

  #findIndex(id) {
    const index = this.folders.findIndex((folder) => folder.id === id);
    if (index < 0) throw new ContractError('desktop_folder_missing', 'folder was not found');
    return index;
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
        this.folders = [];
        return;
      }
      throw error;
    }
    if (Buffer.byteLength(bytes, 'utf8') > MAX_FILE_BYTES) {
      throw new ContractError('desktop_folders_invalid', 'folder index exceeds its bound');
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw new ContractError('desktop_folders_invalid', 'folder index is not valid JSON');
    }
    if (!value || value.version !== 1 || !Array.isArray(value.folders) || value.folders.length > MAX_FOLDERS) {
      throw new ContractError('desktop_folders_invalid', 'folder index has an invalid shape');
    }
    const seen = new Set();
    this.folders = value.folders.map((folder) => {
      const validated = validateStoredFolder(folder);
      if (seen.has(validated.id)) {
        throw new ContractError('desktop_folders_invalid', 'folder index has duplicate identifiers');
      }
      seen.add(validated.id);
      return Object.freeze(validated);
    });
    computeFolderLevels(this.folders, STORED_HIERARCHY_CODES);
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    const content = `${JSON.stringify({ version: 1, folders: this.folders }, null, 2)}\n`;
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

const STORED_HIERARCHY_CODES = Object.freeze({
  missing: 'desktop_folders_invalid',
  cycle: 'desktop_folders_invalid',
  depth: 'desktop_folders_invalid',
  scope: 'desktop_folders_invalid',
});

function computeFolderLevels(folders, codes) {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const levels = new Map();
  for (const folder of folders) {
    const path = [];
    const seen = new Set();
    let cursor = folder;
    while (cursor) {
      const cached = levels.get(cursor.id);
      if (cached !== undefined) {
        break;
      }
      if (seen.has(cursor.id)) {
        throw new ContractError(codes.cycle, 'folder nesting contains a cycle');
      }
      seen.add(cursor.id);
      path.push(cursor);
      const parentId = cursor.parentId ?? null;
      if (parentId === null) {
        cursor = null;
        break;
      }
      const parent = byId.get(parentId);
      if (!parent) {
        throw new ContractError(codes.missing, 'parent folder was not found');
      }
      if ((parent.projectId ?? null) !== (cursor.projectId ?? null)) {
        throw new ContractError(codes.scope, 'parent folder belongs to a different project scope');
      }
      cursor = parent;
    }
    let base = cursor ? levels.get(cursor.id) : 0;
    for (let index = path.length - 1; index >= 0; index -= 1) {
      base += 1;
      if (base > MAX_FOLDER_DEPTH) {
        throw new ContractError(codes.depth, 'folder nesting limit is reached');
      }
      levels.set(path[index].id, base);
    }
  }
  return levels;
}

function subtreeIds(folders, rootId) {
  const children = new Map();
  for (const folder of folders) {
    const parentId = folder.parentId ?? null;
    if (parentId === null) {
      continue;
    }
    if (!children.has(parentId)) {
      children.set(parentId, []);
    }
    children.get(parentId).push(folder.id);
  }
  const ids = new Set();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (ids.has(id)) {
      continue;
    }
    ids.add(id);
    for (const childId of children.get(id) ?? []) {
      stack.push(childId);
    }
  }
  return ids;
}

function validateStoredFolder(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.id !== 'string' || !FOLDER_ID.test(value.id)) {
    throw new ContractError('desktop_folders_invalid', 'folder index entry is invalid');
  }
  let name;
  try {
    name = validatedFolderName(value.name);
  } catch {
    name = null;
  }
  if (name === null) {
    throw new ContractError('desktop_folders_invalid', 'folder index entry is invalid');
  }
  let parentId = null;
  if (value.parentId !== undefined && value.parentId !== null) {
    if (typeof value.parentId !== 'string' || !FOLDER_ID.test(value.parentId)) {
      throw new ContractError('desktop_folders_invalid', 'folder index entry is invalid');
    }
    parentId = value.parentId;
  }
  let projectId = null;
  if (value.projectId !== undefined && value.projectId !== null) {
    if (typeof value.projectId !== 'string' || !FOLDER_ID.test(value.projectId)) {
      throw new ContractError('desktop_folders_invalid', 'folder index entry is invalid');
    }
    projectId = value.projectId;
  }
  return {
    id: value.id,
    name,
    parentId,
    projectId,
    createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : Date.now(),
    updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : Date.now(),
  };
}

function validatedFolderName(value) {
  if (typeof value !== 'string' || value.length > MAX_NAME_INPUT) {
    throw new ContractError('desktop_folder_invalid', 'folder name must be bounded printable text');
  }
  const name = value.trim();
  if (!name || name.length > MAX_NAME_LENGTH || CONTROL_CHARACTERS.test(name)) {
    throw new ContractError('desktop_folder_invalid', 'folder name must be bounded printable text');
  }
  return name;
}

function validatedFolderId(value) {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !FOLDER_ID.test(value)) {
    throw new ContractError('desktop_folder_invalid', 'parentId must be a folder identifier or null');
  }
  return value;
}

function validatedBeforeId(value) {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !FOLDER_ID.test(value)) {
    throw new ContractError('desktop_folder_invalid', 'beforeId must be a folder identifier or null');
  }
  return value;
}

function validatedProjectId(value) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || !FOLDER_ID.test(value)) {
    throw new ContractError('desktop_folder_invalid', 'projectId must be a project identifier or null');
  }
  return value;
}

export function folderMatchesSession(folder, session) {
  const scope = folder?.projectId ?? null;
  if (scope === null) {
    return true;
  }
  return session?.destination?.kind === 'project' && session.destination.projectId === scope;
}

function sameFolderOrder(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((folder, index) => folder.id === right[index].id && folder.parentId === (right[index].parentId ?? null));
}

function assertUniqueName(folders, name, excludeId, projectId) {
  const key = priorityName(name);
  const scope = projectId ?? null;
  const duplicate = folders.some((folder) => (
    folder.id !== excludeId
    && (folder.projectId ?? null) === scope
    && priorityName(folder.name) === key
  ));
  if (duplicate) throw new ContractError('desktop_folder_exists', 'a folder with that name already exists', { httpStatus: 409 });
}

function priorityName(name) {
  return name.toLowerCase();
}

function copyFolder(folder) {
  return structuredClone(folder);
}
