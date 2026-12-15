// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';
import { trustWorkspace, untrustWorkspace } from '../../experience/trust.js';

const MAX_PROJECTS = 256;
const MAX_PROJECT_FILE_BYTES = 1_048_576;

export class DesktopProjectStore {
  #tail = Promise.resolve();

  constructor(options) {
    this.path = options.path;
    this.trustedWorkspacesPath = options.trustedWorkspacesPath;
    this.projects = [];
  }

  async initialize() {
    await this.#load();
    return this;
  }

  list() {
    return this.projects.map((project) => Object.freeze({ ...project }));
  }

  get(id) {
    const project = this.projects.find((item) => item.id === id);
    if (!project) throw new ContractError('desktop_project_missing', 'project was not found');
    return Object.freeze({ ...project });
  }

  add(input) {
    return this.#mutate(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new ContractError('desktop_project_invalid', 'project request must be an object');
      }
      const rawDirectory = input.directory;
      if (typeof rawDirectory !== 'string' || !rawDirectory.trim() || rawDirectory.length > 4096) {
        throw new ContractError('desktop_project_invalid', 'project directory is required');
      }
      let directory;
      let info;
      try {
        directory = await realpath(resolve(rawDirectory.trim()));
        info = await stat(directory);
      } catch {
        throw new ContractError('desktop_project_invalid', 'project directory must exist');
      }
      if (!info.isDirectory()) throw new ContractError('desktop_project_invalid', 'project path must be a directory');
      const comparable = process.platform === 'win32' ? directory.toLowerCase() : directory;
      if (this.projects.some((item) => comparablePath(item.directory) === comparable)) {
        throw new ContractError('desktop_project_exists', 'project directory is already registered');
      }
      if (this.projects.length >= MAX_PROJECTS) {
        throw new ContractError('desktop_project_capacity', 'project registry is full');
      }
      const now = new Date().toISOString();
      const name = projectName(input.name, directory);
      const project = Object.freeze({
        id: newId('project'),
        name,
        directory,
        trusted: true,
        createdAt: now,
        updatedAt: now,
      });
      await trustWorkspace(this.trustedWorkspacesPath, directory);
      this.projects.push(project);
      await this.#save();
      return project;
    });
  }

  rename(id, name) {
    return this.#mutate(async () => {
      const index = this.projects.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_project_missing', 'project was not found');
      const project = Object.freeze({
        ...this.projects[index],
        name: projectName(name, this.projects[index].directory),
        updatedAt: new Date().toISOString(),
      });
      this.projects[index] = project;
      await this.#save();
      return project;
    });
  }

  trust(id) {
    return this.#mutate(async () => {
      const index = this.projects.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_project_missing', 'project was not found');
      await trustWorkspace(this.trustedWorkspacesPath, this.projects[index].directory);
      const project = Object.freeze({
        ...this.projects[index],
        trusted: true,
        updatedAt: new Date().toISOString(),
      });
      this.projects[index] = project;
      await this.#save();
      return project;
    });
  }

  remove(id) {
    return this.#mutate(async () => {
      const index = this.projects.findIndex((item) => item.id === id);
      if (index < 0) throw new ContractError('desktop_project_missing', 'project was not found');
      const [removed] = this.projects.splice(index, 1);
      await untrustWorkspace(this.trustedWorkspacesPath, removed.directory).catch(() => undefined);
      await this.#save();
      return removed;
    });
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
        this.projects = [];
        return;
      }
      throw error;
    }
    if (Buffer.byteLength(bytes, 'utf8') > MAX_PROJECT_FILE_BYTES) {
      throw new ContractError('desktop_projects_invalid', 'project index exceeds its bound');
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw new ContractError('desktop_projects_invalid', 'project index is not valid JSON');
    }
    if (!value || value.version !== 1 || !Array.isArray(value.projects) || value.projects.length > MAX_PROJECTS) {
      throw new ContractError('desktop_projects_invalid', 'project index has an invalid shape');
    }
    this.projects = value.projects.map(validateStoredProject);
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(temporary, `${JSON.stringify({ version: 1, projects: this.projects }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

function validateStoredProject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.id !== 'string' || typeof value.name !== 'string'
    || typeof value.directory !== 'string' || typeof value.createdAt !== 'string'
    || typeof value.updatedAt !== 'string') {
    throw new ContractError('desktop_projects_invalid', 'project index entry is invalid');
  }
  return Object.freeze({
    id: value.id,
    name: value.name,
    directory: value.directory,
    trusted: value.trusted !== false,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  });
}

function projectName(value, directory) {
  const name = typeof value === 'string' && value.trim() ? value.trim() : basename(directory);
  if (name.length > 120 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new ContractError('desktop_project_invalid', 'project name must be bounded printable text');
  }
  return name;
}

function comparablePath(value) {
  const resolved = resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
