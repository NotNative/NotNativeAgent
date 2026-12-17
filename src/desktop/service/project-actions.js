// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';

const MAX_ACTIONS = 200;
const MAX_ACTIONS_PER_PROJECT = 32;
const MAX_NAME_LENGTH = 80;
const MAX_NAME_INPUT = 200;
const MAX_COMMAND_LENGTH = 2_000;
const MAX_COMMAND_INPUT = 4_000;
const MAX_FILE_BYTES = 524_288;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export class DesktopProjectActionStore {
  #tail = Promise.resolve();

  constructor(options) {
    this.path = options.path;
    this.actions = [];
  }

  async initialize() {
    await this.#load();
    return this;
  }

  list(projectId) {
    return this.actions.filter((action) => action.projectId === projectId).map(copyAction);
  }

  get(projectId, actionId) {
    return copyAction(this.#require(projectId, actionId));
  }

  create(projectId, input) {
    return this.#mutate(async () => {
      if (!isSafeId(projectId)) {
        throw new ContractError('desktop_project_action_invalid', 'project identifier is invalid');
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new ContractError('desktop_project_action_invalid', 'action request must be an object');
      }
      const name = validatedName(input.name);
      const command = validatedCommand(input.command);
      const own = this.actions.filter((action) => action.projectId === projectId);
      if (this.actions.length >= MAX_ACTIONS || own.length >= MAX_ACTIONS_PER_PROJECT) {
        throw new ContractError('desktop_project_action_capacity', 'project action limit is reached', { httpStatus: 429 });
      }
      assertUniqueName(this.actions, projectId, name, null);
      const now = Date.now();
      const action = Object.freeze({
        id: newId('action'),
        projectId,
        name,
        command,
        createdAt: now,
        updatedAt: now,
      });
      this.actions.push(action);
      await this.#save();
      return copyAction(action);
    });
  }

  update(projectId, actionId, changes) {
    return this.#mutate(async () => {
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
        throw new ContractError('desktop_project_action_invalid', 'action update must be an object');
      }
      const keys = Object.keys(changes);
      if (keys.length === 0 || keys.some((key) => !['name', 'command'].includes(key))) {
        throw new ContractError('desktop_project_action_invalid', 'action update requires name or command');
      }
      const index = this.#findIndex(projectId, actionId);
      const prior = this.actions[index];
      const next = { ...prior };
      if (Object.hasOwn(changes, 'name')) next.name = validatedName(changes.name);
      if (Object.hasOwn(changes, 'command')) next.command = validatedCommand(changes.command);
      if (next.name === prior.name && next.command === prior.command) return copyAction(prior);
      assertUniqueName(this.actions, projectId, next.name, actionId);
      next.updatedAt = Date.now();
      const updated = Object.freeze(next);
      this.actions[index] = updated;
      await this.#save();
      return copyAction(updated);
    });
  }

  remove(projectId, actionId) {
    return this.#mutate(async () => {
      const index = this.#findIndex(projectId, actionId);
      const [removed] = this.actions.splice(index, 1);
      await this.#save();
      return copyAction(removed);
    });
  }

  removeProject(projectId) {
    return this.#mutate(async () => {
      const remaining = this.actions.filter((action) => action.projectId !== projectId);
      if (remaining.length === this.actions.length) return 0;
      const removed = this.actions.length - remaining.length;
      this.actions = remaining;
      await this.#save();
      return removed;
    });
  }

  #require(projectId, actionId) {
    const action = this.actions.find((item) => item.projectId === projectId && item.id === actionId);
    if (!action) throw new ContractError('desktop_project_action_missing', 'project action was not found');
    return action;
  }

  #findIndex(projectId, actionId) {
    const index = this.actions.findIndex((item) => item.projectId === projectId && item.id === actionId);
    if (index < 0) throw new ContractError('desktop_project_action_missing', 'project action was not found');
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
        this.actions = [];
        return;
      }
      throw error;
    }
    if (Buffer.byteLength(bytes, 'utf8') > MAX_FILE_BYTES) {
      throw new ContractError('desktop_project_actions_invalid', 'project action index exceeds its bound');
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw new ContractError('desktop_project_actions_invalid', 'project action index is not valid JSON');
    }
    if (!value || value.version !== 1 || !Array.isArray(value.actions) || value.actions.length > MAX_ACTIONS) {
      throw new ContractError('desktop_project_actions_invalid', 'project action index has an invalid shape');
    }
    const ids = new Set();
    const names = new Set();
    this.actions = value.actions.map((entry) => {
      const action = validateStoredAction(entry);
      if (ids.has(action.id)) {
        throw new ContractError('desktop_project_actions_invalid', 'project action index has duplicate identifiers');
      }
      const nameKey = `${action.projectId}:${action.name.toLowerCase()}`;
      if (names.has(nameKey)) {
        throw new ContractError('desktop_project_actions_invalid', 'project action index has duplicate names');
      }
      ids.add(action.id);
      names.add(nameKey);
      return Object.freeze(action);
    });
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    const content = `${JSON.stringify({ version: 1, actions: this.actions }, null, 2)}\n`;
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

function validateStoredAction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.id !== 'string' || !SAFE_ID.test(value.id)
    || typeof value.projectId !== 'string' || !SAFE_ID.test(value.projectId)) {
    throw new ContractError('desktop_project_actions_invalid', 'project action index entry is invalid');
  }
  let name;
  let command;
  try {
    name = validatedName(value.name);
    command = validatedCommand(value.command);
  } catch {
    throw new ContractError('desktop_project_actions_invalid', 'project action index entry is invalid');
  }
  return {
    id: value.id,
    projectId: value.projectId,
    name,
    command,
    createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : Date.now(),
    updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : Date.now(),
  };
}

function validatedName(value) {
  if (typeof value !== 'string' || value.length > MAX_NAME_INPUT) {
    throw new ContractError('desktop_project_action_invalid', 'action name must be bounded printable text');
  }
  const name = value.trim();
  if (!name || name.length > MAX_NAME_LENGTH || CONTROL_CHARACTERS.test(name)) {
    throw new ContractError('desktop_project_action_invalid', 'action name must be bounded printable text');
  }
  return name;
}

function validatedCommand(value) {
  if (typeof value !== 'string' || value.length > MAX_COMMAND_INPUT) {
    throw new ContractError('desktop_project_action_invalid', 'action command must be bounded printable text');
  }
  const command = value.trim();
  if (!command || command.length > MAX_COMMAND_LENGTH || CONTROL_CHARACTERS.test(command)) {
    throw new ContractError('desktop_project_action_invalid', 'action command must be bounded printable text');
  }
  return command;
}

function assertUniqueName(actions, projectId, name, excludeId) {
  const key = name.toLowerCase();
  const duplicate = actions.some((action) => (
    action.projectId === projectId
    && action.id !== excludeId
    && action.name.toLowerCase() === key
  ));
  if (duplicate) {
    throw new ContractError('desktop_project_action_exists', 'an action with that name already exists', { httpStatus: 409 });
  }
}

function isSafeId(value) {
  return typeof value === 'string' && SAFE_ID.test(value);
}

function copyAction(action) {
  return structuredClone(action);
}
