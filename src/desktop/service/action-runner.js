// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { ContractError, newId } from '../../ids.js';

const MAX_RUNNING = 16;
const MAX_BUFFER_CHARS = 65_536;
const MAX_EVENT_CHARS = 16_384;
const MAX_ERROR_CHARS = 500;
const SHUTDOWN_TIMEOUT_MS = 2_000;

export class DesktopActionRunner {
  #runs = new Map();

  constructor(options = {}) {
    this.eventBus = options.eventBus;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.platform = options.platform ?? process.platform;
    this.clock = options.clock ?? (() => Date.now());
    this.maxOutputChars = options.maxOutputChars ?? MAX_BUFFER_CHARS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
    this.terminate = options.terminate ?? ((child) => terminateProcessTree(child, this.platform, this.spawnProcess));
  }

  run(project, action) {
    const existing = this.#runs.get(action.id);
    if (existing?.status === 'running') {
      throw new ContractError('desktop_project_action_busy', 'project action is already running', { httpStatus: 409 });
    }
    const running = [...this.#runs.values()].filter((item) => item.status === 'running').length;
    if (running >= MAX_RUNNING) {
      throw new ContractError('desktop_project_action_capacity', 'running project action limit is reached', { httpStatus: 429 });
    }
    const record = createRecord(project, action, this.clock());
    this.#runs.set(action.id, record);
    const spec = shellSpec(this.platform, action.command);
    let child;
    try {
      child = this.spawnProcess(spec.command, spec.args, {
        cwd: project.directory,
        env: { ...process.env, TERM: 'dumb', NO_COLOR: '1', FORCE_COLOR: '0' },
        shell: false,
        windowsHide: true,
        detached: this.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.#finish(record, 'failed', { error: boundedError(error, 'desktop_project_action_spawn_failed') });
      return summarizeRun(record);
    }
    record.child = child;
    record.pid = Number.isInteger(child?.pid) ? child.pid : null;
    attachProcess(record, child, this);
    return summarizeRun(record);
  }

  stop(projectId, actionId) {
    const record = this.#require(projectId, actionId);
    if (record.status !== 'running') {
      throw new ContractError('desktop_project_action_not_running', 'project action is not running', { httpStatus: 409 });
    }
    this.#requestStop(record);
    return summarizeRun(record);
  }

  state(projectId, actionId) {
    const record = this.#runs.get(actionId);
    if (!record || record.projectId !== projectId) return idleState(projectId, actionId);
    return summarizeRun(record);
  }

  logs(projectId, actionId) {
    const record = this.#runs.get(actionId);
    if (!record || record.projectId !== projectId) {
      return { ...idleState(projectId, actionId), output: '' };
    }
    return { ...summarizeRun(record), output: record.output };
  }

  remove(projectId, actionId) {
    const record = this.#runs.get(actionId);
    if (!record || record.projectId !== projectId) return;
    if (record.status === 'running') this.#requestStop(record);
    this.#runs.delete(actionId);
  }

  stopProject(projectId) {
    for (const record of this.#runs.values()) {
      if (record.projectId === projectId && record.status === 'running') this.#requestStop(record);
    }
  }

  clearProject(projectId) {
    for (const [actionId, record] of [...this.#runs.entries()]) {
      if (record.projectId !== projectId) continue;
      if (record.status === 'running') this.#requestStop(record);
      this.#runs.delete(actionId);
    }
  }

  async closeAll() {
    const records = [...this.#runs.values()];
    const running = records.filter((record) => record.status === 'running');
    for (const record of running) this.#requestStop(record);
    if (running.length > 0) await waitForExit(running, this.shutdownTimeoutMs);
    for (const record of running) {
      if (!record.finished) safeChildKill(record.child);
    }
    this.#runs.clear();
  }

  append(record, stream, chunk) {
    const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
    const data = text.slice(0, MAX_EVENT_CHARS);
    if (text.length > data.length) record.truncated = true;
    if (text.length > 0 && record.output.length + text.length > this.maxOutputChars) {
      record.truncated = true;
      record.output = `${record.output}${text}`.slice(-this.maxOutputChars);
    } else {
      record.output = `${record.output}${text}`;
    }
    this.eventBus?.publish('project.action.output', {
      projectId: record.projectId,
      actionId: record.actionId,
      runId: record.runId,
      stream,
      data,
    });
  }

  finish(record, status, patch) {
    if (record.finished) return;
    record.finished = true;
    record.status = status;
    record.endedAt = this.clock();
    Object.assign(record, patch);
    record.resolveDone?.();
    this.eventBus?.publish('project.action.exit', {
      projectId: record.projectId,
      actionId: record.actionId,
      runId: record.runId,
      state: summarizeRun(record),
    });
  }

  #require(projectId, actionId) {
    const record = this.#runs.get(actionId);
    if (!record || record.projectId !== projectId) {
      throw new ContractError('desktop_project_action_missing', 'project action was not found');
    }
    return record;
  }

  #requestStop(record) {
    record.stopRequested = true;
    record.status = 'stopped';
    record.endedAt = this.clock();
    this.terminate(record.child);
  }

  #finish(record, status, patch) {
    this.finish(record, status, patch);
  }
}

function createRecord(project, action, startedAt) {
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  return {
    actionId: action.id,
    projectId: project.id,
    runId: newId('run'),
    status: 'running',
    exitCode: null,
    signal: null,
    pid: null,
    startedAt,
    endedAt: null,
    error: null,
    output: '',
    truncated: false,
    finished: false,
    stopRequested: false,
    child: null,
    done,
    resolveDone,
  };
}

function attachProcess(record, child, runner) {
  child?.stdout?.on('data', (chunk) => runner.append(record, 'stdout', chunk.toString('utf8')));
  child?.stderr?.on('data', (chunk) => runner.append(record, 'stderr', chunk.toString('utf8')));
  child?.on('error', (error) => {
    const status = record.stopRequested ? 'stopped' : 'failed';
    runner.finish(record, status, { error: boundedError(error, 'desktop_project_action_spawn_failed') });
  });
  child?.on('close', (code, signal) => {
    const status = record.stopRequested ? 'stopped' : 'exited';
    runner.finish(record, status, {
      exitCode: Number.isInteger(code) ? code : null,
      signal: typeof signal === 'string' ? signal : null,
    });
  });
}

function summarizeRun(record) {
  return {
    actionId: record.actionId,
    projectId: record.projectId,
    runId: record.runId,
    status: record.status,
    pid: record.pid,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    exitCode: record.exitCode,
    signal: record.signal,
    error: record.error,
    truncated: record.truncated,
  };
}

function idleState(projectId, actionId) {
  return {
    actionId,
    projectId,
    runId: null,
    status: 'idle',
    pid: null,
    startedAt: null,
    endedAt: null,
    exitCode: null,
    signal: null,
    error: null,
    truncated: false,
  };
}

function shellSpec(platform, command) {
  if (platform === 'win32') {
    // Why: encoded commands avoid PowerShell quote stripping, and the wrapper keeps native exit codes.
    const script = `${command}\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`;
    return {
      command: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    };
  }
  return { command: process.env.SHELL || '/bin/sh', args: ['-c', command] };
}

function boundedError(error, fallbackCode) {
  const message = typeof error?.message === 'string' && error.message ? error.message.slice(0, MAX_ERROR_CHARS) : 'action failed to start';
  const code = typeof error?.code === 'string' && error.code ? error.code.slice(0, 80) : fallbackCode;
  return { code, message };
}

function terminateProcessTree(child, platform, spawnProcess) {
  if (!child) return;
  if (!Number.isInteger(child.pid)) {
    safeChildKill(child);
    return;
  }
  if (platform === 'win32') {
    try {
      const killer = spawnProcess('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer?.on?.('error', () => safeChildKill(child));
      return;
    } catch {
      // Why: a synchronous spawn failure falls back to the direct child handle.
      safeChildKill(child);
      return;
    }
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
    return;
  } catch {
    // Why: a process group may be gone or unavailable; direct kill still targets the shell.
    safeChildKill(child);
  }
}

function safeChildKill(child) {
  try {
    child?.kill?.();
  } catch {
    // Why: shutdown and cancellation remain best-effort for an already exited process.
  }
}

async function waitForExit(records, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.all(records.map((record) => record.done)), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
