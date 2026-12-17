// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { runGit } from './workspace-git.js';

export const SOURCE_CONTROL_LIMITS = Object.freeze({
  maxRemotes: 8,
  maxChecks: 100,
  maxTitle: 200,
  maxBranch: 120,
  maxRemoteUrl: 500,
  maxPullUrl: 500,
  maxTimestamp: 40,
  ghTimeoutMs: 10_000,
  maxGhOutputBytes: 65_536,
  maxGhErrorBytes: 8_192,
});

const GH_ARGS = Object.freeze([
  'pr', 'view', '--json',
  'number,title,url,state,isDraft,reviewDecision,headRefName,baseRefName,statusCheckRollup,updatedAt',
]);
const REMOTE_PROVIDERS = Object.freeze({
  'github.com': 'github',
  'www.github.com': 'github',
  'gitlab.com': 'gitlab',
  'www.gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket',
});
const PASSING_CHECKS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILING_CHECKS = new Set([
  'FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'ERROR',
]);
const GH_EMPTY = /no pull requests? found|no open pull request|could not resolve to a pull request|no pull requests? match/iu;
const GH_DISCONNECTED = /not logged into any github hosts|not logged in|authentication required|gh auth login|bad credentials|not authenticated|token.*(?:invalid|expired)|http 401|requires authentication/iu;

export class DesktopSourceControl {
  constructor(options = {}) {
    this.ghCommand = nonEmptyText(options.ghCommand) ? options.ghCommand : 'gh';
    this.ghRunner = typeof options.ghRunner === 'function' ? options.ghRunner : runGhCommand;
    this.ghTimeoutMs = positiveInteger(options.ghTimeoutMs, SOURCE_CONTROL_LIMITS.ghTimeoutMs);
  }

  async statusForSession(session) {
    return readSourceControlStatus(session.directory, {
      ghCommand: this.ghCommand,
      ghRunner: this.ghRunner,
      ghTimeoutMs: this.ghTimeoutMs,
    });
  }
}

export async function readSourceControlStatus(directory, options = {}) {
  const workspace = await readGitWorkspace(directory);
  if (!workspace.repository) return { ...workspace, changeRequest: null };
  const changeRequest = await readChangeRequest(directory, workspace, options);
  return { ...workspace, changeRequest };
}

async function readGitWorkspace(root) {
  const base = {
    repository: false,
    branch: null,
    detached: false,
    unborn: false,
    unavailableReason: null,
    upstream: null,
    remotes: [],
    remotesTruncated: false,
  };
  const probe = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code === 127) return { ...base, unavailableReason: 'git_missing' };
  if (probe.code === 124) return { ...base, unavailableReason: 'git_timeout' };
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') return base;
  const symbolic = await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const detached = symbolic.code !== 0;
  const branch = detached ? null : boundedText(symbolic.stdout, SOURCE_CONTROL_LIMITS.maxBranch) || null;
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const unborn = head.code !== 0;
  const upstream = detached ? null : await readUpstream(root);
  const remotes = await readRemotes(root);
  return {
    repository: true,
    branch,
    detached,
    unborn,
    unavailableReason: null,
    upstream,
    remotes: remotes.list,
    remotesTruncated: remotes.truncated,
  };
}

async function readUpstream(root) {
  const ref = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (ref.code !== 0) return null;
  const raw = ref.stdout.trim();
  if (!raw) return null;
  const slash = raw.indexOf('/');
  const remote = slash > 0 ? boundedText(raw.slice(0, slash), 80) : null;
  const branch = boundedText(slash > 0 ? raw.slice(slash + 1) : raw, SOURCE_CONTROL_LIMITS.maxBranch) || null;
  const counts = await runGit(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
  const parsed = parseAheadBehind(counts.code === 0 ? counts.stdout : '');
  return {
    remote,
    branch,
    ahead: parsed.ahead,
    behind: parsed.behind,
    state: parsed.state,
  };
}

function parseAheadBehind(output) {
  const match = /^(\d+)\s+(\d+)/u.exec(output.trim());
  if (!match) return { ahead: 0, behind: 0, state: 'unknown' };
  const ahead = Number(match[1]);
  const behind = Number(match[2]);
  let state = 'in_sync';
  if (ahead > 0 && behind > 0) state = 'diverged';
  else if (ahead > 0) state = 'ahead';
  else if (behind > 0) state = 'behind';
  return { ahead, behind, state };
}

async function readRemotes(root) {
  const listed = await runGit(root, ['remote']);
  if (listed.code !== 0) return { list: [], truncated: false };
  const names = listed.stdout.split(/\r?\n/u).map((name) => name.trim()).filter(Boolean);
  const shown = names.slice(0, SOURCE_CONTROL_LIMITS.maxRemotes);
  const urls = await Promise.all(shown.map(async (name) => {
    const result = await runGit(root, ['remote', 'get-url', name]);
    return result.code === 0 ? result.stdout.trim() : '';
  }));
  const list = shown.map((name, index) => {
    const url = sanitizeRemoteUrl(urls[index]);
    const host = remoteHost(url);
    return {
      name: boundedText(name, 80),
      url,
      host,
      provider: host ? (REMOTE_PROVIDERS[host] ?? null) : null,
    };
  });
  return { list, truncated: names.length > SOURCE_CONTROL_LIMITS.maxRemotes };
}

export function sanitizeRemoteUrl(value) {
  const raw = boundedText(value, 2_048);
  if (!raw) return '';
  let sanitized = raw;
  if (hasUrlScheme(raw)) {
    sanitized = sanitizeUrlScheme(raw);
  } else {
    sanitized = stripScpCredentials(raw);
  }
  return boundedText(sanitized, SOURCE_CONTROL_LIMITS.maxRemoteUrl);
}

function hasUrlScheme(value) {
  if (/^[A-Za-z]:[\\/]/u.test(value)) return false;
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(value);
}

function sanitizeUrlScheme(raw) {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    let text = url.toString();
    if (text.endsWith('/') && !raw.endsWith('/')) text = text.slice(0, -1);
    return text;
  } catch {
    return raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/iu, '$1').split(/[?#]/u)[0];
  }
}

function stripScpCredentials(raw) {
  let text = raw;
  const at = text.indexOf('@');
  const colon = text.indexOf(':');
  if (at > 0 && (colon === -1 || at < colon)) text = text.slice(at + 1);
  return text.split(/[?#]/u)[0];
}

export function remoteHost(url) {
  if (!url) return null;
  if (/^[A-Za-z]:[\\/]/u.test(url) || url.startsWith('\\\\')) return null;
  if (hasUrlScheme(url)) {
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/^www\./u, '');
      return host || null;
    } catch {
      return null;
    }
  }
  const match = /^(?:[^/@]+@)?([^/:]+):/u.exec(url);
  if (!match) return null;
  return match[1].toLowerCase().replace(/^www\./u, '') || null;
}

async function readChangeRequest(directory, workspace, options) {
  const remote = selectRemote(workspace);
  if (!remote || remote.provider !== 'github') return null;
  if (workspace.detached || workspace.unborn || !workspace.branch) {
    return { provider: 'github', status: 'empty', reason: 'no_branch', pull: null };
  }
  const runner = typeof options.ghRunner === 'function' ? options.ghRunner : runGhCommand;
  const request = {
    command: nonEmptyText(options.ghCommand) ? options.ghCommand : 'gh',
    args: GH_ARGS,
    cwd: directory,
    timeoutMs: positiveInteger(options.ghTimeoutMs, SOURCE_CONTROL_LIMITS.ghTimeoutMs),
  };
  let result;
  try {
    result = await runner(request);
  } catch {
    return changeRequestFailure('unavailable', 'failed');
  }
  return interpretGhResult(result);
}

function selectRemote(workspace) {
  const github = workspace.remotes.filter((remote) => remote.provider === 'github');
  if (github.length === 0) return null;
  const upstreamRemote = workspace.upstream?.remote;
  return github.find((remote) => remote.name === upstreamRemote) ?? github[0];
}

export function interpretGhResult(result) {
  if (!result || typeof result !== 'object') return changeRequestFailure('unavailable', 'failed');
  const code = Number.isInteger(result.code) ? result.code : 1;
  if (code === 127) return changeRequestFailure('unavailable', 'gh_missing');
  if (code === 124) return changeRequestFailure('unavailable', 'timeout');
  if (code !== 0) return interpretGhFailure(result);
  return parsePullJson(result.stdout);
}

function interpretGhFailure(result) {
  const text = `${typeof result.stderr === 'string' ? result.stderr : ''}\n${typeof result.stdout === 'string' ? result.stdout : ''}`;
  if (GH_EMPTY.test(text)) return { provider: 'github', status: 'empty', reason: null, pull: null };
  if (GH_DISCONNECTED.test(text)) return changeRequestFailure('disconnected', 'not_authenticated');
  return changeRequestFailure('unavailable', 'failed');
}

function parsePullJson(stdout) {
  if (typeof stdout !== 'string' || stdout.length > SOURCE_CONTROL_LIMITS.maxGhOutputBytes) {
    return changeRequestFailure('unavailable', 'malformed');
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return changeRequestFailure('unavailable', 'malformed');
  }
  if (!isPlainObject(data)) return changeRequestFailure('unavailable', 'malformed');
  if (!Number.isSafeInteger(data.number) || data.number < 1) {
    return changeRequestFailure('unavailable', 'malformed');
  }
  return {
    provider: 'github',
    status: 'ok',
    reason: null,
    pull: {
      number: data.number,
      title: boundedText(typeof data.title === 'string' ? data.title : '', SOURCE_CONTROL_LIMITS.maxTitle),
      url: pullUrl(data.url),
      state: pullState(data.state),
      draft: data.isDraft === true,
      reviewDecision: reviewDecision(data.reviewDecision),
      headBranch: boundedText(typeof data.headRefName === 'string' ? data.headRefName : '', SOURCE_CONTROL_LIMITS.maxBranch) || null,
      baseBranch: boundedText(typeof data.baseRefName === 'string' ? data.baseRefName : '', SOURCE_CONTROL_LIMITS.maxBranch) || null,
      checks: summarizePullChecks(data.statusCheckRollup),
      updatedAt: boundedText(typeof data.updatedAt === 'string' ? data.updatedAt : '', SOURCE_CONTROL_LIMITS.maxTimestamp) || null,
    },
  };
}

function pullState(value) {
  if (typeof value !== 'string') return 'unknown';
  const lowered = value.toLowerCase();
  return ['open', 'closed', 'merged'].includes(lowered) ? lowered : 'unknown';
}

function reviewDecision(value) {
  if (typeof value !== 'string') return null;
  const lowered = value.toLowerCase();
  return ['approved', 'changes_requested', 'review_required'].includes(lowered) ? lowered : null;
}

function pullUrl(value) {
  if (typeof value !== 'string') return null;
  const sanitized = sanitizeRemoteUrl(value);
  if (!/^https?:\/\//iu.test(sanitized)) return null;
  return boundedText(sanitized, SOURCE_CONTROL_LIMITS.maxPullUrl);
}

export function summarizePullChecks(rollup) {
  const summary = { total: 0, passing: 0, failing: 0, pending: 0, truncated: false };
  if (!Array.isArray(rollup)) return summary;
  summary.truncated = rollup.length > SOURCE_CONTROL_LIMITS.maxChecks;
  for (const entry of rollup.slice(0, SOURCE_CONTROL_LIMITS.maxChecks)) {
    summary.total += 1;
    const bucket = classifyCheck(entry);
    summary[bucket] += 1;
  }
  return summary;
}

function classifyCheck(entry) {
  if (!isPlainObject(entry)) return 'pending';
  if (typeof entry.conclusion === 'string') {
    const conclusion = entry.conclusion.toUpperCase();
    if (PASSING_CHECKS.has(conclusion)) return 'passing';
    if (FAILING_CHECKS.has(conclusion)) return 'failing';
  }
  if (typeof entry.state === 'string') {
    const state = entry.state.toUpperCase();
    if (state === 'SUCCESS') return 'passing';
    if (state === 'FAILURE' || state === 'ERROR') return 'failing';
  }
  return 'pending';
}

function changeRequestFailure(status, reason) {
  return { provider: 'github', status, reason, pull: null };
}

export function runGhCommand(request) {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const limit = SOURCE_CONTROL_LIMITS.maxGhOutputBytes;
    const errorLimit = SOURCE_CONTROL_LIMITS.maxGhErrorBytes;
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GH_PROMPT_DISABLED: '1',
        GH_NO_UPDATE_NOTIFIER: '1',
        GH_PAGER: 'cat',
        NO_COLOR: '1',
        CLICOLOR: '0',
      },
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      if (!child.killed) child.kill('SIGKILL');
      finish({ code: 124, stdout, stderr: 'gh_timeout' });
    }, request.timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < limit) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < errorLimit) stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish({ code: 127, stdout, stderr: 'gh_unavailable' }));
    child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }));
  });
}

function boundedText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, max);
  return `${text.slice(0, max - 1)}…`;
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
