// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';

const MAX_FOLDERS = 100;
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

  create(name) {
    return this.#mutate(async () => {
      if (this.folders.length >= MAX_FOLDERS) {
        throw new ContractError('desktop_folder_capacity', 'folder limit is reached', { httpStatus: 429 });
      }
      const validated = validatedFolderName(name);
      assertUniqueName(this.folders, validated, null);
      const now = Date.now();
      const folder = Object.freeze({
        id: newId('fld'),
        name: validated,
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
      assertUniqueName(this.folders, validated, id);
      const next = Object.freeze({ ...prior, name: validated, updatedAt: Date.now() });
      this.folders[index] = next;
      await this.#save();
      return copyFolder(next);
    });
  }

  remove(id) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const [folder] = this.folders.splice(index, 1);
      await this.#save();
      return copyFolder(folder);
    });
  }

  move(id, direction) {
    return this.#mutate(async () => {
      if (direction !== 'up' && direction !== 'down') {
        throw new ContractError('desktop_folder_invalid', 'folder move direction must be up or down');
      }
      const index = this.#findIndex(id);
      const target = direction === 'up' ? index - 1 : index + 1;
      if (target < 0 || target >= this.folders.length) {
        return { moved: false, folders: this.list() };
      }
      const next = [...this.folders];
      next[index] = this.folders[target];
      next[target] = this.folders[index];
      this.folders = next;
      await this.#save();
      return { moved: true, folders: this.list() };
    });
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
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    const content = `${JSON.stringify({ version: 1, folders: this.folders }, null, 2)}\n`;
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, this.path);
  }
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
    throw new ContractError('desktop_folders_invalid', 'folder index entry is invalid');
  }
  return {
    id: value.id,
    name,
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

function assertUniqueName(folders, name, excludeId) {
  const key = priorityName(name);
  const duplicate = folders.some((folder) => folder.id !== excludeId && priorityName(folder.name) === key);
  if (duplicate) throw new ContractError('desktop_folder_exists', 'a folder with that name already exists', { httpStatus: 409 });
}

function priorityName(name) {
  return name.toLowerCase();
}

function copyFolder(folder) {
  return structuredClone(folder);
}
