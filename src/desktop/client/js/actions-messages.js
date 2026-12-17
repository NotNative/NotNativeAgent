// SPDX-License-Identifier: Apache-2.0
import { findSession, upsertSession } from './state.js';
import {
  copyTextToClipboard, editDraftText, focusComposerInput, isSessionBusy, messageBoundaryId,
} from './message-actions.js';
import { finishDialogBusy, startDialogBusy } from './dialog-behavior.js';

export function installMessageActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async copyMessage(content) {
      const text = typeof content === 'string' ? content : '';
      if (text.length === 0) {
        actions.toast('Nothing to copy.', 'warning');
        return false;
      }
      const ok = await copyTextToClipboard(text);
      if (!ok) {
        actions.toast('Could not copy to clipboard.', 'error');
        return false;
      }
      actions.toast('Copied to clipboard.', 'success');
      return true;
    },
    editMessage(sessionId, content) {
      const text = editDraftText(content);
      if (!sessionId || text.trim().length === 0) {
        actions.toast('This message is empty.', 'warning');
        return false;
      }
      state.composer.drafts.set(sessionId, text);
      app.renderComposer?.();
      focusComposerInput(app.refs?.composerRoot);
      actions.toast('Message loaded in composer.');
      return true;
    },
    forkFromMessage(sessionId, itemIndex) {
      const data = state.sessionData.get(sessionId);
      if (isSessionBusy(data, findSession(sessionId))) {
        actions.toast('Wait for the running turn before forking.', 'warning');
        return Promise.resolve(null);
      }
      const boundaryId = messageBoundaryId(sessionId, itemIndex);
      if (!boundaryId) {
        actions.toast('This message has no fork boundary.', 'error');
        return Promise.resolve(null);
      }
      return forkAt(app, actions, sessionId, boundaryId);
    },
    revertFromMessage(sessionId, itemIndex) {
      const data = state.sessionData.get(sessionId);
      if (isSessionBusy(data, findSession(sessionId))) {
        actions.toast('Wait for the running turn before reverting.', 'warning');
        return false;
      }
      const boundaryId = messageBoundaryId(sessionId, itemIndex);
      if (!boundaryId) {
        actions.toast('This message has no revert boundary.', 'error');
        return false;
      }
      state.dialogs = { type: 'revertMessage', sessionId, itemIndex, boundaryId };
      app.renderDialogs?.();
      return true;
    },
    async confirmRevertFromMessage(sessionId, itemIndex) {
      const boundaryId = messageBoundaryId(sessionId, itemIndex);
      if (!boundaryId) {
        actions.toast('This message has no revert boundary.', 'error');
        return null;
      }
      const dialog = state.dialogs?.type === 'revertMessage' ? state.dialogs : null;
      if (!startDialogBusy(app, dialog)) return null;
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/revert`, {
          messageID: boundaryId,
        });
        state.dialogs = null;
        actions.toast('Reverted to this message.');
        if (state.selectedId === sessionId) await actions.loadSession?.(sessionId);
        app.renderAll?.();
        return result;
      } catch (error) {
        finishDialogBusy(app, dialog);
        actions.toast(error.message || error.code, 'error');
        if (!dialog) app.renderDialogs?.();
        return null;
      }
    },
  });
}

async function forkAt(app, actions, sessionId, boundaryId) {
  try {
    const result = await app.api.post(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
      messageID: boundaryId,
    });
    upsertSession(result.session);
    actions.toast('Forked into a new session.');
    await actions.selectSession?.(result.session.id);
    return result.session;
  } catch (error) {
    actions.toast(error.message || error.code, 'error');
    return null;
  }
}
