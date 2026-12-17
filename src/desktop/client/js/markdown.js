// SPDX-License-Identifier: Apache-2.0
const PLACEHOLDER = '\u0000CODE';

export function renderMarkdown(source) {
  const text = typeof source === 'string' ? source.replace(/\r\n/gu, '\n') : '';
  if (!text) return '';
  const { lines, blocks } = extractFences(text);
  const html = renderBlocks(lines, blocks);
  return restorePlaceholders(html, blocks);
}

function extractFences(text) {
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
      const head = `<div class="md-code-head"><span class="md-code-lang">${escapeHtml(language || 'text')}</span>`
        + '<button type="button" class="md-code-copy" data-copy-code="true" aria-label="Copy code" title="Copy code">Copy</button></div>';
      blocks.push(`<div class="md-code-block">${head}<pre><code>${escapeHtml(body.join('\n'))}</code></pre></div>`);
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
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index])) {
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
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gu, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  for (let index = 0; index < codes.length; index += 1) {
    text = text.replace(`${PLACEHOLDER}I${index}\u0000`, codes[index]);
  }
  return text;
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
