// SPDX-License-Identifier: Apache-2.0
import { saveRightState } from './state.js';
import {
  activeTurnReview, clampHunkIndex, nextUnreviewedPath, normalizeReviewFiles,
  parseUnifiedDiff, readReviewedPaths, reviewFileStep, writeReviewedPaths,
} from './turn-review.js';

export function installTurnReviewActions(app, actions) {
  const { api } = app;
  Object.assign(actions, {
    openTurnReview(sessionId, turnId, rawFiles, preferredPath = null) {
      return openTurnReview(app, actions, sessionId, turnId, rawFiles, preferredPath);
    },
    selectTurnReviewFile(path) {
      return selectTurnReviewFile(app, actions, path);
    },
    loadTurnReviewDiff(sessionId, path) {
      return loadTurnReviewDiff(app, api, sessionId, path);
    },
    stepTurnReviewFile(delta) {
      return stepTurnReviewFile(app, actions, delta);
    },
    openNextUnreviewedTurnFile() {
      return openNextUnreviewedTurnFile(app, actions);
    },
    stepTurnReviewHunk(delta) {
      return stepTurnReviewHunk(app, delta);
    },
    toggleTurnReviewReviewed(path) {
      return toggleTurnReviewReviewed(app, path);
    },
    reloadTurnReviewDiff() {
      return reloadTurnReviewDiff(app, actions);
    },
    closeTurnReview() {
      return closeTurnReview(app);
    },
  });
}

async function openTurnReview(app, actions, sessionId, turnId, rawFiles, preferredPath) {
  const { state } = app;
  if (!sessionId || !turnId || state.selectedId !== sessionId) return false;
  const files = normalizeReviewFiles(rawFiles);
  if (files.length === 0) return false;
  const allowed = files.map((file) => file.path);
  const reviewed = new Set(readReviewedPaths(sessionId, turnId, allowed));
  const requested = typeof preferredPath === 'string' ? preferredPath.replaceAll('\\', '/') : null;
  const initialPath = files.some((file) => file.path === requested)
    ? requested
    : nextUnreviewedPath(files, '', reviewed) ?? files[0].path;
  state.right.turnReview = {
    sessionId, turnId, files, activePath: initialPath, hunkIndex: 0, reviewed,
  };
  state.right.diff = {
    path: initialPath, loading: true, diff: '', source: null, repository: null, untracked: false,
  };
  if (typeof actions.toggleRightPanel === 'function') {
    actions.toggleRightPanel(true, { tab: 'changes', load: false });
  } else {
    state.right.open = true;
    state.right.tab = 'changes';
    saveRightState();
    app.renderLayout();
    app.renderRightPanel();
  }
  if (typeof actions.refreshChanges === 'function' && !state.right.changes) {
    void actions.refreshChanges();
  }
  if (typeof actions.loadSourceControlStatus === 'function'
    && !state.right.sourceControl && !state.right.sourceControlLoading) {
    void actions.loadSourceControlStatus();
  }
  await actions.loadTurnReviewDiff(sessionId, initialPath);
  return true;
}

async function selectTurnReviewFile(app, actions, path) {
  const { state } = app;
  const review = activeTurnReview(state, state.selectedId);
  if (!review) return false;
  const normalized = typeof path === 'string' ? path.replaceAll('\\', '/') : '';
  if (!review.files.some((file) => file.path === normalized)) return false;
  review.activePath = normalized;
  review.hunkIndex = 0;
  state.right.diff = {
    path: normalized, loading: true, diff: '', source: null, repository: null, untracked: false,
  };
  app.renderRightPanel();
  await actions.loadTurnReviewDiff(review.sessionId, normalized);
  return true;
}

async function loadTurnReviewDiff(app, api, sessionId, path) {
  const { state } = app;
  let git = null;
  let gitError = null;
  let recorded = null;
  let recordedError = null;
  const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
  try {
    git = await api.get(`${base}/git/diff?path=${encodeURIComponent(path)}`);
  } catch (error) {
    gitError = error;
  }
  if (!(git?.repository && (git.diff || git.untracked))) {
    try {
      recorded = await api.get(`${base}/recorded/diff?path=${encodeURIComponent(path)}`);
    } catch (error) {
      recordedError = error;
    }
  }
  const review = activeTurnReview(state, sessionId);
  if (!review || state.selectedId !== sessionId || review.activePath !== path) return;
  state.right.diff = {
    path,
    ...buildTurnReviewDiff(git, gitError, recorded, recordedError),
  };
  app.renderRightPanel();
}

async function stepTurnReviewFile(app, actions, delta) {
  const { state } = app;
  const review = activeTurnReview(state, state.selectedId);
  if (!review) return false;
  const next = reviewFileStep(review.files, review.activePath, delta);
  if (!next || next === review.activePath) return false;
  return actions.selectTurnReviewFile(next);
}

async function openNextUnreviewedTurnFile(app, actions) {
  const { state } = app;
  const review = activeTurnReview(state, state.selectedId);
  if (!review) return false;
  const next = nextUnreviewedPath(review.files, review.activePath, review.reviewed);
  if (!next) return false;
  return actions.selectTurnReviewFile(next);
}

function stepTurnReviewHunk(app, delta) {
  const { state } = app;
  const review = activeTurnReview(state, state.selectedId);
  if (!review) return false;
  const diff = state.right.diff?.path === review.activePath ? state.right.diff : null;
  const hunkCount = parseUnifiedDiff(diff?.diff ?? '').hunks.length;
  if (hunkCount <= 0) return false;
  const next = clampHunkIndex(review.hunkIndex + delta, hunkCount);
  if (next === review.hunkIndex) return false;
  review.hunkIndex = next;
  app.renderRightPanel();
  scrollActiveHunk();
  return true;
}

function toggleTurnReviewReviewed(app, path) {
  const { state } = app;
  const review = activeTurnReview(state, state.selectedId);
  if (!review) return false;
  const normalized = typeof path === 'string' ? path.replaceAll('\\', '/') : '';
  if (!review.files.some((file) => file.path === normalized)) return false;
  if (review.reviewed.has(normalized)) review.reviewed.delete(normalized);
  else review.reviewed.add(normalized);
  const allowed = review.files.map((file) => file.path);
  const ordered = allowed.filter((filePath) => review.reviewed.has(filePath));
  writeReviewedPaths(review.sessionId, review.turnId, ordered, allowed);
  app.renderRightPanel();
  return true;
}

async function reloadTurnReviewDiff(app, actions) {
  const { state } = app;
  const review = activeTurnReview(state, state.selectedId);
  if (!review || !review.activePath) return false;
  return actions.selectTurnReviewFile(review.activePath);
}

function closeTurnReview(app) {
  const { state } = app;
  if (!state.right.turnReview) return false;
  state.right.turnReview = null;
  state.right.diff = null;
  app.renderRightPanel();
  return true;
}

export function buildTurnReviewDiff(git, gitError, recorded, recordedError) {
  if (git?.repository && (git.diff || git.untracked)) {
    return {
      loading: false, diff: git.diff ?? '', source: 'git', repository: true,
      untracked: git.untracked === true, truncated: git.truncated === true,
      unavailable: null, error: null,
    };
  }
  if (recorded?.diff) {
    return {
      loading: false, diff: recorded.diff, source: 'recorded', repository: git?.repository === true,
      untracked: false, truncated: false, unavailable: git?.unavailableReason ?? null, error: null,
    };
  }
  if (gitError && !git) {
    return {
      loading: false, diff: '', source: null, repository: null,
      untracked: false, truncated: false, unavailable: null, error: errorText(gitError),
    };
  }
  if (recordedError && !recorded) {
    return {
      loading: false, diff: '', source: null, repository: git?.repository === true,
      untracked: false, truncated: false, unavailable: null, error: errorText(recordedError),
    };
  }
  if (git && git.repository === false) {
    return {
      loading: false, diff: '', source: null, repository: false, untracked: false, truncated: false,
      unavailable: git.unavailableReason || 'not_repository', error: null,
    };
  }
  if (git?.repository) {
    return {
      loading: false, diff: '', source: null, repository: true, untracked: false, truncated: false,
      unavailable: 'no_changes', error: null,
    };
  }
  return {
    loading: false, diff: '', source: null, repository: null,
    untracked: false, truncated: false, unavailable: null, error: null,
  };
}

function errorText(error) {
  return error?.message || error?.code || 'Diff request failed.';
}

function scrollActiveHunk() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const active = document.querySelector('.review-hunk.active');
  if (active && typeof active.scrollIntoView === 'function') {
    active.scrollIntoView({ block: 'nearest' });
  }
}
