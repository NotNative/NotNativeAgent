// SPDX-License-Identifier: Apache-2.0
import {
  eventToChord, isComposingKeyEvent, isValidChord, isShortcutModifierKey, shortcutAction,
  shortcutConflict, shortcutOverridesWith, formatChord,
} from './shortcuts.js';
import { shortcutCaptureHint, shortcutUi } from './shortcuts-settings.js';

export function installShortcutActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    openShortcutHelp() {
      const ui = shortcutUi(state);
      ui.recordingId = null;
      ui.error = null;
      state.dialogs = { type: 'shortcutHelp' };
      app.closeContextPopover?.();
      app.closeSessionMenu?.();
      app.renderDialogs?.();
    },
    openShortcutSettings() {
      state.dialogs = null;
      return app.actions.openSettings('keyboard');
    },
    startShortcutRecording(actionId) {
      const ui = shortcutUi(state);
      if (!shortcutAction(actionId)) return;
      ui.recordingId = actionId;
      ui.error = null;
      app.renderDialogs?.();
    },
    cancelShortcutRecording() {
      const ui = shortcutUi(state);
      ui.recordingId = null;
      ui.error = null;
      app.renderDialogs?.();
    },
    captureShortcut(event) {
      const ui = shortcutUi(state);
      const actionId = ui.recordingId;
      if (!actionId) return;
      if (isComposingKeyEvent(event) || event.repeat === true) return;
      if (isShortcutModifierKey(event.key)) return;
      if (event.key === 'Escape' && event.ctrlKey !== true && event.metaKey !== true
        && event.shiftKey !== true && event.altKey !== true) {
        actions.cancelShortcutRecording();
        return;
      }
      const chord = eventToChord(event, actionId);
      if (!chord) {
        ui.error = shortcutCaptureHint(actionId);
        app.renderDialogs?.();
        return;
      }
      void actions.saveShortcut(actionId, chord);
    },
    async saveShortcut(actionId, chord, message = 'Shortcut saved.') {
      const ui = shortcutUi(state);
      if (!shortcutAction(actionId) || ui.busy === true) return false;
      if (!isValidChord(actionId, chord)) {
        ui.error = shortcutCaptureHint(actionId);
        app.renderDialogs?.();
        return false;
      }
      const overrides = shortcutOverridesWith(state.preferences, actionId, chord);
      const conflict = shortcutConflict({ shortcuts: overrides }, actionId, chord);
      if (conflict) {
        ui.error = `${formatChord(chord)} is already assigned to ${conflict.label}.`;
        app.renderDialogs?.();
        return false;
      }
      return commitShortcuts(app, actions, api, overrides, message, actionId);
    },
    async resetShortcut(actionId) {
      const action = shortcutAction(actionId);
      if (!action) return false;
      return actions.saveShortcut(actionId, action.defaultChord, 'Shortcut reset.');
    },
    async resetAllShortcuts() {
      const ui = shortcutUi(state);
      if (ui.busy === true) return false;
      return commitShortcuts(app, actions, api, {}, 'Shortcuts reset.', null);
    },
  });
}

async function commitShortcuts(app, actions, api, overrides, message, clearRecordingId) {
  const { state } = app;
  const ui = shortcutUi(state);
  ui.busy = true;
  ui.error = null;
  app.renderDialogs?.();
  try {
    const result = await api.patch('/api/preferences', { shortcuts: overrides });
    state.preferences = result?.preferences ?? { ...state.preferences, shortcuts: overrides };
    ui.busy = false;
    if (clearRecordingId === ui.recordingId) ui.recordingId = null;
    app.applyPreferences?.();
    if (typeof app.renderAll === 'function') app.renderAll();
    else app.renderDialogs?.();
    actions.toast?.(message);
    return true;
  } catch (error) {
    ui.busy = false;
    ui.error = error?.message || error?.code || 'Shortcut could not be saved.';
    app.renderDialogs?.();
    return false;
  }
}
