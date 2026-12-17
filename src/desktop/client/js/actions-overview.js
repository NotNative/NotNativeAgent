// SPDX-License-Identifier: Apache-2.0
import { selectSessionState } from './state.js';

const REFRESH_DEBOUNCE_MS = 300;

export function isOverviewVisible(state) {
  return state.selectedId === null && !state.newSession;
}

export function installOverviewActions(app, actions) {
  const { state, api } = app;
  const view = () => state.overview;
  Object.assign(actions, {
    async openOverview() {
      state.dialogs = null;
      app.closeContextPopover?.();
      app.closeSessionMenu?.();
      state.newSession = null;
      selectSessionState(null);
      state.sidebar.mobileOpen = false;
      state.overview.error = null;
      app.renderAll();
      await actions.loadOverview();
    },
    async loadOverview(force = false) {
      const current = view();
      if (current.loading && !force) return;
      if (current.loaded && !force) return;
      current.loading = true;
      current.error = null;
      current.sequence += 1;
      const sequence = current.sequence;
      if (isOverviewVisible(state)) app.renderCenterView();
      try {
        const result = await api.get('/api/overview');
        if (current.sequence !== sequence) return;
        current.data = result;
        current.loaded = true;
        current.error = null;
      } catch (error) {
        if (current.sequence !== sequence) return;
        current.error = error?.message || error?.code || 'Overview is unavailable.';
      } finally {
        if (current.sequence === sequence) {
          current.loading = false;
          if (isOverviewVisible(state)) app.renderCenterView();
        }
      }
    },
    scheduleOverviewRefresh() {
      if (!isOverviewVisible(state) || !view().loaded) return;
      if (app.overviewTimer) clearTimeout(app.overviewTimer);
      app.overviewTimer = setTimeout(() => {
        app.overviewTimer = null;
        void actions.loadOverview(true);
      }, REFRESH_DEBOUNCE_MS);
    },
  });
}
