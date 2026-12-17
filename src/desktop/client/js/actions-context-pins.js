// SPDX-License-Identifier: Apache-2.0
import { ensureSessionData } from './state.js';
import { messagePinFor } from './context-pins.js';

export function installContextPinActions(app, actions) {
  const { state, api } = app;
  const applyPins = (sessionId, pins) => {
    const data = ensureSessionData(sessionId);
    if (data.context) {
      data.context = { ...data.context, pins };
    } else if (state.selectedId === sessionId) {
      void app.actions.loadContext(true, true);
    }
    if (state.selectedId === sessionId && !state.newSession) {
      if (state.view === 'context') app.renderCenterView();
      app.renderTranscript();
      if (state.contextPopoverOpen) app.renderPopover();
    }
  };
  Object.assign(actions, {
    async pinContextNote(sessionId, content) {
      const note = typeof content === 'string' ? content.trim() : '';
      if (!note) {
        actions.toast('Write a note to pin.', 'error');
        return null;
      }
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/context-pins`, {
          kind: 'note', content: note,
        });
        applyPins(sessionId, result.pins ?? []);
        actions.toast('Note pinned to context.');
        return result.pin ?? null;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async pinContextMessage(sessionId, itemIndex) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/context-pins`, {
          kind: 'message', itemIndex,
        });
        applyPins(sessionId, result.pins ?? []);
        actions.toast('Message pinned to context.');
        return result.pin ?? null;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async unpinContext(sessionId, pinId) {
      try {
        const result = await api.delete(
          `/api/sessions/${encodeURIComponent(sessionId)}/context-pins/${encodeURIComponent(pinId)}`,
        );
        applyPins(sessionId, result.pins ?? []);
        actions.toast('Unpinned from context.');
        return result.removed ?? null;
      } catch (error) {
        actions.toast(error.message || error.code, 'error');
        return null;
      }
    },
    async toggleContextMessagePin(sessionId, itemIndex) {
      const data = ensureSessionData(sessionId);
      const existing = messagePinFor(data.context?.pins ?? [], itemIndex);
      if (existing) return actions.unpinContext(sessionId, existing.id);
      return actions.pinContextMessage(sessionId, itemIndex);
    },
  });
}
