// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { ContractError } from '../ids.js';
import {
  normalizeShellExecutionError, shellDiagnosticVisibility, shellReliabilitySignals, shellToolGuidance,
} from '../reliability/host-environment.js';
import { inlineInterpreterGuidance, inlineInterpreterInvocation } from '../reliability/command-shaping.js';
import { portableExecutableName } from '../reliability/executable-name.js';
import { detachedProcessInvocation, longRunningForegroundInvocation } from '../reliability/process-lifecycle.js';
import { processLaunchesExternalBrowser } from '../reliability/external-browser.js';
import { shellObservationPurpose } from '../reliability/shell-observation.js';
import { normalizeArgumentAliases } from './argument-normalization.js';

const MAX_SCRIPT_LENGTH = 32_768;
const MAX_FIELD_LENGTH = 4_096;
const MAX_ARG_COUNT = 64;
const MAX_ACCEPTED_EXIT_CODES = 16;
const MAX_EXIT_CODE = 255;
const MAX_PROCESS_TIMEOUT_MS = 120_000;
const MAX_SHELL_TIMEOUT_MS = 3_600_000;
const MAX_OUTPUT_BYTES = 1_048_576;
const MAX_CAPTURED_OUTPUT_BYTES = 262_144;
const TERMINATION_ESCALATION_MS = 250;
const SECRET_LITERAL = /(?:bearer\s*[:=]?\s+|authorization\s*:|(?:api[_-]?key|token|password)\s*["']?\s*[:=]\s*["']?)/iu;
const SECRET_FLAG = /^--?(?:[\w-]*[-_])?(?:token|api[-_]?key|password|secret|credential|authorization|auth)$/iu;
const SCRIPT_SECRET_FLAG = /(?:^|[\s"'])--?(?:[\w-]*[-_])?(?:token|api[-_]?key|password|secret|credential|authorization|auth)["']?\s+\S/iu;

export function processRunDefinition(paths, references = null) {
  const inlineGuidance = inlineInterpreterGuidance();
  return {
    name: 'process_run', version: 1,
    purpose: 'Run one bounded installed host program with an explicit argument vector and captured output.',
    sideEffect: 'unknown', scope: 'host', cancellation: true, timeoutMs: 120_000,
    inputSchema: {
      type: 'object', properties: {
        executable: { type: 'string', minLength: 1, maxLength: 4096, description: 'Required installed command name or executable path. Do not include arguments in this field.' },
        // Keep the item-length boundary in local validation. Some otherwise compatible
        // llama.cpp grammar compilers reject maxLength when nested below array items.
        args: { type: 'array', items: { type: 'string' }, maxItems: 64, description: `Ordered argument vector without the executable. Defaults to an empty array. ${inlineGuidance}` },
        cwd: { type: 'string', minLength: 1, maxLength: 4096, description: 'Working directory for the process. Defaults to the agent working directory.' },
        stdin_ref: { type: 'string', maxLength: 180, description: `Optional nna_ref_draft identifier whose exact stored text is sent to standard input. Prefer this for generated multi-statement interpreter source; for example, node args ["-"] or python args ["-"].` },
        accepted_exit_codes: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 255 }, maxItems: 16, description: 'Exit codes that count as successful completion. Must include 0 and defaults to [0]. Add codes only when the invoked program documents them as expected results.' },
        timeout_ms: { type: 'integer', minimum: 100, maximum: 120000, description: 'Process deadline in milliseconds. Defaults to 60000.' },
      }, required: ['executable'], additionalProperties: false,
    },
    validate: async (args) => validateProcessRequest(paths, args, references),
    executor: (request, signal) => runProcess(request.args, signal, false, references),
  };
}

export function shellRunDefinition(paths, references = null, platform = process.platform, administrator = null) {
  const guidance = shellToolGuidance(platform);
  return {
    name: 'shell_run', version: 2,
    purpose: `Run one bounded terminal workflow in the host platform shell and capture its output. ${guidance} A zero exit confirms process completion, not that every internal diagnostic succeeded. The result identifies standard-error output and scripts that reduce diagnostic visibility. The complete script, including background or detached behavior, is reviewed before execution.`,
    sideEffect: 'unknown', scope: 'host', cancellation: true, timeoutMs: 3_600_000,
    inputSchema: {
      type: 'object', properties: {
        script: { type: 'string', minLength: 1, maxLength: 32768, description: 'Required complete foreground script using the selected interpreter syntax. Administrator scripts are limited to 8192 characters. Detaching a process requires authenticated user intent for that background process.' },
        shell: { type: 'string', enum: ['auto', 'powershell', 'pwsh', 'cmd', 'sh', 'bash'], description: 'Interpreter; defaults to auto. Prefer auto. Follow the authoritative host environment guidance.' },
        cwd: { type: 'string', minLength: 1, maxLength: 4096, description: 'Working directory for the script. Defaults to the agent working directory.' },
        privilege: { type: 'string', enum: ['user', 'administrator'], description: 'Defaults to user. Administrator requires Windows Console, semantic approval, then native UAC for this operation only.' },
        reason: { type: 'string', minLength: 1, maxLength: 1024, description: 'Required for administrator privilege. Explain why this operation needs administrator access. Verify the target afterward. Do not reboot automatically; report required reboots to the user.' },
        stdin_ref: { type: 'string', maxLength: 180, description: 'Optional nna_ref_draft identifier whose exact stored text is sent to standard input.' },
        accepted_exit_codes: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 4294967295 }, maxItems: 16, description: 'Documented successful exit codes; include 0. Defaults to [0]. User privilege permits 0–255; administrator permits Windows codes such as MSI 3010. Never mask unrelated failures.' },
        timeout_ms: { type: 'integer', minimum: 100, maximum: 3600000, description: 'Script deadline in milliseconds. Defaults to 600000. Administrator execution starts this deadline after native authentication.' },
      }, required: ['script'], additionalProperties: false,
    },
    normalizeArgs: (args) => normalizeArgumentAliases(args, {
      script: ['command', 'content', 'code', 'command_text'], cwd: ['working_directory', 'workingDirectory'],
      stdin_ref: ['stdinRef'], accepted_exit_codes: ['acceptedExitCodes'], timeout_ms: ['timeout', 'timeoutMs'],
    }),
    validate: async (args) => validateShellRequest(paths, args, references, platform, administrator),
    executor: (request, signal) => request.args.privilege === 'administrator'
      ? administrator.execute(request, signal) : runShell(request.args, signal, references),
  };
}

async function validateShellRequest(paths, input, references, platform, administrator) {
  const allowed = new Set(['script', 'shell', 'cwd', 'timeout_ms', 'stdin_ref', 'accepted_exit_codes', 'privilege', 'reason']);
  if (!input || typeof input.script !== 'string' || input.script.trim().length < 1
    || input.script.length > MAX_SCRIPT_LENGTH || input.script.includes('\0')
    || Object.keys(input).some((key) => !allowed.has(key))) {
    throw new ContractError('shell_request_invalid', 'shell requires one non-empty bounded script');
  }
  if (SECRET_LITERAL.test(input.script) || SCRIPT_SECRET_FLAG.test(input.script)) {
    throw new ContractError('shell_secret_argument_forbidden', 'secret-like literal values cannot be placed in shell scripts');
  }
  rejectNativeElevationScript(input.script);
  const privileged = validateAdministratorRequest(input, platform, administrator);
  const shell = input.shell ?? 'auto';
  if (!['auto', 'powershell', 'pwsh', 'cmd', 'sh', 'bash'].includes(shell)) {
    throw new ContractError('shell_interpreter_invalid', 'requested shell is not supported');
  }
  const cwd = await paths.resolveDirectory(input.cwd ?? '.');
  const timeoutMs = input.timeout_ms ?? 600_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_SHELL_TIMEOUT_MS) {
    throw new ContractError('shell_timeout_invalid', 'shell timeout must be 100 to 3600000 milliseconds');
  }
  const invocation = shellInvocation(shell, input.script, platform);
  const stdinRef = validateStdinReference(input.stdin_ref, references);
  const acceptedExitCodes = validateAcceptedExitCodes(input.accepted_exit_codes, 'shell_exit_codes_invalid', privileged ? 4294967295 : MAX_EXIT_CODE);
  const reliabilitySignals = shellReliabilitySignals(input.script, invocation.shell);
  const reviewPurpose = shellReviewPurpose(input.script, invocation.shell);
  return {
    args: { script: input.script, shell: invocation.shell, cwd: cwd.path, timeout_ms: timeoutMs,
      accepted_exit_codes: acceptedExitCodes, ...(stdinRef ? { stdin_ref: stdinRef } : {}),
      ...(privileged ? { privilege: 'administrator', reason: input.reason.trim() } : {}) },
    resolved: {
      path: cwd.path, executable: invocation.executable, shell: invocation.shell, script: input.script,
      reviewComplexity: shellComplexity(input.script, reliabilitySignals), reliabilitySignals,
      reviewPurpose, readOnly: !privileged && isObservationPurpose(reviewPurpose),
      insideWorkspace: cwd.insideWorkspace, recovery: cwd.recovery,
    },
  };
}

function validateAdministratorRequest(input, platform, administrator) {
  if ((input.privilege ?? 'user') === 'user') return false;
  const reject = (message, field, correction) => {
    const error = new ContractError('native_elevation_unavailable', message);
    error.toolMetadata = { field, correction };
    throw error;
  };
  if (input.privilege !== 'administrator') reject('Use user or administrator privilege.', 'privilege', 'replace_field_value');
  if (platform !== 'win32' || !administrator) reject('Administrator execution requires a local Windows Console. Ask the user to run the command manually.', 'privilege', 'use_user_privilege_or_manual_execution');
  if (!['auto', 'powershell'].includes(input.shell ?? 'auto')) reject('Administrator execution supports Windows PowerShell only.', 'shell', 'use_auto');
  if (input.stdin_ref) reject('Administrator execution requires the complete script inline, not a draft reference.', 'stdin_ref', 'remove_field_and_supply_script');
  if (typeof input.reason !== 'string' || !input.reason.trim()) reject('Explain why administrator access is required.', 'reason', 'add_required_field');
  if (input.reason.length > 1024 || SECRET_LITERAL.test(input.reason)) reject('Use a bounded explanation without secret-like literals.', 'reason', 'replace_field_value');
  if (input.script.length > 8192) reject('Administrator scripts must contain at most 8192 characters.', 'script', 'reduce_field_value_or_size');
  return true;
}

async function runShell(input, signal, references) {
  const invocation = shellInvocation(input.shell, input.script);
  try {
    return await runProcess({ ...input, executable: invocation.executable, args: invocation.args }, signal, true, references);
  } catch (error) {
    throw normalizeShellExecutionError(error, invocation.shell);
  }
}

export function shellInvocation(requested, script, platform = process.platform) {
  const shell = requested === 'auto' ? (platform === 'win32' ? 'powershell' : 'sh') : requested;
  if (shell === 'powershell') return { shell, executable: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script] };
  if (shell === 'pwsh') return { shell, executable: 'pwsh', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script] };
  if (shell === 'cmd') return { shell, executable: 'cmd.exe', args: ['/d', '/s', '/c', script] };
  if (shell === 'bash') return { shell, executable: 'bash', args: ['-c', script] };
  return { shell: 'sh', executable: 'sh', args: ['-c', script] };
}

function shellComplexity(script, signals = shellReliabilitySignals(script)) {
  // Why: PowerShell Format-* cmdlets only shape output. Destructive format must
  // end at the command token instead of matching the hyphen word boundary.
  if (/(?:^|[;&|\n]\s*)(?:rm\s+-[^\n]*r[^\n]*f|format(?:\.com)?(?=\s|$)|diskpart\b|shutdown\b|reboot\b|git\s+(?:clean\s+-[^\n]*f|reset\s+--hard)|Remove-Item\b[^\n]*(?:-Recurse|-Force)|(?:del|erase|rmdir)\b)/iu.test(script)) return 'destructive_shell';
  if (signals.includes('detached_process')) return 'detached_shell';
  if (signals.includes('long_running_foreground')) return 'long_running_foreground_shell';
  if (signals.length >= 2) return 'fragile_shell';
  if (/\r?\n|&&|\|\||[|;<>]/u.test(script)) return 'compound_shell';
  return 'simple_shell';
}

function shellReviewPurpose(script, shell) {
  const observation = shellObservationPurpose(script, shell);
  if (observation) return observation;
  return /^\s*(?:ping|ping6|nslookup|host|dig|traceroute|tracert|pathping|Test-Connection|Resolve-DnsName)\b[^;&|\n]*\s*$/iu.test(script)
    ? 'network_diagnostic' : null;
}

async function validateProcessRequest(paths, input, references) {
  const allowed = new Set(['executable', 'args', 'cwd', 'timeout_ms', 'stdin_ref', 'accepted_exit_codes']);
  if (!input || typeof input.executable !== 'string' || input.executable.length < 1 || input.executable.length > MAX_FIELD_LENGTH
    || input.executable.includes('\0')
    || Object.keys(input).some((key) => !allowed.has(key))) {
    throw new ContractError('process_request_invalid', 'process requires a simple executable name and bounded options');
  }
  const executable = normalizedExecutable(input.executable);
  const args = input.args ?? [];
  if (!Array.isArray(args) || args.length > MAX_ARG_COUNT
    || args.some((item) => typeof item !== 'string' || item.length > MAX_FIELD_LENGTH || item.includes('\0'))) {
    throw new ContractError('process_args_invalid', 'process argv is invalid or exceeds bounds');
  }
  if (args.some((item, index) => SECRET_LITERAL.test(item)
    || (index > 0 && SECRET_FLAG.test(args[index - 1]))
    || SCRIPT_SECRET_FLAG.test(item))) {
    throw new ContractError('process_secret_argument_forbidden', 'secret-like values cannot be placed in process argv');
  }
  rejectNativeElevationProcess(executable, args);
  const cwd = await paths.resolveDirectory(input.cwd ?? '.');
  const timeoutMs = input.timeout_ms ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_PROCESS_TIMEOUT_MS) {
    throw new ContractError('process_timeout_invalid', 'process timeout must be 100 to 120000 milliseconds');
  }
  const stdinRef = validateStdinReference(input.stdin_ref, references);
  const acceptedExitCodes = validateAcceptedExitCodes(input.accepted_exit_codes, 'process_exit_codes_invalid');
  const reviewPurpose = processReviewPurpose(executable, args);
  return { args: { executable: input.executable, args: [...args], cwd: cwd.path, timeout_ms: timeoutMs,
    accepted_exit_codes: acceptedExitCodes, ...(stdinRef ? { stdin_ref: stdinRef } : {}) }, resolved: {
    path: cwd.path, executable: input.executable, argv: [...args], shell: false,
    reviewComplexity: processComplexity(executable, args),
    reliabilitySignals: processReliabilitySignals(executable, args),
    insideWorkspace: cwd.insideWorkspace, reviewPurpose,
    readOnly: isObservationPurpose(reviewPurpose), recovery: cwd.recovery,
  } };
}

function isObservationPurpose(value) {
  return value === 'filesystem_observation' || value === 'host_observation';
}

function processReliabilitySignals(executable, args) {
  const signals = [];
  if (inlineInterpreterInvocation(executable, args)) signals.push('inline_interpreter_code');
  const commandIndex = args.findIndex((item) => /^(?:-c|-command|\/c)$/iu.test(item));
  const lifecycleSource = commandIndex >= 0 ? args[commandIndex + 1] : args.join(' ');
  if (detachedProcessInvocation(lifecycleSource, executable)) {
    signals.push('detached_process');
  } else if (longRunningForegroundInvocation(`${executable} ${args.join(' ')}`)) {
    signals.push('long_running_foreground');
  }
  if (processLaunchesExternalBrowser(executable, args)) signals.push('external_browser');
  return Object.freeze(signals);
}

function processReviewPurpose(executable, args) {
  if (['ping', 'ping6', 'nslookup', 'host', 'dig', 'traceroute', 'tracert', 'pathping'].includes(executable)) {
    return 'network_diagnostic';
  }
  if (!['powershell', 'pwsh'].includes(executable) || args.length !== 2
    || !/^(?:-c|-command)$/iu.test(args[0])) return null;
  const command = args[1].trim();
  const observation = shellObservationPurpose(command, executable);
  if (observation) return observation;
  return /^(?:Test-Connection\s+(?:-ComputerName\s+)?[A-Za-z0-9._:-]+(?:\s+-Count\s+\d{1,3})?|Resolve-DnsName\s+(?:-Name\s+)?[A-Za-z0-9._:-]+)$/iu.test(command)
    ? 'network_diagnostic' : null;
}

function processComplexity(executable, args) {
  if (['rm', 'rmdir', 'del', 'erase', 'format', 'shutdown', 'reboot', 'diskpart', 'taskkill'].includes(executable)) return 'destructive_command';
  if (['cmd', 'powershell', 'pwsh', 'sh', 'bash', 'zsh', 'fish', 'wsl'].includes(executable)) return 'shell_command';
  if (['node', 'python', 'python3', 'ruby', 'perl'].includes(executable)
    && args.some((item) => ['-e', '--eval', '-c', '--command'].includes(item.toLowerCase()))) return 'inline_code';
  if (executable === 'git' && (args[0] === 'clean' || (args[0] === 'reset' && args.includes('--hard')))) return 'destructive_command';
  if (['npm', 'npx', 'pnpm', 'yarn', 'bun'].includes(executable)
    && ['run', 'exec', 'x', 'dlx'].includes(args[0]?.toLowerCase())) return 'opaque_package_script';
  if (args.length > 16) return 'large_argv';
  if (args.some((item) => /[*?{}[\]$`]|\(\?[<!=:]|\\[dDsSwW]/u.test(item))) return 'interpreted_pattern';
  if (args.some((item) => ['--eval', '--execute', '--command'].includes(item.toLowerCase()))) return 'dynamic_flag';
  return 'simple_argv';
}

export async function runProcess(input, signal, shellTool = false, references = null) {
  if (signal.aborted) throw new ContractError('tool_cancelled', 'process was cancelled');
  const stdin = input.stdin_ref ? references?.resolve(input.stdin_ref, 'draft').value : null;
  if (input.stdin_ref && typeof stdin !== 'string') throw new ContractError('reference_missing', 'stdin draft reference is unavailable or expired');
  const child = spawn(input.executable, input.args, {
    cwd: input.cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', env: operationalEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(stdin ?? '');
  const output = collectOutput(child, MAX_OUTPUT_BYTES);
  const abort = () => terminateTree(child, 'cancelled');
  signal.addEventListener('abort', abort, { once: true });
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      terminateTree(child, 'timeout');
      resolve({ boundary: 'timeout' });
    }, input.timeout_ms);
  });
  try {
    const settled = await Promise.race([output.then((value) => ({ value })), timeout]);
    if (signal.aborted) throw new ContractError('tool_cancelled', 'process was cancelled');
    if (settled.boundary === 'timeout') throw new ContractError('tool_timeout', 'process exceeded its deadline');
    const result = processResultEvidence(settled.value, shellTool ? shellDiagnosticVisibility(input.script, input.shell) : null);
    const acceptedExitCodes = input.accepted_exit_codes ?? [0];
    const diagnosticMetadata = processDiagnosticMetadata(result);
    if (result.output_limit_exceeded) {
      return {
        status: 'failed', reasonCode: 'process_output_too_large', effectCertainty: 'unknown',
        content: JSON.stringify(result, null, 2),
        metadata: {
          exitCode: result.exit_code, signal: result.signal, acceptedExitCodes: [...acceptedExitCodes],
          shell: shellTool ? input.shell : false, bytesObserved: result.bytes_observed,
          outputLimitBytes: MAX_OUTPUT_BYTES, captureLimitBytes: result.capture_limit_bytes,
          terminationRequested: result.termination_requested, ...diagnosticMetadata,
        },
      };
    }
    const succeeded = result.signal === null && acceptedExitCodes.includes(result.exit_code);
    const completedNonzero = result.signal === null && Number.isSafeInteger(result.exit_code);
    return {
      ...(succeeded ? {} : {
        status: completedNonzero ? 'completed_nonzero' : 'failed',
        reasonCode: result.signal === null ? 'process_exit_nonzero' : 'process_signal_exit',
      }),
      content: JSON.stringify(result, null, 2),
      metadata: { exitCode: result.exit_code, signal: result.signal,
        acceptedExitCodes: [...acceptedExitCodes], shell: shellTool ? input.shell : false, ...diagnosticMetadata },
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

function collectOutput(child, limit) {
  return new Promise((resolve, reject) => {
    const perStreamCapture = Math.floor(MAX_CAPTURED_OUTPUT_BYTES / 2);
    const stdout = boundedOutputCapture(perStreamCapture);
    const stderr = boundedOutputCapture(perStreamCapture);
    let bytes = 0, stdoutBytes = 0, stderrBytes = 0;
    let timedOut = false, outputLimitExceeded = false, terminationReason = null;
    const consume = (kind, chunk) => {
      bytes += chunk.length;
      if (kind === 'stdout') {
        stdoutBytes += chunk.length;
        stdout.observe(chunk);
      }
      else {
        stderrBytes += chunk.length;
        stderr.observe(chunk);
      }
      if (!outputLimitExceeded && bytes > limit) {
        outputLimitExceeded = true;
        terminateTree(child, 'output_limit');
      }
    };
    child.stdout.on('data', (chunk) => consume('stdout', chunk));
    child.stderr.on('data', (chunk) => consume('stderr', chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({
      exit_code: code, signal, stdout: stdout.text(), stderr: stderr.text(), timedOut,
      stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes,
      ...(outputLimitExceeded ? {
        output_limit_exceeded: true, bytes_observed: bytes,
        capture_limit_bytes: MAX_CAPTURED_OUTPUT_BYTES, termination_requested: true,
        termination_reason: terminationReason,
      } : {}),
    }));
    child.markTimedOut = () => {
      timedOut = true;
    };
    child.markTermination = (reason) => {
      terminationReason ??= reason;
    };
  });
}

function processResultEvidence(result, diagnosticVisibility) {
  return Object.freeze({
    ...result,
    ...(result.stderr_bytes > 0 ? { diagnostic_outcome: 'stderr_present' } : {}),
    ...(diagnosticVisibility ? { diagnostic_visibility: diagnosticVisibility } : {}),
  });
}

function processDiagnosticMetadata(result) {
  return Object.freeze({
    ...(result.diagnostic_outcome ? {
      diagnosticOutcome: result.diagnostic_outcome, stderrBytes: result.stderr_bytes,
    } : {}),
    ...(result.diagnostic_visibility ? { diagnosticVisibility: result.diagnostic_visibility } : {}),
  });
}

function boundedOutputCapture(maximum) {
  const marker = Buffer.from('\n...[observed output omitted]...\n', 'utf8');
  const contentLimit = Math.max(0, maximum - marker.length);
  const headLimit = Math.ceil(contentLimit * 0.7);
  const tailLimit = contentLimit - headLimit;
  let head = Buffer.alloc(0), tail = Buffer.alloc(0), observed = 0;
  return Object.freeze({
    observe(chunk) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      observed += value.length;
      const headRemaining = Math.max(0, headLimit - head.length);
      if (headRemaining > 0) head = Buffer.concat([head, value.subarray(0, headRemaining)]);
      if (tailLimit > 0) tail = Buffer.concat([tail, value]).subarray(-tailLimit);
    },
    text() {
      if (observed <= contentLimit) return cleanUtf8(Buffer.concat([head, tail.subarray(Math.max(0, tail.length - (observed - head.length)))]));
      return `${cleanUtf8(head)}${marker.toString('utf8')}${cleanUtf8(tail)}`;
    },
  });
}

function cleanUtf8(value) {
  return value.toString('utf8').replace(/^\uFFFD|\uFFFD$/gu, '');
}

function terminateTree(child, reason = 'termination') {
  if (child.terminationStarted) return;
  child.terminationStarted = true;
  child.markTermination?.(reason);
  if (reason === 'timeout') child.markTimedOut?.();
  if (child.exitCode !== null || !Number.isSafeInteger(child.pid)) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', shell: false });
    killer.on('error', () => child.kill('SIGKILL'));
    killer.unref();
    const escalation = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, TERMINATION_ESCALATION_MS);
    escalation.unref();
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    const escalation = setTimeout(() => {
      if (child.exitCode !== null) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, TERMINATION_ESCALATION_MS);
    escalation.unref();
  }
}

export function operationalEnvironment(environment = process.env) {
  const allowed = [
    // Executable, shell, and operating-system discovery.
    'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'windir', 'SystemDrive', 'ComSpec', 'OS',
    'ProgramData', 'ALLUSERSPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
    'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'PSModulePath',
    // User identity and per-user application/configuration paths. These are locations, not credentials.
    'HOME', 'USER', 'LOGNAME', 'SHELL', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME',
    'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'LOGONSERVER', 'APPDATA', 'LOCALAPPDATA', 'PUBLIC',
    'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    // Locale, terminal behavior, temporary storage, and an already-authorized user SSH agent.
    'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM', 'NO_COLOR',
    'SSH_AUTH_SOCK', 'SSH_AGENT_PID',
  ];
  return Object.fromEntries(allowed.filter((key) => environment[key]).map((key) => [key, environment[key]]));
}

function normalizedExecutable(value) {
  return portableExecutableName(value);
}

function rejectNativeElevationProcess(executable, args) {
  const direct = ['sudo', 'doas', 'pkexec', 'runas'].includes(executable);
  const powershellRunAs = ['powershell', 'pwsh'].includes(executable)
    && args.some((item) => /\bStart-Process\b/iu.test(item))
    && args.some((item) => /(?:^|\s)-Verb\s+RunAs(?:\s|$)/iu.test(item));
  if (direct || powershellRunAs) rejectNativeElevation();
}

function rejectNativeElevationScript(script) {
  const direct = /(?:^|[;&|\n]\s*)(?:sudo|doas|pkexec|runas(?:\.exe)?)\b/iu.test(script);
  const powershellRunAs = /\bStart-Process\b[^\n;&|]*\s-Verb\s+RunAs(?:\s|$)/iu.test(script);
  if (direct || powershellRunAs) rejectNativeElevation();
}

function rejectNativeElevation() {
  throw new ContractError(
    'native_elevation_unavailable',
    'Direct privilege launchers are unavailable. For local Windows Console use shell_run with privilege administrator and reason. On other surfaces ask the user to run the command manually, then continue from their result.',
  );
}

function validateStdinReference(value, references) {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw new ContractError('process_stdin_ref_invalid', 'stdin_ref must be an nna_ref_draft identifier');
  if (!references) throw new ContractError('reference_unavailable', 'draft references are unavailable for this process tool');
  references.resolve(value, 'draft');
  return value;
}

function validateAcceptedExitCodes(value, code, maximum = MAX_EXIT_CODE) {
  const exitCodes = value ?? [0];
  if (!Array.isArray(exitCodes) || exitCodes.length < 1 || exitCodes.length > MAX_ACCEPTED_EXIT_CODES
    || !exitCodes.includes(0) || new Set(exitCodes).size !== exitCodes.length
    || exitCodes.some((item) => !Number.isSafeInteger(item) || item < 0 || item > maximum)) {
    throw new ContractError(code, `accepted exit codes must be 1 to 16 unique integers from 0 through ${maximum} and include 0`);
  }
  return Object.freeze([...exitCodes]);
}
