// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError } from '../../ids.js';

const DEFAULTS = Object.freeze({
  theme: 'system', customThemeId: null, density: 'comfortable', reduceMotion: false,
  browserNotifications: false, shortcuts: Object.freeze({}),
});
const THEMES = new Set(['system', 'light', 'dark']);
const DENSITIES = new Set(['comfortable', 'compact']);
const THEME_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SHORTCUT_MODIFIERS = Object.freeze(['mod', 'shift', 'alt']);
const SHORTCUT_KEY = /^[a-z0-9]$/u;
const DEFAULT_SHORTCUTS = Object.freeze({
  newSession: 'mod+n',
  commandPalette: 'mod+k',
  toggleSidebar: 'mod+b',
  togglePanel: 'mod+shift+b',
  diagnostics: 'mod+shift+l',
  send: 'enter',
});

export class DesktopPreferences {
  constructor(path) {
    this.path = path;
    this.values = { ...DEFAULTS };
  }

  async initialize() {
    try {
      const value = JSON.parse(await readFile(this.path, 'utf8'));
      if (value?.version === 1 && value.preferences) {
        this.values = validatePreferences(value.preferences);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new ContractError('desktop_preferences_invalid', 'desktop preferences are invalid');
      }
    }
    return this;
  }

  get() {
    return { ...this.values, shortcuts: { ...this.values.shortcuts } };
  }

  async update(changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new ContractError('desktop_preferences_invalid', 'preferences update must be an object');
    }
    const next = validatePreferences({ ...this.values, ...changes });
    this.values = next;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(temporary, `${JSON.stringify({ version: 1, preferences: next }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
    return { ...next };
  }
}

function validatePreferences(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_preferences_invalid', 'preferences must be an object');
  }
  const known = new Set(Object.keys(DEFAULTS));
  if (Object.keys(value).some((key) => !known.has(key))) {
    throw new ContractError('desktop_preferences_invalid', 'preferences contain an unknown key');
  }
  const theme = value.theme ?? DEFAULTS.theme;
  const customThemeId = value.customThemeId ?? DEFAULTS.customThemeId;
  const density = value.density ?? DEFAULTS.density;
  const reduceMotion = value.reduceMotion ?? DEFAULTS.reduceMotion;
  const browserNotifications = value.browserNotifications ?? DEFAULTS.browserNotifications;
  const shortcuts = validateShortcuts(value.shortcuts);
  if (!THEMES.has(theme)) throw new ContractError('desktop_preferences_invalid', 'theme must be system, light, or dark');
  if (customThemeId !== null && (typeof customThemeId !== 'string' || !THEME_ID.test(customThemeId))) {
    throw new ContractError('desktop_preferences_invalid', 'customThemeId must be a theme identifier or null');
  }
  if (!DENSITIES.has(density)) throw new ContractError('desktop_preferences_invalid', 'density must be comfortable or compact');
  if (typeof reduceMotion !== 'boolean') {
    throw new ContractError('desktop_preferences_invalid', 'reduceMotion must be boolean');
  }
  if (typeof browserNotifications !== 'boolean') {
    throw new ContractError('desktop_preferences_invalid', 'browserNotifications must be boolean');
  }
  return { theme, customThemeId, density, reduceMotion, browserNotifications, shortcuts };
}

function validateShortcuts(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_preferences_invalid', 'shortcuts must be an object');
  }
  const overrides = {};
  for (const [actionId, chord] of Object.entries(value)) {
    if (!Object.hasOwn(DEFAULT_SHORTCUTS, actionId)) {
      throw new ContractError('desktop_preferences_invalid', 'shortcuts contain an unknown action');
    }
    if (!isValidShortcutChord(actionId, chord)) {
      throw new ContractError('desktop_preferences_invalid', 'shortcut binding is invalid');
    }
    overrides[actionId] = chord;
  }
  const effective = { ...DEFAULT_SHORTCUTS, ...overrides };
  const assigned = new Set();
  for (const chord of Object.values(effective)) {
    if (assigned.has(chord)) {
      throw new ContractError('desktop_preferences_invalid', 'shortcuts must not conflict');
    }
    assigned.add(chord);
  }
  return overrides;
}

function isValidShortcutChord(actionId, chord) {
  if (typeof chord !== 'string' || chord.length === 0 || chord.length > 32) return false;
  const parts = chord.split('+');
  const key = parts.pop();
  if (!key) return false;
  if (!validModifierList(parts)) return false;
  if (actionId === 'send') return key === 'enter';
  if (!SHORTCUT_KEY.test(key)) return false;
  return parts.length > 0;
}

function validModifierList(parts) {
  if (parts.some((part) => !SHORTCUT_MODIFIERS.includes(part))) return false;
  const unique = new Set(parts);
  if (unique.size !== parts.length) return false;
  const canonical = SHORTCUT_MODIFIERS.filter((modifier) => unique.has(modifier));
  return canonical.join('+') === parts.join('+');
}
