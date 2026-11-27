// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';

export const DEFAULT_KEY_BINDINGS = Object.freeze({
  submit: 'ctrl+s', newline: 'ctrl+j', cancel: 'ctrl+c', help: 'ctrl+g',
  allow_once: 'ctrl+y', deny: 'ctrl+n', reset_keys: 'f12', undo: 'ctrl+z',
  toggle_activity: 'ctrl+o', new_tab: 'ctrl+t', close_tab: 'ctrl+w',
  previous_tab: 'ctrl+pageup', next_tab: 'ctrl+pagedown', cycle_review: 'shift+tab',
  scroll_page_up: 'pageup', scroll_page_down: 'pagedown', scroll_bottom: 'end',
});

const NAMED_BINDINGS = new Set([
  'f12', 'shift+tab', 'ctrl+pageup', 'ctrl+pagedown', 'pageup', 'pagedown', 'end',
]);

export function validateKeyBindings(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw invalid('key_bindings must be an object');
  const unknown = Object.keys(overrides).find((action) => !Object.hasOwn(DEFAULT_KEY_BINDINGS, action));
  if (unknown) throw invalid(`keyboard action ${unknown} is not supported`);
  const invalidOverride = Object.entries(overrides).find(([, value]) => typeof value !== 'string' || !value.trim());
  if (invalidOverride) throw invalid(`keyboard action ${invalidOverride[0]} requires a binding`);
  // Why: trim before lowering — a padded configured value must normalize, not silently
  // fail the supported-binding check.
  const normalizedOverrides = Object.fromEntries(Object.entries(overrides)
    .map(([action, binding]) => [action, binding.trim().toLowerCase()]));
  const result = { ...DEFAULT_KEY_BINDINGS, ...normalizedOverrides };
  for (const [action, value] of Object.entries(result)) {
    // Why: name the offending action — the result mixes defaults with overrides, so an
    // anonymous error leaves the operator unable to tell which binding to fix.
    if (!supportedBinding(value)) throw invalid(`keyboard action ${action} binding ${JSON.stringify(value)} is not supported by this terminal adapter`);
  }
  // Bindings are globally unique because decoding occurs before modal context is selected.
  const values = Object.values(result);
  if (new Set(values).size !== values.length) throw new ContractError('key_conflict', 'keyboard actions conflict');
  return Object.freeze(result);
}

function supportedBinding(binding) {
  return NAMED_BINDINGS.has(binding) || /^ctrl\+[a-z]$/u.test(binding);
}

function invalid(message) {
  return new ContractError('key_unsupported', message);
}
