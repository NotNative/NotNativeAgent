// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { ContractError, newId } from '../../ids.js';
import {
  detectTerminalShells, normalizeTerminalShellPreference, resolveTerminalShell,
} from './terminal-shells.js';

const MAX_TERMINALS = 32;
const MAX_TERMINALS_PER_SESSION = 4;
const MAX_BUFFER_CHARS = 262_144;
const MAX_FRAME_CHARS = 8_192;
const MAX_INPUT_CHARS = 65_536;
const MAX_TITLE_CHARS = 80;
const MIN_DIMENSION = 1;
const MAX_COLS = 1_000;
const MAX_ROWS = 500;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

export class DesktopTerminalManager {
  #terminals = new Map();

  constructor(options = {}) {
    this.eventBus = options.eventBus;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.detectShellsFn = options.detectShells ?? (() => detectTerminalShells({
      platform: this.platform,
      env: this.env,
    }));
  }

  listShells() {
    const shells = this.detectShellsFn();
    return Array.isArray(shells) ? shells.map(publicShellDescriptor) : [];
  }

  create(sessionId, directory, options = {}) {
    this.#prune();
    const preference = normalizeTerminalShellPreference(options.shell);
    if (!preference) {
      throw new ContractError('desktop_terminal_shell_invalid', 'terminal shell preference is not recognized');
    }
    const title = resolveCreateTitle(options.title, this.#terminals, sessionId);
    if (!title) {
      throw new ContractError('desktop_terminal_title_invalid', 'terminal title must be bounded printable text');
    }
    const total = this.#terminals.size;
    const own = [...this.#terminals.values()].filter((item) => item.sessionId === sessionId).length;
    if (total >= MAX_TERMINALS || own >= MAX_TERMINALS_PER_SESSION) {
      throw new ContractError('desktop_terminal_capacity', 'terminal capacity is full');
    }
    const shells = this.detectShellsFn();
    const resolved = resolveTerminalShell(preference, {
      platform: this.platform,
      env: this.env,
      shells: Array.isArray(shells) ? shells : undefined,
    });
    const id = newId('terminal');
    const cols = DEFAULT_COLS;
    const rows = DEFAULT_ROWS;
    const child = this.spawnProcess(resolved.executable, resolved.args, {
      cwd: directory,
      env: {
        ...this.env,
        TERM: 'dumb',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        COLUMNS: String(cols),
        LINES: String(rows),
      },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const terminal = {
      id,
      sessionId,
      directory,
      title,
      shell: resolved.id,
      executable: resolved.executable,
      child,
      buffer: '',
      status: 'running',
      exitCode: null,
      exitSignal: null,
      error: null,
      cols,
      rows,
      sequence: 0,
      exited: false,
      closed: false,
      createdAt: Date.now(),
    };
    this.#terminals.set(id, terminal);
    this.#wire(terminal);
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
    if (terminal.status === 'running') this.#kill(terminal);
    return this.describe(terminal);
  }

  close(sessionId, terminalId) {
    const terminal = this.#require(sessionId, terminalId);
    terminal.closed = true;
    this.#kill(terminal);
    this.#terminals.delete(terminalId);
    const closed = this.describe(terminal);
    this.eventBus.publish('terminal.closed', {
      sessionId,
      terminalId,
      sequence: this.#advance(terminal),
    });
    return closed;
  }

  clear(sessionId, terminalId) {
    const terminal = this.#require(sessionId, terminalId);
    terminal.buffer = '';
    const sequence = this.#advance(terminal);
    this.eventBus.publish('terminal.cleared', { sessionId, terminalId, sequence });
    return { ...this.describe(terminal), buffer: '' };
  }

  rename(sessionId, terminalId, title) {
    const terminal = this.#require(sessionId, terminalId);
    const normalized = normalizeTerminalTitle(title);
    if (!normalized) {
      throw new ContractError('desktop_terminal_title_invalid', 'terminal title must be bounded printable text');
    }
    terminal.title = normalized;
    const descriptor = this.describe(terminal);
    this.eventBus.publish('terminal.updated', { sessionId, terminalId, terminal: descriptor });
    return descriptor;
  }

  resize(sessionId, terminalId, cols, rows) {
    const terminal = this.#require(sessionId, terminalId);
    if (!isBoundedDimension(cols, MAX_COLS) || !isBoundedDimension(rows, MAX_ROWS)) {
      throw new ContractError('desktop_terminal_resize_invalid', 'terminal dimensions are outside their bounds');
    }
    terminal.cols = cols;
    terminal.rows = rows;
    const descriptor = this.describe(terminal);
    this.eventBus.publish('terminal.updated', { sessionId, terminalId, terminal: descriptor });
    return descriptor;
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
      if (terminal.sessionId === sessionId) {
        terminal.closed = true;
        this.#kill(terminal);
        this.#terminals.delete(terminal.id);
      }
    }
  }

  closeAll() {
    for (const terminal of [...this.#terminals.values()]) {
      terminal.closed = true;
      this.#kill(terminal);
    }
    this.#terminals.clear();
  }

  describe(terminal) {
    return {
      id: terminal.id,
      sessionId: terminal.sessionId,
      title: terminal.title,
      shell: terminal.shell,
      executable: terminal.executable,
      status: terminal.status,
      exitCode: terminal.exitCode,
      exitSignal: terminal.exitSignal ?? null,
      error: terminal.error ? { ...terminal.error } : null,
      cols: terminal.cols,
      rows: terminal.rows,
      sequence: terminal.sequence,
      createdAt: terminal.createdAt,
    };
  }

  #wire(terminal) {
    const append = (stream, chunk) => this.#append(terminal, stream, chunk);
    terminal.child.stdout?.on('data', (chunk) => append('stdout', chunk));
    terminal.child.stderr?.on('data', (chunk) => append('stderr', chunk));
    terminal.child.on('error', (error) => this.#handleError(terminal, error));
    terminal.child.on('close', (code, signal) => this.#handleClose(terminal, code, signal));
  }

  #append(terminal, stream, chunk) {
    if (terminal.closed) return;
    const decoded = chunk.toString('utf8');
    const retained = decoded.length > MAX_BUFFER_CHARS ? decoded.slice(-MAX_BUFFER_CHARS) : decoded;
    terminal.buffer = `${terminal.buffer}${retained}`.slice(-MAX_BUFFER_CHARS);
    this.#publishFrames(terminal, stream, retained, decoded.length > retained.length);
  }

  #publishFrames(terminal, stream, text, dropped) {
    let offset = 0;
    while (offset < text.length && !terminal.closed) {
      let end = Math.min(text.length, offset + MAX_FRAME_CHARS);
      end = avoidSplitSurrogate(text, offset, end);
      const frame = text.slice(offset, end);
      const sequence = this.#advance(terminal);
      this.eventBus.publish('terminal.output', {
        sessionId: terminal.sessionId,
        terminalId: terminal.id,
        stream,
        data: frame,
        sequence,
        truncated: dropped && offset === 0,
      });
      offset = end;
    }
  }

  #handleError(terminal, error) {
    if (terminal.closed || terminal.exited) return;
    terminal.exited = true;
    terminal.status = 'failed';
    terminal.exitCode = null;
    terminal.exitSignal = null;
    const failure = boundedTerminalError(error);
    terminal.error = failure;
    this.eventBus.publish('terminal.exit', {
      sessionId: terminal.sessionId,
      terminalId: terminal.id,
      code: null,
      signal: null,
      status: terminal.status,
      sequence: this.#advance(terminal),
      error: { ...failure },
    });
  }

  #handleClose(terminal, code, signal) {
    if (terminal.closed || terminal.exited) return;
    terminal.exited = true;
    if (terminal.status === 'running') terminal.status = 'exited';
    terminal.exitCode = Number.isInteger(code) ? code : null;
    terminal.exitSignal = boundedSignal(signal);
    this.eventBus.publish('terminal.exit', {
      sessionId: terminal.sessionId,
      terminalId: terminal.id,
      code: terminal.exitCode,
      signal: terminal.exitSignal,
      status: terminal.status,
      sequence: this.#advance(terminal),
    });
  }

  #advance(terminal) {
    terminal.sequence += 1;
    return terminal.sequence;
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

export function normalizeTerminalTitle(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TITLE_CHARS) return null;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  return trimmed;
}

function resolveCreateTitle(value, terminals, sessionId) {
  if (value !== undefined && value !== null) return normalizeTerminalTitle(value);
  return nextTerminalTitle(terminals, sessionId);
}

function nextTerminalTitle(terminals, sessionId) {
  let highest = 0;
  for (const terminal of terminals.values()) {
    if (terminal.sessionId !== sessionId) continue;
    const match = /^Terminal (\d+)$/u.exec(terminal.title ?? '');
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `Terminal ${highest + 1}`;
}

function publicShellDescriptor(shell) {
  return {
    id: shell.id,
    name: shell.name,
    executable: shell.executable ?? null,
    available: shell.available === true,
  };
}

function boundedSignal(signal) {
  if (typeof signal === 'string' && signal.length > 0) return signal.slice(0, 40);
  if (Number.isInteger(signal)) return signal;
  return null;
}

function boundedTerminalError(error) {
  return {
    code: boundedText(error?.code, 'terminal_spawn_failed', 80),
    message: boundedText(error?.message, 'terminal failed to start', 500),
  };
}

function boundedText(value, fallback, maximum) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return fallback;
  return trimmed.slice(0, maximum);
}

function isBoundedDimension(value, maximum) {
  return Number.isInteger(value) && value >= MIN_DIMENSION && value <= maximum;
}

function avoidSplitSurrogate(text, offset, end) {
  if (end >= text.length || end - offset <= 1) return end;
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) return end - 1;
  return end;
}
