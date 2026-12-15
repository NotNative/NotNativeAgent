// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { ContractError, newId } from '../../ids.js';

const MAX_TERMINALS = 32;
const MAX_TERMINALS_PER_SESSION = 4;
const MAX_BUFFER_CHARS = 262_144;
const MAX_INPUT_CHARS = 65_536;

export class DesktopTerminalManager {
  #terminals = new Map();

  constructor(options = {}) {
    this.eventBus = options.eventBus;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.platform = options.platform ?? process.platform;
  }

  create(sessionId, directory) {
    this.#prune();
    const total = this.#terminals.size;
    const own = [...this.#terminals.values()].filter((item) => item.sessionId === sessionId).length;
    if (total >= MAX_TERMINALS || own >= MAX_TERMINALS_PER_SESSION) {
      throw new ContractError('desktop_terminal_capacity', 'terminal capacity is full');
    }
    const id = newId('terminal');
    const spec = shellSpec(this.platform);
    const child = this.spawnProcess(spec.command, spec.args, {
      cwd: directory,
      env: { ...process.env, TERM: 'dumb', NO_COLOR: '1', FORCE_COLOR: '0' },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const terminal = {
      id,
      sessionId,
      directory,
      child,
      buffer: '',
      status: 'running',
      exitCode: null,
      createdAt: Date.now(),
    };
    this.#terminals.set(id, terminal);
    const append = (stream, chunk) => {
      const data = chunk.toString('utf8').slice(0, MAX_BUFFER_CHARS);
      terminal.buffer = `${terminal.buffer}${data}`.slice(-MAX_BUFFER_CHARS);
      this.eventBus.publish('terminal.output', { sessionId, terminalId: id, stream, data });
    };
    child.stdout?.on('data', (chunk) => append('stdout', chunk));
    child.stderr?.on('data', (chunk) => append('stderr', chunk));
    child.on('error', (error) => {
      terminal.status = 'failed';
      this.eventBus.publish('terminal.exit', {
        sessionId,
        terminalId: id,
        code: null,
        error: { code: error?.code ?? 'terminal_spawn_failed', message: error?.message ?? 'terminal failed to start' },
      });
    });
    child.on('close', (code, signal) => {
      if (terminal.status === 'running') terminal.status = 'exited';
      terminal.exitCode = code;
      this.eventBus.publish('terminal.exit', { sessionId, terminalId: id, code, signal: signal ?? null });
    });
    return this.describe(terminal);
  }

  input(sessionId, terminalId, data) {
    const terminal = this.#require(sessionId, terminalId);
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_INPUT_CHARS) {
      throw new ContractError('desktop_terminal_input_invalid', 'terminal input must be bounded non-empty text');
    }
    if (terminal.status !== 'running' || !terminal.child.stdin || terminal.child.stdin.destroyed) {
      throw new ContractError('desktop_terminal_closed', 'terminal is not running');
    }
    terminal.child.stdin.write(data);
    return { accepted: true };
  }

  stop(sessionId, terminalId) {
    const terminal = this.#require(sessionId, terminalId);
    if (terminal.status === 'running') {
      terminal.status = 'stopped';
      try {
        terminal.child.kill();
      } catch {
        // Why: a process that already exited needs no signal; the exit event still updates clients.
      }
    }
    return this.describe(terminal);
  }

  list(sessionId) {
    return [...this.#terminals.values()]
      .filter((item) => item.sessionId === sessionId)
      .map((item) => this.describe(item));
  }

  transcript(sessionId, terminalId) {
    const terminal = this.#require(sessionId, terminalId);
    return { ...this.describe(terminal), buffer: terminal.buffer };
  }

  clearSession(sessionId) {
    for (const terminal of [...this.#terminals.values()]) {
      if (terminal.sessionId === sessionId) this.#kill(terminal);
    }
  }

  closeAll() {
    for (const terminal of [...this.#terminals.values()]) this.#kill(terminal);
    this.#terminals.clear();
  }

  describe(terminal) {
    return {
      id: terminal.id,
      sessionId: terminal.sessionId,
      status: terminal.status,
      exitCode: terminal.exitCode,
      createdAt: terminal.createdAt,
    };
  }

  #require(sessionId, terminalId) {
    const terminal = this.#terminals.get(terminalId);
    if (!terminal || terminal.sessionId !== sessionId) {
      throw new ContractError('desktop_terminal_missing', 'terminal was not found');
    }
    return terminal;
  }

  #kill(terminal) {
    if (terminal.status !== 'running') return;
    terminal.status = 'stopped';
    try {
      terminal.child.kill();
    } catch {
      // Why: shutdown remains best-effort for a process that already exited.
    }
  }

  #prune() {
    if (this.#terminals.size < MAX_TERMINALS) return;
    for (const terminal of [...this.#terminals.values()]) {
      if (terminal.status !== 'running') this.#terminals.delete(terminal.id);
    }
  }
}

function shellSpec(platform) {
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'],
    };
  }
  return { command: process.env.SHELL || '/bin/sh', args: [] };
}
