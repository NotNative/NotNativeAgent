// SPDX-License-Identifier: Apache-2.0
import { resolveManifest } from '../config.js';
import { newId } from '../ids.js';
import { loadTabPool } from './tab-pool.js';

const MAIN_SESSION_NAME = 'Main';
const PREVIOUS_MAIN_SESSION_NAME = 'Previous Main';
const MAX_RESTORED_SESSIONS = 8;
const DURABLE_PERSISTENCE_MODE = 'durable';
const SESSION_LOCKED_CODE = 'session_locked';

export async function restoreWorkspace(workspace) {
  const poolResult = await readPool(workspace);
  // Why: guard like readPool — a failed authority acquisition or Main creation must
  // surface as a reported restore failure, not escape the restore boundary.
  let authoritative;
  let mainId;
  try {
    authoritative = await workspace.acquireConsoleAuthority();
    mainId = await workspace.create(MAIN_SESSION_NAME, newId('session'), {
      role: authoritative ? 'primary' : 'standard', main: true, persist: false, nameLocked: false,
    });
  } catch (error) {
    reportFailure(workspace, null, 'Console session shell', error);
    throw error;
  }
  if (poolResult.error) reportFailure(workspace, mainId, 'saved Console pool', poolResult.error);
  const pool = poolResult.value;
  for (const tab of pool?.tabs ?? []) {
    // Why: guard the tab record too — a blank on-disk name must not render as
    // "Could not restore undefined" or reach workspace.create(undefined, ...).
    if (!tab.meaningful || workspace.sessions.size >= MAX_RESTORED_SESSIONS) continue;
    if (!tab.meaningful || workspace.sessions.size >= MAX_RESTORED_SESSIONS) continue;
    const rawName = typeof tab.name === 'string' && tab.name.trim() ? tab.name.trim() : 'Restored conversation';
    const name = tab.main && rawName === MAIN_SESSION_NAME ? PREVIOUS_MAIN_SESSION_NAME : rawName;
    // Why: load-bearing sequential restore — the primary-role rule and the session
    // cap both depend on one-at-a-time creation; do not parallelize.
    // Compatibility: a tab skipped because another Console holds its lock is not a
    // failure of this restore — restoreFailures stays empty (pinned by
    // tab-pool-state.test.js 'concurrent Consoles isolate live writers...', which
    // asserts an empty restoreFailures list across a held lock).
    await restoreTab(workspace, mainId, tab, name);
  }
  workspace.projection.activate(mainId);
  workspace.onChange();
  return { mainId, complete: workspace.restoreFailures.length === 0 };
}

async function readPool(workspace) {
  if (workspace.config.persistence !== DURABLE_PERSISTENCE_MODE) return { value: null };
  try {
    return { value: await loadTabPool(workspace.options.tabPoolPath) };
  }
  catch (error) {
    return { value: null,
    error };
  }
}

async function restoreTab(workspace, mainId, tab, name) {
  try {
    await workspace.create(name, tab.session_id, {
      role: 'standard', meaningful: true, config: resolveManifest(tab.manifest),
      presentation: tab.presentation, persist: false,
      nameLocked: tab.name_locked, autoNamed: tab.auto_named,
    });
    return true;
  } catch (error) {
    if (error?.code === SESSION_LOCKED_CODE) return false;
    reportFailure(workspace, mainId, name, error);
    return false;
  }
}

function reportFailure(workspace, mainId, name, error) {
  const failure = Object.freeze({
    name,
    code: error?.code ?? 'session_restore_failed',
    message: error?.message ?? 'saved conversation could not be restored',
  });
  workspace.restoreFailures.push(failure);
  workspace.projection.apply(mainId, {
    type: 'local_status', kind: 'recovery',
    text: `Could not restore ${name} (${failure.code}): ${failure.message}. Saved data was left untouched; resolve the condition and restart NNA.`,
  });
}
