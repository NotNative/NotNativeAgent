// SPDX-License-Identifier: Apache-2.0
import { sanitizeTerminal } from './terminal-adapter.js';

export function renderMarkdown(value, width, firstPrefix = '', continuationPrefix = '') {
  return renderMarkdownRows(value, width, firstPrefix, continuationPrefix).map((row) => row.text);
}

export function renderMarkdownRows(value, width, firstPrefix = '', continuationPrefix = '') {
  const source = asciiPresentation(sanitizeTerminal(value)).replaceAll('\r\n', '\n').replaceAll('\r', '\n').replace(/^\n+|\n+$/gu, '');
  const rows = [];
  let fenced = false;
  for (const raw of source.split('\n')) {
    const fence = /^\s*```\s*([^`]*)$/u.exec(raw);
    if (fence) {
      fenced = !fenced;
      if (fenced && fence[1].trim()) {
        const prefix = rows.length === 0 ? firstPrefix : continuationPrefix;
        rows.push(...typedRows(wrapTerminalLine(`[${fence[1].trim()}]`, width, prefix), 'code'));
      }
      continue;
    }
    const normalized = fenced ? `  ${raw.replaceAll('\t', '  ')}` : markdownLine(raw);
    const prefix = rows.length === 0 ? firstPrefix : continuationPrefix;
    // Why: providers may emit whitespace-only assistant content beside tool calls.
    // A decorative prefix (bullet, quote marker) on an empty line renders as an
    // orphaned marker row; indentation-only prefixes still render as blank lines.
    if (!fenced && normalized.trim().length === 0 && prefix.trim().length > 0) continue;
    const kind = fenced ? 'code' : markdownKind(raw);
    rows.push(...typedRows(wrapTerminalLine(normalized, width, prefix, hangingPrefix(continuationPrefix, normalized)), kind));
  }
  // Why: an entirely blank message must not synthesize a decorative marker row;
  // only indentation-only prefixes represent a renderable blank line.
  if (rows.length > 0) return rows;
  return firstPrefix.trim().length > 0 ? [] : [{ text: firstPrefix, kind: 'paragraph' }];
}

function typedRows(lines, kind) {
  return lines.map((text) => Object.freeze({ text, kind }));
}

const FENCE_LINE = /^\s*```\s*([^`]*)$/u;

/** Why: streaming re-renders must not re-parse the whole accumulated message on
 *  every frame. Rows for complete lines are cached monotonically at newline
 *  boundaries; each frame re-renders only the trailing incomplete line. The
 *  cache is keyed on the normalized source being a prefix of the new one, so
 *  any width change or shrink falls back to a full render. */
export function renderMarkdownRowsIncremental(cache, value, width, firstPrefix = '', continuationPrefix = '') {
  // Why: unlike the full renderer, trailing newlines are kept — they are the
  // line-boundary signal that lets complete-line rows be cached monotonically.
  const source = asciiPresentation(sanitizeTerminal(value)).replaceAll('\r\n', '\n').replaceAll('\r', '\n').replace(/^\n+/u, '');
  const cut = source.lastIndexOf('\n') + 1;
  const completeSource = source.slice(0, cut);
  // Why: trailing blank lines stay transient until real content follows them —
  // inside a fence the full renderer would trim them, so caching them would
  // diverge from a later re-render.
  const boundaryRun = /\n+$/u.exec(completeSource);
  const cacheSource = boundaryRun && boundaryRun[0].length > 1
    ? completeSource.slice(0, completeSource.length - boundaryRun[0].length + 1)
    : completeSource;
  const valid = cache && cache.width === width && completeSource.startsWith(cache.completeSource)
    && (cache.completeSource.length === 0 || cache.completeSource.endsWith('\n'));
  if (!valid) {
    cache = { width, completeSource: '', rows: Object.freeze([]), fenced: false };
  }
  const rows = [...cache.rows];
  let fenced = cache.fenced;
  // Why: the durable suffix stops at the retained cache boundary, not at the end
  // of the completed source — trailing blank lines the boundary run trimmed must
  // not become durable, or the next frame re-renders them and doubles them.
  const suffix = cacheSource.slice(cache.completeSource.length);
  // The message's first row alone carries the decorative first prefix (only
  // while no durable row exists yet); every appended row uses the continuation
  // prefix, exactly as a full re-render would.
  if (suffix.length > 0) {
    const lines = suffix.split('\n');
    lines.pop();
    for (const raw of lines) {
      const fence = FENCE_LINE.exec(raw);
      if (fence) {
        fenced = !fenced;
        if (fenced && fence[1].trim()) {
          const prefix = rows.length === 0 ? firstPrefix : continuationPrefix;
          rows.push(...typedRows(wrapTerminalLine(`[${fence[1].trim()}]`, width, prefix), 'code'));
        }
        continue;
      }
      const normalized = fenced ? `  ${raw.replaceAll('\t', '  ')}` : markdownLine(raw);
      const prefix = rows.length === 0 ? firstPrefix : continuationPrefix;
      if (!fenced && normalized.trim().length === 0 && prefix.trim().length > 0) continue;
      const kind = fenced ? 'code' : markdownKind(raw);
      rows.push(...typedRows(wrapTerminalLine(normalized, width, prefix, hangingPrefix(continuationPrefix, normalized)), kind));
    }
  }
  const durable = Object.freeze(rows.slice());
  // Everything past the durable boundary — trailing blank lines plus the still
  // streaming tail line — renders into the frame's output only, never into the
  // cache. A partial line that begins a possible fence marker is withheld
  // until the newline arrives: two backticks could still become three.
  const output = [...rows];
  // The blank lines between the durable boundary and the cache boundary render
  // into this frame only: they are empty by construction, so the decoration
  // rules of the transient renderer below never apply to them.
  const boundaryBlanks = completeSource.slice(cache.completeSource.length + suffix.length);
  if (boundaryBlanks.length > 0) {
    const prefix = rows.length === 0 ? firstPrefix : continuationPrefix;
    const blank = fenced ? '  ' : markdownLine('');
    if (!(fenced ? false : prefix.trim().length > 0)) {
      // One row per trimmed blank line: the boundary run kept exactly one of
      // the trailing newlines in the cache, so the rest are distinct lines.
      // One row per trimmed blank line: the boundary run kept exactly one of
      // the trailing newlines in the cache, so the rest are distinct lines.
      for (let index = 0; index < boundaryBlanks.length; index += 1) {
        output.push(...typedRows(wrapTerminalLine(blank, width, prefix), fenced ? 'code' : 'blank'));
      }
    }
  }
  const transient = source.slice(cacheSource.length);
  const transientCut = transient.lastIndexOf('\n') + 1;
  const transientLines = transient.slice(0, transientCut);
  const tail = transient.slice(transientCut);
  const renderTransientLine = (raw, isTail) => {
    const fence = FENCE_LINE.exec(raw);
    if (fence) {
      if (fence[1].trim()) {
        const prefix = durable.length === 0 ? firstPrefix : continuationPrefix;
        output.push(...typedRows(wrapTerminalLine(`[${fence[1].trim()}]`, width, prefix), 'code'));
      }
      return;
    }
    const normalized = fenced ? `  ${raw.replaceAll('\t', '  ')}` : markdownLine(raw);
    const prefix = durable.length === 0 ? firstPrefix : continuationPrefix;
    if (!fenced && normalized.trim().length === 0 && prefix.trim().length > 0) return;
    if (!isTail && !fenced && normalized.trim().length === 0) return;
    if (!fenced && isTail && normalized.trim().length === 0 && prefix.trim().length > 0) return;
    const kind = fenced ? 'code' : markdownKind(raw);
    output.push(...typedRows(wrapTerminalLine(normalized, width, prefix, hangingPrefix(continuationPrefix, normalized)), kind));
  };
  for (const raw of transientCut > 0 ? transientLines.slice(0, -1).split('\n') : []) {
    renderTransientLine(raw, false);
  }
  if (tail.length > 0 && !/^\s*`/u.test(tail)) renderTransientLine(tail, true);
  return {
    rows: output,
    cache: { width, completeSource: cacheSource, rows: durable, fenced },
  };
}

function markdownKind(raw) {
  if (raw.length === 0) return 'blank';
  if (/^\s{0,3}#{1,6}\s+/u.test(raw)) return 'heading';
  if (/^\s*>\s?/u.test(raw)) return 'quote';
  if (/^\s*(?:[-*+]\s+|\d+[.)]\s+|\[(?: |x|X)\]\s+)/u.test(raw)) return 'list';
  return 'paragraph';
}

function asciiPresentation(value) {
  return value
    .replace(/[•●○◦▪]/gu, '-')
    .replace(/[✓✔]/gu, 'OK')
    .replace(/[✗✘×]/gu, 'X')
    .replace(/[→⇒]/gu, '->')
    .replace(/[←⇐]/gu, '<-');
}

export function wrapTerminalLine(value, width, prefix = '', continuationPrefix = null) {
  const safeWidth = Math.max(1, width);
  const clean = sanitizeTerminal(value).replaceAll('\t', '  ');
  if (clean.length === 0) return [truncateTerminal(prefix, safeWidth)];
  const result = [];
  let remaining = clean;
  let currentPrefix = prefix;
  const nextPrefix = continuationPrefix ?? ' '.repeat(displayWidth(prefix));
  while (remaining.length > 0) {
    const firstWidth = Math.min(safeWidth, Math.max(1, displayWidth(String.fromCodePoint(remaining.codePointAt(0)))));
    currentPrefix = truncateTerminal(currentPrefix, safeWidth - firstWidth);
    const room = Math.max(1, safeWidth - displayWidth(currentPrefix));
    const split = splitAtWidth(remaining, room);
    result.push(`${currentPrefix}${split.head}`);
    remaining = split.tail.replace(/^\s+/u, '');
    currentPrefix = nextPrefix;
  }
  return result;
}

export function wrapIndentedTerminalLine(value, width) {
  const clean = sanitizeTerminal(value).replaceAll('\t', '  ');
  const indentation = /^\s*/u.exec(clean)?.[0] ?? '';
  const content = clean.slice(indentation.length);
  // Activity rows use a status glyph, tool name, and optional target. Hang
  // wrapped target/task text beneath the start of that target instead of only
  // beneath the status marker. This keeps long shell and agent_run rows
  // visually distinct from assistant transcript text.
  const activityLead = /^(?:\u2713|\u25cf|X|\+)\s+[\w.:-]+(?:\s+\()?/u.exec(content)?.[0]
    ?? /^(?:\u2713|\u25cf|X|\+)\s+/u.exec(content)?.[0]
    ?? '';
  const continuation = `${indentation}${' '.repeat(displayWidth(activityLead))}`;
  return wrapTerminalLine(content, width, indentation, continuation);
}

export function displayWidth(value) {
  let width = 0;
  for (const point of String(value)) {
    if (/\p{Mark}/u.test(point) || point === '\u200d' || /[\ufe00-\ufe0f]/u.test(point)) continue;
    width += isWide(point.codePointAt(0)) ? 2 : 1;
  }
  return width;
}

export function truncateTerminal(value, maximum) {
  let result = '';
  let width = 0;
  for (const point of String(value)) {
    const next = width + displayWidth(point);
    if (next > maximum) break;
    result += point;
    width = next;
  }
  return result;
}

function markdownLine(raw) {
  let line = raw.replace(/^\s{0,3}#{1,6}\s+/u, '');
  line = line.replace(/^\s*>\s?/u, '| ');
  line = line.replace(/^(\s*)[-*+]\s+/u, '$1- ');
  line = line.replace(/^(\s*)\[(?: |x|X)\]\s+/u, '$1[ ] ');
  line = line.replace(/!\[([^\]]*)\]\(((?:[^()]|\([^()]*\))+)\)/gu, '[image: $1] <$2>');
  line = line.replace(/\[([^\]]+)\]\(((?:[^()]|\([^()]*\))+)\)/gu, '$1 <$2>');
  line = line.replace(/\*\*([^*]*)\*\*|__([^_]*)__/gu, '$1$2');
  line = line.replace(/~~([^~]*)~~/gu, '$1');
  line = line.replace(/`([^`]+)`/gu, '$1');
  return line.replace(/\\([\\`*_[\]{}()#+.!>-])/gu, '$1');
}

function hangingPrefix(prefix, value) {
  const structural = /^(\s*)(?:(?:[-*+]\s+)|(?:\d+[.)]\s+))/u.exec(value);
  if (structural) return `${prefix}${' '.repeat(displayWidth(structural[0]))}`;
  const indentation = /^\s+/u.exec(value)?.[0] ?? '';
  return `${prefix}${' '.repeat(displayWidth(indentation))}`;
}

function splitAtWidth(value, maximum) {
  if (!value) return { head: '', tail: '' };
  let width = 0;
  let index = 0;
  let breakAt = -1;
  for (const point of value) {
    const next = width + displayWidth(point);
    if (next > maximum) break;
    index += point.length;
    width = next;
    if (/\s/u.test(point)) breakAt = index;
  }
  if (index >= value.length) return { head: value, tail: '' };
  if (index === 0) return { head: '?', tail: value.slice(String.fromCodePoint(value.codePointAt(0)).length) };
  const split = breakAt > 0 ? breakAt : index > 0 ? index : [...value][0].length;
  return { head: value.slice(0, split).trimEnd(), tail: value.slice(split) };
}

function isWide(code) {
  return code >= 0x1100 && (code <= 0x115f || code === 0x2329 || code === 0x232a
    || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
    || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19) || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd));
}
