// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ContractError } from '../../ids.js';

const DEFAULTS = Object.freeze({
  theme: 'system', density: 'comfortable', reduceMotion: false, browserNotifications: false,
});
const THEMES = new Set(['system', 'light', 'dark']);
const DENSITIES = new Set(['comfortable', 'compact']);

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
    return { ...this.values };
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
  const density = value.density ?? DEFAULTS.density;
  const reduceMotion = value.reduceMotion ?? DEFAULTS.reduceMotion;
  const browserNotifications = value.browserNotifications ?? DEFAULTS.browserNotifications;
  if (!THEMES.has(theme)) throw new ContractError('desktop_preferences_invalid', 'theme must be system, light, or dark');
  if (!DENSITIES.has(density)) throw new ContractError('desktop_preferences_invalid', 'density must be comfortable or compact');
  if (typeof reduceMotion !== 'boolean') {
    throw new ContractError('desktop_preferences_invalid', 'reduceMotion must be boolean');
  }
  if (typeof browserNotifications !== 'boolean') {
    throw new ContractError('desktop_preferences_invalid', 'browserNotifications must be boolean');
  }
  return { theme, density, reduceMotion, browserNotifications };
}
