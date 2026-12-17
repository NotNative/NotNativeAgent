// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readCodeWrapState, renderMarkdown, saveCodeWrapState,
} from '../src/desktop/client/js/markdown.js';
import { handleTranscriptClick, toggleCodeWrap } from '../src/desktop/client/js/message-actions.js';

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

function withWindowStorage(t, storage) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: storage ? { localStorage: storage } : undefined,
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
    else delete globalThis.window;
  });
}

function fakeClassList(initial = []) {
  const names = new Set(initial);
  return {
    add(name) { names.add(name); },
    remove(name) { names.delete(name); },
    contains(name) { return names.has(name); },
  };
}

test('markdown links bare addresses safely and leaves code untouched', () => {
  const source = [
    'See https://example.com/docs?a=1&b=2. Or [docs](https://example.com/x) and <https://example.org/y>.',
    'Try github.com/openchamber/openchamber, localhost:5173/app, and www.example.com/test).',
    'Not javascript:alert(1) or [bad](javascript:alert(1)).',
    'Inline `https://in.code/x` stays code.',
    '',
    '```',
    'https://fenced.example/x',
    '```',
  ].join('\n');
  const html = renderMarkdown(source);
  assert.match(html, /<a href="https:\/\/example\.com\/docs\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/docs\?a=1&amp;b=2<\/a>\./u);
  assert.match(html, /<a href="https:\/\/example\.com\/x" target="_blank" rel="noopener noreferrer">docs<\/a>/u);
  assert.match(html, /<a href="https:\/\/example\.org\/y" target="_blank" rel="noopener noreferrer">https:\/\/example\.org\/y<\/a>/u);
  assert.match(html, /<a href="https:\/\/github\.com\/openchamber\/openchamber" target="_blank" rel="noopener noreferrer">github\.com\/openchamber\/openchamber<\/a>/u);
  assert.match(html, /<a href="http:\/\/localhost:5173\/app" target="_blank" rel="noopener noreferrer">localhost:5173\/app<\/a>/u);
  assert.match(html, /<a href="https:\/\/www\.example\.com\/test" target="_blank" rel="noopener noreferrer">www\.example\.com\/test<\/a>\)/u);
  assert.doesNotMatch(html, /href="javascript:/u);
  assert.match(html, /javascript:alert\(1\)/u);
  assert.match(html, /\[bad\]\(javascript:alert\(1\)\)/u);
  assert.match(html, /<code>https:\/\/in\.code\/x<\/code>/u);
  const fenced = /<pre><code>([\s\S]*?)<\/code><\/pre>/u.exec(html);
  assert.equal(fenced?.[1], 'https://fenced.example/x');
  assert.doesNotMatch(fenced?.[1] ?? '', /<a /u);
  const anchors = html.match(/<a /gu) ?? [];
  assert.equal(anchors.length, 6);
  const strong = renderMarkdown('**bold** and *em* and `code` and [link](https://example.com/a)');
  assert.match(strong, /<strong>bold<\/strong>/u);
  assert.match(strong, /<em>em<\/em>/u);
  assert.match(strong, /<code>code<\/code>/u);
  assert.match(strong, /<a href="https:\/\/example\.com\/a"/u);
});

test('code block wrap preference renders, toggles, and survives denied storage', async (t) => {
  const storage = memoryStorage();
  withWindowStorage(t, storage);
  assert.equal(readCodeWrapState(), false);
  const initial = renderMarkdown('```js\nconst long = 1;\n```');
  assert.match(initial, /class="md-code-block"/u);
  assert.match(initial, /class="md-code-wrap"[^>]*aria-pressed="false"[^>]*>Wrap<\/button>/u);
  assert.match(initial, /class="md-code-copy"/u);

  const block = { classList: fakeClassList() };
  const button = {
    classList: fakeClassList(), attributes: {},
    closest(selector) { return selector === '.md-code-block' ? block : null; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
  };
  const event = { target: { closest: (selector) => (selector === '.md-code-wrap' ? button : null) } };
  assert.equal(await handleTranscriptClick(event), true);
  assert.equal(block.classList.contains('wrapped'), true);
  assert.equal(button.classList.contains('active'), true);
  assert.equal(button.attributes['aria-pressed'], 'true');
  assert.equal(button.attributes['aria-label'], 'Unwrap long lines');
  assert.equal(storage.getItem('nna.desktop.markdown.codeWrap'), 'true');
  const wrapped = renderMarkdown('```js\nconst long = 1;\n```');
  assert.match(wrapped, /class="md-code-block wrapped"/u);
  assert.match(wrapped, /class="md-code-wrap"[^>]*aria-pressed="true"[^>]*>Wrap<\/button>/u);

  assert.equal(await handleTranscriptClick(event), true);
  assert.equal(block.classList.contains('wrapped'), false);
  assert.equal(button.attributes['aria-pressed'], 'false');
  assert.equal(button.attributes['aria-label'], 'Wrap long lines');
  assert.equal(storage.getItem('nna.desktop.markdown.codeWrap'), 'false');

  const rejecting = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
  };
  assert.equal(readCodeWrapState(rejecting), false);
  assert.doesNotThrow(() => saveCodeWrapState(true, rejecting));
  assert.equal(await handleTranscriptClick(event, { storage: rejecting }), true);
  assert.equal(await handleTranscriptClick({ target: { closest: () => null } }), false);
  assert.equal(toggleCodeWrap({ closest: () => null }), false);
});
