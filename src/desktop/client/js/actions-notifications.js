// SPDX-License-Identifier: Apache-2.0
import { upsertSession } from './state.js';
import { attentionClientId, notificationPermissionStatus, requestNotificationPermission } from './notifications.js';

export function installNotificationActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async reportPresence() {
      const sessionId = state.selectedId && !state.newSession ? state.selectedId : null;
      const focused = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
        ? document.hasFocus() : false;
      const visible = typeof document !== 'undefined' && document.visibilityState !== 'hidden';
      try {
        const result = await api.post('/api/attention/presence', {
          clientId: attentionClientId(), sessionId, focused, visible,
        });
        if (result?.session) upsertSession(result.session);
      } catch (error) {
        state.presenceError = error?.code ?? 'desktop_attention_unavailable';
      }
    },
    async markSessionRead(sessionId) {
      try {
        const result = await api.post(`/api/sessions/${encodeURIComponent(sessionId)}/read`);
        if (result?.session) upsertSession(result.session);
      } catch (error) {
        state.presenceError = error?.code ?? 'desktop_attention_unavailable';
      }
    },
    async setBrowserNotifications(enabled) {
      if (!enabled) {
        await actions.updatePreferences({ browserNotifications: false });
        app.renderDialogs();
        return;
      }
      const current = notificationPermissionStatus();
      if (current === 'unsupported') {
        actions.toast('This browser does not support system notifications.', 'warning');
        app.renderDialogs();
        return;
      }
      const permission = current === 'granted' ? 'granted' : await requestNotificationPermission();
      if (permission !== 'granted') {
        if (state.preferences.browserNotifications === true) {
          await actions.updatePreferences({ browserNotifications: false });
        }
        const message = permission === 'denied'
          ? 'Notifications are blocked in this browser.' : 'Notification permission was not granted.';
        actions.toast(message, 'warning');
        app.renderDialogs();
        return;
      }
      await actions.updatePreferences({ browserNotifications: true });
      app.renderDialogs();
    },
  });
}
