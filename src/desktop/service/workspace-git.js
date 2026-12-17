// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { ContractError } from '../../ids.js';
import { HttpError } from './http-util.js';

const GIT_TIMEOUT_MS = 20_000;
const MAX_GIT_OUTPUT = 1_000_000;
const MAX_STATUS_FILES = 200;
const MAX_DIFF_BYTES = 500_000;
const MAX_UNTRACKED_LINES = 20_000;
const MAX_GIT_PATHS = 200;
const MAX_COMMIT_MESSAGE = 4_000;
const MAX_ERROR_TEXT = 500;
const CONFLICT_STATUS_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export async function gitStatus(root) {
  const probe = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') {
    return { repository: false, branch: null, files: [] };
  }
  const branchResult = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() || null : null;
  const statusResult = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const entries = parsePorcelain(statusResult.stdout).slice(0, MAX_STATUS_FILES);
  const files = [];
  for (const entry of entries) {
    const stats = await fileStats(root, entry);
    files.push({ ...entry, ...stats });
  }
  return { repository: true, branch, files, truncated: parsePorcelain(statusResult.stdout).length > MAX_STATUS_FILES };
}

export async function gitDiff(root, filePath) {
  const normalized = normalizeRelativePath(filePath);
  const probe = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') {
    return {
      repository: false,
      unavailableReason: gitUnavailableReason(probe.code),
      path: normalized,
      diff: '',
    };
  }
  const statusResult = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', normalized]);
  const entry = parsePorcelain(statusResult.stdout).find((item) => item.path === normalized);
  if (entry && entry.status === '??') {
    return {
      repository: true,
      unavailableReason: null,
      path: normalized,
      untracked: true,
      diff: await untrackedDiff(root, normalized),
    };
  }
  const result = await runGit(root, ['-c', 'color.ui=false', 'diff', 'HEAD', '--no-ext-diff', '--unified=3', '--', normalized]);
  return {
    repository: true,
    unavailableReason: null,
    path: normalized,
    untracked: false,
    diff: result.stdout.slice(0, MAX_DIFF_BYTES),
    truncated: result.stdout.length > MAX_DIFF_BYTES,
  };
}

function gitUnavailableReason(code) {
  if (code === 127) return 'git_missing';
  if (code === 124) return 'git_timeout';
  return null;
}

export async function gitLog(root) {
  const probe = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') return { repository: false, commits: [] };
  const result = await runGit(root, ['log', '-n', '20', '--date=iso-strict', '--pretty=format:%H%x09%ad%x09%s']);
  const commits = result.stdout.split('\n').filter(Boolean).map((line) => {
    const [hash, date, ...subject] = line.split('\t');
    return { hash, date, subject: subject.join('\t') };
  });
  return { repository: true, commits };
}

export async function gitStage(root, paths) {
  const normalized = normalizeGitPaths(paths);
  await requireRepository(root);
  const result = await runGit(root, ['--literal-pathspecs', 'add', '--', ...normalized]);
  if (result.code !== 0) throw gitFailure(result, 'Stage failed');
  return normalized;
}

export async function gitUnstage(root, paths) {
  const normalized = normalizeGitPaths(paths);
  await requireRepository(root);
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const args = head.code === 0
    ? ['--literal-pathspecs', 'restore', '--staged', '--', ...normalized]
    : ['--literal-pathspecs', 'rm', '--cached', '--quiet', '--ignore-unmatch', '-r', '--', ...normalized];
  const result = await runGit(root, args);
  if (result.code !== 0) throw gitFailure(result, 'Unstage failed');
  return normalized;
}

export async function gitCommit(root, message) {
  const text = normalizeCommitMessage(message);
  await requireRepository(root);
  const conflicts = await runGit(root, ['ls-files', '-u']);
  if (conflicts.code !== 0) throw gitFailure(conflicts, 'Commit failed');
  if (conflicts.stdout.trim()) {
    throw new HttpError(409, 'desktop_git_conflict', 'Resolve merge conflicts before committing.');
  }
  const staged = await runGit(root, ['diff', '--cached', '--quiet']);
  if (staged.code === 0) {
    throw new HttpError(409, 'desktop_git_nothing_staged', 'Stage at least one change before committing.');
  }
  if (staged.code !== 1) throw gitFailure(staged, 'Commit failed');
  const result = await runGit(root, ['commit', '-m', text]);
  if (result.code !== 0) throw commitFailure(result);
  const head = await runGit(root, ['rev-parse', 'HEAD']);
  if (head.code !== 0) throw gitFailure(head, 'Commit failed');
  const hash = head.stdout.trim();
  return { hash, subject: text.split('\n')[0].slice(0, 200) };
}

function parsePorcelain(output) {
  const tokens = output.split('\0');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    const path = token.slice(3).replaceAll('\\', '/');
    if (code[0] === 'R' || code[0] === 'C') index += 1;
    entries.push({
      path,
      status: code.trim() || 'M',
      staged: code[0] !== ' ' && code[0] !== '?',
      unstaged: code[1] !== ' ',
      conflicted: CONFLICT_STATUS_CODES.has(code),
    });
  }
  return entries;
}

export async function requireRepository(root) {
  const probe = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code === 127) {
    throw new HttpError(503, 'desktop_git_unavailable', 'Git is not available on this machine.');
  }
  if (probe.code === 124) {
    throw new HttpError(504, 'desktop_git_timeout', 'Git did not answer before the timeout.');
  }
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') {
    throw new HttpError(409, 'desktop_git_not_repository', 'The session workspace is not a Git repository.');
  }
}

function normalizeGitPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_GIT_PATHS) {
    throw new HttpError(400, 'desktop_git_invalid', `paths must contain 1 to ${MAX_GIT_PATHS} workspace paths`);
  }
  const unique = [];
  const seen = new Set();
  for (const path of paths) {
    const normalized = normalizeRelativePath(path);
    if (normalized === '.') {
      throw new ContractError('desktop_path_invalid', 'file path is invalid');
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  return unique;
}

function normalizeCommitMessage(message) {
  if (typeof message !== 'string') {
    throw new HttpError(400, 'desktop_git_invalid', 'commit message must be text');
  }
  if (message.length > MAX_COMMIT_MESSAGE || message.includes('\0')) {
    throw new HttpError(400, 'desktop_git_invalid', 'commit message exceeds its bound');
  }
  const text = message.trim();
  if (!text) {
    throw new HttpError(400, 'desktop_git_invalid', 'commit message is required');
  }
  return text;
}

function commitFailure(result) {
  if (result.code === 127) {
    return new HttpError(503, 'desktop_git_unavailable', 'Git is not available on this machine.');
  }
  if (result.code === 124) {
    return new HttpError(504, 'desktop_git_timeout', 'Git did not answer before the timeout.');
  }
  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (/please tell me who you are|author identity unknown|committer identity unknown|unable to auto-detect email address|empty ident name|empty email/u.test(combined)) {
    return new HttpError(409, 'desktop_git_identity_missing', 'Git author identity is not configured. Set user.name and user.email in Git.');
  }
  return gitFailure(result, 'Commit failed');
}

export function gitFailure(result, fallback) {
  if (result.code === 127) {
    return new HttpError(503, 'desktop_git_unavailable', 'Git is not available on this machine.');
  }
  if (result.code === 124) {
    return new HttpError(504, 'desktop_git_timeout', 'Git did not answer before the timeout.');
  }
  const detail = boundedErrorText(`${result.stderr}\n${result.stdout}`);
  const message = detail ? `${fallback}: ${detail}` : `${fallback}.`;
  return new HttpError(409, 'desktop_git_failed', message);
}

function boundedErrorText(output) {
  const text = output.replace(/\s+/gu, ' ').trim();
  if (!text) return '';
  return text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}…` : text;
}

async function fileStats(root, entry) {
  if (entry.status === '??') {
    try {
      const target = resolve(root, entry.path);
      const info = await stat(target);
      if (info.isFile() && info.size <= MAX_DIFF_BYTES) {
        const text = await readFile(target, 'utf8');
        if (!text.includes('\0')) {
          return { additions: countLines(text), deletions: 0 };
        }
      }
    } catch {
      return { additions: 0, deletions: 0 };
    }
    return { additions: 0, deletions: 0 };
  }
  const result = await runGit(root, ['diff', 'HEAD', '--numstat', '--', entry.path]);
  const line = result.stdout.split('\n').find(Boolean) ?? '';
  const [added, removed] = line.split('\t');
  return {
    additions: /^\d+$/u.test(added ?? '') ? Number(added) : 0,
    deletions: /^\d+$/u.test(removed ?? '') ? Number(removed) : 0,
  };
}

async function untrackedDiff(root, filePath) {
  const target = resolve(root, filePath);
  let text;
  try {
    const info = await stat(target);
    if (info.size > MAX_DIFF_BYTES) return `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,1 @@\n+[file exceeds diff bound]`;
    text = await readFile(target, 'utf8');
  } catch {
    return '';
  }
  if (text.includes('\0')) return `--- /dev/null\n+++ b/${filePath}\nBinary file`;
  const lines = text.replace(/\r\n/gu, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const shown = lines.slice(0, MAX_UNTRACKED_LINES);
  return [`--- /dev/null`, `+++ b/${filePath}`, `@@ -0,0 +1,${shown.length} @@`, ...shown.map((line) => `+${line}`)].join('\n');
}

function normalizeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096) {
    throw new ContractError('desktop_path_invalid', 'file path is invalid');
  }
  const normalized = value.replaceAll('\\', '/').replace(/^\/+/u, '');
  if (normalized.includes('\0') || normalized.split('/').some((part) => part === '..' || part === '')) {
    throw new ContractError('desktop_path_invalid', 'file path is invalid');
  }
  return normalized;
}

function countLines(text) {
  if (!text) return 0;
  const lines = text.replace(/\r\n/gu, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}

export function runGit(root, args) {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      if (!child.killed) child.kill('SIGKILL');
      finish({ code: 124, stdout, stderr: 'git_timeout' });
    }, GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_GIT_OUTPUT) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 65_536) stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish({ code: 127, stdout, stderr: 'git_unavailable' }));
    child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }));
  });
}
