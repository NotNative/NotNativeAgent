// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { ContractError } from '../../ids.js';

const GIT_TIMEOUT_MS = 20_000;
const MAX_GIT_OUTPUT = 1_000_000;
const MAX_STATUS_FILES = 200;
const MAX_DIFF_BYTES = 500_000;
const MAX_UNTRACKED_LINES = 20_000;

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
    return { repository: false, path: normalized, diff: '' };
  }
  const statusResult = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', normalized]);
  const entry = parsePorcelain(statusResult.stdout).find((item) => item.path === normalized);
  if (entry && entry.status === '??') {
    return { repository: true, path: normalized, untracked: true, diff: await untrackedDiff(root, normalized) };
  }
  const result = await runGit(root, ['-c', 'color.ui=false', 'diff', 'HEAD', '--no-ext-diff', '--unified=3', '--', normalized]);
  return { repository: true, path: normalized, untracked: false, diff: result.stdout.slice(0, MAX_DIFF_BYTES), truncated: result.stdout.length > MAX_DIFF_BYTES };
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

function parsePorcelain(output) {
  const tokens = output.split('\0');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    const path = token.slice(3).replaceAll('\\', '/');
    if (code[0] === 'R' || code[0] === 'C') index += 1;
    entries.push({ path, status: code.trim() || 'M', staged: code[0] !== ' ' && code[0] !== '?', unstaged: code[1] !== ' ' });
  }
  return entries;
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

function runGit(root, args) {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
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
