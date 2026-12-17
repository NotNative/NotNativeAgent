// SPDX-License-Identifier: Apache-2.0
import { findSession } from './state.js';

export function diagnosticsTargetSessionId(state) {
  return state.selectedId && findSession(state.selectedId) ? state.selectedId : null;
}

export function downloadUrlFile(url, filename, options = {}) {
  const doc = Object.hasOwn(options, 'document') ? options.document : globalThis.document;
  if (!doc || typeof doc.createElement !== 'function' || typeof url !== 'string' || !url) return false;
  const link = doc.createElement('a');
  link.href = url;
  link.download = filename || 'download';
  link.style.display = 'none';
  if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(link);
  link.click?.();
  link.remove?.();
  return true;
}

export function installDiagnosticsActions(app, actions) {
  const { state, api } = app;
  const current = () => state.diagnostics;
  Object.assign(actions, {
    openDiagnostics() {
      state.dialogs = { type: 'diagnostics' };
      app.closeContextPopover?.();
      app.closeSessionMenu?.();
      app.renderDialogs();
      return actions.loadDiagnostics(true);
    },
    async loadDiagnostics(force = false) {
      const diagnostics = current();
      if (diagnostics.loading && !force) return;
      diagnostics.loading = true;
      diagnostics.error = null;
      diagnostics.sequence += 1;
      const sequence = diagnostics.sequence;
      renderDiagnosticsIfOpen(app);
      try {
        const result = await api.get('/api/diagnostics');
        if (diagnostics.sequence !== sequence) return;
        diagnostics.data = result;
        diagnostics.loaded = true;
        diagnostics.error = null;
      } catch (error) {
        if (diagnostics.sequence !== sequence) return;
        diagnostics.error = error?.message || error?.code || 'Diagnostics are unavailable.';
      } finally {
        if (diagnostics.sequence === sequence) {
          diagnostics.loading = false;
          renderDiagnosticsIfOpen(app);
        }
      }
    },
    async exportDiagnosticBundle() {
      const diagnostics = current();
      if (diagnostics.exporting) return false;
      const sessionId = diagnosticsTargetSessionId(state);
      diagnostics.exporting = true;
      diagnostics.exportError = null;
      renderDiagnosticsIfOpen(app);
      try {
        const result = await api.post('/api/diagnostics/bundle', sessionId ? { sessionId } : {});
        const bundle = result?.bundle;
        if (!bundle?.filename || !bundle?.downloadUrl) {
          throw new Error('Support bundle response was incomplete.');
        }
        diagnostics.exportResult = bundle;
        downloadUrlFile(bundle.downloadUrl, bundle.filename);
        actions.toast(`Support bundle ready: ${bundle.filename}`, 'success');
        return true;
      } catch (error) {
        diagnostics.exportError = error?.message || error?.code || 'Support bundle export failed.';
        actions.toast(diagnostics.exportError, 'error');
        return false;
      } finally {
        diagnostics.exporting = false;
        renderDiagnosticsIfOpen(app);
      }
    },
    downloadDiagnosticBundle() {
      const bundle = current().exportResult;
      if (!bundle?.downloadUrl || !bundle?.filename) {
        actions.toast('Export a support bundle first.', 'error');
        return false;
      }
      const started = downloadUrlFile(bundle.downloadUrl, bundle.filename);
      if (!started) actions.toast('Download is unavailable in this browser.', 'error');
      return started;
    },
  });
}

function renderDiagnosticsIfOpen(app) {
  if (app.state.dialogs?.type === 'diagnostics') app.renderDialogs();
}
