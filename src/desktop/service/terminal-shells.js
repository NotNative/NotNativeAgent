// SPDX-License-Identifier: Apache-2.0
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { ContractError } from '../../ids.js';

export const TERMINAL_SHELL_IDS = Object.freeze([
  'bash', 'zsh', 'sh', 'fish', 'dash', 'ksh', 'nu', 'pwsh', 'powershell', 'cmd',
]);

const SHELL_NAMES = Object.freeze({
  bash: 'Bash',
  zsh: 'Zsh',
  sh: 'Shell',
  fish: 'Fish',
  dash: 'Dash',
  ksh: 'Ksh',
  nu: 'Nushell',
  pwsh: 'PowerShell',
  powershell: 'Windows PowerShell',
  cmd: 'Command Prompt',
});

const SHELL_ID_SET = new Set(TERMINAL_SHELL_IDS);
const WINDOWS_SHELLS = new Set(['pwsh', 'powershell', 'cmd']);

export function normalizeTerminalShellPreference(value) {
  if (value === null || value === undefined) return 'auto';
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'auto') return 'auto';
  return SHELL_ID_SET.has(normalized) ? normalized : null;
}

export function shellIdFromExecutable(executable) {
  if (typeof executable !== 'string') return null;
  const filename = executable.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? '';
  const basename = filename.endsWith('.exe') ? filename.slice(0, -4) : filename;
  return SHELL_ID_SET.has(basename) ? basename : null;
}

export function terminalShellArgs(shellId, platform = process.platform) {
  if (shellId === 'pwsh' || shellId === 'powershell') {
    return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'];
  }
  if (shellId === 'cmd') return ['/Q', '/D'];
  if (platform === 'win32' && WINDOWS_SHELLS.has(shellId)) return [];
  return [];
}

export function detectTerminalShells(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathExists = makePathExists(options);
  const autoOrder = defaultAutoOrder(platform, env);
  const shells = [];
  let autoExecutable = null;
  for (const id of autoOrder) {
    const executable = findShellExecutable(id, { platform, env, pathExists });
    if (executable) {
      shells.push(makeShellEntry(id, executable, true));
      if (!autoExecutable) autoExecutable = executable;
      continue;
    }
    shells.push(makeShellEntry(id, null, false));
  }
  const seen = new Set(shells.map((shell) => shell.id));
  for (const id of TERMINAL_SHELL_IDS) {
    if (seen.has(id)) continue;
    const executable = findShellExecutable(id, { platform, env, pathExists });
    shells.push(makeShellEntry(id, executable, Boolean(executable)));
  }
  return [
    {
      id: 'auto',
      name: 'Auto',
      executable: autoExecutable,
      available: Boolean(autoExecutable),
    },
    ...shells,
  ];
}

export function resolveTerminalShell(preference, options = {}) {
  const normalized = normalizeTerminalShellPreference(preference);
  if (!normalized) {
    throw new ContractError('desktop_terminal_shell_invalid', 'terminal shell preference is not recognized');
  }
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  let shells = options.shells;
  if (!Array.isArray(shells)) {
    shells = typeof options.detectShells === 'function'
      ? options.detectShells()
      : detectTerminalShells({ platform, env, isExecutable: options.isExecutable });
  }
  if (normalized === 'auto') return resolveAutoShell(shells, platform, env);
  const selected = shells.find((shell) => shell.id === normalized);
  if (!selected || selected.available !== true || typeof selected.executable !== 'string') {
    throw new ContractError('desktop_terminal_shell_unavailable', `terminal shell "${normalized}" is not available`);
  }
  return {
    id: selected.id,
    executable: selected.executable,
    args: terminalShellArgs(selected.id, platform),
  };
}

export function terminalShellName(shellId) {
  return SHELL_NAMES[shellId] ?? shellId;
}

function resolveAutoShell(shells, platform, env) {
  const auto = shells.find((shell) => shell.id === 'auto');
  if (auto && auto.available === true && typeof auto.executable === 'string') {
    const id = shellIdFromExecutable(auto.executable) ?? defaultShellId(platform);
    return {
      id,
      executable: auto.executable,
      args: terminalShellArgs(id, platform),
    };
  }
  // Why: a platform override in tests or a minimal environment can report no detected shell;
  // auto keeps the historical fallback launch instead of failing terminal creation.
  const id = defaultShellId(platform);
  return {
    id,
    executable: defaultExecutable(id, env),
    args: terminalShellArgs(id, platform),
  };
}

function makeShellEntry(id, executable, available) {
  return {
    id,
    name: terminalShellName(id),
    executable,
    available,
  };
}

function defaultAutoOrder(platform, env) {
  const fromEnvironment = shellIdFromExecutable(env.SHELL);
  const base = platform === 'win32'
    ? ['pwsh', 'powershell', 'cmd']
    : ['zsh', 'bash', 'sh', 'fish', 'nu', 'dash', 'ksh', 'pwsh'];
  if (fromEnvironment && !base.includes(fromEnvironment)) return [fromEnvironment, ...base];
  if (fromEnvironment) return [fromEnvironment, ...base.filter((id) => id !== fromEnvironment)];
  return base;
}

function defaultShellId(platform) {
  return platform === 'win32' ? 'powershell' : 'sh';
}

function defaultExecutable(shellId, env) {
  if (shellId === 'powershell') return 'powershell.exe';
  if (shellId === 'pwsh') return 'pwsh.exe';
  if (shellId === 'cmd') return env.ComSpec || 'cmd.exe';
  if (shellId === 'sh') return env.SHELL || '/bin/sh';
  return env.SHELL || shellId;
}

function findShellExecutable(shellId, context) {
  for (const candidate of shellCandidates(shellId, context)) {
    const found = resolveCandidate(candidate, context);
    if (found) return found;
  }
  return null;
}

function shellCandidates(shellId, { platform, env }) {
  const names = executableNames(shellId);
  const candidates = [];
  if (platform !== 'win32' && typeof env.SHELL === 'string' && shellIdFromExecutable(env.SHELL) === shellId) {
    candidates.push(env.SHELL);
  }
  if (shellId === 'cmd' && typeof env.ComSpec === 'string' && env.ComSpec) candidates.push(env.ComSpec);
  if (platform !== 'win32') {
    for (const directory of ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/run/current-system/sw/bin']) {
      for (const name of names) candidates.push(join(directory, name));
    }
  }
  candidates.push(...names);
  return candidates;
}

function executableNames(shellId) {
  if (shellId === 'cmd') return ['cmd.exe', 'cmd'];
  if (shellId === 'powershell') return ['powershell.exe', 'powershell'];
  if (shellId === 'pwsh') return ['pwsh.exe', 'pwsh'];
  if (shellId === 'nu') return ['nu.exe', 'nu'];
  return [shellId, `${shellId}.exe`];
}

function resolveCandidate(candidate, { platform, env, pathExists }) {
  if (typeof candidate !== 'string' || candidate.length === 0) return null;
  if (candidate.includes('/') || candidate.includes('\\')) {
    return pathExists(candidate) ? candidate : null;
  }
  const searchPath = platform === 'win32' ? env.PATH ?? env.Path ?? '' : env.PATH ?? '';
  for (const directory of searchPath.split(delimiter)) {
    if (!directory) continue;
    const found = join(directory, candidate);
    if (pathExists(found)) return found;
  }
  return null;
}

function makePathExists(options) {
  if (typeof options.isExecutable === 'function') return options.isExecutable;
  return (candidate) => {
    try {
      const stats = statSync(candidate);
      if (!stats.isFile()) return false;
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}
