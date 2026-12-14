// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractError } from './ids.js';

const HELPER_PATH = fileURLToPath(new URL('./elevation-helper.js', import.meta.url));
// Bounded: a helper result carries at most two 1 MiB output buffers plus framing.
const MAX_RESULT_BYTES = 3 * 1_048_576;
const CANCEL_FORCE_DELAY_MS = 5_000;
const RESULT_DEGRADE_CODES = ['elevation_result_unavailable', 'elevation_result_invalid'];

export class ElevationBroker {
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform;
    this.nodePath = options.nodePath ?? process.execPath;
    this.helperPath = options.helperPath ?? HELPER_PATH;
    this.root = options.root ?? join(tmpdir(), 'not-native-agent-elevation');
    this.interactive = options.interactive;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.now = options.now ?? Date.now;
  }

  async execute(request, signal) {
    if (!this.interactive || typeof this.interactive.run !== 'function') {
      throw new ContractError('elevation_interactive_required', 'elevation requires a local interactive Console');
    }
    // Why: validate before any state — an unusable signal must fail the request up
    // front instead of orphaning an already-spawned elevated launcher.
    if (!signal || typeof signal.addEventListener !== 'function') {
      throw new ContractError('elevation_signal_invalid', 'elevation requires an abort signal');
    }
    const operation = await this.#prepare(request);
    // The launcher promise must be tracked: if the interactive surface invokes it and
    // then throws without awaiting, an unawaited rejection would escape and cleanup
    // would delete the request/result files while the elevated helper is still running.
    let pendingLaunch = null;
    try {
      let launched = false;
      const launch = () => {
        launched = true;
        pendingLaunch = this.#launch(operation, signal);
        // Why: neutralize the unhandled-rejection path early; the original promise is
        // still awaited below so the elevated process settles before cleanup.
        pendingLaunch.catch(() => undefined);
        return pendingLaunch;
      };
      let status;
      try {
        status = await this.interactive.run(launch, elevationNotice(request));
      }
      catch (error) {
        if (!launched) throw error;
        // Invariant: once the launcher was invoked, a failed UI handoff cannot prove the command had no effect.
        status = { exitCode: null };
      }
      status ??= { exitCode: null };
      let exists;
      try {
        exists = await resultExists(operation.resultPath);
      }
      catch (error) {
        return degradeForResultError(error, status);
      }
      if (!exists) {
        if (status.authorization !== 'denied') return missingResult(status);
        return {
          status: 'failed', reasonCode: 'elevation_not_authorized', effectCertainty: 'none',
          content: 'The operating system did not authorize the elevated operation.',
          metadata: { elevated: false, exitCode: status.exitCode ?? null },
        };
      }
      try {
        return await readResult(operation.resultPath, operation);
      }
      catch (error) {
        return degradeForResultError(error, status);
      }
    } finally {
      if (pendingLaunch) await pendingLaunch.catch(() => undefined);
      await rm(operation.directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async #prepare(request) {
    validateRequestShape(request);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const root = await lstat(this.root);
    if (!root.isDirectory() || root.isSymbolicLink()
      || (process.getuid && root.uid !== process.getuid())) {
      throw new ContractError('elevation_directory_unsafe', 'elevation request directory is not owned by this process');
    }
    await chmod(this.root, 0o700);
    const secured = await lstat(this.root);
    if (process.getuid && ((secured.mode & 0o077) !== 0 || secured.uid !== process.getuid())) {
      throw new ContractError('elevation_directory_unsafe', 'elevation request directory is not private');
    }
    // Security: bind the verification to the inode that is actually used. A local
    // attacker on a shared tmp can swap this.root for a same-mode directory between
    // the checks and mkdtemp; comparing dev/ino at every step fails closed on that.
    const identity = { dev: secured.dev, ino: secured.ino };
    const directory = await mkdtemp(join(this.root, 'request-'));
    const used = await lstat(this.root);
    if (used.dev !== identity.dev || used.ino !== identity.ino) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw new ContractError('elevation_directory_unsafe', 'elevation request directory changed during preparation');
    }
    try {
      // Security: fail closed — an un-private per-request directory would expose the
      // operator record and the elevated result to every local user.
      await chmod(directory, 0o700);
      const locked = await lstat(directory);
      if (process.getuid && (locked.uid !== process.getuid() || (locked.mode & 0o077) !== 0)) {
        throw new ContractError('elevation_directory_unsafe', 'elevation request directory is not private');
      }
      const requestPath = join(directory, 'request.json');
      const resultPath = join(directory, 'result.json');
      const cancelPath = join(directory, 'cancel.requested');
      const record = elevationRecord(request, this.now());
      const bytes = `${JSON.stringify(record)}\n`;
      await writeFile(requestPath, bytes, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      const digest = createHash('sha256').update(bytes).digest('hex');
      return { directory, requestPath, resultPath, cancelPath, digest, requestId: request.id };
    } catch (error) {
      // Why: mkdtemp has already created state that execute's finally never sees when
      // #prepare itself throws — clean it up so a failed preparation leaks nothing.
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async #launch(operation, signal) {
    const envelope = Buffer.from(JSON.stringify({
      requestPath: operation.requestPath, resultPath: operation.resultPath,
      cancelPath: operation.cancelPath, digest: operation.digest,
    }), 'utf8').toString('base64url');
    const invocation = await elevationInvocation(this.platform, this, operation.directory, envelope);
    invocation.cancel = () => writeFile(operation.cancelPath, 'cancel\n', {
      encoding: 'utf8', mode: 0o600, flag: 'wx',
    }).catch(() => undefined);
    return waitForLauncher(this.spawnProcess, invocation, signal);
  }
}

export async function elevationInvocation(platform, broker, _directory, envelope) {
  if (!['win32', 'linux', 'darwin'].includes(platform)) {
    throw new ContractError('elevation_platform_unsupported', `operating-system elevation is unsupported on ${platform}`);
  }
  return platform === 'win32' ? windowsInvocation(broker, envelope) : unixInvocation(broker, envelope);
}

function elevationRecord(request, now) {
  return Object.freeze({
    version: '1.1', request_id: request.id, issued_at: now,
    executable: request.args.executable, args: request.args.args, cwd: request.args.cwd,
    timeout_ms: request.args.timeout_ms, expected_effect: request.args.expected_effect,
  });
}

// Why: the broker is a public API and must fail before creating any filesystem
// state when handed a request the helper would only reject after elevation.
function validateRequestShape(request) {
  if (!request || typeof request.id !== 'string' || request.id.length < 1 || request.id.length > 180
    || request.id.includes('\0')) {
    throw new ContractError('elevation_args_invalid', 'elevation request id is invalid');
  }
  const args = request.args;
  if (!args || typeof args !== 'object') throw new ContractError('elevation_args_invalid', 'elevation request requires args');
  if (typeof args.executable !== 'string' || typeof args.cwd !== 'string') {
    throw new ContractError('elevation_args_invalid', 'elevation request requires an executable and working directory');
  }
  if (!Array.isArray(args.args) || args.args.some((item) => typeof item !== 'string')) {
    throw new ContractError('elevation_args_invalid', 'elevation request requires string arguments');
  }
  if (!Number.isSafeInteger(args.timeout_ms) || args.timeout_ms < 100 || args.timeout_ms > 3_600_000) {
    throw new ContractError('elevation_args_invalid', 'elevation request timeout is out of range');
  }
  if (typeof args.expected_effect !== 'string' || args.expected_effect.length < 1) {
    throw new ContractError('elevation_args_invalid', 'elevation request requires an expected effect');
  }
}

export function elevationNotice(request) {
  const command = [request.args.executable, ...request.args.args].map((item) => JSON.stringify(item)).join(' ');
  return [
    `Command: ${command}`,
    // Security: model-supplied values are flattened to one line so a forged
    // "Command:"/"Expected effect:" continuation cannot spoof the operator prompt.
    `Working directory: ${promptLine(request.args.cwd)}`,
    `Expected effect: ${promptLine(request.args.expected_effect)}`,
    'Authenticate only if this exactly matches the operation you approved.',
  ].join('\n');
}

function promptLine(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]+/gu, ' ');
}

function unixInvocation(broker, envelope) {
  return {
    executable: '/usr/bin/sudo',
    args: ['--', broker.nodePath, broker.helperPath, '--envelope', envelope],
    options: { stdio: 'inherit', shell: false, windowsHide: false },
  };
}

function windowsInvocation(broker, envelope) {
  const script = windowsLauncherScript(broker.nodePath, broker.helperPath, envelope);
  // Security: pass launcher code as an argument so a writable temporary file
  // cannot be replaced before PowerShell starts the elevated helper.
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const root = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
  return {
    executable: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    options: { stdio: 'inherit', shell: false, windowsHide: true },
  };
}

function windowsLauncherScript(nodePath, helperPath, envelope) {
  const argumentsList = [helperPath, '--envelope', envelope].map(windowsCommandLineArgument).join(' ');
  return [
    '$ErrorActionPreference = \'Stop\'',
    `$arguments = ${psLiteral(argumentsList)}`,
    `$process = Start-Process -FilePath ${psLiteral(nodePath)} -Verb RunAs -WindowStyle Hidden -ArgumentList $arguments -Wait -PassThru`,
    'exit $process.ExitCode',
    '',
  ].join('\r\n');
}

function psLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function windowsCommandLineArgument(value) {
  const text = String(value);
  if (!/[\s"]/u.test(text)) return text;
  return `"${text.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, '$1$1')}"`;
}

function waitForLauncher(spawnProcess, invocation, signal) {
  // Why: guard before spawning — an unusable signal must not leave an orphaned
  // elevated launcher that nothing will ever await or kill.
  if (!signal || typeof signal.addEventListener !== 'function') {
    return Promise.reject(new ContractError('elevation_signal_invalid', 'elevation requires an abort signal'));
  }
  return new Promise((resolve, reject) => {
    const child = spawnProcess(invocation.executable, invocation.args, invocation.options);
    let forceTimer = null;
    const abort = () => {
      Promise.resolve(invocation.cancel?.()).finally(() => {
        forceTimer = setTimeout(() => child.kill('SIGTERM'), CANCEL_FORCE_DELAY_MS);
        forceTimer.unref?.();
      });
    };
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', (error) => finish(() => reject(new ContractError(
      'elevation_launcher_unavailable', `operating-system elevation launcher failed: ${error.code ?? 'spawn_failed'}`,
    ))));
    child.once('exit', (code, exitSignal) => finish(() => resolve({
      cancelled: code !== 0 || exitSignal !== null, exitCode: code, signal: exitSignal,
    })));
    if (signal.aborted) abort();
    function finish(operation) {
      signal.removeEventListener('abort', abort); clearTimeout(forceTimer); operation();
    }
  });
}

async function readResult(path, operation) {
  const metadata = await lstat(path).catch((error) => {
    throw new ContractError('elevation_result_unavailable', 'elevated helper result is unreadable', { cause: error });
  });
  // Security: bound the read with the size the directory entry already reports.
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_RESULT_BYTES) {
    throw new ContractError('elevation_result_invalid', 'elevated helper result is not a bounded regular file');
  }
  let source;
  try { source = await readFile(path, 'utf8'); } catch (error) {
    throw new ContractError('elevation_result_unavailable', 'elevated helper result is unreadable', { cause: error });
  }
  let result;
  try { result = JSON.parse(source); } catch {
    throw new ContractError('elevation_result_invalid', 'elevated helper returned an invalid result');
  }
  if (!validResult(result)) throw new ContractError('elevation_result_invalid', 'elevated helper returned an invalid result');
  // Security: the result is only proof for this request — the helper must echo the
  // request id and the sealed digest, so a planted result.json for another request
  // (or no helper at all) cannot certify that this privileged command ran.
  if (result.request_id !== operation.requestId || result.digest !== operation.digest) {
    throw new ContractError('elevation_result_invalid', 'elevated helper result does not match this request');
  }
  const content = JSON.stringify({
    exit_code: result.exit_code, signal: result.signal, stdout: result.stdout, stderr: result.stderr,
  }, null, 2);
  return result.status === 'succeeded'
    ? { content, metadata: { elevated: true, exitCode: result.exit_code } }
    : { status: 'failed', reasonCode: result.reason_code, content, metadata: { elevated: true, exitCode: result.exit_code } };
}

function validResult(value) {
  return value && typeof value === 'object' && ['succeeded', 'failed'].includes(value.status)
    && (value.exit_code === null || Number.isSafeInteger(value.exit_code))
    && (value.signal === null || typeof value.signal === 'string')
    && typeof value.stdout === 'string' && typeof value.stderr === 'string'
    && typeof value.request_id === 'string' && typeof value.digest === 'string'
    && (value.status === 'succeeded' || typeof value.reason_code === 'string');
}

// Why: one allowlist so the tolerable result error codes cannot drift between the
// exists-check and the read in execute.
function degradeForResultError(error, status) {
  if (!RESULT_DEGRADE_CODES.includes(error.code)) throw error;
  return missingResult(status, error.code);
}

function missingResult(status, reasonCode = 'elevation_result_unavailable') {
  return { status: 'failed', reasonCode, effectCertainty: 'unknown',
    content: 'The elevated operation may have run, but its result could not be verified.',
    metadata: { elevated: null, exitCode: status.exitCode ?? null } };
}

async function resultExists(path) {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new ContractError('elevation_result_invalid', 'elevated helper result is not a regular file');
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    if (error.code === 'elevation_result_invalid') throw error;
    throw new ContractError('elevation_result_unavailable', 'elevated helper result could not be checked', { cause: error });
  }
}
