// SPDX-License-Identifier: Apache-2.0
import { normalizeBrowserUrl, readBrowserUrl, saveBrowserUrl } from './browser-preview.js';

export function emptyBrowserState(sessionId = null) {
  return {
    sessionId,
    url: '',
    draft: '',
    error: null,
    loading: false,
    reloadToken: 0,
  };
}

export function installBrowserPreviewActions(app, actions) {
  const { state } = app;
  const ensureBrowser = () => {
    const sessionId = state.selectedId ?? null;
    if (!state.right.browser || state.right.browser.sessionId !== sessionId) {
      const url = sessionId ? readBrowserUrl(sessionId) : '';
      state.right.browser = { ...emptyBrowserState(sessionId), url, draft: url };
    }
    return state.right.browser;
  };
  const renderIfBrowser = () => {
    if (state.right.tab === 'browser') app.renderRightPanel();
  };
  Object.assign(actions, {
    loadBrowserSession(sessionId = state.selectedId, options = {}) {
      if (!sessionId) {
        state.right.browser = emptyBrowserState(null);
        return null;
      }
      if (state.right.browser?.sessionId === sessionId) return state.right.browser;
      const url = readBrowserUrl(sessionId);
      state.right.browser = { ...emptyBrowserState(sessionId), url, draft: url };
      if (options.render !== false) renderIfBrowser();
      return state.right.browser;
    },
    setBrowserDraft(value) {
      const browser = ensureBrowser();
      browser.draft = typeof value === 'string' ? value : '';
    },
    goBrowser(address) {
      const browser = ensureBrowser();
      if (typeof address === 'string') browser.draft = address;
      const result = normalizeBrowserUrl(browser.draft);
      if (!result.ok) {
        browser.error = result.error;
        browser.loading = false;
        renderIfBrowser();
        return false;
      }
      browser.url = result.url;
      browser.draft = result.url;
      browser.error = null;
      browser.loading = true;
      browser.reloadToken = (browser.reloadToken ?? 0) + 1;
      if (state.selectedId) saveBrowserUrl(state.selectedId, result.url);
      renderIfBrowser();
      return true;
    },
    reloadBrowser() {
      const browser = ensureBrowser();
      if (!browser.url) return false;
      browser.loading = true;
      browser.reloadToken = (browser.reloadToken ?? 0) + 1;
      renderIfBrowser();
      return true;
    },
    clearBrowser() {
      const browser = ensureBrowser();
      browser.url = '';
      browser.draft = '';
      browser.error = null;
      browser.loading = false;
      browser.reloadToken = (browser.reloadToken ?? 0) + 1;
      if (state.selectedId) saveBrowserUrl(state.selectedId, '');
      renderIfBrowser();
    },
    browserFrameLoaded() {
      if (state.right.browser) state.right.browser.loading = false;
    },
    openBrowserExternal() {
      const url = state.right.browser?.url;
      if (!url) return false;
      const opener = typeof window !== 'undefined' && typeof window.open === 'function'
        ? window.open.bind(window)
        : null;
      if (!opener) {
        actions.toast('Open the preview link in a new tab.', 'warning');
        return false;
      }
      let opened = null;
      try {
        opened = opener(url, '_blank', 'noopener,noreferrer');
      } catch {
        opened = null;
      }
      if (!opened) {
        actions.toast('The new tab was blocked. Use the Open in new tab link.', 'warning');
        return false;
      }
      return true;
    },
  });
}
