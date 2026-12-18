// SPDX-License-Identifier: Apache-2.0
import { h, icon, mount, prettyJson, formatDuration, clear } from './dom.js';
import { renderMarkdown } from './markdown.js';
import {
  aggregateChangedFiles, buildWorkItems, groupLabel, isFinalToolStatus, statusTone,
  summarizeCalls, toolCallKey, toolTarget, toolTitle,
} from './transcript-groups.js';
import { messagePinFor } from './context-pins.js';
import { isSessionBusy, messageBoundaryId } from './message-actions.js';

export const FOLLOW_BOTTOM_THRESHOLD_PX = 140;
export const LARGE_DIFF_LINE_LIMIT = 800;
const MAX_EXPANDED_DIFFS = 100;

export function renderTranscript(container, app) {
  const { state } = app;
  if (!state.selectedId || state.newSession) return;
  const data = state.sessionData.get(state.selectedId);
  if (!data) return;
  if (data.loading && !data.loaded) {
    mount(container, h('div', { class: 'transcript-state' }, h('span', { class: 'spinner' }), 'Loading conversation…'));
    return;
  }
  if (data.error && data.turns.length === 0) {
    mount(container, h('div', { class: 'transcript-state error', attrs: { role: 'alert' } },
      icon('alert'),
      h('span', null, data.error),
      h('button', {
        class: 'button secondary small', type: 'button',
        on: { click: () => void app.actions.loadSession(state.selectedId) },
      }, icon('refresh', 12), 'Retry')));
    return;
  }
  if (data.turns.length === 0 && !data.live && !data.optimisticPrompt) {
    mount(container, renderSessionEmpty(data));
    return;
  }
  const forceBottom = data.scrollToBottom === true;
  const nearBottom = isNearBottom(container);
  const anchor = forceBottom || nearBottom ? null : captureTranscriptAnchor(container);
  const focusKey = captureTranscriptFocus(container);
  const nodes = [];
  data.turns.forEach((turn, index) => {
    nodes.push(renderTurn(turn, index, app, data));
  });
  if (data.optimisticPrompt && !data.live) {
    nodes.push(renderOptimistic(data.optimisticPrompt));
  }
  if (data.live) nodes.push(renderLiveTurn(data, app));
  for (const echo of data.steeringEcho) {
    nodes.push(renderUserRow(app, data, echo, true, -1));
  }
  mount(container, h('div', { class: 'transcript-list' }, nodes));
  if (focusKey) restoreTranscriptFocus(container, focusKey);
  if (forceBottom || nearBottom) {
    data.scrollToBottom = false;
    container.scrollTop = container.scrollHeight;
  } else if (anchor) {
    restoreTranscriptAnchor(container, anchor);
  }
}

function captureTranscriptFocus(container) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (!active || !container) return null;
  if (typeof container.contains === 'function' && !container.contains(active)) return null;
  const key = active.dataset?.transcriptFocus;
  return typeof key === 'string' && key.length > 0 ? key : null;
}

export function restoreTranscriptFocus(container, focusKey) {
  if (!container || typeof focusKey !== 'string' || focusKey.length === 0) return null;
  const nodes = container.querySelectorAll?.('[data-transcript-focus]') ?? [];
  for (const node of nodes) {
    if (node?.dataset?.transcriptFocus !== focusKey) continue;
    if (typeof node.focus === 'function') node.focus();
    return node;
  }
  return null;
}

function isNearBottom(container) {
  const height = Number(container.scrollHeight) || 0;
  const top = Number(container.scrollTop) || 0;
  const view = Number(container.clientHeight) || 0;
  return height - top - view < FOLLOW_BOTTOM_THRESHOLD_PX;
}

function listTurnElements(container) {
  const nodes = container.querySelectorAll?.('.turn');
  return nodes ? Array.from(nodes).filter((node) => node?.dataset?.turnId) : [];
}

export function captureTranscriptAnchor(container) {
  const scrollTop = Number(container.scrollTop) || 0;
  const containerTop = container.getBoundingClientRect?.().top;
  if (!Number.isFinite(containerTop)) return { scrollTop };
  for (const turn of listTurnElements(container)) {
    const rect = turn.getBoundingClientRect?.();
    if (!rect) continue;
    if (rect.bottom <= containerTop + 1) continue;
    return { turnId: turn.dataset.turnId, offsetTop: rect.top - containerTop, scrollTop };
  }
  return { scrollTop };
}

export function restoreTranscriptAnchor(container, anchor) {
  if (!anchor) return false;
  if (anchor.turnId) {
    const target = listTurnElements(container).find((turn) => turn.dataset.turnId === anchor.turnId);
    const containerTop = container.getBoundingClientRect?.().top;
    const rect = target?.getBoundingClientRect?.();
    if (rect && Number.isFinite(containerTop) && Number.isFinite(anchor.offsetTop)) {
      const delta = rect.top - containerTop - anchor.offsetTop;
      if (Math.abs(delta) >= 0.5) {
        container.scrollTop = Math.max(0, (Number(container.scrollTop) || 0) + delta);
      }
      return true;
    }
  }
  if (Number.isFinite(anchor.scrollTop)) {
    container.scrollTop = anchor.scrollTop;
    return true;
  }
  return false;
}

export function expandRenderedDiff(app, key, target = 'transcript') {
  if (!app?.state) return false;
  if (!(app.state.expandedDiffs instanceof Set)) app.state.expandedDiffs = new Set();
  app.state.expandedDiffs.add(key);
  while (app.state.expandedDiffs.size > MAX_EXPANDED_DIFFS) {
    app.state.expandedDiffs.delete(app.state.expandedDiffs.values().next().value);
  }
  if (target === 'panel') app.renderRightPanel?.();
  else app.renderTranscript?.();
  return true;
}

function renderSessionEmpty(data) {
  return h('div', { class: 'session-empty' },
    h('div', { class: 'session-empty-mark' }, icon('spark', 28)),
    h('h2', null, 'Ready when you are'),
    h('p', null, `Send a message below to start this conversation in ${data.session?.directory ? 'this workspace' : 'NNA'}.`));
}

function renderTurn(turn, index, app, data) {
  const key = turnKey(turn, index);
  const finalIndex = turn.finalAnswer?.itemIndex ?? -1;
  const workBlocks = turn.blocks.filter((block) => !(block.type === 'message' && block.role === 'assistant' && block.itemIndex === finalIndex));
  const workItems = buildWorkItems(workBlocks);
  const hasWork = workItems.length > 0;
  const expanded = app.state.expandedTurns.has(key);
  const foldable = hasWork && Boolean(turn.finalAnswer);
  const collapsed = foldable && !expanded;
  const nodes = [];
  if (turn.prompt) nodes.push(renderUserRow(app, data, turn.prompt, false, turn.prompt.itemIndex));
  else if (turn.blocks.some((block) => block.type === 'message' && block.role === 'user')) {
    for (const block of turn.blocks) {
      if (block.type === 'message' && block.role === 'user') {
        nodes.push(renderUserRow(app, data, { content: block.content, steering: block.steering }, true, block.itemIndex));
      }
    }
  }
  const assistantWorkBlocks = turn.blocks.filter((block) => !(block.type === 'message' && block.role === 'user' && !block.steering));
  const filteredWork = buildWorkItems(assistantWorkBlocks.filter((block) => !(block.type === 'message' && block.role === 'assistant' && block.itemIndex === finalIndex)));
  if (foldable) nodes.push(renderFold(turn, key, app, filteredWork, expanded));
  if (hasWork && !collapsed) {
    nodes.push(renderWorkSection(turn, key, filteredWork, app, { live: false, statusText: turn.state === 'active' ? 'Working' : null, data }));
  }
  if (turn.finalAnswer) {
    nodes.push(renderAssistantRow(app, data, turn.finalAnswer));
  } else if (turn.outcome?.text && turn.state !== 'active') {
    nodes.push(renderAssistantRow(app, data, { content: turn.outcome.text, itemIndex: -1 }));
  }
  if (turn.outcome?.outcome && turn.outcome.outcome !== 'completed' && turn.state !== 'active') {
    nodes.push(h('div', { class: `turn-outcome tone-${outcomeTone(turn.outcome.outcome)}` },
      icon('alert'), h('span', null, `Turn ${turn.outcome.outcome.replaceAll('_', ' ')}${turn.outcome.failure?.message ? ` — ${turn.outcome.failure.message}` : ''}`)));
  }
  const sessionId = data?.session?.id ?? app.state.selectedId;
  if (turn.changedFiles?.length > 0) {
    nodes.push(renderChangedFiles(turn.changedFiles, app, null, { sessionId, turnId: turn.id }));
  }
  return h('section', { class: 'turn', dataset: { turnId: turn.id } }, nodes);
}

function renderOptimistic(prompt) {
  return h('section', { class: 'turn live-turn optimistic' },
    h('article', { class: 'message-row user' }, renderUserBubble(prompt, false)),
    h('div', { class: 'working-card' }, h('div', { class: 'working-head' }, h('span', { class: 'spinner' }), h('span', null, 'Sending…'))));
}

function renderLiveTurn(data, app) {
  const live = data.live;
  // Why: live and settled turns share the same expansion keys so opened groups and tool details survive settlement.
  const key = `turn:${live.turnId}`;
  const items = buildWorkItems(live.blocks);
  const nodes = [];
  if (data.optimisticPrompt) {
    nodes.push(h('article', { class: 'message-row user' }, renderUserBubble(data.optimisticPrompt, false)));
  }
  nodes.push(renderWorkSection({ id: live.turnId, outcome: live.outcome }, key, items, app, {
    live: true,
    statusText: live.statusText || 'Working',
    data,
  }));
  nodes.push(h('div', { class: 'streaming-cursor', attrs: { 'aria-hidden': 'true' } }));
  return h('section', { class: 'turn live-turn', dataset: { turnId: live.turnId } }, nodes);
}

function renderUserBubble(prompt, steering) {
  const attachmentNodes = (prompt.attachments ?? []).map((attachment) => (
    h('span', { class: 'attachment-chip static' }, icon('paperclip', 12), attachment.filename ?? 'attachment')
  ));
  return h('div', { class: 'user-bubble' },
    steering ? h('div', { class: 'bubble-caption' }, 'Steered the running turn') : null,
    h('div', { class: 'bubble-text' }, prompt.content ?? ''),
    attachmentNodes.length ? h('div', { class: 'attachment-row' }, attachmentNodes) : null);
}

function renderAssistantRow(app, data, answer) {
  return h('article', { class: 'message-row assistant' },
    h('div', { class: 'assistant-message-wrap' },
      h('div', { class: 'final-answer markdown-body', html: renderMarkdown(answer.content) }),
      renderMessageActions(app, data, answer.content, answer.itemIndex, { allowEdit: false })));
}

function renderUserRow(app, data, prompt, steering, itemIndex) {
  const content = prompt?.content ?? '';
  return h('article', { class: 'message-row user' },
    h('div', { class: 'user-message-wrap' },
      renderUserBubble(prompt, steering),
      renderMessageActions(app, data, content, itemIndex, { allowEdit: true })));
}

function renderMessageActions(app, data, content, itemIndex, options) {
  const sessionId = data?.session?.id ?? app.state.selectedId;
  const busy = isSessionBusy(data, data?.session ?? null);
  const boundary = messageBoundaryId(sessionId, itemIndex);
  const actionButton = (kind, iconName, label, handler, disabled = false) => h('button', {
    class: `message-action message-action-${kind}`, type: 'button',
    title: disabled ? `${label} (wait for the running turn)` : label,
    dataset: { messageAction: kind },
    disabled,
    attrs: { 'aria-label': label, ...(disabled ? { 'aria-disabled': 'true' } : {}) },
    on: { click: handler },
  }, icon(iconName, 13));
  const buttons = [];
  if (typeof content === 'string' && content.length > 0) {
    buttons.push(actionButton('copy', 'copy', 'Copy message', () => {
      void app.actions.copyMessage(content);
    }));
  }
  if (options?.allowEdit && typeof content === 'string' && content.length > 0) {
    buttons.push(actionButton('edit', 'edit', 'Edit in composer', () => {
      app.actions.editMessage(sessionId, content);
    }));
  }
  const boundaryDisabled = busy || !boundary;
  buttons.push(actionButton('fork', 'git', 'Fork from here', () => {
    void app.actions.forkFromMessage(sessionId, itemIndex);
  }, boundaryDisabled));
  buttons.push(actionButton('revert', 'undo', 'Revert to here', () => {
    app.actions.revertFromMessage(sessionId, itemIndex);
  }, boundaryDisabled));
  return h('div', { class: 'message-actions', attrs: { role: 'group', 'aria-label': 'Message actions' } },
    buttons, messagePinButton(app, data, itemIndex));
}

function messagePinButton(app, data, itemIndex) {
  if (!Number.isSafeInteger(itemIndex) || itemIndex < 0) return null;
  const sessionId = data?.session?.id ?? app.state.selectedId;
  if (!sessionId) return null;
  const pins = app.state.sessionData.get(sessionId)?.context?.pins ?? [];
  const pinned = messagePinFor(pins, itemIndex) !== null;
  return h('button', {
    class: `message-pin ${pinned ? 'active' : ''}`, type: 'button',
    title: pinned ? 'Unpin from context' : 'Pin to context',
    attrs: {
      'aria-label': pinned ? 'Unpin message from context' : 'Pin message to context',
      'aria-pressed': pinned ? 'true' : 'false',
    },
    on: { click: () => void app.actions.toggleContextMessagePin(sessionId, itemIndex) },
  }, icon('pin', 13));
}

function renderWorkSection(turn, key, items, app, options) {
  const { live, statusText, data } = options;
  const showAllKey = `earlier:${key}`;
  const showAll = app.state.expandedTurns.has(showAllKey);
  const visible = live && !showAll && items.length > 6 ? items.slice(-6) : items;
  const hiddenCount = items.length - visible.length;
  const headText = statusText ?? 'Work';
  const lastGroupIndex = visible.reduce((last, item, index) => (item.type === 'tools' ? index : last), -1);
  const nodes = [h('div', { class: 'working-head' },
    live ? h('span', { class: 'spinner' }) : icon('spark', 14),
    h('span', null, headText),
    live && turn.outcome ? h('span', { class: `badge tone-${outcomeTone(turn.outcome.outcome)}` }, turn.outcome.outcome.replaceAll('_', ' ')) : null)];
  if (hiddenCount > 0) {
    nodes.push(h('button', {
      class: 'link-button earlier-toggle', type: 'button',
      dataset: { transcriptFocus: `earlier:${key}` },
      on: { click: () => app.actions.toggleTurnKey(showAllKey) },
    }, `Show ${hiddenCount} earlier work item${hiddenCount === 1 ? '' : 's'}`));
  }
  if (live && showAll && items.length > 6) {
    nodes.push(h('button', {
      class: 'link-button earlier-toggle', type: 'button',
      dataset: { transcriptFocus: `earlier:${key}` },
      on: { click: () => app.actions.toggleTurnKey(showAllKey) },
    }, 'Show less'));
  }
  for (let index = 0; index < visible.length; index += 1) {
    const item = visible[index];
    if (item.type === 'tools') {
      const isLast = index === lastGroupIndex;
      nodes.push(renderGroup(item, key, app, { live, isLast, data, sessionId: data?.session?.id ?? app.state.selectedId }));
    } else if (item.type === 'text') {
      nodes.push(h('div', { class: 'work-text-row' },
        h('div', { class: 'work-text markdown-body', html: renderMarkdown(item.content) }),
        renderMessageActions(app, data, item.content, item.itemIndex, { allowEdit: false })));
    } else if (item.type === 'note') {
      nodes.push(h('div', { class: 'work-note' }, icon('spark', 13), item.content));
    }
  }
  return h('div', { class: 'working-card' }, nodes);
}

function renderFold(turn, key, app, items, open) {
  const calls = items.filter((item) => item.type === 'tools').flatMap((item) => item.items);
  const summary = summarizeCalls(calls);
  const label = summary === 'Thinking' ? summary : `Worked · ${summary}`;
  return h('button', {
    class: 'turn-fold', type: 'button',
    dataset: { transcriptFocus: `fold:${key}` },
    attrs: { 'aria-expanded': open ? 'true' : 'false', title: label },
    on: { click: () => app.actions.toggleTurnKey(key) },
  }, icon(open ? 'chevronDown' : 'chevron', 14), h('span', { class: 'fold-title' }, label));
}

function renderGroup(group, turnKeyValue, app, options) {
  const groupKey = `${turnKeyValue}:${group.key}`;
  const { live, isLast, data, sessionId } = options;
  const open = groupOpen(app, groupKey, live, isLast);
  const calls = group.items ?? [];
  const files = group.phase === 'edit' ? aggregateChangedFiles(calls) : [];
  const head = h('button', {
    class: 'group-head', type: 'button', dataset: { transcriptFocus: `group:${groupKey}` },
    attrs: { 'aria-expanded': open ? 'true' : 'false' },
    on: { click: () => app.actions.toggleGroup(groupKey, open) },
  },
  icon(open ? 'chevronDown' : 'chevron', 14),
  h('span', { class: 'group-label' }, groupLabel(group)),
  files.length > 0 ? h('span', { class: 'group-files' }, files.slice(0, 3).map((file) => (
    h('span', { class: 'file-pill', title: file.path }, file.path.split('/').at(-1))
  ))) : null);
  const body = open ? h('div', { class: 'group-body' }, calls.map((call) => renderToolRow(call, turnKeyValue, app, data, sessionId))) : null;
  return h('div', { class: `activity-group phase-${group.phase}` }, head, body);
}

function groupOpen(app, key, live, isLast) {
  if (app.state.openGroups.has(key)) return true;
  if (app.state.collapsedGroups.has(key)) return false;
  return !live || isLast;
}

function renderToolRow(call, turnKeyValue, app, data, sessionId) {
  const callKey = `${turnKeyValue}:${toolCallKey(call) || call.id}`;
  const expanded = app.state.expandedCalls.has(callKey);
  const tone = statusTone(call.status);
  const files = call.changedFiles ?? [];
  const target = toolTarget(call);
  const title = toolTitle(call.tool, call);
  const stats = files.map((file) => file).reduce((sum, file) => ({
    additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions,
  }), { additions: 0, deletions: 0 });
  const showStats = files.length > 0 && (stats.additions > 0 || stats.deletions > 0);
  const button = h('button', {
    class: `tool-row tone-${tone}`, type: 'button', dataset: { transcriptFocus: `tool:${callKey}` },
    attrs: { 'aria-expanded': expanded ? 'true' : 'false' },
    on: {
      click: () => {
        app.actions.toggleCall(callKey, call, sessionId);
      },
    },
  },
  statusGlyph(call.status),
  h('span', { class: 'tool-title' }, title),
  target && !title.includes(target) ? h('span', { class: 'tool-target', title: target }, target) : null,
  showStats ? h('span', { class: 'diff-stats' },
    h('span', { class: 'add' }, `+${stats.additions}`),
    h('span', { class: 'del' }, `−${stats.deletions}`)) : null,
  call.result?.elapsedMs ? h('span', { class: 'tool-elapsed' }, formatDuration(call.result.elapsedMs)) : null,
  icon(expanded ? 'chevronDown' : 'chevron', 13));
  if (!expanded) return h('div', { class: 'tool-row-wrap' }, button);
  const details = [];
  if (call.tool === 'fs_edit_text' || call.tool === 'fs_edit_lines' || call.tool === 'fs_write_text' || call.tool === 'fs_delete_file') {
    const path = files[0]?.path || call.changedFiles?.[0]?.path || pathFromArguments(call.arguments);
    if (path) details.push(renderInlineDiff(data, sessionId, path, app));
  } else {
    details.push(h('div', { class: 'tool-detail' },
      h('div', { class: 'detail-label' }, 'Arguments'),
      h('pre', { class: 'detail-pre' }, prettyJson(call.arguments))));
  }
  if (call.result?.content) {
    details.push(h('div', { class: 'tool-detail' },
      h('div', { class: 'detail-label' }, call.status === 'denied' ? 'Reviewer guidance' : 'Result'),
      h('pre', { class: 'detail-pre result' }, call.result.content)));
  }
  if (call.result?.reviewOutcome || call.result?.reasonCode) {
    details.push(h('div', { class: 'tool-review-line' },
      icon('shield', 13),
      h('span', null, [call.result.reviewOutcome, call.result.reasonCode].filter(Boolean).join(' · '))));
  }
  return h('div', { class: 'tool-row-wrap expanded' }, button, h('div', { class: 'tool-details' }, details));
}

function renderInlineDiff(data, sessionId, path, app) {
  const key = `${sessionId}:${path}`;
  let cached = app.state.diffCache.get(key);
  if (!cached) {
    cached = { loading: true, diff: '', source: null };
    app.state.diffCache.set(key, cached);
    void app.actions.loadDiff(sessionId, path, key);
  }
  if (cached.loading) return h('div', { class: 'inline-diff loading' }, 'Loading diff…');
  if (cached.error) return h('div', { class: 'inline-diff error' }, cached.error);
  if (!cached.diff) return h('div', { class: 'inline-diff empty' }, 'No textual diff is available for this file.');
  const diffKey = `inline:${key}`;
  return h('div', { class: 'inline-diff' },
    h('div', { class: 'inline-diff-head' }, h('span', null, path), cached.source === 'recorded' ? h('span', { class: 'badge' }, 'NNA recorded') : null),
    renderDiffLines(cached.diff, {
      label: path,
      expanded: app.state.expandedDiffs?.has?.(diffKey) === true,
      expandLabel: `Render full diff for ${path}`,
      focusKey: `diff:${diffKey}`,
      onExpand: () => expandRenderedDiff(app, diffKey, 'transcript'),
    }));
}

export function renderDiffLines(diff, options = {}) {
  const lines = String(diff).split('\n');
  const limit = Number.isSafeInteger(options.lineLimit) && options.lineLimit > 0
    ? options.lineLimit : LARGE_DIFF_LINE_LIMIT;
  const truncated = options.expanded !== true && lines.length > limit;
  const visible = truncated ? lines.slice(0, limit) : lines;
  const preDataset = {};
  if (!truncated && options.focusKey) preDataset.transcriptFocus = options.focusKey;
  if (!truncated && options.changesFocus) preDataset.changesFocus = options.changesFocus;
  const pre = h('pre', {
    class: 'diff-pre',
    dataset: preDataset,
    attrs: { tabindex: '0', 'aria-label': options.label ?? 'Diff' },
  });
  for (const line of visible) {
    let cls = 'diff-line';
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls += ' meta';
    else if (line.startsWith('@@')) cls += ' hunk';
    else if (line.startsWith('+')) cls += ' add';
    else if (line.startsWith('-')) cls += ' del';
    pre.appendChild(h('div', { class: cls }, line || ' '));
  }
  if (!truncated) return pre;
  const expandDataset = {};
  if (options.focusKey) expandDataset.transcriptFocus = options.focusKey;
  if (options.changesExpandFocus) expandDataset.changesFocus = options.changesExpandFocus;
  const note = h('div', { class: 'diff-large-note' },
    h('span', null, `Large diff · showing ${limit} of ${lines.length} lines`),
    h('button', {
      class: 'link-button diff-render-all', type: 'button',
      dataset: expandDataset,
      attrs: { 'aria-label': options.expandLabel ?? 'Render full diff' },
      on: { click: () => options.onExpand?.() },
    }, 'Render full diff'));
  return h('div', { class: 'diff-block' }, pre, note);
}

function renderChangedFiles(files, app, extraClass, options = {}) {
  const sessionId = options.sessionId ?? app.state.selectedId;
  const turnId = options.turnId ?? null;
  const reviewAvailable = Boolean(sessionId && turnId && typeof app.actions.openTurnReview === 'function');
  const openFile = (path) => {
    if (reviewAvailable) void app.actions.openTurnReview(sessionId, turnId, files, path);
    else app.actions.openChanges(path);
  };
  return h('div', { class: `changed-files ${extraClass ?? ''}` },
    icon('edit', 13),
    h('span', { class: 'changed-files-label' }, `${files.length} file${files.length === 1 ? '' : 's'} changed`),
    files.slice(0, 6).map((file) => h('button', {
      class: 'file-pill clickable', type: 'button',
      title: reviewAvailable ? `Review ${file.path} from this turn` : `Open ${file.path} in Changes`,
      attrs: { 'aria-label': reviewAvailable ? `Review ${file.path} from this turn` : `Open ${file.path} in Changes` },
      on: { click: () => openFile(file.path) },
    }, file.path.split('/').at(-1),
    h('span', { class: 'diff-stats' }, h('span', { class: 'add' }, `+${file.additions}`), h('span', { class: 'del' }, `−${file.deletions}`)))),
    files.length > 6 ? h('span', { class: 'muted' }, `+${files.length - 6} more`) : null,
    reviewAvailable ? h('button', {
      class: 'link-button turn-review-open', type: 'button', title: 'Review this turn\'s changed files',
      attrs: { 'aria-label': 'Review this turn\'s changed files' },
      on: { click: () => openFile(null) },
    }, 'Review') : null,
    h('button', { class: 'link-button', type: 'button', on: { click: () => app.actions.openChanges(null) } }, 'Open Changes'));
}

function renderCallDetailsPlaceholder() {
  return null;
}

function statusGlyph(status) {
  const tone = statusTone(status);
  if (tone === 'running' || tone === 'pending') {
    return h('span', { class: `status-glyph ${tone}`, title: status ?? 'running' },
      ['review_pending', 'requested', 'escalation_pending'].includes(status)
        ? icon('clock', 13) : h('span', { class: 'spinner small' }));
  }
  return h('span', { class: `status-glyph ${tone}`, title: status ?? '' },
    icon(tone === 'success' ? 'check' : 'x', 13));
}

function turnKey(turn, index) {
  return `turn:${turn.id ?? index}`;
}

function outcomeTone(outcome) {
  if (outcome === 'completed') return 'success';
  if (['blocked', 'needs_input', 'incomplete'].includes(outcome)) return 'warning';
  if (outcome === 'cancelled') return 'neutral';
  return 'error';
}

function pathFromArguments(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['path', 'file_path', 'filePath']) {
    if (typeof args[key] === 'string') return args[key].replaceAll('\\', '/');
  }
  return '';
}
