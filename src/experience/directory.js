// SPDX-License-Identifier: Apache-2.0
import { realpath, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { ContractError, newId } from '../ids.js';
import {
  loadEffectiveStartupConfiguration, runtimeHookRoots, runtimeSkillRoots,
} from '../startup-configuration.js';

const PENDING_CONVERSATION_NAMES = new WeakMap();

export async function createWorkspaceConversation(workspace, value) {
  requireWorkspace(workspace);
  if (typeof value !== 'string' || !value.trim()) throw new ContractError('workspace_path_required', 'use /workspace PATH');
  const root = await canonicalDirectory(value);
  // Why: guarded like requireWorkspace — a workspace without an options bag must
  // fail with the contract error, not a TypeError off property access.
  const paths = workspace.options?.dataPaths;
  if (!paths) throw new ContractError('workspace_change_unavailable', 'runtime data paths are unavailable');
  let effective;
  try {
    effective = await loadEffectiveStartupConfiguration({ paths, workspaceRoot: root });
  }
  catch (error) {
    // Why: translate the read boundary — a TOML/permission failure must arrive as a
    // workspace contract error, not a raw parse error on the /workspace command.
    throw new ContractError('workspace_configuration_invalid', 'startup configuration for the workspace could not be loaded', { cause: error });
  }
  const label = basename(root) || 'Workspace';
  return workspace.create(label.slice(0, 128), newId('session'), {
    role: 'standard', config: effective.config,
    nameLocked: false,
    hookRoots: runtimeHookRoots(paths, effective.project),
    skillRoots: runtimeSkillRoots(paths, effective.project),
  });
}

export function createNextConversation(workspace) {
  requireWorkspace(workspace);
  let ordinal = workspace.sessions.size + 1;
  const names = new Set([...workspace.sessions.values()].map((session) => session.name));
  const pending = PENDING_CONVERSATION_NAMES.get(workspace) ?? new Set();
  for (const name of pending) names.add(name);
  while (names.has(`Conversation ${ordinal}`)) ordinal += 1;
  const name = `Conversation ${ordinal}`;
  pending.add(name);
  PENDING_CONVERSATION_NAMES.set(workspace, pending);
  // Why: chain through then so a synchronous create failure still releases the
  // reserved name in finally.
  return Promise.resolve().then(() => workspace.create(name, newId('session'), { role: 'standard', nameLocked: false }))
    .finally(() => {
      pending.delete(name);
      if (pending.size === 0) PENDING_CONVERSATION_NAMES.delete(workspace);
    });
}

export function observeWorkspaceChange(workspace, sessionId, event) {
  // Why: this runs on engine event paths — guard the projection seam so an early
  // workspace change (before the projected entry exists) is observed, not thrown.
  if (!workspace?.projection?.sessions || !workspace?.onChange || !workspace?.tabPersistence
    || typeof workspace._savePoolForBroker !== 'function' || typeof workspace._tasksForBroker !== 'function') return;
  const projected = workspace.projection.sessions.get(sessionId);
  if (!projected) return;
  projected.metadata = Object.freeze({ ...projected.metadata, workspace: event?.workspaceRoot ?? null });
  workspace.onChange();
  workspace.tabPersistence.observe(workspace._savePoolForBroker(), workspace._tasksForBroker());
}

async function canonicalDirectory(value) {
  let root;
  try {
    root = await realpath(resolve(value));
  } catch (error) {
    const message = error?.code === 'ENOENT' ? 'workspace path does not exist' : 'workspace path could not be resolved';
    throw new ContractError('workspace_path_invalid', message);
  }
  let details;
  try {
    details = await stat(root);
  } catch {
    throw new ContractError('workspace_path_invalid', 'workspace path could not be inspected');
  }
  if (!details.isDirectory()) {
    throw new ContractError('workspace_path_invalid', 'workspace path is not a directory');
  }
  return root;
}

function requireWorkspace(workspace) {
  if (!workspace || !(workspace.sessions instanceof Map) || typeof workspace.create !== 'function') {
    throw new ContractError('workspace_change_unavailable', 'workspace conversation management is unavailable');
  }
}
