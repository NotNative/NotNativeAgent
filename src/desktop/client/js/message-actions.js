// SPDX-License-Identifier: Apache-2.0
import { saveCodeWrapState } from './markdown.js';

const COPY_RESET_MS = 1800;
const PREVIEW_LIMIT = 180;

export function messageBoundaryId(sessionId, itemIndex) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200) return null;
  if (!Number.isSafeInteger(itemIndex) || itemIndex < 0) return null;
  return `${sessionId}:message:${itemIndex}`;
}

export function isSessionBusy(data, session = null) {
  const status = data?.status ?? data?.session?.status ?? session?.status ?? 'idle';
  return status === 'running' || status === 'waiting';
}

export function editDraftText(content) {
  return typeof content === 'string' ? content : '';
}

export async function copyTextToClipboard(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value.length === 0) return false;
  try {
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard || typeof clipboard.writeText !== 'function') return false;
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

export function focusComposerInput(container) {
  const input = container?.querySelector?.('.composer-input');
  if (!input) return false;
  input.focus?.();
  if (typeof input.setSelectionRange === 'function' && typeof input.value === 'string') {
    input.setSelectionRange(input.value.length, input.value.length);
  }
  return true;
}

export function messagePreview(data, itemIndex) {
  if (!Number.isSafeInteger(itemIndex) || itemIndex < 0) return '';
  const turns = Array.isArray(data?.turns) ? data.turns : [];
  for (const turn of turns) {
    if (turn?.prompt?.itemIndex === itemIndex) return clipPreview(turn.prompt.content);
    if (turn?.finalAnswer?.itemIndex === itemIndex) return clipPreview(turn.finalAnswer.content);
    for (const block of turn?.blocks ?? []) {
      if (block?.itemIndex === itemIndex && typeof block.content === 'string') return clipPreview(block.content);
    }
  }
  return '';
}

function clipPreview(value) {
  const normalized = String(value ?? '').replace(/\s+/gu, ' ').trim();
  if (normalized.length <= PREVIEW_LIMIT) return normalized;
  return `${normalized.slice(0, PREVIEW_LIMIT - 1)}…`;
}

export async function handleTranscriptClick(event, options = {}) {
  const target = event?.target;
  const wrapButton = target?.closest?.('.md-code-wrap');
  if (wrapButton) return toggleCodeWrap(wrapButton, options);
  const tableButton = target?.closest?.('.md-table-copy');
  if (tableButton) return copyTableFromButton(tableButton, options);
  const button = target?.closest?.('.md-code-copy');
  if (!button) return false;
  const block = button.closest?.('.md-code-block');
  const code = block?.querySelector?.('code');
  const source = code?.textContent ?? '';
  if (typeof source !== 'string' || source.length === 0) return false;
  return flashCopied(button, source, options, 'Code copied', 'Copy code');
}

export function tableTsv(block) {
  const rows = Array.from(block?.querySelectorAll?.('tr') ?? []);
  return rows.map((row) => Array.from(row.querySelectorAll?.('th,td') ?? [])
    .map((cell) => String(cell.textContent ?? '').replace(/\s+/gu, ' ').trim())
    .join('\t')).join('\n');
}

async function copyTableFromButton(button, options) {
  const block = button?.closest?.('.md-table-block');
  const source = tableTsv(block);
  if (source.length === 0) return false;
  return flashCopied(button, source, options, 'Table copied', 'Copy table');
}

async function flashCopied(button, source, options, copiedLabel, resetLabel) {
  const copy = options.copy ?? copyTextToClipboard;
  const copied = await copy(source);
  if (!copied) return false;
  const schedule = options.schedule ?? setTimeout;
  const previous = button._copyTimer;
  if (previous !== undefined) clearTimeout(previous);
  button.classList?.add?.('copied');
  button.textContent = 'Copied';
  button.setAttribute?.('aria-label', copiedLabel);
  button._copyTimer = schedule(() => {
    button.classList?.remove?.('copied');
    button.textContent = 'Copy';
    button.setAttribute?.('aria-label', resetLabel);
    button._copyTimer = undefined;
  }, COPY_RESET_MS);
  return true;
}

export function toggleCodeWrap(button, options = {}) {
  const block = button?.closest?.('.md-code-block');
  if (!block) return false;
  const next = block.classList?.contains?.('wrapped') !== true;
  if (next) block.classList?.add?.('wrapped');
  else block.classList?.remove?.('wrapped');
  if (next) button.classList?.add?.('active');
  else button.classList?.remove?.('active');
  const label = next ? 'Unwrap long lines' : 'Wrap long lines';
  button.setAttribute?.('aria-label', label);
  button.setAttribute?.('title', label);
  button.setAttribute?.('aria-pressed', next ? 'true' : 'false');
  saveCodeWrapState(next, options.storage);
  return true;
}
