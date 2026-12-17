// SPDX-License-Identifier: Apache-2.0
import { mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ContractError } from '../../ids.js';
import { HttpError } from './http-util.js';
import { gitFailure, requireRepository, runGit } from './workspace-git.js';

const MAX_WORKTREE_BRANCH = 120;
const MAX_WORKTREE_PATH = 4096;
const MAX_WORKTREES = 256;

export function normalizeWorktreeRequest(input) {
  if (input === undefined || input === null || input === false) return null;
  if (input === true) return { branch: null };
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'desktop_worktree_invalid', 'worktree request must be true or an object');
  }
  const keys = Object.keys(input);
  if (keys.some((key) => key !== 'branch')) {
    throw new HttpError(400, 'desktop_worktree_invalid', 'worktree request contains an unknown field');
  }
  const raw = input.branch;
  if (raw === undefined || raw === null || raw === '') return { branch: null };
  if (typeof raw !== 'string' || raw.length > MAX_WORKTREE_BRANCH || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new HttpError(400, 'desktop_worktree_invalid', 'worktree branch name is invalid');
  }
  const branch = raw.trim();
  if (!branch) return { branch: null };
  if (branch.length > MAX_WORKTREE_BRANCH || /\s/u.test(branch)) {
    throw new HttpError(400, 'desktop_worktree_invalid', 'worktree branch name is invalid');
  }
  return { branch };
}

export function validateWorktreeMetadata(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('desktop_session_invalid', 'session worktree metadata is invalid');
  }
  const repository = boundedText(value.repository, MAX_WORKTREE_PATH);
  const path = boundedText(value.path, MAX_WORKTREE_PATH);
  const branch = boundedText(value.branch, MAX_WORKTREE_BRANCH);
  if (!Number.isSafeInteger(value.createdAt) || value.createdAt <= 0) {
    throw new ContractError('desktop_session_invalid', 'session worktree metadata is invalid');
  }
  return {
    repository,
    path,
    branch,
    createdAt: value.createdAt,
    createdBranch: value.createdBranch !== false,
  };
}

export async function createManagedWorktree(input) {
  const repository = resolve(input.repository);
  const path = resolve(input.path);
  await requireRepository(repository);
  const branch = input.branch ?? `nna/${input.sessionId}`;
  await validateBranch(repository, branch);
  const head = await runGit(repository, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.code === 127 || head.code === 124) throw gitFailure(head, 'Worktree creation failed');
  if (head.code !== 0) {
    throw new HttpError(409, 'desktop_worktree_unborn', 'Create an initial commit before adding a worktree.');
  }
  if (await pathExists(path)) {
    throw new HttpError(409, 'desktop_worktree_exists', 'Worktree directory already exists.');
  }
  const existing = await runGit(repository, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (existing.code === 0) {
    throw new HttpError(409, 'desktop_worktree_branch_exists', `Branch ${branch} already exists.`);
  }
  if (existing.code === 127 || existing.code === 124) throw gitFailure(existing, 'Worktree creation failed');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const added = await runGit(repository, ['worktree', 'add', '-b', branch, path, 'HEAD']);
  if (added.code !== 0) throw worktreeFailure(added, 'Create worktree failed');
  return { repository, path, branch, createdAt: Date.now(), createdBranch: true };
}

export async function removeManagedWorktree(metadata, options = {}) {
  const record = validateWorktreeMetadata(metadata);
  if (!record) throw new HttpError(409, 'desktop_worktree_missing', 'Session has no worktree to remove.');
  await requireRepository(record.repository);
  const listed = await listManagedWorktrees(record.repository);
  if (!listed.worktrees.some((entry) => samePath(entry.path, record.path))) {
    throw new HttpError(409, 'desktop_worktree_missing', 'Worktree is no longer registered with Git.');
  }
  const force = options.force === true;
  if (!force) await assertCleanWorktree(record.path);
  const args = ['worktree', 'remove', ...(force ? ['--force'] : []), record.path];
  const removed = await runGit(record.repository, args);
  if (removed.code !== 0) throw worktreeFailure(removed, 'Remove worktree failed');
  const result = {
    path: record.path,
    branch: record.branch,
    createdBranch: record.createdBranch,
    removed: true,
    branchDeleted: false,
    branchKeptReason: 'Branch kept by default.',
  };
  if (options.deleteBranch !== true || !record.createdBranch) return result;
  const deleted = await runGit(record.repository, ['branch', '-d', record.branch]);
  if (deleted.code === 0) {
    result.branchDeleted = true;
    result.branchKeptReason = null;
  } else {
    result.branchKeptReason = 'Branch has commits not merged into the checked-out branch.';
  }
  return result;
}

export async function listManagedWorktrees(repository) {
  const probe = await runGit(repository, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code === 127) throw gitFailure(probe, 'List worktrees failed');
  if (probe.code === 124) throw gitFailure(probe, 'List worktrees failed');
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') return { repository: false, worktrees: [] };
  const listed = await runGit(repository, ['worktree', 'list', '--porcelain']);
  if (listed.code !== 0) throw worktreeFailure(listed, 'List worktrees failed');
  return { repository: true, worktrees: parseWorktreeList(listed.stdout) };
}

export function parseWorktreeList(output) {
  const entries = [];
  let current = null;
  for (const line of output.split(/\r?\n/u)) {
    if (!line.trim()) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = emptyWorktree(line.slice(9).trim());
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice(5).trim();
    else if (line.startsWith('branch ')) {
      const ref = line.slice(7).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice(11) : ref;
    } else if (line === 'detached') current.detached = true;
    else if (line === 'bare') current.bare = true;
    else if (line.startsWith('locked')) current.locked = true;
    else if (line.startsWith('prunable')) current.prunable = true;
  }
  if (current) entries.push(current);
  return entries.slice(0, MAX_WORKTREES);
}

export function samePath(left, right) {
  const leftPath = normalizeComparablePath(left);
  const rightPath = normalizeComparablePath(right);
  return leftPath !== null && leftPath === rightPath;
}

async function validateBranch(repository, branch) {
  if (typeof branch !== 'string' || !branch || branch.length > MAX_WORKTREE_BRANCH) {
    throw new HttpError(400, 'desktop_worktree_branch_invalid', 'worktree branch name is invalid');
  }
  const checked = await runGit(repository, ['check-ref-format', '--branch', branch]);
  if (checked.code === 127 || checked.code === 124) throw gitFailure(checked, 'Worktree creation failed');
  if (checked.code !== 0) {
    throw new HttpError(400, 'desktop_worktree_branch_invalid', 'worktree branch name is not a valid Git branch.');
  }
}

async function assertCleanWorktree(path) {
  const status = await runGit(path, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (status.code === 127 || status.code === 124) throw gitFailure(status, 'Remove worktree failed');
  if (status.code !== 0) throw worktreeFailure(status, 'Remove worktree failed');
  if (status.stdout.trim()) {
    throw new HttpError(409, 'desktop_worktree_dirty', 'Worktree has uncommitted changes; commit them or remove with force.');
  }
}

function worktreeFailure(result, fallback) {
  if (result.code === 127 || result.code === 124) return gitFailure(result, fallback);
  const detail = `${result.stderr}\n${result.stdout}`.replace(/\s+/gu, ' ').trim();
  const message = detail ? `${fallback}: ${detail.slice(0, 500)}` : `${fallback}.`;
  return new HttpError(409, 'desktop_worktree_failed', message);
}

function emptyWorktree(path) {
  return { path, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false };
}

function boundedText(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ContractError('desktop_session_invalid', 'session worktree metadata is invalid');
  }
  return value;
}

function normalizeComparablePath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const resolved = resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}
