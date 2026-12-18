// SPDX-License-Identifier: Apache-2.0
const PLACEHOLDER = '\u0000CODE';
const WRAP_STORAGE_KEY = 'nna.desktop.markdown.codeWrap';
export const MARKDOWN_CACHE_LIMIT = 300;
const MARKDOWN_CACHE_MAX_CHARS = 64000;
// Why: long transcripts re-render live turns on each stream update; bounded caching keeps earlier markdown parsing off the hot path.
const markdownCache = new Map();
const BARE_DOMAIN_RE = /(?<![A-Za-z0-9@/=.\\-])((?:www\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:com|org|net|io|dev|ai|ua)(?::\d{1,5})?(?:[/?#](?:[^\s<>&]|&amp;)*)?)/gu;
const BARE_LOOPBACK_RE = /(?<![A-Za-z0-9@/=.\\-])((?:localhost|127\.0\.0\.1):\d{1,5}(?:[/?#](?:[^\s<>&]|&amp;)*)?)/gu;
const BARE_HTTP_RE = /https?:\/\/(?:[^\s<>&]|&amp;)+/gu;

function defaultStorage() {
  try {
    if (typeof window !== 'undefined' && window?.localStorage) return window.localStorage;
  } catch {
    // Why: privacy modes can deny storage access; wrap preference is a view convenience only.
    return null;
  }
  return null;
}

export function readCodeWrapState(storage = defaultStorage()) {
  if (!storage) return false;
  try {
    return storage.getItem(WRAP_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveCodeWrapState(wrapped, storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.setItem(WRAP_STORAGE_KEY, wrapped === true ? 'true' : 'false');
  } catch {
    // Why: quota or privacy denial must not block the wrap toggle.
  }
}

export function markdownCacheSize() {
  return markdownCache.size;
}

export function clearMarkdownCache() {
  markdownCache.clear();
}

export function renderMarkdown(source) {
  const text = typeof source === 'string' ? source.replace(/\r\n/gu, '\n') : '';
  if (!text) return '';
  const wrapped = readCodeWrapState();
  const cacheKey = `${wrapped ? 'wrapped' : 'plain'}:${text}`;
  const cacheable = text.length <= MARKDOWN_CACHE_MAX_CHARS;
  if (cacheable && markdownCache.has(cacheKey)) {
    const hit = markdownCache.get(cacheKey);
    markdownCache.delete(cacheKey);
    markdownCache.set(cacheKey, hit);
    return hit;
  }
  const { lines, blocks } = extractFences(text, wrapped);
  const html = restorePlaceholders(renderBlocks(lines, blocks), blocks);
  if (cacheable) {
    markdownCache.set(cacheKey, html);
    while (markdownCache.size > MARKDOWN_CACHE_LIMIT) {
      markdownCache.delete(markdownCache.keys().next().value);
    }
  }
  return html;
}

function extractFences(text, wrapped) {
  const lines = text.split('\n');
  const blocks = [];
  const output = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (/^```/u.test(line.trim())) {
      const language = line.trim().slice(3).trim().slice(0, 32);
      const body = [];
      index += 1;
      while (index < lines.length && !/^```/u.test(lines[index].trim())) {
        body.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      const token = `${PLACEHOLDER}${blocks.length}\u0000`;
      const label = wrapped ? 'Unwrap long lines' : 'Wrap long lines';
      const head = `<div class="md-code-head"><span class="md-code-lang">${escapeHtml(language || 'text')}</span>`
        + `<div class="md-code-actions"><button type="button" class="md-code-wrap" data-wrap-code="true" aria-label="${label}" title="${label}" aria-pressed="${wrapped ? 'true' : 'false'}">Wrap</button>`
        + '<button type="button" class="md-code-copy" data-copy-code="true" aria-label="Copy code" title="Copy code">Copy</button></div></div>';
      blocks.push(`<div class="md-code-block${wrapped ? ' wrapped' : ''}">${head}<pre><code>${escapeHtml(body.join('\n'))}</code></pre></div>`);
      output.push(token);
      continue;
    }
    output.push(line);
    index += 1;
  }
  return { lines: output, blocks };
}

function renderBlocks(lines, blocks) {
  const html = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.startsWith(PLACEHOLDER)) {
      html.push(line);
      index += 1;
      continue;
    }
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/u.exec(line);
    if (heading) {
      const level = heading[1].length + 1;
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }
    if (/^\s*(?:---+|\*\*\*+)\s*$/u.test(line)) {
      html.push('<hr>');
      index += 1;
      continue;
    }
    if (isTableStart(lines, index)) {
      const table = parseTable(lines, index);
      html.push(table.html);
      index = table.nextIndex;
      continue;
    }
    if (/^\s*[-*+]\s+/u.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*[-*+]\s+/u.test(lines[index])) {
        items.push(`<li>${inline(lines[index].replace(/^\s*[-*+]\s+/u, ''))}</li>`);
        index += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\s*\d+[.)]\s+/u.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/u.test(lines[index])) {
        items.push(`<li>${inline(lines[index].replace(/^\s*\d+[.)]\s+/u, ''))}</li>`);
        index += 1;
      }
      html.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    if (/^\s*>\s?/u.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s*>\s?/u.test(lines[index])) {
        quote.push(inline(lines[index].replace(/^\s*>\s?/u, '')));
        index += 1;
      }
      html.push(`<blockquote>${quote.join('<br>')}</blockquote>`);
      continue;
    }
    const paragraph = [];
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index]) && !isTableStart(lines, index)) {
      paragraph.push(inline(lines[index]));
      index += 1;
    }
    if (paragraph.length > 0) html.push(`<p>${paragraph.join('<br>')}</p>`);
    else {
      html.push(`<p>${inline(lines[index])}</p>`);
      index += 1;
    }
  }
  return html.join('');
}

function isBlockStart(line) {
  return line.startsWith(PLACEHOLDER) || /^(#{1,4})\s+/u.test(line)
    || /^\s*[-*+]\s+/u.test(line) || /^\s*\d+[.)]\s+/u.test(line)
    || /^\s*>\s?/u.test(line) || /^\s*(?:---+|\*\*\*+)\s*$/u.test(line);
}

function isTableStart(lines, index) {
  if (index + 1 >= lines.length) return false;
  const header = lines[index];
  if (!header.includes('|')) return false;
  const delimiters = splitTableRow(lines[index + 1]);
  if (!isTableDelimiterRow(lines[index + 1], delimiters)) return false;
  return splitTableRow(header).length === delimiters.length;
}

function isTableDelimiterRow(line, cells) {
  if (!line.includes('|') || cells.length === 0) return false;
  return cells.every((cell) => /^:?-{1,}:?$/u.test(cell.trim()));
}

function splitTableRow(line) {
  let trimmed = String(line ?? '').trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let current = '';
  for (let position = 0; position < trimmed.length; position += 1) {
    const character = trimmed[position];
    if (character === '\\' && trimmed[position + 1] === '|') {
      current += '|';
      position += 1;
      continue;
    }
    if (character === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

function tableAlignment(cell) {
  const trimmed = cell.trim();
  const left = trimmed.startsWith(':');
  const right = trimmed.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function parseTable(lines, index) {
  const headers = splitTableRow(lines[index]);
  const alignments = splitTableRow(lines[index + 1]).map(tableAlignment);
  const rows = [];
  let cursor = index + 2;
  while (cursor < lines.length && lines[cursor].trim() && lines[cursor].includes('|') && !isBlockStart(lines[cursor])) {
    const cells = splitTableRow(lines[cursor]);
    rows.push(headers.map((_, column) => cells[column] ?? ''));
    cursor += 1;
  }
  const cell = (tag, value, column) => {
    const alignment = alignments[column];
    const className = alignment ? ` class="align-${alignment}"` : '';
    const attrs = tag === 'th' ? ' scope="col"' : '';
    return `<${tag}${className}${attrs}>${inline(value)}</${tag}>`;
  };
  const head = `<thead><tr>${headers.map((value, column) => cell('th', value, column)).join('')}</tr></thead>`;
  const body = rows.length > 0
    ? `<tbody>${rows.map((cells) => `<tr>${cells.map((value, column) => cell('td', value, column)).join('')}</tr>`).join('')}</tbody>`
    : '';
  const headBar = '<div class="md-table-head"><span class="md-table-label">Table</span>'
    + '<div class="md-code-actions"><button type="button" class="md-table-copy" data-copy-table="true" aria-label="Copy table" title="Copy table as TSV">Copy</button></div></div>';
  const html = `<div class="md-table-block">${headBar}<div class="md-table-wrap" tabindex="0" role="region" aria-label="Table"><table>${head}${body}</table></div></div>`;
  return { html, nextIndex: cursor };
}

function inline(value) {
  const codes = [];
  let text = String(value).replace(/`([^`\n]+)`/gu, (_, code) => {
    const token = `${PLACEHOLDER}I${codes.length}\u0000`;
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return token;
  });
  text = escapeHtml(text);
  text = text.replace(/\*\*([^*]+)\*\*/gu, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/gu, '$1<em>$2</em>');
  text = linkifyInline(text);
  for (let index = 0; index < codes.length; index += 1) {
    text = text.replace(`${PLACEHOLDER}I${index}\u0000`, codes[index]);
  }
  return text;
}

function linkifyInline(text) {
  const links = [];
  const emit = (href, label) => {
    const token = `${PLACEHOLDER}L${links.length}\u0000`;
    links.push(`<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    return token;
  };
  let output = text.replace(/&lt;(https?:\/\/[^\s]+?)&gt;/gu, (_, url) => emit(url, url));
  output = output.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gu, (_, label, url) => emit(url, label));
  output = output.replace(BARE_HTTP_RE, (match) => {
    const { url, trailing } = splitUrlTrailing(match);
    return `${emit(url, url)}${trailing}`;
  });
  output = output.replace(BARE_LOOPBACK_RE, (match) => {
    const { url, trailing } = splitUrlTrailing(match);
    return `${emit(`http://${url}`, url)}${trailing}`;
  });
  output = output.replace(BARE_DOMAIN_RE, (match) => {
    const { url, trailing } = splitUrlTrailing(match);
    return `${emit(`https://${url}`, url)}${trailing}`;
  });
  for (let index = 0; index < links.length; index += 1) {
    output = output.replace(`${PLACEHOLDER}L${index}\u0000`, links[index]);
  }
  return output;
}

function splitUrlTrailing(value) {
  let url = value;
  let trailing = '';
  let changed = true;
  while (changed && url.length > 0) {
    changed = false;
    const last = url.at(-1);
    if (url.endsWith('&amp;') && last === ';') break;
    if ('.,;:!?'.includes(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      changed = true;
      continue;
    }
    if (last === ')' && countChar(url, ')') > countChar(url, '(')) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      changed = true;
      continue;
    }
    if (last === ']' && countChar(url, ']') > countChar(url, '[')) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      changed = true;
      continue;
    }
    if (last === '}' && countChar(url, '}') > countChar(url, '{')) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    }
  }
  return { url, trailing };
}

function countChar(value, character) {
  let count = 0;
  for (const entry of value) {
    if (entry === character) count += 1;
  }
  return count;
}

function restorePlaceholders(html, blocks) {
  let output = html;
  for (let index = 0; index < blocks.length; index += 1) {
    output = output.replace(`${PLACEHOLDER}${index}\u0000`, blocks[index]);
  }
  return output;
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}
