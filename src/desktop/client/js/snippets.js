// SPDX-License-Identifier: Apache-2.0
export const SNIPPET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

const MAX_PICKER_ITEMS = 8;
const MAX_EXPANSIONS = 16;
const HASHTAG_AT_END = /(?:^|[\s([{"'])#([A-Za-z0-9_-]*)$/u;
const HASHTAG_TOKEN = /(^|[\s([{"'])#([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?![A-Za-z0-9_-])/gu;

export function snippetTokenAtEnd(text) {
  if (typeof text !== 'string' || !text.includes('#')) return null;
  const match = HASHTAG_AT_END.exec(text);
  if (!match) return null;
  const tokenStart = match.index + match[0].length - 1 - match[1].length;
  return { query: match[1], start: tokenStart };
}

export function snippetMatches(snippets, query) {
  if (!Array.isArray(snippets)) return [];
  const needle = String(query ?? '').trim().toLowerCase();
  const matches = snippets.filter((snippet) => {
    if (!snippet || typeof snippet.name !== 'string') return false;
    const name = snippet.name.toLowerCase();
    const description = String(snippet.description ?? '').toLowerCase();
    return !needle || name.includes(needle) || description.includes(needle);
  });
  matches.sort((left, right) => {
    const leftName = left.name.toLowerCase();
    const rightName = right.name.toLowerCase();
    const leftPrefix = needle && leftName.startsWith(needle) ? 0 : 1;
    const rightPrefix = needle && rightName.startsWith(needle) ? 0 : 1;
    if (leftPrefix !== rightPrefix) return leftPrefix - rightPrefix;
    return leftName.localeCompare(rightName);
  });
  return matches.slice(0, MAX_PICKER_ITEMS);
}

export function insertSnippetToken(text, tokenStart, name) {
  const value = typeof text === 'string' ? text : '';
  const start = Number.isInteger(tokenStart) ? Math.max(0, Math.min(tokenStart, value.length)) : value.length;
  return `${value.slice(0, start)}#${name} `;
}

export function expandSnippets(text, snippets) {
  if (typeof text !== 'string') return '';
  if (!Array.isArray(snippets) || snippets.length === 0) return text;
  const byName = new Map();
  for (const snippet of snippets) {
    if (!snippet || typeof snippet.name !== 'string' || typeof snippet.content !== 'string') continue;
    byName.set(snippet.name.toLowerCase(), snippet.content);
  }
  if (byName.size === 0) return text;
  let expanded = 0;
  return text.replace(HASHTAG_TOKEN, (match, prefix, name) => {
    if (expanded >= MAX_EXPANSIONS) return match;
    const content = byName.get(name.toLowerCase());
    if (content === undefined) return match;
    expanded += 1;
    return `${prefix}${content}`;
  });
}

export function snippetPreview(content, maxLength = 160) {
  const flat = String(content ?? '').replace(/\s+/gu, ' ').trim();
  if (flat.length <= maxLength) return flat;
  return `${flat.slice(0, Math.max(0, maxLength - 1))}…`;
}
