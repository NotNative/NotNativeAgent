// SPDX-License-Identifier: Apache-2.0
import { h, icon } from './dom.js';

const SYNC_LABELS = Object.freeze({
  in_sync: 'in sync',
  ahead: 'ahead',
  behind: 'behind',
  diverged: 'diverged',
  unknown: 'sync unknown',
});

const REVIEW_LABELS = Object.freeze({
  approved: 'approved',
  changes_requested: 'changes requested',
  review_required: 'review required',
});

const REASON_LABELS = Object.freeze({
  gh_missing: 'GitHub CLI (gh) was not found on PATH.',
  timeout: 'GitHub CLI did not answer before the timeout.',
  malformed: 'GitHub answered with unusable pull request data.',
  failed: 'GitHub pull request status is unavailable.',
  not_authenticated: 'GitHub CLI is not signed in. Run `gh auth login` to link a pull request.',
});

export function syncStateText(upstream) {
  if (!upstream) return null;
  const label = SYNC_LABELS[upstream.state] ?? SYNC_LABELS.unknown;
  const ahead = Number.isSafeInteger(upstream.ahead) ? upstream.ahead : 0;
  const behind = Number.isSafeInteger(upstream.behind) ? upstream.behind : 0;
  return `${label} · ↑${ahead} ↓${behind}`;
}

export function changeRequestMessage(changeRequest) {
  if (!changeRequest) return 'No GitHub remote is configured, so no linked pull request is checked.';
  if (changeRequest.status === 'empty') {
    return changeRequest.reason === 'no_branch'
      ? 'No branch is checked out.'
      : 'No pull request was found for this branch.';
  }
  if (changeRequest.status === 'disconnected' || changeRequest.status === 'unavailable') {
    return REASON_LABELS[changeRequest.reason] ?? REASON_LABELS.failed;
  }
  return null;
}

export function renderSourceControlCard(app) {
  const { state } = app;
  const status = state.right.sourceControl;
  const loading = state.right.sourceControlLoading === true;
  const header = h('div', { class: 'source-control-head' },
    icon('git', 13),
    h('span', { class: 'source-control-title' }, 'Source control'),
    h('button', {
      class: 'icon-button', type: 'button', title: 'Refresh source control status',
      disabled: loading, attrs: { 'aria-label': 'Refresh source control status' },
      on: { click: () => void app.actions.loadSourceControlStatus() },
    }, icon('refresh', 12)));
  const nodes = [header];
  if (state.right.sourceControlError) {
    nodes.push(h('div', { class: 'source-control-line error', attrs: { role: 'alert' } }, state.right.sourceControlError));
    nodes.push(h('button', {
      class: 'button secondary small', type: 'button', attrs: { 'aria-label': 'Retry source control status' },
      on: { click: () => void app.actions.loadSourceControlStatus() },
    }, 'Retry'));
  } else if (!status) {
    nodes.push(h('div', { class: 'source-control-line' }, loading ? 'Loading source control…' : 'Source control status has not loaded.'));
  } else if (status.unavailableReason) {
    nodes.push(h('div', { class: 'source-control-line' }, status.unavailableReason === 'git_timeout'
      ? 'Git did not answer before the timeout.'
      : 'Git is not available on this machine.'));
  } else if (!status.repository) {
    nodes.push(h('div', { class: 'source-control-line' }, 'Not a Git repository — branch sync is unavailable.'));
  } else {
    nodes.push(...renderRepositoryStatus(status));
  }
  return h('div', { class: 'source-control-card', attrs: { 'aria-label': 'Source control status' } }, nodes);
}

function renderRepositoryStatus(status) {
  const nodes = [renderBranchLine(status)];
  if (status.upstream) {
    nodes.push(h('div', { class: 'source-control-line' },
      h('span', { class: 'source-control-upstream' }, `Upstream ${status.upstream.remote ?? 'remote'}/${status.upstream.branch ?? 'branch'} · ${syncStateText(status.upstream)}`)));
  }
  nodes.push(renderRemotesLine(status));
  const pullNodes = renderPullRequest(status.changeRequest);
  if (pullNodes.length > 0) nodes.push(...pullNodes);
  return nodes;
}

function renderBranchLine(status) {
  const branchLabel = status.detached
    ? 'Detached HEAD'
    : status.branch
      ? `Branch ${status.branch}`
      : 'Branch unknown';
  return h('div', { class: 'source-control-line source-control-branch' },
    h('span', { class: 'source-control-branch-name' }, branchLabel),
    status.unborn ? h('span', { class: 'badge subtle' }, 'unborn') : null,
    !status.upstream && !status.detached ? h('span', { class: 'badge subtle' }, 'no upstream') : null);
}

function renderRemotesLine(status) {
  const remotes = status.remotes ?? [];
  if (remotes.length === 0) {
    return h('div', { class: 'source-control-line' }, 'No Git remotes configured.');
  }
  const shown = remotes.slice(0, 3).map((remote) => h('span', { class: 'source-control-remote', title: remote.url },
    `${remote.name}${remote.host ? ` → ${remote.host}` : ''}`));
  const extra = remotes.length > 3 ? h('span', { class: 'source-control-more' }, `+${remotes.length - 3} more`) : null;
  return h('div', { class: 'source-control-line source-control-remotes' },
    h('span', { class: 'source-control-remote-label' }, 'Remotes'),
    ...shown,
    extra,
    status.remotesTruncated ? h('span', { class: 'source-control-more' }, 'bounded') : null);
}

function renderPullRequest(changeRequest) {
  if (changeRequest?.status === 'ok' && changeRequest.pull) {
    return [renderPullRow(changeRequest.pull)];
  }
  const message = changeRequestMessage(changeRequest);
  return message ? [h('div', { class: 'source-control-line source-control-pull-note' }, message)] : [];
}

function renderPullRow(pull) {
  const title = pull.title || 'Pull request';
  const titleNode = pull.url
    ? h('a', {
      class: 'source-control-pull-title', href: pull.url, target: '_blank', rel: 'noopener noreferrer',
      title: pull.url,
    }, `#${pull.number} ${title}`)
    : h('span', { class: 'source-control-pull-title' }, `#${pull.number} ${title}`);
  const badges = [
    h('span', { class: `badge source-control-pull-state state-${pull.state}` }, pull.draft && pull.state === 'open' ? 'draft' : pull.state),
  ];
  if (pull.reviewDecision && REVIEW_LABELS[pull.reviewDecision]) {
    badges.push(h('span', { class: 'badge subtle' }, REVIEW_LABELS[pull.reviewDecision]));
  }
  const checks = pull.checks ?? { total: 0, passing: 0, failing: 0, pending: 0, truncated: false };
  const checkNode = checks.total > 0
    ? h('div', { class: 'source-control-checks' },
      `Checks · ${checks.passing}/${checks.total} passing${checks.failing > 0 ? ` · ${checks.failing} failing` : ''}${checks.pending > 0 ? ` · ${checks.pending} pending` : ''}${checks.truncated ? ' · bounded' : ''}`)
    : null;
  const branches = pull.headBranch && pull.baseBranch
    ? h('div', { class: 'source-control-pull-branches' }, `${pull.headBranch} → ${pull.baseBranch}`)
    : null;
  return h('div', { class: 'source-control-pull' },
    h('div', { class: 'source-control-pull-head' }, titleNode, ...badges),
    checkNode,
    branches);
}
