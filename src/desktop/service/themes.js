// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError, newId } from '../../ids.js';

export const THEME_FORMAT = 'nna-theme';
export const THEME_FORMAT_VERSION = 1;
export const THEME_LIMITS = Object.freeze({
  maxThemes: 50,
  maxNameLength: 80,
  maxDescriptionLength: 200,
  maxFileBytes: 1_048_576,
});
export const THEME_TOKEN_KEYS = Object.freeze([
  'bg', 'bgElevated', 'surface', 'surface2', 'surface3', 'sidebar', 'border',
  'borderStrong', 'text', 'textMuted', 'textFaint', 'primary', 'primaryHover',
  'primarySoft', 'primaryContrast', 'danger', 'dangerSoft', 'dangerContrast', 'warning', 'warningSoft',
  'success', 'successSoft', 'info', 'infoSoft', 'codeBg', 'codeText',
]);
const TOKEN_KEY_SET = new Set(THEME_TOKEN_KEYS);
const BASES = new Set(['light', 'dark', 'system']);
const THEME_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const COLOR_VALUE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

export class DesktopThemeStore {
  #tail = Promise.resolve();

  constructor(options) {
    this.path = options.path;
    this.themes = [];
  }

  async initialize() {
    await this.#load();
    return this;
  }

  list() {
    return this.themes.map(copyTheme);
  }

  get(id) {
    return copyTheme(this.themes[this.#findIndex(id)]);
  }

  create(input) {
    return this.#mutate(async () => {
      if (this.themes.length >= THEME_LIMITS.maxThemes) {
        throw new ContractError('desktop_theme_capacity', 'theme limit is reached', { httpStatus: 429 });
      }
      const validated = validatedNewTheme(input);
      assertUniqueName(this.themes, validated.name, null);
      const now = Date.now();
      const theme = Object.freeze({
        id: newId('thm'),
        name: validated.name,
        description: validated.description,
        base: validated.base,
        values: Object.freeze(validated.values),
        createdAt: now,
        updatedAt: now,
      });
      this.themes.push(theme);
      await this.#save();
      return copyTheme(theme);
    });
  }

  update(id, changes) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const prior = this.themes[index];
      const nextFields = validatedThemeChanges(prior, changes);
      if (sameThemeFields(prior, nextFields)) return copyTheme(prior);
      assertUniqueName(this.themes, nextFields.name, id);
      const next = Object.freeze({
        ...prior,
        ...nextFields,
        values: Object.freeze(nextFields.values),
        updatedAt: Date.now(),
      });
      this.themes[index] = next;
      await this.#save();
      return copyTheme(next);
    });
  }

  remove(id) {
    return this.#mutate(async () => {
      const index = this.#findIndex(id);
      const [theme] = this.themes.splice(index, 1);
      await this.#save();
      return copyTheme(theme);
    });
  }

  #findIndex(id) {
    const index = this.themes.findIndex((theme) => theme.id === id);
    if (index < 0) throw new ContractError('desktop_theme_missing', 'theme was not found');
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
        this.themes = [];
        return;
      }
      throw error;
    }
    if (Buffer.byteLength(bytes, 'utf8') > THEME_LIMITS.maxFileBytes) {
      throw new ContractError('desktop_themes_invalid', 'theme store exceeds its bound');
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      throw new ContractError('desktop_themes_invalid', 'theme store is not valid JSON');
    }
    if (!value || value.version !== 1 || !Array.isArray(value.themes)
      || value.themes.length > THEME_LIMITS.maxThemes) {
      throw new ContractError('desktop_themes_invalid', 'theme store has an invalid shape');
    }
    const seenIds = new Set();
    const seenNames = new Set();
    this.themes = value.themes.map((theme) => {
      const validated = validateStoredTheme(theme);
      const nameKey = validated.name.toLowerCase();
      if (seenIds.has(validated.id) || seenNames.has(nameKey)) {
        throw new ContractError('desktop_themes_invalid', 'theme store has duplicate entries');
      }
      seenIds.add(validated.id);
      seenNames.add(nameKey);
      return Object.freeze(validated);
    });
  }

  async #save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    const content = `${JSON.stringify({ version: 1, themes: this.themes }, null, 2)}\n`;
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

export function themeExportDocument(theme) {
  return {
    format: THEME_FORMAT,
    version: THEME_FORMAT_VERSION,
    name: theme.name,
    description: theme.description,
    base: theme.base,
    values: { ...theme.values },
  };
}

export function authoringInputFromImport(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new ContractError('desktop_theme_invalid', 'theme import must be an object');
  }
  if (document.format !== THEME_FORMAT || document.version !== THEME_FORMAT_VERSION) {
    throw new ContractError('desktop_theme_invalid', 'theme import requires format nna-theme version 1');
  }
  const allowed = new Set(['format', 'version', 'name', 'description', 'base', 'values']);
  if (Object.keys(document).some((key) => !allowed.has(key))) {
    throw new ContractError('desktop_theme_invalid', 'theme import contains an unknown field');
  }
  const input = { name: document.name, base: document.base, values: document.values };
  if (Object.hasOwn(document, 'description')) input.description = document.description;
  return input;
}

function validatedNewTheme(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ContractError('desktop_theme_invalid', 'theme body must be an object');
  }
  const allowed = new Set(['name', 'description', 'base', 'values']);
  if (Object.keys(input).some((key) => !allowed.has(key))
    || !Object.hasOwn(input, 'name') || !Object.hasOwn(input, 'base') || !Object.hasOwn(input, 'values')) {
    throw new ContractError('desktop_theme_invalid', 'theme requires name, base, and values');
  }
  return {
    name: validatedThemeName(input.name),
    description: Object.hasOwn(input, 'description') ? validatedDescription(input.description) : '',
    base: validatedBase(input.base),
    values: validatedValues(input.values),
  };
}

function validatedThemeChanges(prior, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new ContractError('desktop_theme_invalid', 'theme update must be an object');
  }
  const keys = Object.keys(changes);
  const allowed = new Set(['name', 'description', 'base', 'values']);
  if (keys.length === 0 || keys.some((key) => !allowed.has(key))) {
    throw new ContractError('desktop_theme_invalid', 'theme update requires known fields');
  }
  return {
    name: Object.hasOwn(changes, 'name') ? validatedThemeName(changes.name) : prior.name,
    description: Object.hasOwn(changes, 'description') ? validatedDescription(changes.description) : prior.description,
    base: Object.hasOwn(changes, 'base') ? validatedBase(changes.base) : prior.base,
    values: Object.hasOwn(changes, 'values') ? validatedValues(changes.values) : prior.values,
  };
}

function validateStoredTheme(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.id !== 'string' || !THEME_ID.test(value.id)) {
    throw new ContractError('desktop_themes_invalid', 'theme store entry is invalid');
  }
  try {
    return {
      id: value.id,
      name: validatedThemeName(value.name),
      description: validatedDescription(value.description),
      base: validatedBase(value.base),
      values: validatedValues(value.values),
      createdAt: Number.isSafeInteger(value.createdAt) ? value.createdAt : Date.now(),
      updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : Date.now(),
    };
  } catch {
    throw new ContractError('desktop_themes_invalid', 'theme store entry is invalid');
  }
}

function validatedThemeName(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_theme_invalid', 'theme name must be text');
  }
  const name = value.trim();
  if (!name || name.length > THEME_LIMITS.maxNameLength || CONTROL_CHARACTERS.test(name)) {
    throw new ContractError('desktop_theme_invalid', 'theme name must be printable text up to 80 characters');
  }
  return name;
}

function validatedDescription(value) {
  if (typeof value !== 'string') {
    throw new ContractError('desktop_theme_invalid', 'theme description must be text');
  }
  const description = value.trim();
  if (description.length > THEME_LIMITS.maxDescriptionLength || CONTROL_CHARACTERS.test(description)) {
    throw new ContractError('desktop_theme_invalid', 'theme description must be printable text up to 200 characters');
  }
  return description;
}

function validatedBase(value) {
  if (typeof value !== 'string' || !BASES.has(value)) {
    throw new ContractError('desktop_theme_invalid', 'theme base must be light, dark, or system');
  }
  return value;
}

function validatedValues(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_theme_invalid', 'theme values must be an object');
  }
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((key) => !TOKEN_KEY_SET.has(key))) {
    throw new ContractError('desktop_theme_invalid', 'theme values contain an unknown or empty token set');
  }
  const values = {};
  for (const key of keys) {
    const raw = value[key];
    if (typeof raw !== 'string') {
      throw new ContractError('desktop_theme_invalid', `theme token ${key} must be a hex color`);
    }
    const color = raw.trim();
    if (!COLOR_VALUE.test(color)) {
      throw new ContractError('desktop_theme_invalid', `theme token ${key} must be a hex color`);
    }
    values[key] = color.toLowerCase();
  }
  return values;
}

function assertUniqueName(themes, name, excludeId) {
  const key = name.toLowerCase();
  const duplicate = themes.some((theme) => theme.id !== excludeId && theme.name.toLowerCase() === key);
  if (duplicate) {
    throw new ContractError('desktop_theme_exists', 'a theme with that name already exists', { httpStatus: 409 });
  }
}

function sameThemeFields(prior, next) {
  if (prior.name !== next.name || prior.description !== next.description || prior.base !== next.base) {
    return false;
  }
  const priorKeys = Object.keys(prior.values);
  const nextKeys = Object.keys(next.values);
  if (priorKeys.length !== nextKeys.length) return false;
  return priorKeys.every((key) => prior.values[key] === next.values[key]);
}

function copyTheme(theme) {
  return structuredClone(theme);
}
