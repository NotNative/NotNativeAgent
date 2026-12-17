// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateSchedule, validateTaskCheck, validateTaskName, validateTaskPrompt } from './scheduled-schedule.js';

const MAX_LOOP_FILE_BYTES = 65_536;
const MAX_LOOP_FILES_PER_ROOT = 100;
const KNOWN_KEYS = new Set(['name', 'schedule', 'enabled', 'model', 'agent', 'check', 'timezone']);

export async function discoverScheduledLoops(options) {
  const bindings = [];
  const malformed = [];
  const userRoot = options.userRoot ? resolve(options.userRoot) : null;
  const userLoops = userRoot ? await readLoopRoot(userRoot, malformed) : [];
  const projects = options.projects ?? [];
  for (const project of projects) {
    const projectRoot = join(project.directory, '.agents', 'loops');
    const projectLoops = await readLoopRoot(projectRoot, malformed);
    const localNames = new Set();
    for (const loop of projectLoops) {
      localNames.add(loop.definition.name);
      bindings.push(loopBinding(loop, {
        scope: 'project', projectId: project.id, destination: { kind: 'project', projectId: project.id },
      }));
    }
    for (const loop of userLoops) {
      if (localNames.has(loop.definition.name)) continue;
      bindings.push(loopBinding(loop, {
        scope: 'user', projectId: project.id, destination: { kind: 'project', projectId: project.id },
      }));
    }
  }
  return { bindings: dedupeBindings(bindings), malformed };
}

function loopBinding(loop, extra) {
  const key = `${loop.filePath}|${extra.projectId}`;
  const id = `loop_${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;
  return Object.freeze({
    id,
    filePath: loop.filePath,
    fingerprint: loop.fingerprint,
    definition: loop.definition,
    ...extra,
  });
}

function dedupeBindings(bindings) {
  const seen = new Set();
  const unique = [];
  for (const binding of bindings) {
    if (seen.has(binding.id)) continue;
    seen.add(binding.id);
    unique.push(binding);
  }
  return unique.slice(0, 200);
}

async function readLoopRoot(root, malformed) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    malformed.push({ filePath: root, reason: 'loop folder could not be read' });
    return [];
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort()
    .slice(0, MAX_LOOP_FILES_PER_ROOT);
  const loops = [];
  for (const name of files) {
    const filePath = resolve(root, name);
    const parsed = await readLoopFile(filePath, malformed);
    if (parsed) loops.push({ filePath, ...parsed });
  }
  return loops;
}

export async function readLoopFile(filePath, malformed = []) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    malformed.push({ filePath, reason: error?.message || 'loop file could not be read' });
    return null;
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_LOOP_FILE_BYTES) {
    malformed.push({ filePath, reason: 'loop file exceeds its bound' });
    return null;
  }
  try {
    return parseLoopMarkdown(text);
  } catch (error) {
    malformed.push({ filePath, reason: error?.message || 'loop file is malformed' });
    return null;
  }
}

export function parseLoopMarkdown(text) {
  const normalized = text.replace(/\r\n/gu, '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/u.exec(normalized);
  if (!match) throw new Error('loop file requires frontmatter');
  const frontmatter = parseFrontmatter(match[1]);
  const body = normalized.slice(match[0].length).trim();
  const name = validateTaskName(frontmatter.name ?? '');
  const prompt = validateTaskPrompt(body);
  const cron = typeof frontmatter.schedule === 'string' ? frontmatter.schedule.trim() : '';
  if (!cron) throw new Error('loop file requires schedule');
  const schedule = validateSchedule({ kind: 'cron', cron }, Date.now());
  const check = validateTaskCheck(frontmatter.check ?? null);
  const model = parseLoopModel(frontmatter.model);
  const enabled = parseLoopEnabled(frontmatter.enabled);
  const definition = Object.freeze({ name, schedule, check, prompt, model, enabled });
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ name, schedule, check, prompt, model }))
    .digest('hex');
  return { definition, fingerprint };
}

function parseFrontmatter(text) {
  const fields = {};
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!KNOWN_KEYS.has(key)) continue;
    fields[key] = unquote(line.slice(separator + 1).trim());
  }
  return fields;
}

function unquote(value) {
  if (value.length >= 2) {
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value[value.length - 1] === quote) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseLoopEnabled(value) {
  if (value === undefined || value === '') return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('loop file enabled must be true or false');
}

function parseLoopModel(value) {
  if (value === undefined || value === null || value === '') return null;
  const separator = value.indexOf('/');
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error('loop file model must be provider/model');
  }
  const providerId = value.slice(0, separator).trim();
  const model = value.slice(separator + 1).trim();
  if (!providerId || !model) throw new Error('loop file model must be provider/model');
  return Object.freeze({ providerId, model });
}

export async function setLoopFileEnabled(filePath, enabled) {
  const text = await readFile(filePath, 'utf8');
  const crlf = text.includes('\r\n');
  const normalized = text.replace(/\r\n/gu, '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/u.exec(normalized);
  if (!match) throw new Error('loop file requires frontmatter');
  const lines = match[1].split('\n');
  const lineIndex = lines.findIndex((line) => /^enabled\s*:/u.test(line.trim()));
  const nextLine = `enabled: ${enabled ? 'true' : 'false'}`;
  if (lineIndex >= 0) lines[lineIndex] = nextLine;
  else lines.push(nextLine);
  const body = normalized.slice(match[0].length);
  const output = `---\n${lines.join('\n')}\n---\n${body}`;
  await writeFile(filePath, crlf ? output.replace(/\n/gu, '\r\n') : output, 'utf8');
}
