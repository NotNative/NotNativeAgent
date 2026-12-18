// SPDX-License-Identifier: Apache-2.0
import { mkdir, open, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { extname, dirname, join, relative, resolve, sep } from 'node:path';
import { ContractError } from '../../ids.js';

const MAX_LIST_ENTRIES = 1_000;
const MAX_READ_BYTES = 2_000_000;
const MAX_WRITE_BYTES = 2_000_000;
const MAX_SEARCH_ENTRIES = 2_500;
const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCHABLE_BYTES = 524_288;
const MAX_REFERENCE_FILES = 8;
const MAX_REFERENCE_PATH = 1_024;
const MAX_REFERENCE_CHARS = 8_192;
const MAX_REFERENCE_TOTAL_CHARS = 32_768;
const IMAGE_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
]);
const SKIPPED_SEARCH = new Set(['.git', 'node_modules', '.nna']);

export class WorkspaceFiles {
  async list(root, relativePath = '') {
    const resolved = await resolveExisting(root, relativePath, true);
    const entries = await readdir(resolved.absolute, { withFileTypes: true });
    const items = entries.slice(0, MAX_LIST_ENTRIES).map((entry) => ({
      name: entry.name,
      path: joinRelative(relativePath, entry.name),
      type: entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other',
    }));
    items.sort((left, right) => {
      if (left.type !== right.type) return left.type === 'dir' ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
    return { path: normalizeRelative(relativePath), entries: items };
  }

  async read(root, relativePath) {
    const resolved = await resolveExisting(root, relativePath, false);
    const info = await stat(resolved.absolute);
    if (!info.isFile()) throw new ContractError('desktop_file_invalid', 'path must identify a file');
    if (info.size > MAX_READ_BYTES) throw new ContractError('desktop_file_too_large', 'file exceeds the 2 MB preview bound');
    const bytes = await readFile(resolved.absolute);
    const mime = IMAGE_TYPES.get(extname(resolved.absolute).toLowerCase());
    if (mime) {
      return {
        path: resolved.relative,
        size: bytes.length,
        kind: 'image',
        mime,
        base64: bytes.toString('base64'),
      };
    }
    const binary = bytes.includes(0);
    return {
      path: resolved.relative,
      size: bytes.length,
      kind: binary ? 'binary' : 'text',
      mime: binary ? 'application/octet-stream' : 'text/plain; charset=utf-8',
      content: binary ? null : bytes.toString('utf8'),
      ...(binary ? { base64: bytes.toString('base64') } : {}),
    };
  }

  async write(root, relativePath, content) {
    if (typeof content !== 'string') throw new ContractError('desktop_file_invalid', 'file content must be text');
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
      throw new ContractError('desktop_file_too_large', 'file content exceeds the 2 MB write bound');
    }
    const resolved = await resolveForWrite(root, relativePath);
    await mkdir(dirname(resolved.absolute), { recursive: true, mode: 0o700 });
    const check = await resolveForWrite(root, relativePath);
    await writeFile(check.absolute, content, 'utf8');
    return { path: check.relative, size: Buffer.byteLength(content, 'utf8') };
  }

  async readReferences(root, paths) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_REFERENCE_FILES) {
      throw new ContractError('desktop_reference_invalid', 'between 1 and 8 reference paths are required');
    }
    const seen = new Set();
    const references = [];
    let remaining = MAX_REFERENCE_TOTAL_CHARS;
    let truncated = false;
    for (const raw of paths) {
      if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_REFERENCE_PATH) {
        throw new ContractError('desktop_reference_invalid', 'reference path is invalid');
      }
      const normalized = normalizeRelative(raw);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      const entry = await readReference(root, normalized, remaining);
      if (entry.truncated) truncated = true;
      remaining -= entry.content?.length ?? 0;
      references.push(entry);
    }
    return { references, truncated };
  }

  async search(root, query) {
    if (typeof query !== 'string' || !query.trim() || query.length > 200) {
      throw new ContractError('desktop_search_invalid', 'search query must be bounded non-empty text');
    }
    const realRoot = await realpath(resolve(root));
    const needle = query.toLowerCase();
    const pending = [''];
    const results = [];
    let visited = 0;
    while (pending.length > 0 && results.length < MAX_SEARCH_RESULTS && visited < MAX_SEARCH_ENTRIES) {
      const directory = pending.shift();
      let entries;
      try {
        entries = await readdir(join(realRoot, directory), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (visited >= MAX_SEARCH_ENTRIES || results.length >= MAX_SEARCH_RESULTS) break;
        visited += 1;
        if (SKIPPED_SEARCH.has(entry.name)) continue;
        const relativePath = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          pending.push(relativePath);
          if (entry.name.toLowerCase().includes(needle)) results.push({ path: relativePath, kind: 'path', type: 'dir' });
          continue;
        }
        if (!entry.isFile()) continue;
        if (entry.name.toLowerCase().includes(needle)) results.push({ path: relativePath, kind: 'path', type: 'file' });
        if (results.length >= MAX_SEARCH_RESULTS) break;
        const match = await searchFile(join(realRoot, directory, entry.name), relativePath, needle);
        if (match) results.push(match);
      }
    }
    return { query, results, truncated: visited >= MAX_SEARCH_ENTRIES || results.length >= MAX_SEARCH_RESULTS };
  }
}

async function readReference(root, relativePath, remaining) {
  if (remaining <= 0) return { path: relativePath, available: true, content: '', truncated: true };
  let resolved;
  try {
    resolved = await resolveExisting(root, relativePath, false);
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    return { path: relativePath, available: false, reason: error.code };
  }
  const info = await stat(resolved.absolute);
  if (!info.isFile()) return { path: relativePath, available: false, reason: 'desktop_file_invalid' };
  const limit = Math.min(MAX_REFERENCE_CHARS, remaining);
  const bytes = Buffer.alloc(limit);
  const handle = await open(resolved.absolute, 'r');
  let read = 0;
  try {
    read = (await handle.read(bytes, 0, limit, 0)).bytesRead;
  } finally {
    await handle.close();
  }
  const slice = bytes.subarray(0, read);
  if (slice.includes(0)) return { path: relativePath, available: false, reason: 'binary' };
  return {
    path: relativePath,
    available: true,
    content: slice.toString('utf8'),
    truncated: info.size > read,
  };
}

async function searchFile(absolute, relativePath, needle) {
  let info;
  try {
    info = await stat(absolute);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size > MAX_SEARCHABLE_BYTES) return null;
  let text;
  try {
    text = await readFile(absolute, 'utf8');
  } catch {
    return null;
  }
  if (text.includes('\0')) return null;
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const column = lines[index].toLowerCase().indexOf(needle);
    if (column >= 0) {
      return {
        path: relativePath,
        kind: 'content',
        line: index + 1,
        column: column + 1,
        preview: lines[index].trim().slice(0, 180),
      };
    }
  }
  return null;
}

export async function resolveExisting(root, relativePath, directory) {
  const normalized = normalizeRelative(relativePath);
  const resolvedRoot = await realpath(resolve(root));
  const absolute = resolve(resolvedRoot, normalized);
  if (!insideRoot(resolvedRoot, absolute)) {
    throw new ContractError('desktop_path_invalid', 'path escapes the workspace');
  }
  let real;
  try {
    real = await realpath(absolute);
  } catch {
    throw new ContractError('desktop_file_missing', 'workspace path was not found');
  }
  if (!insideRoot(resolvedRoot, real)) {
    throw new ContractError('desktop_path_invalid', 'path resolves outside the workspace');
  }
  if (directory) {
    const info = await stat(real);
    if (!info.isDirectory()) throw new ContractError('desktop_path_invalid', 'path must identify a directory');
  }
  return { absolute: real, relative: normalizeRelative(relativePath) };
}

async function resolveForWrite(root, relativePath) {
  const normalized = normalizeRelative(relativePath);
  const resolvedRoot = await realpath(resolve(root));
  const absolute = resolve(resolvedRoot, normalized);
  if (!normalized || !insideRoot(resolvedRoot, absolute)) {
    throw new ContractError('desktop_path_invalid', 'path escapes the workspace');
  }
  const parent = await realpath(dirname(absolute)).catch(async () => {
    const created = dirname(absolute);
    await mkdir(created, { recursive: true, mode: 0o700 });
    return realpath(created);
  });
  if (!insideRoot(resolvedRoot, parent)) {
    throw new ContractError('desktop_path_invalid', 'path resolves outside the workspace');
  }
  const target = join(parent, relativePath.split('/').at(-1));
  try {
    const info = await stat(target);
    if (info.isDirectory()) throw new ContractError('desktop_path_invalid', 'path identifies a directory');
    const real = await realpath(target);
    if (!insideRoot(resolvedRoot, real)) {
      throw new ContractError('desktop_path_invalid', 'path resolves outside the workspace');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof ContractError)) throw error;
  }
  return { absolute: target, relative: normalizeRelative(relativePath) };
}

function normalizeRelative(value) {
  if (typeof value !== 'string') throw new ContractError('desktop_path_invalid', 'path must be text');
  const normalized = value.replaceAll('\\', '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  if (normalized.length > 4096 || normalized.includes('\0')
    || normalized.split('/').some((part) => part === '..')) {
    throw new ContractError('desktop_path_invalid', 'path is invalid');
  }
  return normalized;
}

function joinRelative(base, name) {
  const prefix = normalizeRelative(base);
  return prefix ? `${prefix}/${name}` : name;
}

function insideRoot(root, target) {
  if (process.platform === 'win32') {
    const a = root.toLowerCase();
    const b = target.toLowerCase();
    return b === a || b.startsWith(`${a}${sep}`);
  }
  return target === root || target.startsWith(`${root}${sep}`);
}
