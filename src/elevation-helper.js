#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { access, lstat, open, readFile, rename } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_OUTPUT_BYTES = 1_048_576;
const CANCEL_POLL_INTERVAL_MS = 100;
const TREE_KILL_GRACE_MS = 2_000;

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    const code = /^[a-z_]+(?::[a-z_]+)?$/u.test(error?.message) ? error.message : 'elevation_helper_failed';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  });
}

async function main() {
  const envelope = parseEnvelope(process.argv.slice(2));
  const request = await consumeRequest(envelope);
  const result = await execute(request, envelope);
  await writeResult(envelope.resultPath, result);
}

async function writeResult(path, result) {
  const directory = await lstat(dirname(path));
  const owner = resultOwnerForDirectory(directory, process.getuid?.(), process.env);
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(result)}\n`, 'utf8');
    await handle.chmod(0o600);
    if (owner) await handle.chown(owner.uid, owner.gid);
  } finally {
    await handle.close();
  }
}

export function resultOwnerForDirectory(directory, effectiveUid, environment) {
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('invalid_result_owner');
  if (effectiveUid !== 0) return null;
  if ((directory.mode & 0o077) !== 0) throw new Error('invalid_result_owner');
  // Why: both sudo values are required and both are cross-checked against the result
  // directory — a half-populated sudo environment must not pin an arbitrary group.
  const hasSudoOwner = environment.SUDO_UID !== undefined && environment.SUDO_GID !== undefined;
  if (!hasSudoOwner) return { uid: directory.uid, gid: directory.gid };
  const uid = Number(environment.SUDO_UID);
  const gid = Number(environment.SUDO_GID);
  if (!Number.isSafeInteger(uid) || uid < 0 || !Number.isSafeInteger(gid) || gid < 0
    || uid !== directory.uid || gid !== directory.gid) throw new Error('invalid_result_owner');
  return { uid, gid };
}

function parseEnvelope(argv) {
  if (argv.length !== 2 || argv[0] !== '--envelope') throw new Error('invalid_envelope');
  const value = JSON.parse(Buffer.from(argv[1], 'base64url').toString('utf8'));
  const paths = [value?.requestPath, value?.resultPath, value?.cancelPath];
  // Why: explicit string guards — isAbsolute would throw a TypeError for non-strings
  // and surface as elevation_helper_failed instead of the machine-readable code.
  if (paths.some((path) => typeof path !== 'string' || !isAbsolute(path))
    || typeof value?.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(value.digest)) throw new Error('invalid_envelope');
  const root = dirname(resolve(value.requestPath));
  if (paths.slice(1).some((path) => dirname(resolve(path)) !== root)) throw new Error('invalid_envelope');
  return value;
}

async function consumeRequest(envelope) {
  // Security: claim before reading. The envelope travels on the launcher command line
  // (process listings, logs), so a second helper invocation with the same envelope
  // must lose atomically — rename is the exactly-once gate; the loser gets ENOENT.
  const consumed = `${envelope.requestPath}.consumed`;
  await rename(envelope.requestPath, consumed);
  const bytes = await readFile(consumed);
  // The digest is verified after the claim: a tampered request is burned, not run.
  const actual = Buffer.from(createHash('sha256').update(bytes).digest('hex'));
  const expected = Buffer.from(envelope.digest);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('request_drift');
  const request = JSON.parse(bytes.toString('utf8'));
  validateRequest(request);
  return request;
}

function validateRequest(value) {
  if (!value || value.version !== '1.1') throw new Error('invalid_request:version');
  if (typeof value.request_id !== 'string' || value.request_id.length < 1
    || value.request_id.length > 180 || value.request_id.includes('\0')) {
    throw new Error('invalid_request:request_id');
  }
  // Security: the private request is digest-bound and consumed once. It remains valid
  // while native authentication blocks so an absent operator does not create a false denial.
  if (!Number.isSafeInteger(value.issued_at) || value.issued_at > Date.now() + 60_000) throw new Error('invalid_request:validity');
  if (!isAbsolute(value.executable) || !isAbsolute(value.cwd)) throw new Error('invalid_request:path');
  if (typeof value.expected_effect !== 'string' || value.expected_effect.length < 1
    || value.expected_effect.length > 2048 || value.expected_effect.includes('\0')) {
    throw new Error('invalid_request:expected_effect');
  }
  if (!Array.isArray(value.args) || value.args.length > 64
    || value.args.some((item) => typeof item !== 'string'
      || item.length > 4096 || item.includes('\0'))) throw new Error('invalid_request:args');
  if (!Number.isSafeInteger(value.timeout_ms)
    || value.timeout_ms < 100 || value.timeout_ms > 3_600_000) throw new Error('invalid_request:timeout');
}

async function execute(request, envelope) {
  // Security: the result must bind itself to this request — the broker verifies the
  // echoed id and digest before treating the result as proof that the command ran.
  const binding = { request_id: request.request_id, digest: envelope.digest };
  try {
    const result = await runExact(request, envelope.cancelPath);
    return {
      status: result.exit_code === 0 ? 'succeeded' : 'failed',
      reason_code: elevatedReasonCode(result),
      ...binding,
      ...result,
    };
  } catch (error) {
    return {
      status: 'failed', reason_code: elevationFailureCode(error),
      exit_code: null, signal: null, stdout: '', stderr: String(error.code ?? error.message ?? 'elevated_process_failed'),
      ...binding,
    };
  }
}

export function elevatedReasonCode(result) {
  // Why: a signal death is not a non-zero exit — the reported reason stays truthful.
  if (result.exit_code === 0) return 'elevated_process_succeeded';
  if (result.exit_code === null && result.signal !== null) return 'elevated_process_signalled';
  return 'elevated_process_nonzero';
}

function elevationFailureCode(error) {
  if (error.message === 'output_too_large') return 'elevated_output_too_large';
  if (error.message === 'timeout') return 'elevated_process_timeout';
  if (error.message === 'cancelled') return 'elevated_process_cancelled';
  return 'elevated_process_failed';
}

export function runExact(request, cancelPath, options = {}) {
  const spawnProcess = options.spawnProcess ?? spawn;
  const terminate = options.terminateTree ?? terminateTree;
  const checkAccess = options.access ?? access;
  return new Promise((resolveRun, reject) => {
    const child = spawnExactChild(request, spawnProcess);
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let settled = false;
    const settle = () => {
      settled = true;
      cleanup();
    };
    const consume = (kind, chunk) => {
      if (settled) return;
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += value.byteLength;
      if (bytes > MAX_OUTPUT_BYTES) {
        rejectOnce(new Error('output_too_large'));
        return;
      }
      if (kind === 'stdout') stdout.push(value);
      else stderr.push(value);
    };
    const rejectOnce = (error) => {
      if (settled) return;
      settle();
      Promise.resolve().then(() => terminate(child)).then(
        () => reject(error),
        () => reject(error),
      );
    };
    const timer = setTimeout(() => rejectOnce(new Error('timeout')), request.timeout_ms);
    const cancellation = setInterval(async () => {
      try {
        await checkAccess(cancelPath);
        rejectOnce(new Error('cancelled'));
      } catch { /* not cancelled */ }
    }, CANCEL_POLL_INTERVAL_MS);
    cancellation.unref?.();
    const onStdout = (chunk) => consume('stdout', chunk);
    const onStderr = (chunk) => consume('stderr', chunk);
    const onError = (error) => rejectOnce(error);
    // Contract: 'close' not 'exit' — exit can fire while stdio pipes still hold
    // buffered output; resolving on close keeps the reported stdout/stderr complete.
    const onExit = (code, signal) => {
      if (settled) return;
      settle();
      resolveRun({
        exit_code: code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    };
    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(cancellation);
      child.stdout.removeListener('data', onStdout);
      child.stderr.removeListener('data', onStderr);
      child.removeListener('error', onError);
      child.removeListener('close', onExit);
    };
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('close', onExit);
  });
}

function spawnExactChild(request, spawnProcess) {
  const child = spawnProcess(request.executable, request.args, {
    cwd: request.cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32',
    env: safeEnvironment(process.env),
  });
  // Why: stdin is intentionally unused — end it so a command that reads stdin gets
  // deterministic EOF instead of blocking until timeout, and drop EPIPE errors.
  child.stdin?.on('error', () => undefined);
  child.stdin?.end();
  return child;
}

async function terminateTree(child) {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    await new Promise((resolveKill) => {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true, stdio: 'ignore', shell: false,
      });
      const timer = setTimeout(() => {
        killer.kill('SIGKILL');
        resolveKill();
      }, TREE_KILL_GRACE_MS);
      killer.once('error', () => {
        clearTimeout(timer);
        child.kill('SIGKILL');
        resolveKill();
      });
      killer.once('exit', () => {
        clearTimeout(timer);
        resolveKill();
      });
    });
    if (child.exitCode === null) child.kill('SIGKILL');
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function safeEnvironment(environment) {
  const names = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'HOME', 'USER', 'LOGNAME', 'SHELL',
    'USERPROFILE', 'USERNAME', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM'];
  return Object.fromEntries(names.filter((name) => environment[name]).map((name) => [name, environment[name]]));
}
