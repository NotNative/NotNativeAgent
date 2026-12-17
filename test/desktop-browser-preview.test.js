// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import {
  MAX_BROWSER_URL_CHARS, browserStorageKey, isLoopbackPreviewHost, normalizeBrowserUrl,
  readBrowserUrl, saveBrowserUrl,
} from '../src/desktop/client/js/browser-preview.js';
import { installBrowserPreviewActions } from '../src/desktop/client/js/actions-browser-preview.js';
import { renderBrowserPanel } from '../src/desktop/client/js/browser-panel.js';
import { renderRightPanel } from '../src/desktop/client/js/panels.js';
import { state } from '../src/desktop/client/js/state.js';

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

function installFakeStorage() {
  const store = new Map();
  const previousWindow = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
    },
  };
  return {
    store,
    restore() {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    },
  };
}

function createFakeDom() {
  class FakeNode {}
  class FakeText extends FakeNode {
    constructor(text) {
      super();
      this.textContent = text;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super();
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.disabled = false;
      this.innerHTML = '';
      this.style = { setProperty() {} };
      const getClasses = () => new Set(String(this.className).split(/\s+/u).filter(Boolean));
      const setClasses = (classes) => { this.className = [...classes].join(' '); };
      this.classList = {
        add: (...names) => {
          const classes = getClasses();
          for (const name of names) classes.add(name);
          setClasses(classes);
        },
        remove: (...names) => {
          const classes = getClasses();
          for (const name of names) classes.delete(name);
          setClasses(classes);
        },
        contains: (name) => getClasses().has(name),
      };
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    querySelector() {
      return null;
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
  };
  return {
    restore() {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      if (previousNode === undefined) delete globalThis.Node;
      else globalThis.Node = previousNode;
    },
  };
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children && node.children.length > 0) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function findAll(node, predicate, found = []) {
  if (!node) return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

test('browser preview URL validation enforces loopback, HTTPS, bounds, and credential policy', () => {
  assert.equal(normalizeBrowserUrl('http://localhost:3000').url, 'http://localhost:3000/');
  assert.equal(normalizeBrowserUrl(' localhost:5173/app?x=1#top ').url, 'http://localhost:5173/app?x=1#top');
  assert.equal(normalizeBrowserUrl('http://127.0.0.1:8080').url, 'http://127.0.0.1:8080/');
  assert.equal(normalizeBrowserUrl('http://127.42.0.9:80').ok, false);
  assert.equal(normalizeBrowserUrl('http://127.0.0.2:80').ok, false);
  assert.equal(normalizeBrowserUrl('http://[::1]:3000').url, 'http://[::1]:3000/');
  assert.equal(normalizeBrowserUrl('http://dev.localhost:3000').url, 'http://dev.localhost:3000/');
  assert.equal(normalizeBrowserUrl('https://example.com/docs').url, 'https://example.com/docs');
  assert.equal(normalizeBrowserUrl('https://localhost:8443').url, 'https://localhost:8443/');
  assert.equal(normalizeBrowserUrl('//localhost:4000').url, 'http://localhost:4000/');
  assert.equal(normalizeBrowserUrl('').ok, false);
  assert.match(normalizeBrowserUrl('').error, /Enter an address/u);
  assert.equal(normalizeBrowserUrl(`http://localhost:${'1'.repeat(MAX_BROWSER_URL_CHARS)}`).ok, false);
  assert.match(normalizeBrowserUrl(`http://localhost:${'1'.repeat(MAX_BROWSER_URL_CHARS)}`).error, /characters or fewer/u);
  assert.equal(normalizeBrowserUrl('http://example.com').ok, false);
  assert.match(normalizeBrowserUrl('http://example.com').error, /loopback/u);
  assert.equal(normalizeBrowserUrl('http://localhost@evil.example:3000').ok, false);
  assert.match(normalizeBrowserUrl('http://localhost@evil.example:3000').error, /username or password/u);
  assert.equal(normalizeBrowserUrl('javascript://localhost/%0aalert(1)').ok, false);
  assert.match(normalizeBrowserUrl('javascript://localhost/%0aalert(1)').error, /Only http and https/u);
  assert.equal(normalizeBrowserUrl('data:text/html,hi').ok, false);
  assert.equal(normalizeBrowserUrl('file:///tmp/index.html').ok, false);
  assert.equal(normalizeBrowserUrl('https://').ok, false);
  assert.equal(isLoopbackPreviewHost('localhost'), true);
  assert.equal(isLoopbackPreviewHost('127.0.0.1'), true);
  assert.equal(isLoopbackPreviewHost('127.0.0.2'), false);
  assert.equal(isLoopbackPreviewHost('127.255.255.255'), false);
  assert.equal(isLoopbackPreviewHost('127.300.0.1'), false);
  assert.equal(isLoopbackPreviewHost('127.0.0'), false);
  assert.equal(isLoopbackPreviewHost('[::1]'), true);
  assert.equal(isLoopbackPreviewHost('.localhost'), false);
  assert.equal(isLoopbackPreviewHost('localhost.example.com'), false);
});

test('browser preview storage is per session and ignores tampered URLs', () => {
  const storage = installFakeStorage();
  try {
    assert.equal(readBrowserUrl('ses_a'), '');
    saveBrowserUrl('ses_a', 'http://localhost:3000/');
    saveBrowserUrl('ses_b', 'https://example.com/preview');
    assert.equal(readBrowserUrl('ses_a'), 'http://localhost:3000/');
    assert.equal(readBrowserUrl('ses_b'), 'https://example.com/preview');
    storage.store.set(browserStorageKey('ses_a'), 'javascript://localhost/%0aalert(1)');
    assert.equal(readBrowserUrl('ses_a'), '');
    storage.store.set(browserStorageKey('ses_b'), 'http://example.com/not-loopback');
    assert.equal(readBrowserUrl('ses_b'), '');
    saveBrowserUrl('ses_long', 'x'.repeat(MAX_BROWSER_URL_CHARS + 50));
    assert.equal(storage.store.get(browserStorageKey('ses_long')).length, MAX_BROWSER_URL_CHARS);
    saveBrowserUrl(null, 'http://localhost:3000/');
    assert.equal(readBrowserUrl(null), '');
  } finally {
    storage.restore();
  }
});

test('browser preview actions validate, persist per session, reload, clear, and fall back externally', () => {
  const storage = installFakeStorage();
  const previousBrowser = state.right.browser;
  const previousSelected = state.selectedId;
  const previousTab = state.right.tab;
  const toasts = [];
  const renders = [];
  let windowOpen = null;
  try {
    state.selectedId = 'ses_a';
    state.right.tab = 'browser';
    state.right.browser = {
      sessionId: null, url: '', draft: '', error: null, loading: false, reloadToken: 0,
    };
    const actions = {
      toast: (message, tone = 'neutral') => toasts.push({ message, tone }),
    };
    const app = {
      state,
      actions,
      renderRightPanel: () => renders.push(state.right.browser.url),
    };
    installBrowserPreviewActions(app, actions);
    actions.loadBrowserSession('ses_a');
    assert.equal(state.right.browser.url, '');
    actions.setBrowserDraft('http://example.com');
    assert.equal(actions.goBrowser(), false);
    assert.match(state.right.browser.error, /loopback/u);
    assert.equal(state.right.browser.url, '');
    assert.equal(actions.goBrowser('localhost:5173'), true);
    assert.equal(state.right.browser.url, 'http://localhost:5173/');
    assert.equal(state.right.browser.draft, 'http://localhost:5173/');
    assert.equal(state.right.browser.loading, true);
    assert.equal(state.right.browser.error, null);
    const firstToken = state.right.browser.reloadToken;
    assert.equal(readBrowserUrl('ses_a'), 'http://localhost:5173/');
    assert.equal(actions.reloadBrowser(), true);
    assert.equal(state.right.browser.reloadToken, firstToken + 1);
    actions.browserFrameLoaded();
    assert.equal(state.right.browser.loading, false);
    state.selectedId = 'ses_b';
    actions.loadBrowserSession('ses_b');
    assert.equal(state.right.browser.url, '');
    assert.equal(actions.goBrowser('https://example.com/docs'), true);
    assert.equal(readBrowserUrl('ses_b'), 'https://example.com/docs');
    state.selectedId = 'ses_a';
    actions.loadBrowserSession('ses_a');
    assert.equal(state.right.browser.url, 'http://localhost:5173/');
    assert.equal(renders.length > 0, true);
    globalThis.window.open = (...args) => { windowOpen = args; return { closed: false }; };
    assert.equal(actions.openBrowserExternal(), true);
    assert.deepEqual(windowOpen, ['http://localhost:5173/', '_blank', 'noopener,noreferrer']);
    globalThis.window.open = () => null;
    assert.equal(actions.openBrowserExternal(), false);
    assert.equal(toasts.at(-1).tone, 'warning');
    assert.match(toasts.at(-1).message, /blocked/u);
    globalThis.window.open = () => { throw new Error('popup blocked'); };
    assert.equal(actions.openBrowserExternal(), false);
    delete globalThis.window.open;
    assert.equal(actions.openBrowserExternal(), false);
    assert.equal(toasts.at(-1).tone, 'warning');
    actions.clearBrowser();
    assert.equal(state.right.browser.url, '');
    assert.equal(state.right.browser.draft, '');
    assert.equal(readBrowserUrl('ses_a'), '');
    state.selectedId = 'ses_b';
    actions.loadBrowserSession('ses_b');
    assert.equal(state.right.browser.url, 'https://example.com/docs');
  } finally {
    if (globalThis.window) delete globalThis.window.open;
    storage.restore();
    state.right.browser = previousBrowser;
    state.selectedId = previousSelected;
    state.right.tab = previousTab;
  }
});

test('browser preview panel renders empty, validation, preview frame, and new-tab fallback states', () => {
  const dom = createFakeDom();
  const previousBrowser = state.right.browser;
  const previousSelected = state.selectedId;
  const previousTab = state.right.tab;
  const goto = [];
  const calls = [];
  try {
    state.selectedId = 'ses_preview';
    state.right.tab = 'browser';
    state.right.browser = {
      sessionId: 'ses_preview', url: '', draft: '', error: null, loading: false, reloadToken: 0,
    };
    const app = {
      state,
      actions: {
        setBrowserDraft: (value) => calls.push(['draft', value]),
        goBrowser: (value) => { goto.push(value); return true; },
        reloadBrowser: () => calls.push(['reload']),
        clearBrowser: () => calls.push(['clear']),
        browserFrameLoaded: () => calls.push(['loaded']),
      },
    };
    const empty = renderBrowserPanel(app);
    assert.match(textOf(empty), /Preview a local app/u);
    assert.equal(findAll(empty, (node) => node.tagName === 'iframe').length, 0);

    state.right.browser = {
      sessionId: 'ses_preview', url: '', draft: 'http://example.com', error: 'HTTP previews must use a loopback host.',
      loading: false, reloadToken: 0,
    };
    const invalid = renderBrowserPanel(app);
    assert.match(textOf(invalid), /loopback host/u);
    const alert = findAll(invalid, (node) => node.attributes.role === 'alert')[0];
    assert.ok(alert);

    state.right.browser = {
      sessionId: 'ses_preview', url: 'http://localhost:3000/', draft: 'http://localhost:3000/',
      error: null, loading: true, reloadToken: 2,
    };
    const preview = renderBrowserPanel(app);
    const input = findAll(preview, (node) => node.tagName === 'input')[0];
    assert.equal(input.value, 'http://localhost:3000/');
    input.listeners.get('keydown')({ key: 'Enter', target: input, preventDefault() {} });
    assert.deepEqual(goto, ['http://localhost:3000/']);
    const frame = findAll(preview, (node) => node.tagName === 'iframe')[0];
    assert.equal(frame.attributes.src, 'http://localhost:3000/');
    assert.match(frame.attributes.sandbox, /allow-scripts/u);
    assert.match(frame.attributes.sandbox, /allow-same-origin/u);
    assert.equal(frame.attributes.referrerpolicy, 'no-referrer');
    assert.equal(frame.attributes['data-reload-token'], '2');
    frame.listeners.get('load')();
    assert.ok(calls.some((call) => call[0] === 'loaded'));
    const status = findAll(preview, (node) => node.className.includes('browser-state'))[0];
    assert.equal(status.textContent, 'Preview loaded');
    const link = findAll(preview, (node) => node.tagName === 'a')[0];
    assert.equal(link.attributes.href, 'http://localhost:3000/');
    assert.equal(link.attributes.target, '_blank');
    assert.equal(link.attributes.rel, 'noopener noreferrer');
    assert.match(textOf(preview), /Some sites block embedding/u);

    const root = document.createElement('div');
    renderRightPanel(root, app);
    const tabLabels = findAll(root, (node) => node.tagName === 'button' && node.attributes.role === 'tab').map(textOf);
    assert.ok(tabLabels.includes('Browser'));
  } finally {
    dom.restore();
    state.right.browser = previousBrowser;
    state.selectedId = previousSelected;
    state.right.tab = previousTab;
  }
});

test('desktop static assets allow loopback and HTTPS preview frames in CSP', async (t) => {
  const root = await createScratch('nna-desktop-browser-preview-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1, persistence: 'durable', workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  const service = await startDesktopService({ paths, port: 0, providerFactory: replyProvider() });
  t.after(() => service.close().catch(() => undefined));
  const response = await fetch(`${service.baseUrl}/`);
  assert.equal(response.status, 200);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/u);
  const frameSrcMatch = /(?:^|;)\s*frame-src\s+([^;]*)/u.exec(csp);
  assert.ok(frameSrcMatch, `frame-src is missing from CSP: ${csp}`);
  const frameTokens = frameSrcMatch[1].trim().split(/\s+/u).filter(Boolean);
  assert.ok(frameTokens.includes('https:'));
  const acceptedLoopback = [
    ['http://localhost:3000', 'http://localhost:*'],
    ['http://dev.localhost:3000', 'http://*.localhost:*'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:*'],
    ['http://[::1]:3000', 'http://[::1]:*'],
  ];
  for (const [input, expectedToken] of acceptedLoopback) {
    const normalized = normalizeBrowserUrl(input);
    assert.equal(normalized.ok, true, `${input} should be accepted`);
    assert.ok(frameTokens.includes(expectedToken), `${normalized.url} needs ${expectedToken} in frame-src`);
  }
  const script = await fetch(`${service.baseUrl}/js/browser-panel.js`);
  assert.equal(script.status, 200);
});
