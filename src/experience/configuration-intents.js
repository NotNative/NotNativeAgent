// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';
import { resolveManifest, migrateManifestDocument } from '../config.js';
import { manifestFromConfig } from '../provider/route-configuration.js';
import { isRecord } from '../values.js';
import { SPECIALIST_ROUTE_ROLES } from '../provider/route-configuration.js';

const LIMIT_FIELDS = { providerMs: 'provider_timeout_ms', connectMs: 'provider_connect_timeout_ms',
  semanticReviewMs: 'semantic_review_timeout_ms', approvalMs: 'approval_timeout_ms',
  providerConcurrency: 'provider_concurrency', providerQueueLimit: 'provider_queue_limit', toolConcurrency: 'tool_concurrency' };
// Why: named in one place — the caller's values array is positional against this list.
const CONTEXT_PATHS = ['context_limit_bytes', 'context_compaction_threshold', 'context_compression_threshold',
  'context_compression_level_2_threshold', 'context_compression_level_3_threshold'];
const ROUTE_SETTING_FIELDS = Object.assign(Object.create(null), {
  temperature: 'temperature', output: 'max_output_tokens', budget: 'budget',
  reasoning_effort: 'reasoning_effort', enable_thinking: 'enable_thinking',
});

export function configurationIntent(kind, input = {}) {
  if (kind === 'limits') return { paths: Object.keys(LIMIT_FIELDS).filter((key) => input[key] !== undefined).map((key) => LIMIT_FIELDS[key]) };
  if (kind === 'bindings') return { paths: ['tui.key_bindings'] };
  if (kind === 'context') return { paths: CONTEXT_PATHS.filter((path, index) => index === 0 || input.values?.[index] !== undefined) };
  if (kind === 'recovery') return { paths: ['recovery.max_model_steps', 'recovery.local_retry_limit', 'recovery.ladder',
    ...(input.includeWallClock ? ['recovery.turn_wall_clock_ms'] : [])] };
  if (kind === 'boolean') return { paths: (input.setting === 'memory.enabled' && !input.value) || (input.setting === 'memory.required' && input.value)
    ? ['memory.enabled', 'memory.required'] : [input.setting] };
  if (kind === 'provider') return { diffRoots: ['provider_setup', 'model_selections', 'connections', 'routes'] };
  if (kind === 'mcp') return { diffRoots: ['mcp_servers'] };
  if (kind === 'route') return routeIntent(input);
  throw new ContractError('configuration_intent_required', 'a typed configuration intent is required');
}

function routeIntent({ role, setting }) {
  if (!['primary', ...SPECIALIST_ROUTE_ROLES].includes(role)) throw new ContractError('route_role_invalid', 'unknown route role');
  const root = `routes.${role}`;
  if (!setting) return { paths: [`${root}.selection_id`, `${root}.model`, `${root}.context_limit_bytes`] };
  if (setting === 'timeout') return { paths: role === 'primary' ? ['provider_timeout_ms', `${root}.deadline_ms`] : [`${root}.deadline_ms`] };
  const field = ROUTE_SETTING_FIELDS[setting];
  if (!field) throw new ContractError('route_setting_invalid', 'unknown route setting');
  return { paths: [`${root}.${field}`] };
}

export function intentChanges(config, next, intent) {
  if (!intent) throw new ContractError('configuration_intent_required', 'a typed configuration intent is required');
  const before = migrateRawDocument(manifestFromConfig(config));
  const canonical = manifestFromConfig(resolveManifest(next));
  const changes = (intent.paths ?? []).map((path) => ({ path, value: at(next, path) }));
  for (const root of intent.diffRoots ?? []) {
    // Why: the document stores a connection list and a selection list separately, so a provider
    // edit diffs each list by its own identity instead of one flat provider array.
    if (Array.isArray(before[root]) || Array.isArray(canonical[root])) {
      const old = before[root] ?? [], current = canonical[root] ?? [];
      // Why: `entry`, not `isRecord` — the callback parameter must not shadow the
      // imported record guard used throughout this module.
      for (const id of new Set([...old, ...current].map((entry) => entry?.id))) {
        const first = old.find((entry) => entry?.id === id), last = current.find((entry) => entry?.id === id);
        if (JSON.stringify(first) !== JSON.stringify(last)) changes.push({ path: root, id, before: first, value: last });
      }
    } else differences(before[root], canonical[root], root, changes);
  }
  return changes;
}

function differences(before, after, path, changes) {
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  if (isRecord(before) && isRecord(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) differences(before[key], after[key], `${path}.${key}`, changes);
  } else changes.push({ path, value: after });
}

export function migrateRawDocument(manifest) {
  if (!isRecord(manifest) || Array.isArray(manifest.connections)) return manifest;
  return migrateManifestDocument(manifest).manifest;
}

export function applyIntentChanges(raw, changes) {
  const result = structuredClone(migrateRawDocument(raw));
  if (!isRecord(result)) return result;
  // Why: the flat provider rows are a derived read projection, so a stored document never keeps
  // them; the connection and selection records are the only persisted form.
  delete result.providers;
  for (const change of changes) {
    if (!Object.hasOwn(change, 'id')) {
      set(result, change.path, change.value);
      continue;
    }
    const values = result[change.path] ?? [];
    const index = values.findIndex((value) => value.id === change.id);
    // Why: only undefined/null removes a row — a legitimately falsy stored value must update, not delete.
    if (change.value === undefined || change.value === null) {
      if (index >= 0) values.splice(index, 1);
    }
    else if (change.before || index >= 0) {
      if (index < 0) throw new ContractError('configuration_source_required', `edit ${change.path} in its owning source`);
      // Why: a row created since the snapshot carries no before — replace the row whole
      // instead of appending a second row with the same id.
      if (!change.before) {
        values[index] = structuredClone(change.value);
      }
      else {
        const edits = [];
        differences(change.before, change.value, '', edits);
        for (const edit of edits) {
          // Why: a root-level type change has no nested path — replace the row whole.
          if (!edit.path.replace(/^\./u, '')) {
            values[index] = structuredClone(edit.value);
            continue;
          }
          set(values[index], edit.path.replace(/^\./u, ''), edit.value);
        }
      }
    } else values.push(structuredClone(change.value));
    result[change.path] = values;
  }
  return result;
}

export function at(object, path) {
  return path.split('.').reduce((value, key) => value?.[key], object);
}
function set(object, path, value) {
  const keys = path.split('.');
  let cursor = object;
  for (const key of keys.slice(0, -1)) {
    // Why: a deletion into missing intermediates is a no-op — materialising empty
    // stubs would inject settings the operator never had.
    if (!isRecord(cursor[key])) {
      if (value === undefined) return;
      cursor[key] = {};
    }
    cursor = cursor[key];
  }
  const key = keys.at(-1);
  if (value === undefined) delete cursor[key];
  else cursor[key] = structuredClone(value);
}
