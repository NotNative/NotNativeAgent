// SPDX-License-Identifier: Apache-2.0
const STORAGE_KEYS = {
  sections: 'nna.desktop.sidebar.collapsedSections',
  projects: 'nna.desktop.sidebar.collapsedProjects',
  archive: 'nna.desktop.sidebar.archiveExpanded',
};
const MAX_KEYS = 200;
const MAX_KEY_LENGTH = 160;
const MAX_RAW_LENGTH = 65536;

function defaultStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    // Why: privacy modes can deny storage access; collapse state is a view convenience only.
    return null;
  }
}

function readRaw(storage, key) {
  if (!storage) return null;
  try {
    const value = storage.getItem(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function writeRaw(storage, key, value) {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Why: quota or privacy denial must not block sidebar interaction.
  }
}

export function parseCollapsedKeys(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RAW_LENGTH) return new Set();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  const keys = new Set();
  for (const entry of parsed) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_KEY_LENGTH) continue;
    keys.add(entry);
    if (keys.size >= MAX_KEYS) break;
  }
  return keys;
}

export function serializeCollapsedKeys(keys) {
  const list = [];
  if (keys && typeof keys[Symbol.iterator] === 'function') {
    for (const key of keys) {
      if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) continue;
      list.push(key);
      if (list.length >= MAX_KEYS) break;
    }
  }
  return JSON.stringify(list);
}

export function readSidebarCollapseState(storage = defaultStorage()) {
  return {
    collapsedSections: parseCollapsedKeys(readRaw(storage, STORAGE_KEYS.sections)),
    collapsedProjects: parseCollapsedKeys(readRaw(storage, STORAGE_KEYS.projects)),
    archiveExpanded: readRaw(storage, STORAGE_KEYS.archive) === 'true',
  };
}

export function saveCollapsedSections(keys, storage = defaultStorage()) {
  writeRaw(storage, STORAGE_KEYS.sections, serializeCollapsedKeys(keys));
}

export function saveCollapsedProjects(keys, storage = defaultStorage()) {
  writeRaw(storage, STORAGE_KEYS.projects, serializeCollapsedKeys(keys));
}

export function saveArchiveExpanded(expanded, storage = defaultStorage()) {
  writeRaw(storage, STORAGE_KEYS.archive, expanded === true ? 'true' : 'false');
}
