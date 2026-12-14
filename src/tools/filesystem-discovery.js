// SPDX-License-Identifier: Apache-2.0
import { readFile, readdir, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { basename, dirname, join, matchesGlob, relative } from 'node:path';
import { ContractError } from '../ids.js';
import { normalizeArgumentAliases } from './argument-normalization.js';
import { objectSchema } from './schema.js';

const DEFAULT_SKIPS = new Set(['.git', 'node_modules']);
const MAX_FILES = 10_000;
const MAX_SEARCH_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_MATCH_LINE_CHARACTERS = 4096;
const EXPRESSION_CHARACTERS = new Set(['|', '(', ')', '[', ']', '{', '}', '*', '+', '?', '^', '$', '\\']);

export function filesystemDiscoveryDefinitions(paths) {
  return [globDefinition(paths), searchDefinition(paths)];
}

function globDefinition(paths) {
  return {
    name: 'fs_glob', version: 1,
    purpose: 'List file paths beneath an optional root directory whose relative paths match the required glob pattern. Example: {"path":"src","pattern":"**/*.js"}.',
    sideEffect: 'read_only', scope: 'workspace', cancellation: true, timeoutMs: 120_000,
    inputSchema: objectSchema({
      path: { type: 'string', maxLength: 4096, description: 'Root directory to search. Do not put glob syntax here. Defaults to the working directory.' },
      pattern: { type: 'string', minLength: 1, maxLength: 1024, description: 'Required glob matched against relative file paths, for example **/*.js or src/**/test-*.js.' },
      max_depth: { type: 'integer', minimum: 0, maximum: 64, description: 'Maximum directory depth below path. Defaults to 32.' },
      max_results: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum matching paths to return. Defaults to 200.' },
    }, ['pattern']),
    normalizeArgs: (args) => normalizeArgumentAliases(args, {
      path: ['directoryPath', 'directory_path'], pattern: ['glob', 'file_glob'],
      max_depth: ['depth', 'maxDepth'], max_results: ['limit', 'maxResults'],
    }),
    validate: async (args) => {
      shape(args, ['pattern'], ['path', 'max_depth', 'max_results']);
      requireString(args.pattern, 'pattern');
      const path = optionalRoot(args.path);
      const resolved = await paths.resolveOptionalMetadata(path);
      if (resolved.exists && resolved.kind !== 'directory') invalid('path must identify a directory');
      return {
        args: { path, pattern: args.pattern, max_depth: integer(args.max_depth, 32, 0, 64), max_results: integer(args.max_results, 200, 1, 1000) },
        resolved,
      };
    },
    executor: async (request, signal) => {
      if (!request.resolved.exists) return missingDiscoveryResult(request, 'glob');
      const walk = await walkFiles(request.resolved.path, request.args.max_depth, request.args.max_results, signal, (relativePath) => globMatch(relativePath, request.args.pattern));
      return {
        content: walk.files.map((path) => displayPath(request.resolved.path, path)).join('\n') || 'no matching files',
        metadata: { root: request.args.path, pattern: request.args.pattern, matches: walk.files.length, examined: walk.examined,
          skipped: walk.skipped, truncated: walk.truncated, target_exists: true,
          ...(walk.files.length === 0 ? { observation_outcome: 'no_matches' } : {}) },
      };
    },
  };
}

function searchDefinition(paths) {
  return {
    name: 'fs_search_text', version: 1,
    purpose: 'Search inside bounded UTF-8 files and return line-numbered matches. Path may name one file or a root directory; omit it to search from the working directory. Matching is literal unless match_mode is regex.',
    sideEffect: 'read_only', scope: 'workspace', cancellation: true, timeoutMs: 120_000,
    inputSchema: objectSchema({
      path: { type: 'string', maxLength: 4096, description: 'Exact file or root directory to search. Defaults to the working directory.' },
      query: { type: 'string', minLength: 1, maxLength: 4096, description: 'Required literal text, or a regular expression when match_mode is regex.' },
      match_mode: { type: 'string', enum: ['literal', 'regex'], description: 'Interpret query as literal text (default) or a regular expression.' },
      file_glob: { type: 'string', minLength: 1, maxLength: 1024, description: 'Optional file filter. For a directory it matches descendant paths; for one exact file it matches the basename. A non-match returns no results.' },
      case_sensitive: { type: 'boolean', description: 'Whether matching respects case. Defaults to false.' },
      max_depth: { type: 'integer', minimum: 0, maximum: 64, description: 'Maximum directory depth when path is a directory. Defaults to 32.' },
      max_results: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum line matches to return. Defaults to 200.' },
    }, ['query']),
    normalizeArgs: (args) => normalizeArgumentAliases(args, {
      path: ['directoryPath', 'directory_path', 'filePath', 'file_path'], query: ['search'],
      match_mode: ['mode', 'matchMode'], file_glob: ['glob', 'pattern'], case_sensitive: ['caseSensitive'],
      max_depth: ['depth', 'maxDepth'], max_results: ['limit', 'maxResults'],
    }),
    validate: async (args) => {
      shape(args, ['query'], ['path', 'match_mode', 'file_glob', 'case_sensitive', 'max_depth', 'max_results']);
      requireString(args.query, 'query');
      if (args.match_mode !== undefined && !['literal', 'regex'].includes(args.match_mode)) invalid('match_mode must be literal or regex');
      if (args.file_glob !== undefined) requireString(args.file_glob, 'file_glob');
      if (args.case_sensitive !== undefined && typeof args.case_sensitive !== 'boolean') invalid('case_sensitive must be boolean');
      const path = optionalRoot(args.path);
      const resolved = await resolveSearchTarget(paths, path);
      if (resolved.exists && !['file', 'directory'].includes(resolved.kind)) invalid('path must identify a regular file or directory');
      return {
        args: {
          path, query: args.query, match_mode: args.match_mode ?? 'literal', file_glob: args.file_glob ?? '**/*',
          case_sensitive: args.case_sensitive ?? false, max_depth: integer(args.max_depth, 32, 0, 64),
          max_results: integer(args.max_results, 200, 1, 1000),
        },
        resolved,
      };
    },
    executor: (request, signal) => executeSearch(request, signal),
  };
}

async function executeSearch(request, signal) {
  if (!request.resolved.exists) return missingDiscoveryResult(request, 'search');
  if (!exactFileMatchesGlob(request)) return emptySearchResult(request);
  const ripgrep = await ripgrepSearch(request, signal);
  if (ripgrep) return ripgrep;
  return searchFiles(request, signal);
}

async function ripgrepSearch(request, signal) {
  const args = ripgrepArguments(request);
  return new Promise((resolve, reject) => {
    let settled = false;
    let pending = '';
    let stderr = '';
    let stoppedAtLimit = false;
    const matches = [];
    let child;
    try {
      const cwd = request.resolved.kind === 'file' ? dirname(request.resolved.path) : request.resolved.path;
      child = spawn('rg', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) {
        resolve(null);
        return;
      }
      reject(error);
      return;
    }
    const finish = (operation) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', cancel);
      operation();
    };
    const cancel = () => {
      child.kill();
      finish(() => reject(new ContractError('tool_cancelled', 'tool was cancelled')));
    };
    signal.addEventListener('abort', cancel, { once: true });
    child.on('error', (error) => {
      if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) finish(() => resolve(null));
      else finish(() => reject(error));
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4096);
    });
    child.stdout.on('data', (chunk) => readRipgrepEvents(chunk, matches, request, child, () => {
      stoppedAtLimit = true;
    }, (rest) => {
      pending = rest;
    }, pending));
    child.on('close', (code) => finishRipgrep(code, stoppedAtLimit, stderr, matches, request, finish, resolve, reject));
  });
}

function ripgrepArguments(request) {
  const exactFile = request.resolved.kind === 'file';
  return [
    '--json', '--no-config', '--no-ignore', '--color', 'never', '--max-filesize', '1M',
    ...(!exactFile ? ['--max-depth', String(request.args.max_depth), `--glob=${request.args.file_glob}`,
      '--glob=!.git/**', '--glob=!node_modules/**'] : []),
    request.args.case_sensitive ? '--case-sensitive' : '--ignore-case',
    ...(request.args.match_mode === 'literal' ? ['--fixed-strings'] : []),
    '--', request.args.query, exactFile ? basename(request.resolved.path) : '.',
  ];
}

function readRipgrepEvents(chunk, matches, request, child, stop, updatePending, pending) {
  const lines = `${pending}${chunk.toString('utf8')}`.split('\n');
  updatePending(lines.pop() ?? '');
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== 'match') continue;
    const data = event.data;
    const first = data.submatches?.[0];
    const path = String(data.path?.text ?? '').replaceAll('\\', '/').replace(/^\.\//u, '');
    const text = String(data.lines?.text ?? '').replace(/\r?\n$/u, '');
    matches.push(`${path}:${data.line_number}:${utf16Column(text, first?.start)}: ${boundedLine(text)}`);
    if (matches.length >= request.args.max_results) {
      stop();
      child.kill();
      break;
    }
  }
}

function finishRipgrep(code, stopped, stderr, matches, request, finish, resolve, reject) {
  if (![0, 1].includes(code) && !stopped) {
    if (/regex parse error|invalid regex/iu.test(stderr)) {
      finish(() => reject(new ContractError('tool_pattern_invalid', 'search regular expression is invalid')));
      return;
    }
    finish(() => resolve(null));
    return;
  }
  finish(() => resolve({
    content: searchResultContent(matches, request),
    metadata: { root: request.args.path, query: request.args.query, match_mode: request.args.match_mode,
      matches: matches.length, backend: 'ripgrep', truncated: stopped, target_exists: true,
      ...searchMissMetadata(matches, request) },
  }));
}

async function searchFiles(request, signal) {
  const candidates = request.resolved.kind === 'file'
    ? { files: [request.resolved.path], examined: 1, skipped: 0, truncated: false }
    : await walkFiles(request.resolved.path, request.args.max_depth, MAX_FILES, signal,
      (relativePath) => globMatch(relativePath, request.args.file_glob));
  const matches = [];
  let bytesExamined = 0;
  let binarySkipped = 0;
  let oversizedSkipped = 0;
  const matcher = textMatcher(request.args);
  for (const path of candidates.files) {
    abort(signal);
    let info;
    try {
      info = await stat(path);
    } catch {
      continue;
    }
    if (info.size > MAX_FILE_BYTES) {
      oversizedSkipped += 1;
      continue;
    }
    if (bytesExamined + info.size > MAX_SEARCH_BYTES) break;
    let buffer;
    try {
      buffer = await readFile(path);
    } catch {
      continue;
    }
    bytesExamined += buffer.length;
    if (buffer.includes(0)) {
      binarySkipped += 1;
      continue;
    }
    const content = buffer.toString('utf8');
    const lines = content.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
      const column = matcher(lines[index].slice(0, MAX_MATCH_LINE_CHARACTERS));
      if (column === -1) continue;
      matches.push(`${displayPath(request.resolved.path, path)}:${index + 1}:${column + 1}: ${boundedLine(lines[index])}`);
      if (matches.length >= request.args.max_results) break;
    }
    if (matches.length >= request.args.max_results) break;
  }
  const truncated = matches.length >= request.args.max_results || candidates.truncated || bytesExamined >= MAX_SEARCH_BYTES;
  return {
    content: searchResultContent(matches, request),
    metadata: {
      root: request.args.path, query: request.args.query, match_mode: request.args.match_mode, matches: matches.length,
      backend: 'javascript',
      files_examined: candidates.examined, bytes_examined: bytesExamined,
      binary_skipped: binarySkipped, oversized_skipped: oversizedSkipped, inaccessible_skipped: candidates.skipped,
      truncated, target_exists: true, ...searchMissMetadata(matches, request),
    },
  };
}

function textMatcher(args) {
  if (args.match_mode === 'regex') {
    assertSafeFallbackRegex(args.query);
    let expression;
    try {
      expression = new RegExp(args.query, args.case_sensitive ? 'u' : 'iu');
    }
    catch {
      throw new ContractError('tool_pattern_invalid', 'search regular expression is invalid');
    }
    return (line) => expression.exec(line)?.index ?? -1;
  }
  const needle = args.case_sensitive ? args.query : args.query.toLocaleLowerCase();
  return (line) => (args.case_sensitive ? line : line.toLocaleLowerCase()).indexOf(needle);
}

function assertSafeFallbackRegex(pattern) {
  if (/\\[1-9]|\(\?(?:[=!]|<[=!])|(?:\.\*|\.\+){3}/u.test(pattern)) {
    throw new ContractError('tool_pattern_unsafe', 'fallback regex does not allow backreferences or lookarounds');
  }
  for (const match of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/gu)) {
    if (Number(match[1]) > 10_000 || (match[2] && Number(match[2]) > 10_000)) {
      throw new ContractError('tool_pattern_unsafe', 'fallback regex repetition exceeds the safe bound');
    }
  }
  const groups = [{ quantified: false, alternation: false }];
  let escaped = false;
  let inClass = false;
  let closedGroup = null;
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (escaped) {
      escaped = false;
      closedGroup = null;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if (character === '[') {
      inClass = true;
      closedGroup = null;
      continue;
    }
    if (character === ']' && inClass) {
      inClass = false;
      continue;
    }
    if (inClass) continue;
    if (character === '(') {
      groups.push({ quantified: false, alternation: false });
      closedGroup = null;
      continue;
    }
    if (character === ')' && groups.length > 1) {
      closedGroup = groups.pop();
      groups.at(-1).quantified ||= closedGroup.quantified;
      groups.at(-1).alternation ||= closedGroup.alternation;
      continue;
    }
    if (character === '|') {
      groups.at(-1).alternation = true;
      closedGroup = null;
      continue;
    }
    if (character === '*' || character === '+' || character === '{') {
      if (closedGroup?.quantified || closedGroup?.alternation) {
        throw new ContractError('tool_pattern_unsafe', 'fallback regex contains a potentially exponential quantified group');
      }
      groups.at(-1).quantified = true;
    }
    closedGroup = null;
  }
}

async function walkFiles(root, maxDepth, limit, signal, accept) {
  const files = [];
  const pending = [{ path: root, depth: 0 }];
  let examined = 0;
  let skipped = 0;
  let truncated = false;
  while (pending.length > 0 && examined < MAX_FILES && files.length < limit) {
    abort(signal);
    const current = pending.shift();
    let entries;
    try {
      entries = await readdir(current.path, { withFileTypes: true });
    } catch {
      skipped += 1;
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      abort(signal);
      if (DEFAULT_SKIPS.has(entry.name)) continue;
      const full = join(current.path, entry.name);
      const relativePath = relative(root, full).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (current.depth < maxDepth) pending.push({ path: full, depth: current.depth + 1 });
      } else if (entry.isFile()) {
        examined += 1;
        if (accept(relativePath)) files.push(full);
      }
      if (examined >= MAX_FILES || files.length >= limit) {
        truncated = true;
        break;
      }
    }
  }
  if (pending.length > 0) truncated = true;
  return { files, examined, skipped, truncated };
}

function globMatch(relativePath, pattern) {
  try {
    return matchesGlob(relativePath, pattern.replaceAll('\\', '/'));
  }
  catch {
    throw new ContractError('tool_pattern_invalid', 'glob pattern is invalid');
  }
}

function exactFileMatchesGlob(request) {
  return request.resolved.kind !== 'file' || globMatch(basename(request.resolved.path), request.args.file_glob);
}

function emptySearchResult(request) {
  return {
    content: searchResultContent([], request),
    metadata: {
      root: request.args.path, query: request.args.query, match_mode: request.args.match_mode,
      matches: 0, files_examined: 0, bytes_examined: 0, binary_skipped: 0,
      oversized_skipped: 0, inaccessible_skipped: 0, truncated: false,
      target_exists: true, ...searchMissMetadata([], request),
    },
  };
}

function searchResultContent(matches, request) {
  if (matches.length > 0) return matches.join('\n');
  if (!literalQueryHasExpressionCharacters(request)) return 'no text matches';
  return 'no literal text matches; query contains expression characters; use match_mode "regex" if expression matching was intended';
}

function searchMissMetadata(matches, request) {
  if (matches.length > 0) return {};
  return {
    observation_outcome: 'no_matches',
    ...(literalQueryHasExpressionCharacters(request)
      ? { possible_expression_query: true, suggested_match_mode: 'regex' }
      : {}),
  };
}

function literalQueryHasExpressionCharacters(request) {
  // Why: this reports query syntax mechanically; it does not infer intent from natural language.
  return request.args.match_mode === 'literal'
    && Array.from(request.args.query).some((character) => EXPRESSION_CHARACTERS.has(character));
}

async function resolveSearchTarget(paths, path) {
  return paths.resolveOptionalMetadata(path);
}

function missingDiscoveryResult(request, kind) {
  const metadata = {
    root: request.args.path, matches: 0, target_exists: false, observation_outcome: 'target_not_found',
    ...(kind === 'glob' ? { pattern: request.args.pattern, examined: 0, skipped: 0, truncated: false }
      : { query: request.args.query, match_mode: request.args.match_mode, files_examined: 0, bytes_examined: 0,
        binary_skipped: 0, oversized_skipped: 0, inaccessible_skipped: 0, truncated: false }),
  };
  return { content: `target not found: ${request.args.path}`, metadata };
}

function optionalRoot(value) {
  return value === undefined || (typeof value === 'string' && value.trim().length === 0) ? '.' : value;
}

function displayPath(root, path) {
  return relative(root, path).replaceAll('\\', '/') || (root === path ? basename(path) : '.');
}

function boundedLine(value) {
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '�');
  return clean.length > 500 ? `${clean.slice(0, 500)}…` : clean;
}

function utf16Column(text, byteOffset) {
  const offset = Number.isSafeInteger(byteOffset) && byteOffset >= 0 ? byteOffset : 0;
  return Buffer.from(text, 'utf8').subarray(0, offset).toString('utf8').length + 1;
}

function shape(args, required, optional) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) invalid('tool arguments must be an object');
  const allowed = new Set([...required, ...optional]);
  const missing = required.find((key) => !Object.hasOwn(args, key));
  if (missing) invalid(`required argument "${missing}" is missing`);
  const unknown = Object.keys(args).find((key) => !allowed.has(key));
  if (unknown) invalid(`unknown argument "${unknown}"`);
  if (args.path !== undefined && typeof args.path !== 'string') invalid('path must be a string');
}

function requireString(value, name) {
  if (typeof value !== 'string' || value.length < 1) invalid(`${name} must be a non-empty string`);
}

function integer(value, fallback, minimum, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) invalid('integer argument is outside its bound');
  return value;
}

function abort(signal) {
  if (signal.aborted) throw new ContractError('tool_cancelled', 'tool was cancelled');
}

function invalid(message) {
  throw new ContractError('tool_schema_invalid', message);
}
