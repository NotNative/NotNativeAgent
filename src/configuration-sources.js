// SPDX-License-Identifier: Apache-2.0
import { resolveManifest } from './config.js';
import { ContractError } from './ids.js';
import { manifestFromConfig } from './provider/route-configuration.js';

// These bounds comfortably exceed the supported manifest while containing hostile programmatic input.
const MAX_PROVENANCE_PATHS = 4_096;
const MAX_PROVENANCE_DEPTH = 16;
const MAX_CONFIGURATION_SOURCES = 8;
const LEGACY_PROVIDER_PREFIX = 'providers.0.';
const RESERVED_CONFIGURATION_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function resolveConfiguration(sources, options = {}) {
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_CONFIGURATION_SOURCES) {
    throw new ContractError('configuration_sources_invalid', `configuration requires one to ${MAX_CONFIGURATION_SOURCES} ordered sources`);
  }
  let merged = Object.create(null);
  const winners = Object.create(null);
  for (const source of sources) {
    // Why: the name must be non-empty — winningSource() treats a falsy source name as
    // "no winner", so an empty name would silently downgrade provenance attribution.
    if (!source || typeof source.name !== 'string' || source.name.length === 0 || !isRecord(source.manifest)) {
      throw new ContractError('configuration_source_invalid', 'configuration source is invalid');
    }
    // Why: a bounds/cycle assertion, not data flow — merge walks the same graph again
    // and both passes must fail closed before any source is trusted.
    leafPaths(source.manifest);
    merged = merge(merged, source.manifest, '', source.name, winners);
    recordRouteSelectionWinners(source.manifest, source.name, winners);
  }
  let resolved;
  try {
    // Security: validation options belong to the native caller, never to a configuration source.
    resolved = resolveManifest(merged, options.manifestOptions);
  } catch (error) {
    attributeSecurityRejection(error, winners, options.securityAudit);
    throw error;
  }
  const provenance = effectiveProvenance(manifestFromConfig(resolved), winners);
  const config = Object.freeze({ ...resolved, configurationProvenance: provenance });
  return Object.freeze({ config, provenance });
}

// Compatibility: a legacy route states the provider that serves it, and the reader stores the same
// choice as a model selection, so the layer that declared the route also owns that selection.
function recordRouteSelectionWinners(manifest, source, winners) {
  if (!isRecord(manifest.routes)) return;
  for (const [role, route] of Object.entries(manifest.routes)) {
    if (isRecord(route) && (route.provider_id !== undefined || route.connection_id !== undefined)) {
      winners[`routes.${role}.selection_id`] = source;
    }
  }
}

function attributeSecurityRejection(error, winners, audit) {
  if (!['review_floor_violation', 'unknown_security_key'].includes(error?.code)) return;
  const key = error.configurationKey ?? 'unknown';
  const source = winners[key] ?? 'unknown';
  try {
    // Why: guarded with the audit — a frozen error object must not turn the attribution
    // into a TypeError that replaces the rejection the caller needs to classify.
    error.configurationSource = source;
    audit?.({
      type: 'configuration_security_rejected', outcome: 'failed', code: error.code,
      reason_code: error.code, configuration_key: key, configuration_source: source,
    });
  } catch (auditError) {
    error.auditFailureCode = auditError?.code ?? 'configuration_audit_failed';
  }
}

function merge(base, incoming, prefix, source, winners, ancestors = new Set()) {
  if (ancestors.has(incoming)) throw new ContractError('configuration_cycle', 'configuration sources must not contain cycles');
  ancestors.add(incoming);
  const result = Object.assign(Object.create(null), base);
  for (const [key, value] of Object.entries(incoming)) {
    if (RESERVED_CONFIGURATION_KEYS.has(key)) {
      throw new ContractError('configuration_source_invalid', 'configuration source contains a reserved key');
    }
    const path = prefix ? `${prefix}.${key}` : key;
    if (!isRecord(value) || !isRecord(result[key])) clearWinners(winners, path);
    if (isRecord(value)) {
      result[key] = merge(isRecord(result[key]) ? result[key] : Object.create(null), value, path, source, winners, ancestors);
    }
    else {
      // Why: the historical loader deep-copied whatever leaf it was given, and product
      // flows rely on that acceptance; the copy stays, but a non-copyable leaf (a
      // function, a private-field instance) now fails inside the ContractError contract
      // instead of escaping as a raw DataCloneError the caller cannot classify.
      try {
        result[key] = structuredClone(value);
      }
      catch {
        throw new ContractError('configuration_source_invalid', 'configuration source contains a value that cannot be copied');
      }
      winners[path] = source;
    }
  }
  ancestors.delete(incoming);
  return result;
}

function clearWinners(winners, path) {
  for (const key of Object.keys(winners)) {
    if (key === path || key.startsWith(`${path}.`)) delete winners[key];
  }
}

function effectiveProvenance(manifest, winners) {
  const result = Object.create(null);
  for (const path of leafPaths(manifest)) {
    result[path] = winningSource(path, winners) ?? 'compiled_default';
    const alias = legacyAlias(path);
    if (alias && !Object.hasOwn(winners, 'providers')) {
      // Why: the same ancestor-aware resolver as every other path — a winner recorded
      // at provider (or provider.limits) still owns this leaf's alias attribution.
      const source = winningSource(alias, winners);
      if (source) result[alias] = source;
    }
  }
  return Object.freeze({ ...result });
}

function legacyAlias(path) {
  return path.startsWith(LEGACY_PROVIDER_PREFIX)
    ? `provider.${path.slice(LEGACY_PROVIDER_PREFIX.length)}` : null;
}

// Why: recursive with one shared ancestor set — the stack walk copied the ancestor set
// for every visited node, O(nodes × depth) set allocations for each provenance pass.
function leafPaths(value) {
  const paths = [];
  let nodes = 0;
  const ancestors = new Set();
  const walk = (item, path, depth) => {
    nodes += 1;
    if (nodes > MAX_PROVENANCE_PATHS || paths.length >= MAX_PROVENANCE_PATHS) {
      throw new ContractError('configuration_size', 'configuration structure exceeds provenance bound');
    }
    if (depth > MAX_PROVENANCE_DEPTH) throw new ContractError('configuration_depth', 'effective configuration exceeds provenance depth');
    if (item && typeof item === 'object') {
      if (ancestors.has(item)) throw new ContractError('configuration_cycle', 'effective configuration must not contain cycles');
      ancestors.add(item);
      if (isRecord(item)) {
        for (const [key, child] of Object.entries(item)) walk(child, joinPath(path, key), depth + 1);
      } else if (Array.isArray(item)) {
        item.forEach((child, index) => walk(child, joinPath(path, index), depth + 1));
      }
      ancestors.delete(item);
      return;
    }
    paths.push(path);
  };
  walk(value, '', 0);
  return paths;
}

function winningSource(path, winners) {
  const alias = legacyAlias(path);
  const aliases = alias && !Object.hasOwn(winners, 'providers') ? [alias, path] : [path];
  for (const candidate of aliases) {
    const parts = candidate.split('.');
    while (parts.length > 0) {
      const source = winners[parts.join('.')];
      if (source) return source;
      parts.pop();
    }
  }
  return null;
}

function joinPath(base, key) {
  return base ? `${base}.${key}` : String(key);
}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
