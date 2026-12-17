// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopSnippetStore } from '../src/desktop/service/snippets.js';
import { installSnippetActions } from '../src/desktop/client/js/actions-snippets.js';
import { installNewSessionSendAction } from '../src/desktop/client/js/actions-core.js';
import { submitComposer } from '../src/desktop/client/js/composer.js';
import { createComposerPicker } from '../src/desktop/client/js/composer-picker.js';
import { state } from '../src/desktop/client/js/state.js';
import {
  expandSnippets, insertSnippetToken, snippetMatches, snippetPreview, snippetTokenAtEnd,
} from '../src/desktop/client/js/snippets.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return node.children.map(textOf).join('');
  return String(node.textContent ?? '');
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
    }

    get firstChild() {
      return this.children[0] ?? null;
    }

    appendChild(child) {
      this.children.push(child);
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      return child;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    addEventListener(name, handler) {
      this.listeners.set(name, handler);
    }

    focus() {}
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

function replyProvider() {
  return () => ({
    async *stream() {
      yield { type: 'text', text: 'Fixture reply.' };
      yield { type: 'terminal' };
    },
  });
}

async function createPaths(t) {
  const root = await createScratch('nna-desktop-snippets-');
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1,
    persistence: 'durable',
    workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  return { root, projectDir, paths };
}

async function connect(t, paths) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory: replyProvider(), engineClass: TypedSessionEngine,
  });
  t.after(() => service.close());
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: service.auth.launchToken }),
  });
  assert.equal(exchanged.status, 200);
  const auth = await exchanged.json();
  const headers = {
    authorization: `Bearer ${auth.credential}`,
    'content-type': 'application/json',
    'x-nna-csrf': auth.csrfToken,
    origin: base,
  };
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const value = await response.json().catch(() => null);
    return { status: response.status, value };
  };
  return { service, base, headers, api };
}

test('snippet endpoints enforce auth, validation, persistence, restart, and change events', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const unauthenticated = await fetch(`${first.base}/api/snippets`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await first.api('DELETE', '/api/snippets')).status, 405);
  assert.equal((await first.api('GET', '/api/snippets/snp_missing')).status, 405);
  const empty = await first.api('GET', '/api/snippets');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.value.snippets, []);
  const invalidBodies = [
    {}, { name: 'review' }, { content: 'Body' }, { name: 'review', content: 'Body', extra: true },
    { name: '', content: 'Body' }, { name: 'bad name', content: 'Body' }, { name: `a${'b'.repeat(64)}`, content: 'Body' },
    { name: 'review', content: '   ' }, { name: 'review', content: 'x'.repeat(8001) },
    { name: 'review', content: 'Body', description: 'd'.repeat(161) },
    { name: 'review', content: 'Body\u0000' }, { name: 'review', content: 7 },
  ];
  for (const body of invalidBodies) {
    const response = await first.api('POST', '/api/snippets', body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_snippet_invalid');
  }
  const created = await first.api('POST', '/api/snippets', {
    name: ' Review ',
    description: '  Review checklist ',
    content: 'Check scope, tests, and gates.\nReport evidence.',
  });
  assert.equal(created.status, 201);
  assert.match(created.value.snippet.id, /^snp_/u);
  assert.equal(created.value.snippet.name, 'Review');
  assert.equal(created.value.snippet.description, 'Review checklist');
  assert.equal(created.value.snippets.length, 1);
  assert.equal(first.service.eventBus.events.at(-1).type, 'snippets.changed');
  const snippetId = created.value.snippet.id;
  const duplicate = await first.api('POST', '/api/snippets', { name: 'review', content: 'Other' });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.value.error.code, 'desktop_snippet_exists');
  for (const body of [{}, { name: 'x', extra: true }, { description: 'd'.repeat(161) }, { content: '' }]) {
    const response = await first.api('PATCH', `/api/snippets/${snippetId}`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_snippet_invalid');
  }
  const missingPatch = await first.api('PATCH', '/api/snippets/snp_missing', { content: 'Body' });
  assert.equal(missingPatch.status, 404);
  assert.equal(missingPatch.value.error.code, 'desktop_snippet_missing');
  const updated = await first.api('PATCH', `/api/snippets/${snippetId}`, {
    name: 'Release-check', description: 'Release flow', content: 'Run tests then gates.',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.snippet.name, 'Release-check');
  assert.equal(updated.value.snippet.content, 'Run tests then gates.');
  assert.equal(updated.value.snippets[0].name, 'Release-check');
  const second = await first.api('POST', '/api/snippets', { name: 'Triage', content: 'Summarize failures.' });
  const secondId = second.value.snippet.id;
  const conflict = await first.api('PATCH', `/api/snippets/${secondId}`, { name: 'release-check' });
  assert.equal(conflict.status, 409);
  await first.service.close();
  const restarted = await connect(t, paths);
  const listed = await restarted.api('GET', '/api/snippets');
  assert.deepEqual(listed.value.snippets.map((item) => [item.name, item.content]), [
    ['Release-check', 'Run tests then gates.'],
    ['Triage', 'Summarize failures.'],
  ]);
  const stored = JSON.parse(await readFile(paths.desktopSnippets, 'utf8'));
  assert.equal(stored.version, 1);
  assert.equal(stored.snippets.length, 2);
  const removed = await restarted.api('DELETE', `/api/snippets/${snippetId}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.value.removed.id, snippetId);
  assert.deepEqual(removed.value.snippets.map((item) => item.id), [secondId]);
  const removedAgain = await restarted.api('DELETE', `/api/snippets/${snippetId}`);
  assert.equal(removedAgain.status, 404);
  assert.equal(removedAgain.value.error.code, 'desktop_snippet_missing');
});

test('snippet store bounds counts, rejects corrupt files, and validates stored entries', async (t) => {
  const root = await createScratch('nna-desktop-snippet-store-');
  t.after(() => disposeScratch(root));
  const snippetsPath = join(root, 'snippets.json');
  const empty = await new DesktopSnippetStore({ path: snippetsPath }).initialize();
  assert.deepEqual(empty.list(), []);
  const many = Array.from({ length: 100 }, (_, index) => ({
    id: `snp_${index}`, name: `snippet-${index}`, description: '', content: `Body ${index}`,
    createdAt: 1, updatedAt: 1,
  }));
  await writeFile(snippetsPath, JSON.stringify({ version: 1, snippets: many }));
  const full = await new DesktopSnippetStore({ path: snippetsPath }).initialize();
  assert.equal(full.list().length, 100);
  await assert.rejects(() => full.create({ name: 'overflow', content: 'Body' }), { code: 'desktop_snippet_capacity' });
  await assert.rejects(() => full.update('snp_missing', { content: 'Body' }), { code: 'desktop_snippet_missing' });
  const same = await full.update('snp_0', { name: 'snippet-0', content: 'Body 0' });
  assert.equal(same.id, 'snp_0');
  await writeFile(snippetsPath, '{ not json');
  await assert.rejects(() => new DesktopSnippetStore({ path: snippetsPath }).initialize(), { code: 'desktop_snippets_invalid' });
  await writeFile(snippetsPath, JSON.stringify({ version: 1, snippets: [{ id: 'bad id', name: 'x', content: 'y' }] }));
  await assert.rejects(() => new DesktopSnippetStore({ path: snippetsPath }).initialize(), { code: 'desktop_snippets_invalid' });
  await writeFile(snippetsPath, JSON.stringify({
    version: 1,
    snippets: [
      { id: 'snp_a', name: 'Same', content: 'One' },
      { id: 'snp_b', name: 'same', content: 'Two' },
    ],
  }));
  await assert.rejects(() => new DesktopSnippetStore({ path: snippetsPath }).initialize(), { code: 'desktop_snippets_invalid' });
  await writeFile(snippetsPath, 'x'.repeat(1_048_577));
  await assert.rejects(() => new DesktopSnippetStore({ path: snippetsPath }).initialize(), { code: 'desktop_snippets_invalid' });
});

test('snippet helpers detect triggers, filter, insert, and expand once with bounds', () => {
  assert.equal(snippetTokenAtEnd('plain text'), null);
  assert.deepEqual(snippetTokenAtEnd('Please #rev'), { query: 'rev', start: 7 });
  assert.deepEqual(snippetTokenAtEnd('Start\n#'), { query: '', start: 6 });
  assert.equal(snippetTokenAtEnd('mail@example#tag'), null);
  assert.deepEqual(snippetTokenAtEnd('#a #b-c'), { query: 'b-c', start: 3 });
  const snippets = [
    { id: 'a', name: 'review', description: 'Code review', content: 'Review $1 and #other.' },
    { id: 'b', name: 'release', description: 'Release checks', content: 'Run release checks.' },
    { id: 'c', name: 'revise', description: 'Revise text', content: 'Revise the text.' },
  ];
  assert.deepEqual(snippetMatches(snippets, 'rev').map((item) => item.name), ['review', 'revise']);
  assert.deepEqual(snippetMatches(snippets, 'CHECK').map((item) => item.name), ['release']);
  assert.equal(snippetMatches(snippets, '').length, 3);
  const many = Array.from({ length: 20 }, (_, index) => ({ name: `item-${index}`, content: 'Body' }));
  assert.equal(snippetMatches(many, 'item').length, 8);
  assert.equal(insertSnippetToken('Please #rev', 7, 'review'), 'Please #review ');
  assert.equal(insertSnippetToken('#x', 0, 'name'), '#name ');
  assert.deepEqual(snippetTokenAtEnd('Say "#re'), { query: 're', start: 5 });
  assert.equal(expandSnippets('Please #review this', snippets), 'Please Review $1 and #other. this');
  assert.equal(expandSnippets('#REVIEW #release', snippets), 'Review $1 and #other. Run release checks.');
  assert.equal(
    expandSnippets('Say "#review" and \'#release\'', snippets),
    'Say "Review $1 and #other." and \'Run release checks.\'',
  );
  assert.equal(expandSnippets('#unknown and mail@x#review', snippets), '#unknown and mail@x#review');
  const repeated = Array.from({ length: 20 }, () => '#review').join(' ');
  const expanded = expandSnippets(repeated, snippets);
  assert.equal(expanded.split('Review $1 and #other.').length - 1, 16);
  assert.equal(expanded.endsWith('#review'), true);
  assert.equal(snippetPreview('  one\n two  ', 20), 'one two');
  assert.equal(snippetPreview('abcdefghij', 5), 'abcd…');
});

test('composer picker drives snippet and skill completion keyboard behavior', () => {
  const dom = createFakeDom();
  try {
    const app = {
      state: {
        composer: {
          skills: [
            { id: 'troubleshoot', description: 'Diagnose a session' },
            { id: 'review', description: 'Review changes' },
          ],
        },
        snippets: [
          { id: 'snp_a', name: 'checklist', description: 'Build checklist', content: 'Check tests.' },
          { id: 'snp_b', name: 'release', description: '', content: 'Run release checks.' },
        ],
      },
    };
    const menu = document.createElement('div');
    menu.dataset.open = 'false';
    const textarea = {
      value: '',
      focused: 0,
      focus() {
        this.focused += 1;
      },
    };
    let draft = '';
    const picker = createComposerPicker(app, menu, textarea, (value) => {
      draft = value;
    });
    const keyEvent = (key, extra = {}) => ({
      key,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...extra,
    });
    const rows = () => menu.children.filter((child) => String(child.className).includes('slash-item'));

    assert.equal(picker.isOpen(), false);
    assert.equal(picker.keydown(keyEvent('ArrowDown')), false);
    assert.equal(picker.keydown(keyEvent('Enter')), false);
    textarea.value = 'Please #';
    picker.update();
    assert.equal(picker.isOpen(), true);
    assert.equal(textOf(menu).includes('Snippets'), true);
    assert.deepEqual(rows().map((row) => textOf(row).includes('#checklist')), [true, false]);
    assert.equal(rows().length, 2);
    assert.equal(rows()[0].className.includes('active'), true);
    assert.equal(picker.keydown(keyEvent('a')), false);
    assert.equal(picker.keydown(keyEvent('Enter', { shiftKey: true })), false);
    assert.equal(picker.keydown(keyEvent('Enter', { isComposing: true })), false);
    assert.equal(picker.isOpen(), true);
    const down = keyEvent('ArrowDown');
    assert.equal(picker.keydown(down), true);
    assert.equal(down.defaultPrevented, true);
    assert.equal(rows()[1].className.includes('active'), true);
    assert.equal(picker.keydown(keyEvent('ArrowUp')), true);
    assert.equal(rows()[0].className.includes('active'), true);
    assert.equal(picker.keydown(keyEvent('ArrowUp')), true);
    assert.equal(rows()[1].className.includes('active'), true);
    const escape = keyEvent('Escape');
    assert.equal(picker.keydown(escape), true);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(picker.isOpen(), false);
    assert.equal(textarea.value, 'Please #');

    textarea.value = 'Please #ch';
    picker.update();
    assert.equal(textOf(menu).includes('Snippets'), true);
    assert.equal(rows().length, 1);
    const enter = keyEvent('Enter');
    assert.equal(picker.keydown(enter), true);
    assert.equal(enter.defaultPrevented, true);
    assert.equal(textarea.value, 'Please #checklist ');
    assert.equal(draft, 'Please #checklist ');
    assert.equal(textarea.focused, 1);
    assert.equal(picker.isOpen(), false);

    textarea.value = 'Please #zzz';
    picker.update();
    assert.equal(picker.isOpen(), true);
    assert.equal(textOf(menu).includes('No matching snippets'), true);
    assert.equal(rows().length, 0);
    assert.equal(picker.keydown(keyEvent('Enter')), false);
    assert.equal(picker.keydown(keyEvent('Escape')), true);
    assert.equal(picker.isOpen(), false);

    textarea.value = '/tr';
    picker.update();
    assert.equal(picker.isOpen(), true);
    assert.equal(textOf(menu).includes('Skills'), true);
    assert.equal(rows().length, 1);
    assert.equal(textOf(rows()[0]).includes('/troubleshoot'), true);
    assert.equal(picker.keydown(keyEvent('ArrowDown')), true);
    assert.equal(rows()[0].className.includes('active'), true);
    const skillEnter = keyEvent('Enter');
    assert.equal(picker.keydown(skillEnter), true);
    assert.equal(textarea.value, '/troubleshoot ');
    assert.equal(draft, '/troubleshoot ');
    assert.equal(textarea.focused, 2);
    assert.equal(picker.isOpen(), false);

    textarea.value = '/re';
    picker.update();
    rows()[0].listeners.get('click')();
    assert.equal(textarea.value, '/review ');
    assert.equal(draft, '/review ');

    textarea.value = '/';
    picker.update();
    assert.equal(rows().length, 2);
    assert.equal(rows()[0].className.includes('active'), true);
    assert.equal(picker.keydown(keyEvent('ArrowDown')), true);
    assert.equal(rows()[1].className.includes('active'), true);
    assert.equal(picker.keydown(keyEvent('ArrowUp')), true);
    assert.equal(rows()[0].className.includes('active'), true);
  } finally {
    dom.restore();
  }
});

test('composer submit and new-session send expand snippets before ingress', async () => {
  const prior = {
    snippets: state.snippets, newSession: state.newSession, selectedId: state.selectedId,
    sessionData: state.sessionData, modes: state.composer.modes,
    drafts: state.composer.drafts, attachments: state.composer.attachments,
  };
  const toasts = [];
  try {
    state.snippets = [{ id: 'snp_review', name: 'review', description: '', content: 'Review scope.' }];
    state.sessionData = new Map([['ses_chat', { status: 'idle' }]]);
    state.composer.modes = new Map([['ses_chat', 'steer']]);
    const sent = [];
    const chatApp = {
      state,
      actions: {
        sendPrompt: async (sessionId, content) => sent.push(['send', sessionId, content]),
        toast: (message, tone = 'neutral') => toasts.push({ message, tone }),
      },
    };
    await submitComposer(chatApp, 'ses_chat', { value: 'Please #review it' }, { disabled: false });
    assert.deepEqual(sent, [['send', 'ses_chat', 'Please Review scope. it']]);
    state.sessionData = new Map();
    state.composer.drafts = new Map([['ses_draft', '#review please']]);
    state.composer.attachments = new Map();
    state.selectedId = null;
    state.newSession = {
      id: 'ses_draft', session: { id: 'ses_draft', destination: { kind: 'chats' } }, goal: '', sending: false,
    };
    const posted = [];
    const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
    const landingApp = {
      state, actions, renderCenterView: () => {}, renderAll: () => {},
      api: {
        async put() {
          throw new Error('unexpected goal write');
        },
        async post(path, body) {
          posted.push([path, body]);
          return {};
        },
      },
    };
    installNewSessionSendAction(landingApp, actions);
    await actions.sendNewSession();
    assert.equal(posted.length, 1);
    assert.equal(posted[0][0], '/api/sessions/ses_draft/prompt');
    assert.equal(posted[0][1].content, 'Review scope. please');
    assert.equal(state.newSession, null);
    assert.deepEqual(toasts, []);
  } finally {
    state.snippets = prior.snippets;
    state.newSession = prior.newSession;
    state.selectedId = prior.selectedId;
    state.sessionData = prior.sessionData;
    state.composer.modes = prior.modes;
    state.composer.drafts = prior.drafts;
    state.composer.attachments = prior.attachments;
  }
});

test('client snippet actions map to snippet endpoints, update state, and report failures', async () => {
  const prior = {
    snippets: state.snippets, dialogs: state.dialogs,
    settingsUi: state.settingsUi.snippets,
  };
  const calls = [];
  const toasts = [];
  let rendered = 0;
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  state.snippets = [];
  state.dialogs = { type: 'settings', tab: 'snippets' };
  state.settingsUi.snippets = { editingId: null, form: null, error: null, confirmDeleteId: null, busy: false };
  let serverSnippets = [];
  const app = {
    state,
    api: {
      async get(path) {
        calls.push(['get', path]);
        return { snippets: serverSnippets };
      },
      async post(path, body) {
        calls.push(['post', path, body]);
        if (body.name === 'Duplicate') throw new Error('a snippet with that name already exists');
        const snippet = { id: 'snp_alpha', ...body, createdAt: 1, updatedAt: 1 };
        serverSnippets = [snippet];
        return { snippet, snippets: serverSnippets };
      },
      async patch(path, body) {
        calls.push(['patch', path, body]);
        serverSnippets = serverSnippets.map((item) => (item.id === 'snp_alpha' ? { ...item, ...body } : item));
        return { snippet: serverSnippets[0], snippets: serverSnippets };
      },
      async delete(path) {
        calls.push(['delete', path]);
        serverSnippets = [];
        return { removed: { id: 'snp_alpha' }, snippets: serverSnippets };
      },
    },
    actions,
    renderDialogs: () => { rendered += 1; },
  };
  installSnippetActions(app, actions);
  try {
    await actions.refreshSnippets();
    assert.equal(state.snippets.length, 0);
    actions.openSnippetEditor(null);
    assert.equal(state.settingsUi.snippets.form.name, '');
    await actions.saveSnippet();
    assert.equal(state.settingsUi.snippets.error, 'Snippet name must be 1-64 letters, digits, underscores, or hyphens.');
    actions.setSnippetFormField('name', 'review');
    actions.setSnippetFormField('description', 'Review checklist');
    actions.setSnippetFormField('content', 'Check scope and tests.');
    await actions.saveSnippet();
    assert.deepEqual(calls.at(-1), ['post', '/api/snippets', {
      name: 'review', description: 'Review checklist', content: 'Check scope and tests.',
    }]);
    assert.equal(state.snippets.length, 1);
    assert.equal(state.settingsUi.snippets.form, null);
    assert.deepEqual(toasts.at(-1), { message: 'Snippet created.', tone: 'neutral' });
    actions.openSnippetEditor('snp_alpha');
    assert.equal(state.settingsUi.snippets.editingId, 'snp_alpha');
    actions.setSnippetFormField('content', 'Updated body.');
    await actions.saveSnippet();
    assert.deepEqual(calls.at(-1), ['patch', '/api/snippets/snp_alpha', {
      name: 'review', description: 'Review checklist', content: 'Updated body.',
    }]);
    assert.equal(state.snippets[0].content, 'Updated body.');
    assert.deepEqual(toasts.at(-1), { message: 'Snippet updated.', tone: 'neutral' });
    actions.openSnippetEditor(null);
    actions.setSnippetFormField('name', 'Duplicate');
    actions.setSnippetFormField('content', 'Body');
    await actions.saveSnippet();
    assert.equal(state.settingsUi.snippets.error, 'a snippet with that name already exists');
    assert.notEqual(state.settingsUi.snippets.form, null);
    actions.closeSnippetEditor();
    actions.confirmDeleteSnippet('snp_alpha');
    assert.equal(state.settingsUi.snippets.confirmDeleteId, 'snp_alpha');
    await actions.deleteSnippet('snp_alpha');
    assert.deepEqual(calls.at(-1), ['delete', '/api/snippets/snp_alpha']);
    assert.deepEqual(state.snippets, []);
    assert.equal(state.settingsUi.snippets.confirmDeleteId, null);
    assert.deepEqual(toasts.at(-1), { message: 'Snippet deleted.', tone: 'neutral' });
    assert.ok(rendered > 0);
  } finally {
    state.snippets = prior.snippets;
    state.dialogs = prior.dialogs;
    state.settingsUi.snippets = prior.settingsUi;
  }
});
