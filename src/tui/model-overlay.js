// SPDX-License-Identifier: Apache-2.0
import { createMenuOverlay } from './surface-engine.js';

// Why: the four routing jobs live here, not in /providers or a separate /routing menu. Each tab
// lists every reachable connection and model pair; the operator picks the model that serves the
// job and stays inside the menu to make the next choice.
export const MODEL_ROLES = Object.freeze([
  { id: 'primary', label: 'Primary', use: 'answers every normal message', required: true },
  { id: 'subagent', label: 'Sub-agents', use: 'runs delegated work in the background', required: false },
  { id: 'reviewer', label: 'Permission reviewer', use: 'checks tool requests before they run', required: false },
  { id: 'vision', label: 'Vision', use: 'reads attached images and video', required: false },
]);

// Why: an observed value is what the endpoint's model card proved; a configured value is what the
// operator entered; an unknown value is neither. The label keeps those three apart instead of
// presenting a guestimate as a measurement.
export function contextTierLabel(row) {
  if (Number.isSafeInteger(row?.context_limit_tokens)) return `${row.context_limit_tokens.toLocaleString('en-US')} ctx`;
  if (Number.isSafeInteger(row?.context_limit_bytes)) {
    return `${Math.round(row.context_limit_bytes / 4).toLocaleString('en-US')} ctx (configured)`;
  }
  return 'ctx unknown';
}

export function modelOverlay(engine, options = {}) {
  const config = engine?.config;
  const role = roleOf(options.role ?? 'primary');
  const rows = (options.rows ?? []).filter((row) => typeof row?.model === 'string' && row.model.length > 0);
  const current = resolvedSelection(config, role.id);
  const lines = [
    role.required
      ? 'Choose the model that answers normal messages. Other jobs follow it until they get their own.'
      : `Choose the model for ${role.label.toLowerCase()}, which ${role.use}.`,
    '',
    ...(options.status ? [options.status, ''] : []),
    `Scope         ${scopeText(options)}`,
    `Current       ${current.model} · ${current.connection}`,
    '',
    ...(options.discoveryError ? [`Last check failed · ${options.discoveryError}`, ''] : []),
    'Reachability is checked again every time this list opens.',
  ];
  const items = itemsFor(role, rows, current, config, options);
  return Object.freeze({
    ...createMenuOverlay('model', 'Models · which model serves each job', lines, items, {
      activeId: options.selectedId ?? items[0]?.id, role: role.id, sweep: rows,
      isMain: options.isMain, canManage: options.canManage, parent: options.parent,
      inheritRoute: options.inheritRoute, models: options.models ?? [],
    }),
    tabs: Object.freeze(MODEL_ROLES.map((entry) => Object.freeze({ id: entry.id, label: entry.label, active: entry.id === role.id }))),
    role: role.id,
    actionLabel: options.canManage === false
      ? 'Left/Right role · Up/Down choose · Read only · manage from Main'
      : 'Left/Right role · Up/Down choose · Enter use model',
  });
}

function itemsFor(role, rows, current, config, options) {
  const items = [];
  if (role.required && options.inheritRoute && options.isMain === false) items.push({
    id: 'inherit', label: `Copy Main — ${options.inheritRoute.model}`,
    detail: `Copy ${config.connectionRecords[options.inheritRoute.providerId]?.endpoint ?? options.inheritRoute.providerId} once`,
    section: 'Conversation route',
  });
  if (!role.required) items.push({
    id: 'follow-primary', label: 'Use the Primary model', badge: current.assigned ? '' : 'active',
    detail: 'This job follows whatever model Primary uses, now and later.', section: 'Follow Primary',
  });
  if (rows.length === 0) {
    items.push({
      id: 'retry', label: options.discoveryError ? 'No model was listed' : 'No model was listed', badge: 'close, then reopen',
      detail: options.discoveryError ?? 'Check the connection under /providers, then open this list again.',
      section: 'Nothing to choose',
    });
    items.push(settingsItem(role, config));
    return items;
  }
  for (const row of rows) items.push(rowItem(role, row, current, config));
  items.push(settingsItem(role, config));
  return items;
}

function settingsItem(role, config) {
  return {
    id: 'settings', label: 'Settings', badge: settingsBadge(role, config),
    detail: 'Inspect and configure this route\'s model settings.', section: 'Model settings',
  };
}

function rowItem(role, row, current, config) {
  const badges = [row.connection_name ?? row.connection_id];
  if (isActive(row, current)) badges.push('active');
  if (row.status === 'unavailable') badges.push(`unavailable${row.reason_code ? ` · ${row.reason_code}` : ''}`);
  else if (row.status === 'vision') badges.push('image capable');
  else if (row.status === 'configured') badges.push('listed, not probed');
  if (Number.isSafeInteger(row.context_limit_tokens)) badges.push(`${row.context_limit_tokens.toLocaleString('en-US')} ctx`);
  return {
    id: `${row.connection_id}/${row.model}`, label: row.model, badge: badges.join(' · '),
    detail: `${row.connection_name ?? row.connection_id} · ${row.endpoint ?? (config.connectionRecords[row.connection_id]?.endpoint ?? 'endpoint unknown')}`,
    section: String(row.connection_name ?? config.connectionRecords[row.connection_id]?.displayName ?? row.connection_id),
    value: { providerId: row.connection_id, model: row.model },
  };
}

function settingsBadge(role, config) {
  const route = config?.routes?.[role.id];
  if (role.id === 'primary') return config?.limits?.providerOverrideMs === null ? 'defaults' : 'configured';
  return route?.deadlineOverrideMs === null || route?.deadlineOverrideMs === undefined ? 'Primary timeout' : 'custom timeout';
}

function isActive(row, current) {
  return row.model === current.model && (current.providerId === null || row.connection_id === current.providerId);
}

export function resolvedSelection(config, roleId) {
  const route = config?.routes?.[roleId];
  if (!route || route.providerId === null) return { providerId: null, model: '--', connection: 'not configured', assigned: false };
  const assigned = roleId === 'primary' || route.assigned !== false;
  return {
    providerId: route.providerId, model: route.model,
    connection: config.connectionRecords[route.providerId]?.displayName ?? route.providerId,
    assigned,
  };
}

function scopeText(options) {
  return options?.isMain || options?.scope === 'main'
    ? 'Main · new conversations copy this choice when they start'
    : 'This conversation · Main settings are unchanged';
}

function roleOf(roleId) {
  const role = MODEL_ROLES.find((item) => item.id === roleId);
  if (!role) throw new Error(`unknown model role ${roleId}`);
  return role;
}
