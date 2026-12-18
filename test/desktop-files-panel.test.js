// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFileActions } from '../src/desktop/client/js/actions-workspace.js';
import { renderFiles, syncFileEditorChrome } from '../src/desktop/client/js/files-panel.js';
import { state } from '../src/desktop/client/js/state.js';

const RIGHT_DEFAULTS = {
  tab: 'files', files: null, openFile: null, editContent: '', editDirty: false,
  fileError: null, fileRequestId: 0, fileSearchRequestId: 0, fileSaving: false,
  fileSaveError: null, fileSaved: false, searchResults: null,
};

function resetRight(overrides = {}) {
  Object.assign(state.right, RIGHT_DEFAULTS, overrides);
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
      this.style = { setProperty() {} };
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }
  }
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  globalThis.Node = FakeNode;
  globalThis.document = {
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

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (node.tagName && predicate(node)) found.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, found);
  return found;
}

function findOne(node, predicate) {
  return findAll(node, predicate)[0] ?? null;
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children?.length) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
}

function makeApp(api) {
  const renders = [];
  const toasts = [];
  const app = {
    state,
    api,
    actions: {},
    renderRightPanel() {
      renders.push('render');
    },
    renderDialogs() {},
  };
  app.actions.toast = (message, tone) => {
    toasts.push({ message, tone });
  };
  app.actions.refreshChanges = async () => {};
  installFileActions(app, app.actions);
  return { app, renders, toasts };
}

test('file actions keep open/save state, guard duplicates, and report path errors', async (t) => {
  const previousSelected = state.selectedId;
  t.after(() => {
    state.selectedId = previousSelected;
    resetRight();
  });
  state.selectedId = 'ses_files';
  const calls = [];
  const responses = [];
  const api = {
    get(path) {
      calls.push({ method: 'GET', path });
      return responses.shift().promise;
    },
    put(path, body) {
      calls.push({ method: 'PUT', path, body });
      return responses.shift().promise;
    },
  };
  const { app, toasts } = makeApp(api);
  resetRight();

  const browseResponse = createDeferred();
  responses.push(browseResponse);
  const browse = app.actions.browseFiles('');
  browseResponse.resolve({ path: '', entries: [{ name: 'a.txt', path: 'a.txt', type: 'file' }] });
  await browse;
  assert.equal(state.right.files.entries[0].path, 'a.txt');
  assert.equal(state.right.fileError, null);

  const missingFolderResponse = createDeferred();
  responses.push(missingFolderResponse);
  const missingFolder = app.actions.browseFiles('gone');
  missingFolderResponse.reject(Object.assign(new Error('workspace path was not found'), { code: 'desktop_file_missing' }));
  await missingFolder;
  assert.equal(state.right.fileError, 'workspace path was not found');
  assert.equal(state.right.openFile, null);

  const openResponse = createDeferred();
  responses.push(openResponse);
  const open = app.actions.openFile('a.txt');
  openResponse.resolve({ path: 'a.txt', kind: 'text', size: 3, mime: 'text/plain; charset=utf-8', content: 'one' });
  await open;
  assert.equal(state.right.openFile.path, 'a.txt');
  assert.equal(state.right.editContent, 'one');
  assert.equal(state.right.fileError, null);
  assert.equal(state.right.editDirty, false);

  const missingFileResponse = createDeferred();
  responses.push(missingFileResponse);
  const missingFile = app.actions.openFile('missing.txt');
  missingFileResponse.reject(Object.assign(new Error('workspace path was not found'), { code: 'desktop_file_missing' }));
  await missingFile;
  assert.equal(state.right.openFile, null);
  assert.equal(state.right.fileError, 'workspace path was not found');
  assert.equal(toasts.at(-1).message, 'workspace path was not found');
  assert.equal(calls.filter((call) => call.method === 'GET').length, 4);
});

test('file save resolves in place, recovers from failures, and ignores duplicate saves', async (t) => {
  const previousSelected = state.selectedId;
  t.after(() => {
    state.selectedId = previousSelected;
    resetRight();
  });
  state.selectedId = 'ses_files';
  const getCalls = [];
  const putCalls = [];
  const getResponses = [];
  const putResponses = [];
  const api = {
    get(path) {
      getCalls.push(path);
      return getResponses.shift().promise;
    },
    put(path, body) {
      putCalls.push({ path, body });
      return putResponses.shift().promise;
    },
  };
  const { app, toasts } = makeApp(api);
  resetRight({ openFile: { path: 'a.txt', kind: 'text', size: 3, mime: 'text/plain; charset=utf-8', content: 'one' }, editContent: 'two', editDirty: true });
  const saveDeferred = createDeferred();
  putResponses.push(saveDeferred);
  const saving = app.actions.saveFile('a.txt', 'two');
  assert.equal(state.right.fileSaving, true);
  assert.equal(app.actions.saveFile('a.txt', 'two') instanceof Promise, true);
  await app.actions.saveFile('a.txt', 'two');
  assert.equal(putCalls.length, 1);
  saveDeferred.resolve({ path: 'a.txt', size: 4 });
  await saving;
  assert.equal(state.right.fileSaving, false);
  assert.equal(state.right.fileSaved, true);
  assert.equal(state.right.editDirty, false);
  assert.equal(state.right.editContent, 'two');
  assert.equal(state.right.openFile.size, 4);
  assert.equal(state.right.openFile.content, 'two');
  assert.equal(getCalls.length, 0);
  assert.equal(toasts.length, 0);

  state.right.editDirty = true;
  state.right.fileSaved = false;
  const failedSave = createDeferred();
  putResponses.push(failedSave);
  const failed = app.actions.saveFile('a.txt', 'three');
  failedSave.reject(Object.assign(new Error('disk is full'), { code: 'desktop_file_write_failed' }));
  await failed;
  assert.equal(state.right.fileSaving, false);
  assert.equal(state.right.fileDirty, undefined);
  assert.equal(state.right.editDirty, true);
  assert.equal(state.right.fileSaved, false);
  assert.equal(state.right.fileSaveError, 'disk is full');
  assert.equal(toasts.at(-1).message, 'disk is full');

  state.right.openFile = { path: 'a.txt', kind: 'text', size: 3, content: 'one' };
  state.right.editContent = 'three';
  state.right.editDirty = true;
  state.right.fileSaveError = null;
  await app.actions.refreshFiles();
  assert.equal(getCalls.length, 0);
  assert.equal(toasts.at(-1).tone, 'info');
});

test('file open and search requests ignore stale responses', async (t) => {
  const previousSelected = state.selectedId;
  t.after(() => {
    state.selectedId = previousSelected;
    resetRight();
  });
  state.selectedId = 'ses_files';
  const getResponses = [];
  const api = {
    get() {
      return getResponses.shift().promise;
    },
  };
  const { app } = makeApp(api);
  resetRight();
  const firstOpenResponse = createDeferred();
  const secondOpenResponse = createDeferred();
  getResponses.push(firstOpenResponse, secondOpenResponse);
  const firstOpen = app.actions.openFile('a.txt');
  const secondOpen = app.actions.openFile('b.txt');
  secondOpenResponse.resolve({ path: 'b.txt', kind: 'text', size: 2, content: 'bb' });
  await secondOpen;
  firstOpenResponse.resolve({ path: 'a.txt', kind: 'text', size: 2, content: 'aa' });
  await firstOpen;
  assert.equal(state.right.openFile.path, 'b.txt');

  const firstSearchResponse = createDeferred();
  const secondSearchResponse = createDeferred();
  getResponses.push(firstSearchResponse, secondSearchResponse);
  const firstSearch = app.actions.searchFiles('aa');
  const secondSearch = app.actions.searchFiles('bb');
  secondSearchResponse.resolve({ query: 'bb', results: [{ path: 'b.txt', kind: 'path', type: 'file' }] });
  await secondSearch;
  firstSearchResponse.resolve({ query: 'aa', results: [{ path: 'a.txt', kind: 'path', type: 'file' }] });
  await firstSearch;
  assert.equal(state.right.searchResults.query, 'bb');

  const folderResponse = createDeferred();
  getResponses.push(folderResponse);
  const openFolder = app.actions.openSearchResult({ path: 'src', kind: 'path', type: 'dir' });
  folderResponse.reject(Object.assign(new Error('path escapes the workspace'), { code: 'desktop_path_invalid' }));
  await openFolder;
  assert.equal(state.right.fileError, 'path escapes the workspace');
  const fileResponse = createDeferred();
  getResponses.push(fileResponse);
  const openFile = app.actions.openSearchResult({ path: 'b.txt', kind: 'path', type: 'file' });
  fileResponse.resolve({ path: 'b.txt', kind: 'text', size: 2, content: 'bb' });
  await openFile;
  assert.equal(state.right.openFile.path, 'b.txt');
  assert.equal(state.right.fileError, null);
});

test('files panel renders errors, empty folders, long names, and search navigation', (t) => {
  const dom = createFakeDom();
  t.after(() => {
    dom.restore();
    resetRight();
  });
  const opened = [];
  const browsed = [];
  const searched = [];
  const app = {
    state,
    actions: {
      openFile(path) {
        opened.push(path);
      },
      browseFiles(path) {
        browsed.push(path);
      },
      searchFiles(query) {
        searched.push(query);
      },
      refreshFiles() {},
      promptNewFile() {},
      openSearchResult(result) {
        opened.push(result);
      },
      saveFile() {},
      closeFile() {},
    },
  };
  resetRight({ files: null, fileError: 'path escapes the workspace' });
  let rendered = renderFiles(app);
  let text = textOf(rendered);
  assert.match(text, /path escapes the workspace/u);
  assert.doesNotMatch(text, /Loading files/u);
  const alert = findOne(rendered, (node) => node.attributes?.role === 'alert');
  assert.ok(alert);

  resetRight({ files: { path: '', entries: [] } });
  rendered = renderFiles(app);
  assert.match(textOf(rendered), /This folder is empty/u);

  resetRight({
    files: {
      path: '',
      entries: [
        { name: 'src', path: 'src', type: 'dir' },
        { name: 'a-very-long-file-name-that-needs-ellipsis.txt', path: 'a-very-long-file-name-that-needs-ellipsis.txt', type: 'file' },
      ],
    },
  });
  rendered = renderFiles(app);
  const rows = findAll(rendered, (node) => node.tagName === 'button' && node.className?.split(' ').includes('file-row'));
  assert.equal(rows.length, 2);
  assert.equal(rows[1].attributes.title, 'a-very-long-file-name-that-needs-ellipsis.txt');
  assert.equal(rows[1].attributes['aria-label'], 'Open file a-very-long-file-name-that-needs-ellipsis.txt');
  rows[0].listeners.get('click')();
  rows[1].listeners.get('click')();
  assert.deepEqual(browsed, ['src']);
  assert.deepEqual(opened, ['a-very-long-file-name-that-needs-ellipsis.txt']);

  resetRight({
    files: { path: '', entries: [] },
    searchResults: {
      query: 'app',
      results: [
        { path: 'src', kind: 'path', type: 'dir' },
        { path: 'src/app.js', kind: 'path', type: 'file' },
        { path: 'README.md', kind: 'content', line: 2, preview: 'Needle text here' },
      ],
    },
  });
  rendered = renderFiles(app);
  const searchInput = findOne(rendered, (node) => node.tagName === 'input');
  assert.equal(searchInput.value, 'app');
  const searchRows = findAll(rendered, (node) => node.tagName === 'button' && node.className?.split(' ').includes('search-row'));
  assert.equal(searchRows.length, 3);
  assert.equal(searchRows[1].attributes.title, 'src/app.js');
  searchRows[0].listeners.get('click')();
  searchRows[1].listeners.get('click')();
  searchRows[2].listeners.get('click')();
  assert.equal(opened.filter((item) => typeof item === 'object').length, 3);
});

test('file editor shows dirty, saving, saved, and error feedback and handles Ctrl+S', (t) => {
  const dom = createFakeDom();
  t.after(() => {
    dom.restore();
    resetRight();
  });
  const saved = [];
  const app = {
    state,
    actions: {
      saveFile(path, content) {
        saved.push({ path, content });
      },
      closeFile() {},
    },
  };
  resetRight({
    files: { path: '', entries: [] },
    openFile: {
      path: 'src/app.js', kind: 'text', size: 12,
      mime: 'text/plain; charset=utf-8', content: 'const a = 1;',
    },
    editContent: 'const a = 1;',
    editDirty: false,
  });
  let rendered = renderFiles(app);
  let textarea = findOne(rendered, (node) => node.tagName === 'textarea');
  let status = findOne(rendered, (node) => node.className?.includes('file-save-status'));
  let errorBox = findOne(rendered, (node) => node.className?.includes('file-save-error'));
  let saveButton = findOne(rendered, (node) => node.tagName === 'button' && textOf(node) === 'Save');
  assert.equal(textarea.value, 'const a = 1;');
  assert.equal(status.attributes.role, 'status');
  assert.equal(status.textContent, '');
  assert.equal(errorBox.attributes.role, 'alert');
  assert.equal(errorBox.textContent, '');
  assert.equal(saveButton.disabled, true);

  textarea.value = 'const a = 2;';
  textarea.listeners.get('input')({ target: { value: 'const a = 2;' } });
  assert.equal(state.right.editContent, 'const a = 2;');
  assert.equal(state.right.editDirty, true);
  assert.equal(status.textContent, 'Modified');
  assert.match(status.className, /warning/u);
  assert.equal(saveButton.disabled, false);

  let prevented = false;
  textarea.listeners.get('keydown')({
    ctrlKey: true, key: 's', preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.deepEqual(saved.at(-1), { path: 'src/app.js', content: 'const a = 2;' });
  saveButton.listeners.get('click')();
  assert.equal(saved.length, 2);

  state.right.fileSaving = true;
  rendered = renderFiles(app);
  status = findOne(rendered, (node) => node.className?.includes('file-save-status'));
  saveButton = findOne(rendered, (node) => node.tagName === 'button' && textOf(node) === 'Save');
  assert.equal(status.textContent, 'Saving…');
  assert.equal(saveButton.disabled, true);

  state.right.fileSaving = false;
  state.right.editDirty = false;
  state.right.fileSaved = true;
  rendered = renderFiles(app);
  status = findOne(rendered, (node) => node.className?.includes('file-save-status'));
  saveButton = findOne(rendered, (node) => node.tagName === 'button' && textOf(node) === 'Save');
  assert.equal(status.textContent, 'Saved');
  assert.match(status.className, /success/u);
  assert.equal(saveButton.disabled, true);

  state.right.fileSaveError = 'disk is full';
  state.right.editDirty = true;
  rendered = renderFiles(app);
  status = findOne(rendered, (node) => node.className?.includes('file-save-status'));
  errorBox = findOne(rendered, (node) => node.className?.includes('file-save-error'));
  assert.equal(status.textContent, 'Modified');
  assert.equal(errorBox.textContent, 'Save failed: disk is full');
  syncFileEditorChrome(state, { status, errorBox, saveButton: null });
  assert.equal(status.textContent, 'Modified');

  state.right.openFile = { path: 'logo.png', kind: 'image', size: 10, mime: 'image/png', base64: 'AAAA' };
  rendered = renderFiles(app);
  const image = findOne(rendered, (node) => node.tagName === 'img');
  assert.equal(image.attributes.src, 'data:image/png;base64,AAAA');
  assert.equal(image.attributes.alt, 'logo.png');

  state.right.openFile = { path: 'data.bin', kind: 'binary', size: 20, mime: 'application/octet-stream' };
  rendered = renderFiles(app);
  assert.match(textOf(rendered), /Binary preview is not available/u);
  assert.match(textOf(rendered), /data\.bin · binary/u);
});

test('unsaved file edits prompt before closing, browsing, or opening another file', async (t) => {
  const previousSelected = state.selectedId;
  const previousDialogs = state.dialogs;
  t.after(() => {
    state.selectedId = previousSelected;
    state.dialogs = previousDialogs;
    resetRight();
  });
  state.selectedId = 'ses_files';
  state.dialogs = null;
  const getResponses = [];
  const getCalls = [];
  const api = {
    get(path) {
      getCalls.push(path);
      return getResponses.shift().promise;
    },
  };
  const { app } = makeApp(api);
  const dirtyFile = { path: 'a.txt', kind: 'text', size: 3, mime: 'text/plain', content: 'one' };
  resetRight({ openFile: dirtyFile, editContent: 'edited', editDirty: true });

  app.actions.closeFile();
  assert.equal(state.right.openFile.path, 'a.txt');
  assert.equal(state.right.editDirty, true);
  assert.deepEqual(state.dialogs, {
    type: 'fileDiscard', path: 'a.txt', next: { kind: 'close' }, busy: false,
  });
  app.actions.confirmFileDiscard();
  assert.equal(state.dialogs, null);
  assert.equal(state.right.openFile, null);
  assert.equal(state.right.editDirty, false);

  resetRight({ openFile: dirtyFile, editContent: 'edited', editDirty: true });
  await app.actions.openFile('b.txt');
  assert.equal(getCalls.length, 0);
  assert.equal(state.dialogs.next.kind, 'open');
  assert.equal(state.dialogs.next.path, 'b.txt');
  assert.equal(state.right.openFile.path, 'a.txt');
  const openResponse = createDeferred();
  getResponses.push(openResponse);
  const opening = app.actions.confirmFileDiscard();
  openResponse.resolve({ path: 'b.txt', kind: 'text', size: 2, content: 'bb' });
  await opening;
  assert.equal(state.dialogs, null);
  assert.equal(state.right.openFile.path, 'b.txt');

  resetRight({ openFile: { ...dirtyFile, path: 'b.txt' }, editContent: 'edited', editDirty: true });
  await app.actions.browseFiles('src');
  assert.equal(getCalls.length, 1);
  assert.equal(state.dialogs.next.kind, 'browse');
  assert.equal(state.dialogs.next.path, 'src');
  const browseResponse = createDeferred();
  getResponses.push(browseResponse);
  const browsing = app.actions.confirmFileDiscard();
  browseResponse.resolve({ path: 'src', entries: [] });
  await browsing;
  assert.equal(getCalls.length, 2);
  assert.equal(state.dialogs, null);
  assert.equal(state.right.openFile, null);
  assert.equal(state.right.files.path, 'src');
});

test('save and continue saves before navigating and keeps the dialog on failure', async (t) => {
  const previousSelected = state.selectedId;
  const previousDialogs = state.dialogs;
  t.after(() => {
    state.selectedId = previousSelected;
    state.dialogs = previousDialogs;
    resetRight();
  });
  state.selectedId = 'ses_files';
  state.dialogs = null;
  const putCalls = [];
  const putResponses = [];
  const api = {
    put(path, body) {
      putCalls.push({ path, body });
      return putResponses.shift().promise;
    },
  };
  const { app, toasts } = makeApp(api);
  resetRight({
    openFile: { path: 'a.txt', kind: 'text', size: 3, mime: 'text/plain', content: 'one' },
    editContent: 'two',
    editDirty: true,
  });
  app.actions.closeFile();
  const dialog = state.dialogs;

  const failedSave = createDeferred();
  putResponses.push(failedSave);
  const failing = app.actions.saveAndContinueFile();
  assert.equal(dialog.busy, true);
  assert.deepEqual(putCalls[0].body, { path: 'a.txt', content: 'two' });
  failedSave.reject(Object.assign(new Error('disk is full'), { code: 'desktop_file_write_failed' }));
  await failing;
  assert.equal(state.dialogs, dialog);
  assert.equal(dialog.busy, false);
  assert.equal(state.right.openFile.path, 'a.txt');
  assert.equal(state.right.editDirty, true);
  assert.equal(state.right.fileSaveError, 'disk is full');
  assert.equal(toasts.at(-1).message, 'disk is full');

  const saved = createDeferred();
  putResponses.push(saved);
  const continuing = app.actions.saveAndContinueFile();
  saved.resolve({ path: 'a.txt', size: 3 });
  await continuing;
  assert.equal(putCalls.length, 2);
  assert.equal(state.dialogs, null);
  assert.equal(state.right.openFile, null);
  assert.equal(state.right.editDirty, false);
  assert.equal(state.right.editContent, '');
});
