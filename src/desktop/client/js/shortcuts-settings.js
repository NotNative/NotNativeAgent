// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';
import {
  FIXED_SHORTCUTS, SHORTCUT_ACTIONS, effectiveShortcuts, formatChord, shortcutConflict,
} from './shortcuts.js';

export function shortcutUi(state) {
  state.settingsUi ??= {};
  state.settingsUi.shortcuts ??= { recordingId: null, error: null, busy: false };
  return state.settingsUi.shortcuts;
}

export function renderShortcutsSettings(app) {
  const { state } = app;
  const ui = shortcutUi(state);
  const shortcuts = effectiveShortcuts(state.preferences);
  const overrides = state.preferences.shortcuts ?? {};
  const hasOverrides = Object.keys(overrides).length > 0;
  const nodes = [];
  nodes.push(h('div', { class: 'settings-section-head' },
    h('div', null,
      h('h3', null, 'Keyboard shortcuts'),
      h('p', null, 'Shortcuts apply outside text fields unless they use Ctrl/Cmd, Shift, or Alt. Recording stays in the browser until you press a valid chord.')),
    h('button', {
      class: 'button secondary small', type: 'button',
      on: { click: () => app.actions.openShortcutHelp() },
    }, icon('keyboard', 13), 'Shortcut help')));
  if (ui.error) {
    nodes.push(h('div', { class: 'callout warning' }, icon('alert', 15), h('div', null, ui.error)));
  }
  nodes.push(h('div', { class: 'shortcut-list' },
    SHORTCUT_ACTIONS.map((action) => renderShortcutRow(app, ui, action, shortcuts, overrides))));
  nodes.push(h('div', { class: 'shortcut-list-footer' },
    h('span', { class: 'muted small' }, hasOverrides ? 'Custom shortcuts are saved in desktop preferences.' : 'Using the default shortcuts.'),
    h('button', {
      class: 'button ghost small', type: 'button', disabled: !hasOverrides || ui.busy === true,
      on: { click: () => void app.actions.resetAllShortcuts() },
    }, 'Reset all')));
  return h('div', { class: 'settings-section' }, nodes);
}

function renderShortcutRow(app, ui, action, shortcuts, overrides) {
  const recording = ui.recordingId === action.id;
  const customized = Object.hasOwn(overrides, action.id);
  const controls = [];
  if (recording) {
    controls.push(h('span', { class: 'shortcut-recording', attrs: { role: 'status' } }, 'Press keys…'));
    controls.push(h('button', {
      class: 'button ghost small', type: 'button',
      on: { click: () => app.actions.cancelShortcutRecording() },
    }, 'Cancel'));
  } else {
    controls.push(h('button', {
      class: 'button secondary small', type: 'button',
      attrs: { 'aria-label': `Change shortcut for ${action.label}` },
      on: { click: () => app.actions.startShortcutRecording(action.id) },
    }, 'Change'));
  }
  if (customized && !recording) {
    controls.push(h('button', {
      class: 'button ghost small', type: 'button',
      attrs: { 'aria-label': `Reset shortcut for ${action.label}` },
      on: { click: () => void app.actions.resetShortcut(action.id) },
    }, 'Reset'));
  }
  return h('div', { class: `shortcut-row ${recording ? 'recording' : ''}` },
    h('div', { class: 'shortcut-row-info' },
      h('strong', null, action.label, customized ? h('span', { class: 'badge subtle' }, 'Custom') : null),
      h('span', { class: 'muted small' }, action.description)),
    h('div', { class: 'shortcut-row-controls' },
      h('kbd', { class: 'shortcut-kbd' }, formatChord(shortcuts[action.id])),
      controls));
}

export function renderShortcutsHelpBody(app) {
  const shortcuts = effectiveShortcuts(app.state?.preferences);
  return h('div', { class: 'shortcut-help' },
    h('p', { class: 'muted' }, 'Configurable shortcuts can be changed in Settings → Keyboard. Global shortcuts require a modifier and work while a text field is focused; recording suspends global shortcuts.'),
    h('div', { class: 'shortcut-help-group' },
      h('h4', null, 'Configurable'),
      SHORTCUT_ACTIONS.map((action) => h('div', { class: 'shortcut-help-row' },
        h('div', { class: 'shortcut-help-label' },
          h('strong', null, action.label),
          h('span', { class: 'muted small' }, action.description)),
        h('kbd', { class: 'shortcut-kbd' }, formatChord(shortcuts[action.id]))))),
    h('div', { class: 'shortcut-help-group' },
      h('h4', null, 'Always available'),
      FIXED_SHORTCUTS.map((item) => h('div', { class: 'shortcut-help-row' },
        h('div', { class: 'shortcut-help-label' }, h('strong', null, item.label)),
        h('kbd', { class: 'shortcut-kbd' }, item.keys)))));
}

export function shortcutCaptureHint(actionId) {
  if (actionId === 'send') {
    return 'Press Enter with optional Ctrl/Cmd, Shift, or Alt modifiers. Press Esc to cancel.';
  }
  return 'Press Ctrl/Cmd, Shift, or Alt plus a letter or number. Press Esc to cancel.';
}

export function shortcutConflictMessage(preferences, actionId, chord) {
  const conflict = shortcutConflict(preferences, actionId, chord);
  if (!conflict) return null;
  return `${formatChord(chord)} is already assigned to ${conflict.label}.`;
}
