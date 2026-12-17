// SPDX-License-Identifier: Apache-2.0
import { ensureSessionData } from './state.js';
import { copyTextToClipboard } from './message-actions.js';
import {
  mergeTrajectoryPage, selectedEvidenceItems, trajectoryExportFilename, trajectoryExportText,
  trajectoryQueryString, TRAJECTORY_FAMILIES,
} from './trajectory.js';

export const TRAJECTORY_PAGE_LIMIT = 50;

export function installTrajectoryActions(app, actions) {
  installTrajectoryLoadActions(app, actions);
  installTrajectorySelectionActions(app, actions);
}

function installTrajectoryLoadActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    async loadTrajectory(input = false) {
      const options = typeof input === 'boolean' ? { force: input, reset: input } : (input ?? {});
      const sessionId = state.selectedId;
      if (!sessionId) return;
      const data = ensureSessionData(sessionId);
      const append = options.append === true;
      if (append) {
        if (data.trajectoryLoading) return;
        const cursor = data.trajectory?.evidence?.nextCursor;
        if (cursor === null || cursor === undefined) return;
      } else if (data.trajectoryLoaded && !options.force && !options.reset) {
        return;
      }
      const sequence = (data.trajectoryRequestSeq ?? 0) + 1;
      data.trajectoryRequestSeq = sequence;
      const cursor = append ? data.trajectory?.evidence?.nextCursor ?? null : null;
      const family = data.trajectoryFamily ?? 'all';
      const query = data.trajectoryQuery ?? '';
      const suffix = trajectoryQueryString({ family, query, cursor, limit: TRAJECTORY_PAGE_LIMIT });
      data.trajectoryLoading = true;
      data.trajectoryError = null;
      if (state.selectedId === sessionId && state.view === 'trajectory') app.renderCenterView();
      try {
        const page = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/trajectory${suffix}`);
        if (state.sessionData.get(sessionId) !== data || data.trajectoryRequestSeq !== sequence) return;
        data.trajectory = append ? mergeTrajectoryPage(data.trajectory, page) : page;
        data.trajectoryLoaded = true;
        data.trajectoryError = null;
        data.trajectoryFamily = page.evidence?.family ?? family;
        data.trajectoryQuery = page.evidence?.query ?? query;
        if (!append) pruneTrajectorySelection(data);
      } catch (error) {
        if (state.sessionData.get(sessionId) !== data || data.trajectoryRequestSeq !== sequence) return;
        data.trajectoryError = error.message || error.code;
        actions.toast(data.trajectoryError, 'error');
      } finally {
        if (state.sessionData.get(sessionId) === data && data.trajectoryRequestSeq === sequence) {
          data.trajectoryLoading = false;
          if (state.selectedId === sessionId && state.view === 'trajectory') app.renderCenterView();
        }
      }
    },
    setTrajectoryFilter(family) {
      const sessionId = state.selectedId;
      if (!sessionId) return;
      const data = ensureSessionData(sessionId);
      data.trajectoryFamily = TRAJECTORY_FAMILIES.includes(family) ? family : 'all';
      data.trajectorySelected = new Set();
      return actions.loadTrajectory({ reset: true, force: true });
    },
    setTrajectoryQueryDraft(value) {
      const sessionId = state.selectedId;
      if (!sessionId) return;
      const data = ensureSessionData(sessionId);
      data.trajectoryQuery = typeof value === 'string' ? value.slice(0, 200) : '';
    },
    applyTrajectorySearch(value) {
      const sessionId = state.selectedId;
      if (!sessionId) return;
      const data = ensureSessionData(sessionId);
      data.trajectoryQuery = typeof value === 'string' ? value.trim().slice(0, 200) : '';
      data.trajectorySelected = new Set();
      return actions.loadTrajectory({ reset: true, force: true });
    },
  });
}

function installTrajectorySelectionActions(app, actions) {
  const { state } = app;
  Object.assign(actions, {
    toggleTrajectorySelection(id) {
      const sessionId = state.selectedId;
      if (!sessionId || typeof id !== 'string') return;
      const data = ensureSessionData(sessionId);
      if (!(data.trajectorySelected instanceof Set)) data.trajectorySelected = new Set();
      if (data.trajectorySelected.has(id)) data.trajectorySelected.delete(id);
      else data.trajectorySelected.add(id);
      renderTrajectoryIfActive(app, sessionId);
    },
    selectLoadedTrajectory() {
      const sessionId = state.selectedId;
      if (!sessionId) return;
      const data = ensureSessionData(sessionId);
      const ids = (data.trajectory?.evidence?.items ?? []).map((item) => item.id);
      const selected = data.trajectorySelected instanceof Set ? data.trajectorySelected : new Set();
      const allSelected = ids.length > 0 && ids.every((id) => selected.has(id));
      data.trajectorySelected = allSelected ? new Set() : new Set(ids);
      renderTrajectoryIfActive(app, sessionId);
    },
    clearTrajectorySelection() {
      const sessionId = state.selectedId;
      if (!sessionId) return;
      const data = ensureSessionData(sessionId);
      data.trajectorySelected = new Set();
      renderTrajectoryIfActive(app, sessionId);
    },
    async copyTrajectorySelection() {
      const context = trajectorySelectionExportContext(app);
      if (!context) return false;
      if (context.items.length === 0) {
        actions.toast('Select evidence entries to copy.', 'error');
        return false;
      }
      const copied = await copyTextToClipboard(context.text);
      if (!copied) {
        actions.toast('Clipboard is unavailable for evidence copy.', 'error');
        return false;
      }
      actions.toast(`Copied ${context.items.length} evidence ${context.items.length === 1 ? 'entry' : 'entries'}.`, 'success');
      return true;
    },
    exportTrajectorySelection() {
      const context = trajectorySelectionExportContext(app);
      if (!context) return false;
      if (context.items.length === 0) {
        actions.toast('Select evidence entries to export.', 'error');
        return false;
      }
      const downloaded = downloadTextFile(context.text, trajectoryExportFilename(context.sessionId));
      if (!downloaded) {
        actions.toast('Evidence export is unavailable.', 'error');
        return false;
      }
      actions.toast(`Exported ${context.items.length} evidence ${context.items.length === 1 ? 'entry' : 'entries'}.`, 'success');
      return true;
    },
  });
}

function trajectorySelectionExportContext(app) {
  const { state } = app;
  const sessionId = state.selectedId;
  if (!sessionId) return null;
  const data = ensureSessionData(sessionId);
  const items = selectedEvidenceItems(data.trajectory, data.trajectorySelected);
  const text = trajectoryExportText({
    sessionId, items, family: data.trajectoryFamily, query: data.trajectoryQuery,
  });
  return { sessionId, items, text };
}

function renderTrajectoryIfActive(app, sessionId) {
  if (app.state.selectedId === sessionId && app.state.view === 'trajectory') app.renderCenterView();
}

export function downloadTextFile(text, filename, options = {}) {
  const doc = Object.hasOwn(options, 'document') ? options.document : globalThis.document;
  const urlApi = Object.hasOwn(options, 'url') ? options.url : globalThis.URL;
  if (!doc || typeof doc.createElement !== 'function') return false;
  const blob = new Blob([text], { type: 'application/json' });
  let url = `data:application/json;charset=utf-8,${encodeURIComponent(text)}`;
  let objectUrl = false;
  if (typeof urlApi?.createObjectURL === 'function') {
    url = urlApi.createObjectURL(blob);
    objectUrl = true;
  }
  const link = doc.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(link);
  link.click?.();
  link.remove?.();
  if (objectUrl && typeof urlApi.revokeObjectURL === 'function') {
    setTimeout(() => urlApi.revokeObjectURL(url), 0);
  }
  return true;
}

function pruneTrajectorySelection(data) {
  const ids = new Set((data.trajectory?.evidence?.items ?? []).map((item) => item.id));
  const selected = data.trajectorySelected instanceof Set ? data.trajectorySelected : new Set();
  data.trajectorySelected = new Set([...selected].filter((id) => ids.has(id)));
}
