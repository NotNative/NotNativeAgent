// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';

const FRAME_SANDBOX = [
  'allow-forms', 'allow-modals', 'allow-popups', 'allow-popups-to-escape-sandbox',
  'allow-same-origin', 'allow-scripts',
].join(' ');

export function renderBrowserPanel(app) {
  const { state } = app;
  const browser = state.right.browser ?? {
    sessionId: null, url: '', draft: '', error: null, loading: false, reloadToken: 0,
  };
  const validUrl = typeof browser.url === 'string' && browser.url.length > 0;
  const status = h('span', {
    class: `browser-state ${browser.loading ? 'loading' : validUrl ? 'ready' : 'empty'}`,
    attrs: { 'aria-live': 'polite' },
  }, browser.loading ? 'Loading preview...' : validUrl ? 'Preview ready' : 'No preview');
  const address = h('input', {
    class: 'input browser-address', type: 'text', placeholder: 'http://localhost:3000',
    value: browser.draft ?? '',
    attrs: { 'aria-label': 'Preview address', spellcheck: 'false', autocomplete: 'off' },
    on: {
      input: (event) => app.actions.setBrowserDraft(event.target.value),
      keydown: (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        void app.actions.goBrowser(event.target.value);
      },
    },
  });
  const goButton = h('button', {
    class: 'button secondary small', type: 'button', attrs: { 'aria-label': 'Open preview address' },
    on: {
      click: () => {
        void app.actions.goBrowser(address.value);
      },
    },
  }, icon('globe', 13), 'Go');
  const reloadButton = h('button', {
    class: 'button ghost small', type: 'button', disabled: !validUrl,
    attrs: { 'aria-label': 'Reload preview' },
    on: {
      click: () => {
        void app.actions.reloadBrowser();
      },
    },
  }, icon('refresh', 13), 'Reload');
  const openLink = validUrl ? h('a', {
    class: 'button ghost small browser-open-link', href: browser.url, target: '_blank',
    rel: 'noopener noreferrer', attrs: { 'aria-label': 'Open preview in new tab' },
  }, icon('globe', 13), 'Open in new tab') : null;
  const clearButton = validUrl || (browser.draft ?? '') ? h('button', {
    class: 'button ghost small', type: 'button', attrs: { 'aria-label': 'Clear preview' },
    on: {
      click: () => {
        void app.actions.clearBrowser();
      },
    },
  }, 'Clear') : null;
  const toolbar = h('div', { class: 'browser-toolbar' },
    h('div', { class: 'browser-address-row' }, address, goButton),
    h('div', { class: 'browser-toolbar-actions' }, reloadButton, openLink, clearButton, status));
  const error = browser.error ? h('div', {
    class: 'browser-error', attrs: { role: 'alert' },
  }, icon('alert', 13), h('span', null, browser.error)) : null;
  const body = validUrl ? renderFrame(app, browser, status) : renderEmpty();
  return h('div', { class: 'browser-panel' }, toolbar, error, body);
}

function renderFrame(app, browser, status) {
  const frame = h('iframe', {
    class: 'browser-frame', src: browser.url, title: 'Browser preview',
    attrs: {
      sandbox: FRAME_SANDBOX, referrerpolicy: 'no-referrer', loading: 'eager',
      'data-reload-token': String(browser.reloadToken ?? 0),
    },
    on: {
      load: () => {
        if (typeof app.actions.browserFrameLoaded === 'function') app.actions.browserFrameLoaded();
        status.textContent = 'Preview loaded';
        status.classList.remove('loading');
        status.classList.add('ready');
      },
    },
  });
  return h('div', { class: 'browser-body' },
    h('div', { class: 'browser-frame-wrap' }, frame),
    h('div', { class: 'browser-note' },
      'Some sites block embedding. Use Open in new tab if the preview stays blank.'));
}

function renderEmpty() {
  return h('div', { class: 'browser-empty' },
    icon('globe', 22),
    h('strong', null, 'Preview a local app'),
    h('p', null, 'Enter a loopback address such as http://localhost:3000, or an https address. The preview stays per session and runs in a sandboxed frame.'));
}
