// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ContractError } from '../ids.js';
import { SessionLock } from '../persistence/session-lock.js';
import { isGeneratedConversationName } from './conversation-title.js';
import { endpointZone } from '../endpoint-zone.js';

const SCHEMA_VERSION = 5;
const MAX_TABS = 64;
const POOL_LOCK_ATTEMPTS = 200;
const POOL_LOCK_RETRY_MS = 10;
const REVIEW_POSTURES = new Set(['prompt', 'auto-review', 'unattended']);
const ATTACHMENT_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export async function loadTabPool(path) {
  if (!path) return null;
  let value;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new ContractError('tab_pool_invalid', 'saved Console tabs are not valid JSON');
    throw error;
  }
  if (value?.schema_version === 1) value = migrateV1(value);
  if (value?.schema_version === 2) value = migrateV2(value);
  if (value?.schema_version === 3) value = migrateV3(value);
  if (value?.schema_version === 4) value = migrateV4(value);
  normalizeTrustZones(value);
  validate(value);
  return value;
}

// Why: trust_zone is fully derived from the endpoint (the connection validator enforces
// equality), so storing it is redundant state. When the classifier's rules improve between
// builds — for example single-label LAN hostnames moving from public to private — stored
// zones go stale and restore must not fail on data the operator never changed. Re-derive
// instead; the next pool save persists the normalized values. Idempotent, and a malformed
// endpoint is left untouched so resolveManifest reports its own specific error.
function normalizeTrustZones(value) {
  for (const tab of value?.tabs ?? []) {
    // Compatibility: pools saved before the connection-record format keep the flat
    // provider map under manifest.providers; both carry a stored trust_zone.
    for (const key of ['connections', 'providers']) {
      if (!Array.isArray(tab?.manifest?.[key])) continue;
      for (const connection of tab.manifest[key]) {
        if (typeof connection?.endpoint !== 'string' || typeof connection.trust_zone !== 'string') continue;
        try {
          connection.trust_zone = endpointZone(new URL(connection.endpoint));
        }
        catch { /* resolveManifest reports the endpoint error precisely */ }
      }
    }
  }
}

export async function saveTabPool(path, tabs, activeSessionId = null, options = {}) {
  if (!path) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = new SessionLock(dirname(path), 'console-pool-write');
  await acquirePoolLock(lock);
  try {
    const incoming = tabs.map((tab) => poolRecord(tab, options.consoleId ?? null));
    const incomingIds = new Set(incoming.map((tab) => tab.session_id));
    const existing = options.consoleId ? await loadTabPool(path) : null;
    const retained = (existing?.tabs ?? []).filter((tab) => tab.meaningful
      && tab.console_id !== options.consoleId && !incomingIds.has(tab.session_id));
    const value = {
      schema_version: SCHEMA_VERSION, saved_at: new Date().toISOString(),
      active_session_id: activeSessionId, tabs: [...incoming, ...retained].slice(0, MAX_TABS),
    };
    validate(value);
    const temporary = `${path}.tmp-${process.pid}`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await lock.release();
  }
}

async function acquirePoolLock(lock) {
  // Wait for at most two seconds so concurrent Consoles can finish one atomic merge.
  for (let attempt = 0; attempt < POOL_LOCK_ATTEMPTS; attempt += 1) {
    try {
      await lock.acquire();
      return;
    }
    catch (error) {
      if (error?.code !== 'session_locked') throw error;
      await new Promise((resolve) => setTimeout(resolve, POOL_LOCK_RETRY_MS));
    }
  }
  throw new ContractError('tab_pool_busy', 'another Console kept the shared tab pool busy');
}

function poolRecord(tab, consoleId) {
  return {
    session_id: tab.sessionId, name: tab.name, role: tab.role,
    main: tab.main === true,
    meaningful: tab.meaningful === true, manifest: tab.manifest,
    name_locked: tab.nameLocked === true, auto_named: tab.autoNamed === true,
    presentation: tab.presentation ?? defaultPresentation(), console_id: consoleId,
  };
}

function validate(value) {
  if (!value || value.schema_version !== SCHEMA_VERSION || !Array.isArray(value.tabs) || value.tabs.length > MAX_TABS) {
    throw new ContractError('tab_pool_invalid', 'saved Console tab pool has an unsupported shape');
  }
  const ids = new Set();
  for (const tab of value.tabs) {
    if (!validTabRecord(tab, ids)) {
      throw new ContractError('tab_pool_invalid', 'saved Console tab record is invalid');
    }
    ids.add(tab.session_id);
    validatePresentation(tab.presentation);
  }
  if (value.active_session_id !== null && value.active_session_id !== undefined && !ids.has(value.active_session_id)) {
    throw new ContractError('tab_pool_invalid', 'saved active Console tab does not exist');
  }
}

function validTabRecord(tab, ids) {
  if (!tab || !/^[A-Za-z0-9_-]{1,128}$/u.test(tab.session_id ?? '') || ids.has(tab.session_id)) {
    return false;
  }
  if (!['primary', 'standard'].includes(tab.role) || typeof tab.name !== 'string'
    || tab.name.length === 0 || tab.name.length > 128 || typeof tab.main !== 'boolean'
    || typeof tab.name_locked !== 'boolean' || typeof tab.auto_named !== 'boolean'
    || (tab.name_locked && tab.auto_named)) return false;
  if (!tab.manifest || typeof tab.manifest !== 'object' || Array.isArray(tab.manifest)) return false;
  return tab.console_id === null || tab.console_id === undefined
    || /^[A-Za-z0-9_-]{1,128}$/u.test(tab.console_id);
}

function validatePresentation(value) {
  if (!value || typeof value.draft !== 'string' || Buffer.byteLength(value.draft) > 131_072
    || (value.viewport_end !== null && (!Number.isSafeInteger(value.viewport_end) || value.viewport_end < 0))
    || !Array.isArray(value.expanded_turn_ids) || value.expanded_turn_ids.length > 128
    || value.expanded_turn_ids.some((id) => typeof id !== 'string' || id.length > 128)
    || !REVIEW_POSTURES.has(value.review_posture)
    || typeof value.work_collapsed !== 'boolean'
    || !Array.isArray(value.pending_attachments) || value.pending_attachments.length > 16
    || value.pending_attachments.some(invalidAttachment)) {
    throw new ContractError('tab_pool_invalid', 'saved Console presentation state is invalid');
  }
}

function invalidAttachment(item) {
  return !item || typeof item.path !== 'string' || item.path.length > 4096
    || !ATTACHMENT_MIME_TYPES.has(item.mime_type)
    || !Number.isSafeInteger(item.size) || item.size < 0;
}

function migrateV1(value) {
  const tabs = migrationTabs(value);
  return migrateV2({
    schema_version: 2, saved_at: value.saved_at,
    active_session_id: tabs.find((tab) => tab?.role === 'primary')?.session_id ?? null,
    tabs: tabs.map((tab) => ({ ...tab, presentation: defaultPresentation() })),
  });
}

function migrateV2(value) {
  return { ...value, schema_version: 3, tabs: migrationTabs(value).map((tab) => ({
    ...tab, main: tab.role === 'primary', console_id: null,
  })) };
}

function migrateV3(value) {
  return { ...value, schema_version: 4, tabs: migrationTabs(value).map((tab) => ({
    ...tab, presentation: { ...tab.presentation, work_collapsed: false },
  })) };
}

function migrateV4(value) {
  return { ...value, schema_version: SCHEMA_VERSION, tabs: migrationTabs(value).map((tab) => ({
    ...tab, name_locked: !isGeneratedConversationName(tab.name), auto_named: false,
  })) };
}

function migrationTabs(value) {
  if (!Array.isArray(value?.tabs)) {
    throw new ContractError('tab_pool_invalid', 'saved Console tab pool has no migratable tabs');
  }
  return value.tabs;
}

function defaultPresentation() {
  return {
    draft: '', viewport_end: null, expanded_turn_ids: [], review_posture: 'auto-review',
    pending_attachments: [], work_collapsed: false,
  };
}
