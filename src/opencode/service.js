// SPDX-License-Identifier: Apache-2.0
// OpenCode lifecycle service: verified detached runtime plus optional
// Windows login auto-start. `start` launches OpenChamber with the binding in
// that child's environment; no command writes OPENCODE_* to the user profile.
// Why: this module deliberately parallels gateway-cli.js with version-2 pid
// records only; the gateway's legacy adoption path predates process identity
// and has no equivalent here.
import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { ContractError } from '../ids.js';
import { SessionLock } from '../persistence/session-lock.js';
import { persistAtomicJson } from '../persistence/atomic-json.js';
import { ProcessIdentity, validIdentity } from '../reliability/process-identity.js';
import { loadOpenCodeConfig, openCodeConfigExists, opencodePublicStatus, saveOpenCodeConfig, bindUrl, generateOpencodePassword } from './config.js';
import { applySpawnEnvironment, applyUserEnvironment, clearSpawnEnvironment, clearUserEnvironment, observeUserEnvironment, runPowershell } from './user-environment.js';
import { installedLauncherPath } from './launcher-path.js';
import { openchamberEnvironment } from './openchamber.js';

const STARTUP_SCRIPT_NAME = 'NotNativeAgent-OpenCode.vbs';
const DEFAULT_BASIC_USERNAME = 'opencode';
const OPENCODE_CONSOLE_LOG_FILE = 'opencode-console.log';
export async function enableOpencodeService(options, paths, scope = {}) {
  assertWindowsWiring(scope);
  const prior = await loadOpenCodeConfig(paths.opencodeConfig);
  const priorExisted = await openCodeConfigExists(paths.opencodeConfig);
  const saved = await saveOpenCodeConfig(paths.opencodeConfig, {
    ...prior,
    enabled: true,
    hostname: options.serveHostname ?? prior.hostname,
    port: options.servePort ?? prior.port,
    password: prior.password ?? generateOpencodePassword(),
    updated_at: new Date().toISOString(),
  }, { preserveUnsupportedUsername: true });
  // Why the spawn switch is part of enable: `enable` is the operator saying "this
  // surface should come up when I open the host". Under the spawn contract that means
  // pointing the host at NNA instead of its own OpenCode, so the pointer is written
  // here rather than by a separate verb nobody would remember to run.
  //
  // Why a missing launcher does not fail enable: a source checkout has no launcher,
  // and the login wiring is still meaningful there. The outcome is reported so the
  // operator learns the host will keep spawning its own OpenCode until NNA is
  // installed, rather than being told the whole command failed.
  const launcher = installedLauncherPath(scope);
  const spawn = launcher
    ? await applySpawnEnvironment(launcher, scope)
    : { supported: false, written: [], reason: 'launcher_unavailable' };
  let login;
  try {
    login = await installLoginStartup(saved, paths, scope);
  } catch (error) {
    // Why: enable owns only the login wiring. A failed install must not leave
    // an auto-start record behind, but it must not alter a running surface's
    // environment; start and stop own that independent lifecycle.
    await removeLoginStartup(scope).catch(() => undefined);
    if (launcher) await clearSpawnEnvironment(scope).catch(() => undefined);
    await restoreOpenCodeConfig(paths.opencodeConfig, prior, priorExisted).catch(() => undefined);
    throw error;
  }
  const runtime = await opencodeRuntimeStatus(paths, scope);
  // Why: the generated credential stays in restricted configuration and never enters command output.
  return { config: opencodePublicStatus(saved, scope.environment ?? process.env), login, runtime, spawn };
}

async function restoreOpenCodeConfig(path, prior, priorExisted) {
  if (priorExisted) {
    // Restoring is not choosing a username: it puts back exactly what was there.
    await saveOpenCodeConfig(path, prior, { preserveUnsupportedUsername: true });
    return;
  }
  // Why: a first enable has no prior record, so the revert is a removal; the
  // enabled flag must not outlive the wiring that never landed.
  await unlink(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export async function disableOpencodeService(options, paths, scope = {}) {
  assertWindowsWiring(scope);
  const config = await loadOpenCodeConfig(paths.opencodeConfig);
  const saved = await saveOpenCodeConfig(paths.opencodeConfig,
    { ...config, enabled: false, updated_at: new Date().toISOString() }, { preserveUnsupportedUsername: true });
  // Why before the login removal: clearing the pointer is what returns the host to
  // its own OpenCode. Left behind, it would keep spawning NNA after the operator
  // asked for it to stop.
  const spawn = await clearSpawnEnvironment(scope);
  // Compatibility: `disable` promises to return the host to its own OpenCode, and
  // a surviving attach binding defeats that. OpenChamber treats
  // `OPENCODE_SKIP_START` as authoritative over every spawn path, so a binding
  // left by an earlier `start` makes the host attach to a fixed port instead of
  // launching anything — and once that service stops, the host hangs on a port
  // nothing listens on rather than falling back to its bundled OpenCode.
  //
  // Why the bind-address proof: the full ownership proof cannot clear a binding
  // whose credential has since rotated, or one written by another build or data
  // root — which is the shape an operator actually ends up with after switching
  // between an installed copy and a source checkout. `disable` is an explicit
  // instruction about the host, so a binding at NNA's own bind URL is cleared
  // even when its password no longer matches. `stop` keeps the strict proof.
  const environment = await clearUserEnvironment(config, scope, bindUrl, DEFAULT_BASIC_USERNAME,
    { nnaBindAddressProof: true });
  const login = await removeLoginStartup(scope);
  const runtime = await opencodeRuntimeStatus(paths, scope);
  return { config: opencodePublicStatus(saved, scope.environment ?? process.env), login, runtime, spawn, environment };
}

export async function opencodeServiceStatus(options, paths, scope = {}) {
  const config = await loadOpenCodeConfig(paths.opencodeConfig);
  const runtime = await opencodeRuntimeStatus(paths, scope);
  const environment = await observeUserEnvironment(scope);
  return {
    // Why: the public status composes the same redacted, environment-aware
    // credential view as a standalone `opencode status` instead of a second
    // private shape that can drift from the redaction rules.
    service: opencodePublicStatus(config, scope.environment ?? process.env),
    runtime,
    login: await loginWiringStatus(scope),
    environment,
    // Why: auto-start changes cannot rebind an active surface; expose the
    // divergence so the operator can stop and start it deliberately.
    stale_binding: staleOpencodeBinding(config, runtime, environment),
  };
}

function staleOpencodeBinding(config, runtime, environment) {
  if (!runtime.running) return false;
  if (typeof runtime.url === 'string' && runtime.url !== bindUrl(config)) return true;
  return environment.supported === true && environment.host !== bindUrl(config);
}

export async function startOpencodeService(options, paths, scope = {}) {
  const config = await ensureServiceConfiguration(options, paths);
  requireServiceRuntime(config);
  const startLock = new SessionLock(paths.opencode, 'opencode-start');
  try {
    await startLock.acquire();
  } catch (error) {
    if (error?.code !== 'session_locked') throw error;
    return { started: false, reason: 'already_starting', runtime: await opencodeRuntimeStatus(paths, scope) };
  }
  try {
    const status = await opencodeRuntimeStatus(paths, scope);
    if (status.running) {
      // Why apply here too: a crash of a previous serve process left the binding
      // pointing at a dead server, and this start owns the running one — the
      // binding must name this configuration regardless of who started it.
      const applied = await applyUserEnvironment(config, scope, bindUrl, DEFAULT_BASIC_USERNAME);
      return { started: false, reason: 'already_running', runtime: status, ...bindingOutcome(config), environment_applied: applied };
    }
    if (status.stale) await preserveStaleRuntimePid(paths);
    const started = await spawnDetachedOpencodeServe(config, paths, scope);
    // Why the user-scope write here: the agreed lifecycle is start writes, stop
    // clears. OpenChamber reads the binding at its own launch, long after this
    // process exits, so the variables must persist in the user profile while
    // the server runs; stop removes them under the same ownership rule.
    const applied = await applyUserEnvironment(config, scope, bindUrl, DEFAULT_BASIC_USERNAME);
    return { ...started, ...bindingOutcome(config), environment_applied: applied };
  } finally {
    await startLock.release();
  }
}

export async function stopOpencodeService(options, paths, scope = {}) {
  const stopLock = new SessionLock(paths.opencode, 'opencode-start');
  try {
    await stopLock.acquire();
  } catch (error) {
    if (error?.code !== 'session_locked') throw error;
    return { stopped: false, reason: 'operation_in_progress',
      environment: (scope.platform ?? process.platform) === 'win32'
        ? { supported: true, written: [], removed: [] } : { supported: false } };
  }
  try {
    const stopped = await stopManagedRuntime(paths, scope);
    // Why: the uninstaller stops the runtime first and clears the user profile
    // later, after the payload is gone, so it must not inherit this cleanup;
    // `--preserve-environment` reports the stop outcome alone.
    return options.preserveEnvironment ? stopped : { ...stopped, ...(await clearRuntimeEnvironment(paths, scope)) };
  } finally {
    await stopLock.release();
  }
}

async function stopManagedRuntime(paths, scope = {}) {
  const status = await opencodeRuntimeStatus(paths, scope);
  if (!status.running) return { stopped: false, reason: 'not_running' };
  if (!status.verified) throw new ContractError('opencode_identity_unverifiable', 'opencode serve process identity could not be verified');
  try {
    (scope.kill ?? process.kill)(status.pid, 'SIGTERM');
  } catch (error) {
    // Why: ESRCH between the identity comparison and the signal means the
    // verified instance already exited on its own; the stop still holds.
    if (error.code !== 'ESRCH') throw error;
  }
  // Why: Windows termination skips child cleanup, so remove its verified PID.
  // POSIX shutdown is graceful; retain identity until exit so upgrade polling
  // observes the live process. The run command removes it after shutdown.
  if ((scope.platform ?? process.platform) === 'win32') await removeRuntimePid(paths);
  return { stopped: true, pid: status.pid };
}

async function ensureServiceConfiguration(options, paths) {
  const config = await loadOpenCodeConfig(paths.opencodeConfig);
  const updated = {
    ...config,
    hostname: options.serveHostname ?? config.hostname,
    port: options.servePort ?? config.port,
    password: config.password ?? generateOpencodePassword(),
  };
  if (updated.hostname === config.hostname && updated.port === config.port && updated.password === config.password) return config;
  // A start provisions credentials; it does not revisit a stored username.
  return saveOpenCodeConfig(paths.opencodeConfig, { ...updated, updated_at: new Date().toISOString() },
    { preserveUnsupportedUsername: true });
}

export async function opencodeRuntimeStatus(paths, scope = {}) {
  let record;
  try {
    record = parsePidRecord(await readFile(pidPath(paths), 'utf8'));
  }
  catch (error) {
    if (error.code === 'ENOENT') return { running: false };
    throw error;
  }
  if (!record) return { running: false, stale: true };
  const identity = scope.processIdentity ?? new ProcessIdentity();
  const meta = recordMeta(record);
  if (!validIdentity(record.process_identity)) {
    return identity.live(record.pid) ? { running: true, verified: false, pid: record.pid, legacy: true, ...meta }
      : { running: false, stale: true, pid: record.pid };
  }
  const comparison = await identity.compare(record.process_identity);
  if (comparison === 'same') return { running: true, verified: true, pid: record.pid, ...meta };
  if (comparison === 'unknown') return { running: true, verified: false, pid: record.pid, ...meta };
  return { running: false, stale: true, pid: record.pid, reason: comparison };
}

export async function writeRuntimePid(paths, pid, record, scope = {}) {
  const identity = scope.processIdentity ?? new ProcessIdentity();
  const captured = await identity.capture(pid);
  if (captured === null) {
    // Why: a pid that vanished before capture is a managed child that exited
    // during startup, most commonly a port already in use; report that
    // outcome instead of masking it behind an unavailable probe.
    throw new ContractError('opencode_start_failed', 'opencode serve process exited before its start identity could be recorded');
  }
  if (!captured.start_id) throw new ContractError('opencode_identity_unavailable', 'opencode serve process identity unavailable');
  await persistAtomicJson(pidPath(paths), { version: 2, pid, process_identity: captured, ...record });
}

async function preserveStaleRuntimePid(paths) {
  await rename(pidPath(paths), `${pidPath(paths)}.stale.${Date.now()}.${randomUUID()}`).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export async function removeRuntimePid(paths) {
  await unlink(pidPath(paths)).catch(() => undefined);
}

function parsePidRecord(text) {
  try {
    const value = JSON.parse(text);
    return value?.version === 2 && Number.isSafeInteger(value.pid) && value.pid > 0 ? value : null;
  } catch {
    return null;
  }
}

function recordMeta(record) {
  return {
    ...(Number.isSafeInteger(record.port) ? { port: record.port } : {}),
    ...(typeof record.url === 'string' && record.url ? { url: record.url } : {}),
  };
}

function pidPath(paths) {
  return join(paths.opencode, 'opencode.pid');
}

async function spawnDetachedOpencodeServe(config, paths, scope = {}) {
  const log = await open(join(paths.logs, OPENCODE_CONSOLE_LOG_FILE), 'a');
  const child = (scope.spawnProcess ?? spawn)(process.execPath, ['--disable-warning=ExperimentalWarning', process.argv[1], 'opencode', 'run'], {
    detached: true, windowsHide: true, stdio: ['ignore', log.fd, log.fd], env: { ...process.env, NNA_HOME: paths.root },
  });
  const url = bindUrl(config);
  try {
    await childStarted(child);
    await writeRuntimePid(paths, child.pid, { port: config.port, url }, scope);
  } catch (error) {
    child.kill?.();
    throw error;
  } finally {
    await log.close();
  }
  child.unref();
  return { started: true, pid: child.pid, port: config.port, url };
}

function childStarted(child) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.removeListener('spawn', started);
      child.removeListener('error', failed);
    };
    const started = () => {
      cleanup();
      if (Number.isSafeInteger(child.pid) && child.pid > 0) resolve();
      else reject(new ContractError('opencode_start_failed', 'opencode serve process did not provide a pid'));
    };
    const failed = () => {
      cleanup();
      reject(new ContractError('opencode_start_failed', 'opencode serve process could not start'));
    };
    child.once('spawn', started);
    child.once('error', failed);
  });
}

export function requireServiceRuntime(config) {
  // Why: the managed runtime runs unattended on a fixed loopback port, so an
  // unauthenticated bind would present an open operator surface. Start and
  // enable both provision credentials; the worker never runs without one.
  if (!config.password) throw new ContractError('opencode_service_unauthenticated', 'the opencode wiring service requires Basic auth credentials');
}

// --- Windows login and environment wiring -----------------------------------

function assertWindowsWiring(scope) {
  if ((scope.platform ?? process.platform) !== 'win32') {
    throw new ContractError('opencode_login_wiring_unsupported', 'opencode login wiring and OpenChamber environment installation are Windows-only');
  }
}

async function installLoginStartup(config, paths, scope = {}) {
  const startupFolder = await resolveStartupFolder(scope);
  const scriptPath = join(startupFolder, STARTUP_SCRIPT_NAME);
  const script = [
    "' SPDX-License-Identifier: Apache-2.0",
    "' NotNativeAgent OpenCode surface: start the managed serve runtime at login.",
    'Dim shell',
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Environment("PROCESS")("NNA_HOME") = "${quoteForVbs(paths.root)}"`,
    `shell.Run """${quoteForVbs(scope.nodePath ?? process.execPath)}"" `
      // Why: the Startup script runs with an arbitrary working directory, so
      // the CLI path must be absolute to resolve at login time.
      + `--disable-warning=ExperimentalWarning ""${quoteForVbs(resolve(scope.cliPath ?? process.argv[1]))}"" opencode start", 0, False`,
  ].join('\r\n');
  // Why: wscript detects UTF-16 through the byte order mark, so non-ASCII
  // data-root or install paths survive without code-page interpretation.
  const encoded = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(script, 'utf16le')]);
  const write = scope.fileWriter ?? ((destination, bytes) => writeFile(destination, bytes));
  await write(scriptPath, encoded);
  return { supported: true, installed: true, script_path: scriptPath };
}

async function removeLoginStartup(scope = {}) {
  const startupFolder = await resolveStartupFolder(scope);
  const scriptPath = join(startupFolder, STARTUP_SCRIPT_NAME);
  const remove = scope.fileRemove ?? ((target) => unlink(target).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  }));
  await remove(scriptPath);
  return { supported: true, installed: false, script_path: scriptPath };
}

async function resolveStartupFolder(scope = {}) {
  try {
    const folder = scope.startupFolder
      ? String(await scope.startupFolder())
      : (await runPowershell("[Environment]::GetFolderPath('Startup')", scope)).trim();
    if (!folder) throw new ContractError('opencode_startup_folder_empty', 'the Windows Startup folder path was empty');
    return folder;
  } catch (error) {
    throw asWiringFailure(error, 'opencode_startup_folder_unavailable', 'the Windows Startup folder could not be resolved');
  }
}

function quoteForVbs(value) {
  return String(value).replace(/"/gu, '""').trim();
}

/** Describe the binding the operator can hand to OpenChamber by hand.
 *
 *  Why: `enable` installs a login script that runs `opencode start`, so a launch
 *  here would open the GUI at every sign-in. The surface start is the service
 *  alone; the binding stays a description of one child's environment that no
 *  command acts on, and the operator launches OpenChamber themselves. */
function bindingOutcome(config) {
  return {
    environment: openchamberEnvironment(config, bindUrl(config)),
    openchamber: { launched: false, reason: 'manual_launch_required' },
  };
}

/** Remove any user-scope binding an earlier NNA build left behind. New
 *  installations never write one, so this reports a clear rather than doing
 *  work, and the ownership rule keeps a foreign or hand-edited binding. */
async function clearRuntimeEnvironment(paths, scope = {}) {
  if ((scope.platform ?? process.platform) !== 'win32') return { environment: { supported: false } };
  let config;
  try {
    config = await loadOpenCodeConfig(paths.opencodeConfig);
  }
  catch {
    return { environment: { supported: true,
    written: [],
    removed: [],
    preserved: true,
    reason: 'ownership_unverified' } };
  }
  return { environment: await clearUserEnvironment(config, scope, bindUrl, DEFAULT_BASIC_USERNAME) };
}

async function loginWiringStatus(scope = {}) {
  if ((scope.platform ?? process.platform) !== 'win32') {
    return { supported: false, installed: null, script_path: null };
  }
  try {
    const startupFolder = await resolveStartupFolder(scope);
    const scriptPath = join(startupFolder, STARTUP_SCRIPT_NAME);
    const read = scope.fileReader ?? (async (target) => {
      try {
        await readFile(target);
        return true;
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    });
    const installed = await read(scriptPath) === true;
    return { supported: true, installed, script_path: scriptPath };
  } catch (error) {
    const failure = asWiringFailure(error, 'opencode_login_wiring_probe_failed', 'the opencode login wiring could not be inspected');
    return { supported: true, installed: null, script_path: null, error: failure.code };
  }
}

function asWiringFailure(error, code, message) {
  const failure = new ContractError(code, message);
  failure.cause = error;
  return failure;
}
