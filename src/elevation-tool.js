// SPDX-License-Identifier: Apache-2.0
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { extname, posix, win32 } from 'node:path';
import { ContractError } from './ids.js';
import { portableExecutableName } from './reliability/executable-name.js';

const MIN_TIMEOUT_MS = 100;
const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 3_600_000;
// Security: policy data for the non-interactive elevation guard. A shell may only
// receive an explicit command or script argument — never open a prompt on a tty.
const POWERSHELL_COMMAND_FLAGS = ['-command', '-c', '-encodedcommand', '-e', '-file', '-f'];
const POWERSHELL_INTERACTIVE_FLAGS = ['-noexit', '-interactive'];
const CMD_COMMAND_FLAGS = ['/c'];
const POSIX_SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh', 'ash', 'csh', 'tcsh', 'fish', 'nu', 'busybox']);
// Flags whose next argv item is a value, not a script file.
const SHELL_FLAGS_WITH_VALUE = new Set(['-o', '-O', '-P', '-b', '-D', '-A']);
const WINDOWS_EXECUTABLE_EXTENSIONS = new Set(['.com', '.exe', '.bat', '.cmd']);

export function elevationDefinition(paths, broker, options = {}) {
  if (!broker || typeof broker.execute !== 'function') return null;
  return {
    name: 'system_elevate', version: 1,
    purpose: 'Run one exact host executable with operating-system elevation after mandatory semantic review. Native UAC or sudo authentication blocks execution until the operating system accepts or rejects it. Interactive shells are rejected: shell executables require an explicit non-interactive command or script in argv. Never supplies, stores, or exposes an administrator password.',
    // Why: native authentication owns the acquisition wait. The broker starts the bounded
    // command deadline only after the operating system starts the elevated helper.
    sideEffect: 'unknown', scope: 'host', cancellation: true, timeoutMs: null,
    inputSchema: {
      type: 'object', properties: {
        executable: { type: 'string', minLength: 1, maxLength: 4096, description: 'Required installed command name or absolute executable path. Do not include arguments here.' },
        args: { type: 'array', items: { type: 'string' }, maxItems: 64, description: 'Ordered non-interactive argument vector. Defaults to an empty array.' },
        cwd: { type: 'string', minLength: 1, maxLength: 4096, description: 'Working directory for the elevated process. Defaults to the agent working directory.' },
        reason: { type: 'string', minLength: 1, maxLength: 1024, description: 'Required concise explanation of why operating-system elevation is necessary.' },
        expected_effect: { type: 'string', minLength: 1, maxLength: 2048, description: 'Required concrete description of the privileged change or observation expected.' },
        timeout_ms: { type: 'integer', minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, description: `Elevated-process deadline in milliseconds. Defaults to ${DEFAULT_TIMEOUT_MS}.` },
      }, required: ['executable', 'reason', 'expected_effect'], additionalProperties: false,
    },
    validate: (args) => validateElevation(paths, args, options),
    executor: (request, signal) => broker.execute(request, signal),
  };
}

async function validateElevation(paths, input, options) {
  requireRequestShape(input);
  const args = validateArguments(input.args ?? []);
  rejectSecretLiterals([input.reason, input.expected_effect, ...args]);
  // Why: bounded scalars are validated before any filesystem probing — an invalid
  // timeout must fail cheaply instead of paying a PATH x PATHEXT stat fan-out first.
  const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ContractError('elevation_timeout_invalid',
      `elevation timeout must be ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS} milliseconds`);
  }
  const cwd = await paths.resolveDirectory(input.cwd ?? '.');
  const executable = await resolveExecutable(input.executable, options);
  assertNonInteractiveElevation(executable, args);
  return {
    args: {
      executable, args, cwd: cwd.path, reason: input.reason.trim(),
      expected_effect: input.expected_effect.trim(), timeout_ms: timeoutMs,
    },
    resolved: {
      path: executable, executable, argv: args, cwd: cwd.path, insideWorkspace: cwd.insideWorkspace,
      reviewComplexity: 'privileged_execution', reviewPurpose: 'host_elevation', recovery: cwd.recovery,
    },
  };
}

export function assertNonInteractiveElevation(executable, args) {
  const name = portableExecutableName(executable);
  if (['powershell', 'pwsh'].includes(name)) {
    // Security: -NoExit/-Interactive keep the elevated session open after the command.
    if (args.some((item) => POWERSHELL_INTERACTIVE_FLAGS.includes(item.toLowerCase()))) rejectInteractiveShell();
    requireCommandArgument(args, POWERSHELL_COMMAND_FLAGS);
    return;
  }
  if (name === 'cmd') {
    requireCommandArgument(args, CMD_COMMAND_FLAGS);
    return;
  }
  if (POSIX_SHELLS.has(name)) {
    const lower = args.map((item) => item.toLowerCase());
    // Explicit interactive intent is rejected even alongside a command payload,
    // including clustered forms like -ic or -li.
    if (lower.some((item) => item === '--interactive' || /^-[a-z]*i[a-z]*$/u.test(item))) rejectInteractiveShell();
    const commandIndex = lower.findIndex((item) => /^-[a-z]*c$/u.test(item));
    if (commandIndex >= 0 && args[commandIndex + 1]?.trim()) return;
    // Only a positional that is not the value of a value-taking flag counts as a
    // script file — `sh -o errexit` supplies no script and would read a prompt.
    const script = args.find((item, index) => !item.startsWith('-')
      && !(index > 0 && SHELL_FLAGS_WITH_VALUE.has(lower[index - 1])));
    if (!script) rejectInteractiveShell();
  }
}

function requireCommandArgument(args, commandFlags) {
  const index = args.findIndex((item) => commandFlags.includes(item.toLowerCase()));
  if (index < 0 || !args[index + 1]?.trim()) rejectInteractiveShell();
}

function rejectInteractiveShell() {
  throw new ContractError(
    'elevation_interactive_shell_forbidden',
    'elevation cannot open an interactive shell; provide an explicit non-interactive command or script in argv',
  );
}

function requireRequestShape(input) {
  const allowed = new Set(['executable', 'args', 'cwd', 'reason', 'expected_effect', 'timeout_ms']);
  const bounded = (value, maximum) => typeof value === 'string' && value.trim().length > 0
    && value.length <= maximum && !value.includes('\0');
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || !bounded(input.executable, 4096) || !bounded(input.reason, 1024)
    || !bounded(input.expected_effect, 2048) || Object.keys(input).some((key) => !allowed.has(key))
    || (input.cwd !== undefined && !bounded(input.cwd, 4096))) {
    // Why: cwd is bounded here too so a bad cwd fails with an elevation-specific
    // contract code instead of an unrelated workspace-path error from resolution.
    throw new ContractError('elevation_request_invalid', 'elevation requires an executable, reason, and expected effect');
  }
}

function validateArguments(args) {
  if (!Array.isArray(args) || args.length > 64
    || args.some((item) => typeof item !== 'string' || item.length > 4096 || item.includes('\0'))) {
    throw new ContractError('elevation_args_invalid', 'elevated argv is invalid or exceeds bounds');
  }
  return [...args];
}

function rejectSecretLiterals(values) {
  if (values.some((value) => /(?:bearer\s+|api[_-]?key\s*[=:]|token\s*[=:]|password\s*[=:])/iu.test(value))) {
    throw new ContractError('elevation_secret_argument_forbidden', 'secret-like literal values cannot be placed in elevated requests');
  }
}

async function resolveExecutable(value, options) {
  const platform = options.platform ?? process.platform;
  // Why: every path helper must follow the effective platform — host-bound helpers
  // would split a ';' PATH on ':' when win32 is injected (and vice versa).
  const pathModule = platform === 'win32' ? win32 : posix;
  if (pathModule.isAbsolute(value)) return executableFile(value, platform);
  if (pathModule.parse(value).dir || /[\\/]/u.test(value)) {
    throw new ContractError('elevation_executable_invalid', 'elevated executables must use an absolute path or an installed command name');
  }
  const environment = options.environment ?? process.env;
  const pathValue = environment.PATH ?? environment.Path ?? '';
  const suffixes = platform === 'win32' ? windowsSuffixes(value, environment.PATHEXT) : [''];
  for (const directory of pathValue.split(pathModule.delimiter).filter(Boolean)) {
    // Security: only trusted absolute install locations — a relative PATH entry
    // would resolve binaries against the agent's (possibly workspace) CWD.
    if (!pathModule.isAbsolute(directory)) continue;
    for (const suffix of suffixes) {
      try {
        return await executableFile(pathModule.join(directory, `${value}${suffix}`), platform);
      } catch { /* continue bounded PATH search */ }
    }
  }
  throw new ContractError('elevation_executable_not_found', 'elevated executable was not found in the installed command path');
}

function windowsSuffixes(value, pathExt) {
  if (extname(value)) return [''];
  return String(pathExt ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((item) => item.toLowerCase());
}

async function executableFile(path, platform = process.platform) {
  try {
    const info = await stat(path);
    // Why: access(X_OK) alone passes directories on POSIX and any existing file on
    // Windows — a regular file plus the platform's executability signal is required.
    if (!info.isFile()) throw new Error('not a regular file');
    if (platform === 'win32') {
      if (!WINDOWS_EXECUTABLE_EXTENSIONS.has(extname(path).toLowerCase())) throw new Error('no executable extension');
    } else {
      await access(path, constants.X_OK);
    }
    return path;
  } catch {
    throw new ContractError('elevation_executable_not_found', 'elevated executable is unavailable');
  }
}
