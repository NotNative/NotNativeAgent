// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';

const MAX_SNIPPETS = 100;
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 160;
const MAX_CONTENT_LENGTH = 8_000;
const MAX_FILE_BYTES = 1_048_576;
const SNIPPET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SNIPPET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

export class DesktopSnippetStore {
  #tail = Promise.resolve();

  constructor(options) {
    this.path = options.path;
    this.snippets = [];
  }

  async initialize() {
    await this.#load();
    return this;
  }

  list() {
    return this.snippets.map(copySnippet);
  }

  create(input) {
    return this.#mutate(async () => {
      if (this.snippets.length >= MAX_SNIPPETS) {
        throw new ContractError('desktop_snippet_capacity', 'snippet limit is reached', { httpStatus: 429 });
      }
      const validated = validatedNewSnippet(input);
      assertUniqueName(this.snippets, validated.name, null);
      const now = Date.now();
      const snippet = Object.freeze({
        id: newId('snp'),
        name: validated.name,
        description: validated.description,
        content: validated.content,
        createdAt: now,
        updatedAt: now,
      });
      this.snippets.push(snippet);
      await this.#save();
      return copySnippet(snippet);
    });
  }

  update(id, changes) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const prior = this.snippets[index];
      const nextFields = validatedSnippetChanges(prior, changes);
      if (nextFields.name === prior.name
        && nextFields.description === prior.description
        && nextFields.content === prior.content) {
        return copySnippet(prior);
      }
      assertUniqueName(this.snippets, nextFields.name, id);
      const next = Object.freeze({ ...prior, ...nextFields, updatedAt: Date.now() });
      this.snippets[index] = next;
      await this.#save();
      return copySnippet(next);
    });
  }

  remove(id) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const [snippet] = this.snippets.splice(index, 1);
      await this.#save();
      return copySnippet(snippet);
    });
  }

  #findIndex(id) {
    const index = this.snippets.findIndex((snippet) => snippet.id === id);
    if (index < 0) throw new ContractError('desktop_snippet_missing', 'snippet was not found');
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
        this.snippets = [];
        return;
      }
      throw error;
    }
    if (Buffer.byteLength(bytes, 'utf8') > MAX_FILE_BYTES) {
      throw new ContractError('desktop_snippets_invalid', 'snippet store exceeds its bound');
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw new ContractError('desktop_snippets_invalid', 'snippet store is not valid JSON');
    }
    if (!value || value.version !== 1 || !Array.isArray(value.snippets) || value.snippets.length > MAX_SNIPPETS) {
      throw new ContractError('desktop_snippets_invalid', 'snippet store has an invalid shape');
    }
    const seenIds = new Set();
    const seenNames = new Set();
    this.snippets = value.snippets.map((snippet) => {
      const validated = validateStoredSnippet(snippet);
      const nameKey = validated.name.toLowerCase();
      if (seenIds.has(validated.id) || seenNames.has(nameKey)) {
        throw new ContractError('desktop_snippets_invalid', 'snippet store has duplicate entries');
      }
      seenIds.add(validated.id);
      seenNames.add(nameKey);
      return Object.freeze(validated);
    });
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    const content = `${JSON.stringify({ version: 1, snippets: this.snippets }, null, 2)}\n`;
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

function validatedNewSnippet(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ContractError('desktop_snippet_invalid', 'snippet body must be an object');
  }
  const keys = Object.keys(input);
  const allowed = new Set(['name', 'description', 'content']);
  if (keys.some((key) => !allowed.has(key)) || !Object.hasOwn(input, 'name') || !Object.hasOwn(input, 'content')) {
    throw new ContractError('desktop_snippet_invalid', 'snippet requires name and content');
  }
  return {
    name: validatedSnippetName(input.name),
    description: Object.hasOwn(input, 'description') ? validatedDescription(input.description) : '',
    content: validatedContent(input.content),
  };
}

function validatedSnippetChanges(prior, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new ContractError('desktop_snippet_invalid', 'snippet update must be an object');
  }
  const keys = Object.keys(changes);
  const allowed = new Set(['name', 'description', 'content']);
  if (keys.length === 0 || keys.some((key) => !allowed.has(key))) {
    throw new ContractError('desktop_snippet_invalid', 'snippet update requires known fields');
  }
  return {
    name: Object.hasOwn(changes, 'name') ? validatedSnippetName(changes.name) : prior.name,
    description: Object.hasOwn(changes, 'description') ? validatedDescription(changes.description) : prior.description,
    content: Object.hasOwn(changes, 'content') ? validatedContent(changes.content) : prior.content,
  };
}

function validateStoredSnippet(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.id !== 'string' || !SNIPPET_ID.test(value.id)) {
    throw new ContractError('desktop_snippets_invalid', 'snippet store entry is invalid');
  }
  let name;
  let description;
  let content;
  try {
    name = validatedSnippetName(value.name);
    description = validatedDescription(value.description);
    content = validatedContent(value.content);
  } catch {
    throw new ContractError('desktop_snippets_invalid', 'snippet store entry is invalid');
  }
  return {
    id: value.id,
    name,
    description,
    content,
    createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : Date.now(),
    updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : Date.now(),
  };
}

function validatedSnippetName(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_snippet_invalid', 'snippet name must be text');
  }
  const name = value.trim();
  if (name.length > MAX_NAME_LENGTH || !SNIPPET_NAME.test(name)) {
    throw new ContractError('desktop_snippet_invalid', 'snippet name must be 1-64 letters, digits, underscores, or hyphens');
  }
  return name;
}

function validatedDescription(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_snippet_invalid', 'snippet description must be text');
  }
  const description = value.trim();
  if (description.length > MAX_DESCRIPTION_LENGTH || CONTROL_CHARACTERS.test(description)) {
    throw new ContractError('desktop_snippet_invalid', 'snippet description must be printable text up to 160 characters');
  }
  return description;
}

function validatedContent(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_snippet_invalid', 'snippet content must be text');
  }
  const content = value.trim();
  if (!content || content.length > MAX_CONTENT_LENGTH || CONTROL_CHARACTERS.test(content)) {
    throw new ContractError('desktop_snippet_invalid', 'snippet content must be 1-8000 characters of printable text');
  }
  return content;
}

function assertUniqueName(snippets, name, excludeId) {
  const key = name.toLowerCase();
  const duplicate = snippets.some((snippet) => snippet.id !== excludeId && snippet.name.toLowerCase() === key);
  if (duplicate) {
    throw new ContractError('desktop_snippet_exists', 'a snippet with that name already exists', { httpStatus: 409 });
  }
}

function copySnippet(snippet) {
  return structuredClone(snippet);
}
