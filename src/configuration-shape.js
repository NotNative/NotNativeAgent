// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';
import { CONFIGURATION_KEYS as KEYS, SECURITY_KEY_TOKENS } from './configuration-keys.js';

// Why: one shared security screening pattern — the manifest top level and the nested
// shape walk must fail closed on the same key shapes or a key escalates at one layer
// and slips through the other.
const SECURITY_KEY = SECURITY_KEY_TOKENS;

// Scope: this walk covers the enumerated fixed-key subtrees only. Dynamic-name maps
// (header_env, header_credentials, tool_effects) are shape-checked but their keys are
// not screened — their names are legitimately credential-flavoured. Values inside
// arrays of strings (mission.resources, mcp_servers[*].args, skills[*].body) and leaf
// scalars are owned by their domain validators, not by this shape screen.
export function validateNestedManifestKeys(manifest) {
  if (!record(manifest)) {
    throw new ContractError('manifest_shape_invalid', 'configuration manifest must be an object');
  }
  const warnings = [];
  inspectObject(manifest.provider, 'provider', KEYS.provider, warnings);
  inspectArray(manifest.providers, 'providers', KEYS.provider, warnings, inspectChildren('capabilities', KEYS.capabilities, inspectChildren('credential', KEYS.credential)));
  inspectArray(manifest.connections, 'connections', KEYS.connection, warnings, inspectChildren('credential', KEYS.credential));
  inspectArray(manifest.model_selections, 'model_selections', KEYS.modelSelection, warnings, inspectChildren('capabilities', KEYS.capabilities));
  inspectChildren('capabilities', KEYS.capabilities, inspectChildren('credential', KEYS.credential))(manifest.provider, 'provider', warnings);
  inspectRoutes(manifest.routes, warnings);
  inspectObject(manifest.attachments, 'attachments', KEYS.attachments, warnings);
  inspectObject(manifest.memory, 'memory', KEYS.memory, warnings);
  inspectObject(manifest.dream, 'dream', KEYS.dream, warnings);
  inspectObject(manifest.tui, 'tui', KEYS.tui, warnings);
  inspectObject(manifest.telemetry, 'telemetry', KEYS.telemetry, warnings);
  inspectObject(manifest.reviewer_ledger, 'reviewer_ledger', KEYS.reviewerLedger, warnings);
  inspectObject(manifest.recovery, 'recovery', KEYS.recovery, warnings);
  inspectArray(manifest.mcp_servers, 'mcp_servers', KEYS.mcp, warnings, inspectMcpChildren);
  inspectArray(manifest.skills, 'skills', KEYS.skill, warnings);
  inspectMission(manifest.mission, warnings);
  return warnings;
}

// Why: one factory instead of three one-liner inspectors; the child property and key
// family are the only variation.
function inspectChildren(child, allowed, next) {
  return (value, path, warnings) => {
    if (record(value)) inspectObject(value[child], `${path}.${child}`, allowed, warnings);
    next?.(value, path, warnings);
  };
}

function inspectRoutes(value, warnings) {
  // Why: report before the record guard — a malformed routes node must not disappear
  // without a warning while its role children are skipped.
  inspectObject(value, 'routes', KEYS.roles, warnings);
  if (!record(value)) return;
  for (const role of KEYS.roles) {
    inspectObject(value[role], `routes.${role}`, KEYS.route, warnings);
  }
}

function inspectMcpChildren(value, path, warnings) {
  if (!record(value)) return;
  inspectObject(value.credential, `${path}.credential`, KEYS.credential, warnings);
  if (value.header_credentials !== undefined && !record(value.header_credentials)) {
    // Why: report the mis-shape like the sibling dynamic maps instead of dropping it.
    warnings.push(`unknown manifest shape ignored: ${path}.header_credentials`);
  } else if (record(value.header_credentials)) {
    for (const [header, binding] of Object.entries(value.header_credentials)) {
      inspectObject(binding, `${path}.header_credentials.${header}`, KEYS.credential, warnings);
    }
  }
  inspectDynamic(value.header_env, `${path}.header_env`, warnings);
  inspectDynamic(value.tool_effects, `${path}.tool_effects`, warnings);
}

function inspectMission(value, warnings) {
  inspectObject(value, 'mission', KEYS.mission, warnings);
  if (!record(value)) return;
  inspectObject(value.bounds, 'mission.bounds', KEYS.missionBounds, warnings);
  inspectObject(value.termination, 'mission.termination', KEYS.missionTermination, warnings);
}

function inspectArray(value, path, allowed, warnings, children) {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    warnings.push(`unknown manifest shape ignored: ${path}`);
    return;
  }
  value.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (!record(item)) {
      warnings.push(`unknown manifest shape ignored: ${itemPath}`);
      return;
    }
    inspectObject(item, itemPath, allowed, warnings);
    children?.(item, itemPath, warnings);
  });
}

function inspectObject(value, path, allowed, warnings) {
  if (value === undefined) return;
  // Why: an allow-list that is not a list degrades to "every key unknown", which reads
  // as user configuration errors; mis-wiring must fail here instead.
  if (!Array.isArray(allowed)) throw new ContractError('manifest_shape_invalid', `shape key family for ${path} is not a key list`);
  if (!record(value)) {
    warnings.push(`unknown manifest shape ignored: ${path}`);
    return;
  }
  const known = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) unknown(`${path}.${key}`, key, warnings);
  }
}

function inspectDynamic(value, path, warnings) {
  if (value === undefined || record(value)) return;
  warnings.push(`unknown manifest shape ignored: ${path}`);
}

function unknown(path, key, warnings) {
  if (SECURITY_KEY.test(key)) {
    const error = new ContractError('unknown_security_key', `unknown security-relevant manifest key ${path}`);
    error.configurationKey = path;
    throw error;
  }
  warnings.push(`unknown manifest key ignored: ${path}`);
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}
