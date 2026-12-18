// SPDX-License-Identifier: Apache-2.0
export const SHORTCUT_ACTIONS = Object.freeze([
  {
    id: 'newSession',
    label: 'New session',
    description: 'Start a new session draft.',
    defaultChord: 'mod+n',
  },
  {
    id: 'commandPalette',
    label: 'Search and commands',
    description: 'Open the command palette.',
    defaultChord: 'mod+k',
  },
  {
    id: 'toggleSidebar',
    label: 'Toggle sidebar',
    description: 'Show or hide the sidebar drawer.',
    defaultChord: 'mod+b',
  },
  {
    id: 'togglePanel',
    label: 'Toggle workspace panel',
    description: 'Show or hide the Files, Changes, and Terminal panel.',
    defaultChord: 'mod+shift+b',
  },
  {
    id: 'diagnostics',
    label: 'Diagnostics and health',
    description: 'Open the Diagnostics and health dialog.',
    defaultChord: 'mod+shift+l',
  },
  {
    id: 'send',
    label: 'Send message',
    description: 'Send from the composer. Enter keeps its newline behavior unless assigned here.',
    defaultChord: 'enter',
  },
]);

export const FIXED_SHORTCUTS = Object.freeze([
  { keys: '?', label: 'Open keyboard shortcuts' },
  { keys: 'Esc', label: 'Close overlays, menus, and pickers' },
  { keys: 'Shift+Enter', label: 'Insert a newline in the composer (with default Send)' },
  { keys: '↑ / ↓', label: 'Move through palette, picker, and list selections' },
]);

const MODIFIER_ORDER = Object.freeze(['mod', 'shift', 'alt']);
const ACTION_KEY = /^[a-z0-9]$/u;
const ACTIONS_BY_ID = new Map(SHORTCUT_ACTIONS.map((action) => [action.id, action]));
const MODIFIER_KEYS = new Set(['control', 'meta', 'shift', 'alt', 'os']);

export const DEFAULT_SHORTCUTS = Object.freeze(Object.fromEntries(
  SHORTCUT_ACTIONS.map((action) => [action.id, action.defaultChord]),
));

export function shortcutAction(actionId) {
  return ACTIONS_BY_ID.get(actionId) ?? null;
}

export function parseChord(chord) {
  if (typeof chord !== 'string' || chord.length === 0 || chord.length > 32) return null;
  const parts = chord.split('+');
  const key = parts.pop();
  if (!key) return null;
  if (parts.some((part) => !MODIFIER_ORDER.includes(part))) return null;
  const unique = new Set(parts);
  if (unique.size !== parts.length) return null;
  const modifiers = MODIFIER_ORDER.filter((modifier) => unique.has(modifier));
  if (modifiers.join('+') !== parts.join('+')) return null;
  return { modifiers: new Set(modifiers), key };
}

export function isValidChord(actionId, chord) {
  if (!shortcutAction(actionId)) return false;
  const parsed = parseChord(chord);
  if (!parsed) return false;
  if (actionId === 'send') return parsed.key === 'enter';
  if (!ACTION_KEY.test(parsed.key)) return false;
  return parsed.modifiers.size > 0;
}

export function isShortcutModifierKey(key) {
  return MODIFIER_KEYS.has(String(key ?? '').toLowerCase());
}

function isMacPlatform() {
  const nav = globalThis.navigator;
  if (!nav) return false;
  const platform = String(nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? '');
  return /mac|iphone|ipad|ipod/iu.test(platform);
}

export function formatKeyName(key, mac = false) {
  if (key === 'enter') return 'Enter';
  if (key.length === 1 && /[a-z]/u.test(key)) return key.toUpperCase();
  return key;
}

export function formatChord(chord, options = {}) {
  const parsed = parseChord(chord);
  if (!parsed) return '';
  if (parsed.key !== 'enter' && !/^[a-z0-9]$/u.test(parsed.key)) return '';
  const mac = typeof options.mac === 'boolean' ? options.mac : isMacPlatform();
  const names = mac
    ? { mod: '⌘', shift: '⇧', alt: '⌥' }
    : { mod: 'Ctrl', shift: 'Shift', alt: 'Alt' };
  const modifiers = MODIFIER_ORDER
    .filter((modifier) => parsed.modifiers.has(modifier))
    .map((modifier) => names[modifier]);
  const parts = [...modifiers, formatKeyName(parsed.key, mac)];
  return mac ? parts.join('') : parts.join('+');
}

export function effectiveShortcuts(preferences) {
  const source = preferences?.shortcuts;
  const overrides = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  const result = {};
  for (const action of SHORTCUT_ACTIONS) {
    const candidate = overrides[action.id];
    if (typeof candidate === 'string' && isValidChord(action.id, candidate)) {
      result[action.id] = candidate;
    } else {
      result[action.id] = action.defaultChord;
    }
  }
  return result;
}

export function shortcutOverridesWith(preferences, actionId, chord) {
  const action = shortcutAction(actionId);
  const overrides = { ...(preferences?.shortcuts ?? {}) };
  if (!action) return overrides;
  if (chord === action.defaultChord) delete overrides[actionId];
  else overrides[actionId] = chord;
  return overrides;
}

export function shortcutConflict(preferences, actionId, chord) {
  if (!isValidChord(actionId, chord)) return null;
  const shortcuts = effectiveShortcuts(preferences);
  for (const action of SHORTCUT_ACTIONS) {
    if (action.id !== actionId && shortcuts[action.id] === chord) return action;
  }
  return null;
}

export function isComposingKeyEvent(event) {
  return Boolean(event) && (event.isComposing === true || event.keyCode === 229);
}

export function eventToChord(event, actionId) {
  if (!event || isComposingKeyEvent(event)) return null;
  const key = String(event.key ?? '').toLowerCase();
  if (actionId === 'send') {
    if (key !== 'enter') return null;
  } else if (!ACTION_KEY.test(key)) {
    return null;
  }
  const modifiers = [];
  if (event.ctrlKey === true || event.metaKey === true) modifiers.push('mod');
  if (event.shiftKey === true) modifiers.push('shift');
  if (event.altKey === true) modifiers.push('alt');
  if (actionId !== 'send' && modifiers.length === 0) return null;
  const chord = [...modifiers, key].join('+');
  return isValidChord(actionId, chord) ? chord : null;
}

export function chordMatchesEvent(chord, event) {
  const parsed = parseChord(chord);
  if (!parsed || !event) return false;
  if (String(event.key ?? '').toLowerCase() !== parsed.key) return false;
  const mod = event.ctrlKey === true || event.metaKey === true;
  if (parsed.modifiers.has('mod') !== mod) return false;
  if (parsed.modifiers.has('shift') !== (event.shiftKey === true)) return false;
  if (parsed.modifiers.has('alt') !== (event.altKey === true)) return false;
  return true;
}

export function matchesShortcut(actionId, event, preferences) {
  if (!event || isComposingKeyEvent(event)) return false;
  const shortcuts = effectiveShortcuts(preferences);
  return chordMatchesEvent(shortcuts[actionId], event);
}

// Why: OC sends on Ctrl/Cmd+Enter even with the default Enter binding; Shift+Enter and Alt+Enter still insert newlines.
export function matchesSendShortcut(event, preferences) {
  if (!event || isComposingKeyEvent(event)) return false;
  if (matchesShortcut('send', event, preferences)) return true;
  const key = String(event.key ?? '').toLowerCase();
  if (key !== 'enter') return false;
  if (event.ctrlKey !== true && event.metaKey !== true) return false;
  return event.shiftKey !== true;
}

export function matchGlobalShortcut(event, preferences) {
  if (!event || isComposingKeyEvent(event)) return null;
  const shortcuts = effectiveShortcuts(preferences);
  for (const action of SHORTCUT_ACTIONS) {
    if (action.id === 'send') continue;
    if (chordMatchesEvent(shortcuts[action.id], event)) return action.id;
  }
  return null;
}

export function isEditableTarget(target) {
  if (!target) return false;
  const tag = String(target.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable === true;
}

export function isShortcutHelpKey(event, target) {
  if (!event || isComposingKeyEvent(event) || isEditableTarget(target)) return false;
  if (event.key !== '?') return false;
  return event.ctrlKey !== true && event.metaKey !== true && event.altKey !== true;
}

export function shortcutDisplay(actionId, preferences, options = {}) {
  const shortcuts = effectiveShortcuts(preferences);
  return formatChord(shortcuts[actionId], options);
}
