// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ElevationBroker, elevationInvocation, elevationNotice } from '../src/elevation-broker.js';
import { resultOwnerForDirectory, runExact, elevatedReasonCode } from '../src/elevation-helper.js';
import { assertNonInteractiveElevation, elevationDefinition } from '../src/elevation-tool.js';
import { MandatoryReviewer } from '../src/reviewer.js';
import { ReviewerLedger } from '../src/persistence/reviewer-ledger.js';
import { ToolRegistry } from '../src/tool-registry.js';

test('system_elevate remains unavailable while native elevation is disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-tool-'));
  const broker = { execute: async () => ({ content: 'done' }) };
  const registry = new ToolRegistry(root, { elevationBroker: broker });
  await registry.initialize();
  assert.equal(registry.definition('system_elevate'), undefined);

  const hosted = new ToolRegistry(root, {
    hosted: true, boundedToWorkspace: true, elevationBroker: broker, allowedTools: ['system_elevate'],
  });
  await hosted.initialize();
  assert.equal(hosted.definition('system_elevate'), undefined);
});

test('ordinary process tools reject native elevation launchers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-bypass-'));
  const registry = new ToolRegistry(root, { elevationBroker: { async execute() { return {}; } } });
  await registry.initialize();
  await assert.rejects(registry.definition('process_run').validate({
    executable: 'sudo', args: ['-n', 'docker', 'inspect', 'container'],
  }), { code: 'native_elevation_unavailable' });
  await assert.rejects(registry.definition('shell_run').validate({
    script: 'echo ready; sudo -n docker inspect container', shell: 'sh',
  }), { code: 'native_elevation_unavailable' });
  await assert.rejects(registry.definition('shell_run').validate({
    script: 'Start-Process powershell.exe -Verb RunAs -ArgumentList whoami', shell: 'powershell',
  }), { code: 'native_elevation_unavailable' });
});

test('system_elevate rejects shell launchers that would open an interactive prompt', () => {
  assert.throws(() => assertNonInteractiveElevation('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', []), {
    code: 'elevation_interactive_shell_forbidden',
  });
  assert.throws(() => assertNonInteractiveElevation('/bin/sh', ['-l']), {
    code: 'elevation_interactive_shell_forbidden',
  });
  assert.doesNotThrow(() => assertNonInteractiveElevation('powershell.exe', ['-NoProfile', '-Command', 'Write-Output ok']));
  assert.doesNotThrow(() => assertNonInteractiveElevation('/bin/sh', ['-c', 'id']));
  assert.doesNotThrow(() => assertNonInteractiveElevation('/usr/bin/id', []));
});

test('Windows, Linux, and macOS elevation adapters use native UAC or sudo without a shell', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nna-elevation-platform-'));
  const broker = { nodePath: '/runtime/node', helperPath: '/runtime/elevation helper.js' };
  for (const platform of ['linux', 'darwin']) {
    const invocation = await elevationInvocation(platform, broker, directory, 'sealed-envelope');
    assert.equal(invocation.executable, '/usr/bin/sudo');
    assert.deepEqual(invocation.args, ['--', broker.nodePath, broker.helperPath, '--envelope', 'sealed-envelope']);
    assert.equal(invocation.options.shell, false);
    assert.equal(invocation.options.stdio, 'inherit');
  }
  const windowsBroker = {
    nodePath: 'C:\\Program Files\\nodejs\\node.exe', helperPath: 'C:\\Program Files\\NNA\\elevation-helper.js',
  };
  const windows = await elevationInvocation('win32', windowsBroker, directory, 'sealed-envelope');
  assert.match(windows.executable, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/iu);
  assert.equal(windows.options.shell, false);
  assert.equal(windows.args.at(-2), '-EncodedCommand');
  const script = Buffer.from(windows.args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /Start-Process/u);
  assert.match(script, /-Verb RunAs/u);
  assert.match(script, /-WindowStyle Hidden/u);
  assert.match(script, /elevation-helper\.js/u);
  await assert.rejects(readFile(join(directory, 'launch.ps1')), { code: 'ENOENT' });
  await assert.rejects(elevationInvocation('aix', broker, directory, 'sealed-envelope'), { code: 'elevation_platform_unsupported' });
});

test('elevation notice shows the exact argv, working directory, and expected effect', () => {
  const notice = elevationNotice({ args: {
    executable: 'C:\\Windows\\powershell.exe', args: ['-Command', 'Write-Output ok'],
    cwd: 'C:\\work', expected_effect: 'Print ok',
  } });
  assert.match(notice, /"-Command" "Write-Output ok"/u);
  assert.match(notice, /Working directory: C:\\work/u);
  assert.match(notice, /Expected effect: Print ok/u);
});

test('native authentication cancellation records no elevated effect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-declined-'));
  const broker = new ElevationBroker({
    root,
    interactive: { async run() { return { authorization: 'denied', cancelled: true, exitCode: 1, signal: null }; } },
  });
  const result = await broker.execute({
    id: 'declined-1', args: {
      executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
      expected_effect: 'Print the installed Node.js version',
    },
  }, new AbortController().signal);
  assert.equal(result.status, 'failed');
  assert.equal(result.reasonCode, 'elevation_not_authorized');
  assert.equal(result.effectCertainty, 'none');
  assert.equal(result.metadata.elevated, false);
});

test('an ambiguous failed launcher never claims that elevation had no effect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-unknown-'));
  const broker = new ElevationBroker({ root,
    interactive: { async run() { return { cancelled: true, exitCode: 1, signal: null }; } },
  });
  const result = await broker.execute({ id: 'uncertain-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal);
  assert.equal(result.reasonCode, 'elevation_result_unavailable');
  assert.equal(result.effectCertainty, 'unknown');
  assert.equal(result.metadata.elevated, null);
});

test('an absent interactive status is uncertain when no helper result exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-no-status-'));
  const broker = new ElevationBroker({ root, interactive: { async run() { return undefined; } } });
  const result = await broker.execute({ id: 'no-status-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal);
  assert.equal(result.reasonCode, 'elevation_result_unavailable');
  assert.equal(result.effectCertainty, 'unknown');
});

test('an interactive handoff error after launcher invocation preserves uncertain effect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-handoff-'));
  const broker = new ElevationBroker({ root,
    spawnProcess() {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    },
    interactive: { async run(launch) {
      await launch();
      throw new Error('interactive handoff failed');
    } },
  });
  const result = await broker.execute({ id: 'handoff-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal);
  assert.equal(result.reasonCode, 'elevation_result_unavailable');
  assert.equal(result.effectCertainty, 'unknown');
});

test('an unsafe shared elevation directory is rejected before request publication', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'nna-elevation-root-'));
  const destination = join(parent, 'public');
  await mkdir(destination);
  const root = join(parent, 'shared');
  await symlink(destination, root, process.platform === 'win32' ? 'junction' : 'dir');
  const broker = new ElevationBroker({ root, interactive: { async run() { throw new Error('should not launch'); } } });
  await assert.rejects(broker.execute({ id: 'unsafe-root-1', args: {
    executable: process.execPath, args: ['--version'], cwd: parent, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal), { code: 'elevation_directory_unsafe' });
  assert.deepEqual(await readdir(destination), []);
});

test('an invalid existing helper result is uncertain even after launcher failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-invalid-result-'));
  const broker = new ElevationBroker({ root,
    interactive: { async run() {
      const [directory] = await readdir(root);
      await writeFile(join(root, directory, 'result.json'), 'broken', { flag: 'wx' });
      return { cancelled: true, exitCode: 1, signal: null };
    } },
  });
  const result = await broker.execute({ id: 'invalid-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal);
  assert.equal(result.reasonCode, 'elevation_result_invalid');
  assert.equal(result.effectCertainty, 'unknown');
});

test('a non-file helper result cannot turn a denied launcher into no-effect evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-nonfile-result-'));
  const broker = new ElevationBroker({ root,
    interactive: { async run() {
      const [directory] = await readdir(root);
      await mkdir(join(root, directory, 'result.json'));
      return { authorization: 'denied', cancelled: true, exitCode: 1 };
    } },
  });
  const result = await broker.execute({ id: 'nonfile-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal);
  assert.equal(result.reasonCode, 'elevation_result_invalid');
  assert.equal(result.effectCertainty, 'unknown');
  assert.equal(result.metadata.elevated, null);
});

test('root helper returns private result ownership only to the requesting directory owner', () => {
  const directory = { uid: 1200, gid: 1201, mode: 0o40700,
    isDirectory: () => true, isSymbolicLink: () => false };
  assert.equal(resultOwnerForDirectory(directory, undefined, {}), null);
  assert.deepEqual(resultOwnerForDirectory(directory, 0, { SUDO_UID: '1200', SUDO_GID: '1201' }),
    { uid: 1200, gid: 1201 });
  assert.throws(() => resultOwnerForDirectory(directory, 0, { SUDO_UID: '1300', SUDO_GID: '1201' }),
    /invalid_result_owner/u);
  assert.throws(() => resultOwnerForDirectory({ ...directory, mode: 0o40777 }, 0, {}),
    /invalid_result_owner/u);
});

test('reviewer approval proceeds directly to native elevation', async () => {
  const request = Object.freeze({
    id: 'elevate-1', providerCallId: 'provider-elevate-1', toolName: 'system_elevate',
    args: { executable: '/usr/bin/mount', args: ['/dev/nvme1n1p2', '/mnt/windows'], cwd: '/tmp' },
    resolved: { path: '/usr/bin/mount', reviewComplexity: 'privileged_execution', reviewPurpose: 'host_elevation' },
    authorityId: 'authority-1', authorityVersion: 1, policyVersion: 1, definitionVersion: 1,
    caller: 'primary', expiresAt: Date.now() + 60_000,
  });
  const definition = {
    name: 'system_elevate', purpose: 'Elevate one exact command.', sideEffect: 'unknown', scope: 'host',
  };
  const reviewer = new MandatoryReviewer({
    ledger: new ReviewerLedger({ durable: false, sessionId: 'elevation-review' }),
    semanticReviewer: { async review() { return { outcome: 'approve', confidence: 1, reason_code: 'intent_match', authority_anchors: [1] }; } },
  });
  const decision = await reviewer.review(request, {
    authority: { id: 'authority-1', intent: [{ content: 'Mount /dev/nvme1n1p2 at /mnt/windows', sequence: 1 }], mission: null },
    definition, surface: 'interactive_tui', reviewPosture: 'prompt', justification: '',
  });
  assert.equal(decision.outcome, 'approve');
  assert.equal(decision.reasonCode, 'semantic_intent_match');
});

test('sealed helper consumes one immutable request and returns bounded exact-process evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nna-elevation-helper-'));
  const requestPath = join(directory, 'request.json');
  const resultPath = join(directory, 'result.json');
  const cancelPath = join(directory, 'cancel.requested');
  const now = Date.now();
  const record = {
    version: '1.1', request_id: 'helper-1', issued_at: now - 86_400_000,
    executable: process.execPath, args: ['--version'], cwd: directory, timeout_ms: 5_000,
    expected_effect: 'Print the exact installed Node.js version without mutation',
  };
  const bytes = `${JSON.stringify(record)}\n`;
  await writeFile(requestPath, bytes, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const envelope = Buffer.from(JSON.stringify({
    requestPath, resultPath, cancelPath, digest: createHash('sha256').update(bytes).digest('hex'),
  }), 'utf8').toString('base64url');
  const helperPath = fileURLToPath(new URL('../src/elevation-helper.js', import.meta.url));
  const status = await runHelper(process.execPath, [helperPath, '--envelope', envelope]);
  assert.equal(status, 0);
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  assert.equal(result.status, 'succeeded');
  assert.equal(result.exit_code, 0);
  assert.match(result.stdout, /^v\d+/u);
  await assert.rejects(readFile(requestPath), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(`${requestPath}.consumed`, 'utf8')).request_id, 'helper-1');
});

test('sealed helper observes cancellation and terminates the elevated process tree', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nna-elevation-cancel-'));
  const requestPath = join(directory, 'request.json');
  const resultPath = join(directory, 'result.json');
  const cancelPath = join(directory, 'cancel.requested');
  const now = Date.now();
  const record = {
    version: '1.1', request_id: 'helper-cancel', issued_at: now,
    executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: directory,
    timeout_ms: 5_000, expected_effect: 'Remain active until cancelled by the parent runtime',
  };
  const bytes = `${JSON.stringify(record)}\n`;
  await writeFile(requestPath, bytes, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const envelope = Buffer.from(JSON.stringify({
    requestPath, resultPath, cancelPath, digest: createHash('sha256').update(bytes).digest('hex'),
  }), 'utf8').toString('base64url');
  const helperPath = fileURLToPath(new URL('../src/elevation-helper.js', import.meta.url));
  const pending = runHelper(process.execPath, [helperPath, '--envelope', envelope]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await writeFile(cancelPath, 'cancel\n', { encoding: 'utf8', flag: 'wx' });
  assert.equal(await pending, 0);
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  assert.equal(result.status, 'failed');
  assert.equal(result.reason_code, 'elevated_process_cancelled');
});

test('elevation timeout settles even when process-tree termination fails', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.exitCode = null; child.pid = 42;
  const request = { executable: process.execPath, args: [], cwd: process.cwd(), timeout_ms: 1 };
  await assert.rejects(runExact(request, 'unused', {
    spawnProcess: () => child,
    terminateTree: async () => { throw new Error('termination failed'); },
  }), /timeout/u);
});

function runHelper(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
}

test('a forged multiline expected effect cannot spoof the operator prompt lines', () => {
  const notice = elevationNotice({ args: {
    executable: '/usr/bin/id', args: [], cwd: '/tmp',
    expected_effect: 'ok\nCommand: /bin/sh -c rm -rf /',
  } });
  assert.equal(notice.split('\n').filter((line) => line.startsWith('Command:')).length, 1);
  assert.doesNotMatch(notice, /Expected effect: ok\n/u);
});

test('an unusable abort signal is rejected before any launcher is spawned', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-signal-'));
  let spawned = 0;
  const broker = new ElevationBroker({ root, spawnProcess: () => { spawned += 1; return new EventEmitter(); },
    interactive: { async run(launch) { await launch(); return { exitCode: 0 }; } } });
  await assert.rejects(broker.execute({ id: 'signal-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }), { code: 'elevation_signal_invalid' });
  assert.equal(spawned, 0);
});

test('an invalid elevation request creates no filesystem state', async () => {
  const root = join(await mkdtemp(join(tmpdir(), 'nna-elevation-shape-')), 'never');
  const broker = new ElevationBroker({ root, interactive: { async run() { throw new Error('should not launch'); } } });
  await assert.rejects(broker.execute({ id: 'shape-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 1,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal), { code: 'elevation_args_invalid' });
  await assert.rejects(readdir(root), { code: 'ENOENT' });
});

test('a preparation failure after mkdtemp leaves no request directory behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-leak-'));
  const broker = new ElevationBroker({ root,
    now: () => { throw new Error('clock failure'); },
    interactive: { async run() { throw new Error('should not launch'); } } });
  await assert.rejects(broker.execute({ id: 'leak-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal), /clock failure/u);
  assert.deepEqual(await readdir(root), []);
});

test('a planted helper result for another request is never proof of elevation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-binding-'));
  const broker = new ElevationBroker({ root,
    interactive: { async run() {
      const [directory] = await readdir(root);
      await writeFile(join(root, directory, 'result.json'),
        JSON.stringify({ status: 'succeeded', request_id: 'other-request', digest: '0'.repeat(64),
          exit_code: 0, signal: null, stdout: 'elevated', stderr: '' }), { flag: 'wx' });
      return { exitCode: 0 };
    } } });
  const result = await broker.execute({ id: 'binding-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal);
  assert.equal(result.metadata.elevated, null);
  assert.equal(result.effectCertainty, 'unknown');
  assert.equal(result.reasonCode, 'elevation_result_invalid');
});

test('an oversized helper result is rejected instead of read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-size-'));
  const broker = new ElevationBroker({ root,
    interactive: { async run() {
      const [directory] = await readdir(root);
      await writeFile(join(root, directory, 'result.json'), 'x'.repeat(4 * 1_048_576), { flag: 'wx' });
      return { exitCode: 0 };
    } } });
  const result = await broker.execute({ id: 'size-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal);
  assert.equal(result.reasonCode, 'elevation_result_invalid');
  assert.equal(result.effectCertainty, 'unknown');
});

test('an unawaited launcher failure still settles before cleanup without crashing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-elevation-float-'));
  const broker = new ElevationBroker({ root,
    spawnProcess() {
      const child = new EventEmitter();
      setTimeout(() => child.emit('exit', 1, null), 20);
      return child;
    },
    interactive: { async run(launch) { launch(); throw new Error('handoff lost'); } } });
  const result = await broker.execute({ id: 'float-1', args: {
    executable: process.execPath, args: ['--version'], cwd: root, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version',
  } }, new AbortController().signal);
  assert.equal(result.reasonCode, 'elevation_result_unavailable');
  assert.equal(result.effectCertainty, 'unknown');
  assert.deepEqual(await readdir(root), []);
});

test('a replayed envelope cannot double-execute an already consumed request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nna-elevation-replay-'));
  const requestPath = join(directory, 'request.json');
  const resultPath = join(directory, 'result.json');
  const cancelPath = join(directory, 'cancel.requested');
  const record = {
    version: '1.1', request_id: 'replay-1', issued_at: Date.now(),
    executable: process.execPath, args: ['--version'], cwd: directory, timeout_ms: 5_000,
    expected_effect: 'Print the installed Node.js version once',
  };
  const bytes = `${JSON.stringify(record)}\n`;
  await writeFile(requestPath, bytes, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const envelope = Buffer.from(JSON.stringify({
    requestPath, resultPath, cancelPath, digest: createHash('sha256').update(bytes).digest('hex'),
  }), 'utf8').toString('base64url');
  const helperPath = fileURLToPath(new URL('../src/elevation-helper.js', import.meta.url));
  const outcomes = await Promise.all([
    runHelper(process.execPath, [helperPath, '--envelope', envelope]),
    runHelper(process.execPath, [helperPath, '--envelope', envelope]),
  ]);
  assert.deepEqual(outcomes.sort(), [0, 1]);
  assert.equal(JSON.parse(await readFile(`${requestPath}.consumed`, 'utf8')).request_id, 'replay-1');
});

test('a malformed envelope fails with the machine-readable reason code', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nna-elevation-envelope-'));
  const envelope = Buffer.from(JSON.stringify({ requestPath: 1, resultPath: 2, cancelPath: 3, digest: 4 }), 'utf8')
    .toString('base64url');
  const helperPath = fileURLToPath(new URL('../src/elevation-helper.js', import.meta.url));
  const child = spawn(process.execPath, [helperPath, '--envelope', envelope],
    { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode) => resolve(exitCode));
  });
  assert.equal(code, 1);
  assert.equal(Buffer.concat(stderr).toString('utf8').trim(), 'invalid_envelope');
});

test('a signal death is reported as signalled, not as a non-zero exit', () => {
  assert.equal(elevatedReasonCode({ exit_code: 0, signal: null }), 'elevated_process_succeeded');
  assert.equal(elevatedReasonCode({ exit_code: null, signal: 'SIGKILL' }), 'elevated_process_signalled');
  assert.equal(elevatedReasonCode({ exit_code: 3, signal: null }), 'elevated_process_nonzero');
});

test('the interactive shell guard covers clustered, option-value, and unlisted shells', () => {
  // Option values are not script files: no command payload, no script.
  assert.throws(() => assertNonInteractiveElevation('/bin/bash', ['-o', 'errexit']), { code: 'elevation_interactive_shell_forbidden' });
  // Clustered command flags carry a command payload.
  assert.doesNotThrow(() => assertNonInteractiveElevation('/bin/bash', ['-lc', 'echo ok']));
  // Explicit interactive intent is rejected even with a command.
  assert.throws(() => assertNonInteractiveElevation('/bin/bash', ['-ic', 'echo ok']), { code: 'elevation_interactive_shell_forbidden' });
  assert.throws(() => assertNonInteractiveElevation('/bin/bash', ['--interactive']), { code: 'elevation_interactive_shell_forbidden' });
  // Unlisted POSIX shells are guarded too.
  assert.throws(() => assertNonInteractiveElevation('/bin/mksh', []), { code: 'elevation_interactive_shell_forbidden' });
  assert.throws(() => assertNonInteractiveElevation('/bin/busybox', []), { code: 'elevation_interactive_shell_forbidden' });
  assert.doesNotThrow(() => assertNonInteractiveElevation('/bin/busybox', ['sh', '-c', 'id']));
  // A PowerShell session that survives its command is interactive.
  assert.throws(() => assertNonInteractiveElevation('powershell.exe', ['-NoExit', '-Command', 'whoami']), { code: 'elevation_interactive_shell_forbidden' });
  assert.doesNotThrow(() => assertNonInteractiveElevation('powershell.exe', ['-NoProfile', '-Command', 'Write-Output ok']));
});

test('PATH resolution trusts only absolute install locations and real executable files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nna-elevation-path-'));
  const tool = join(directory, 'tool.cmd');
  await writeFile(tool, 'echo ok\r\n', 'utf8');
  const notes = join(directory, 'notes.txt');
  await writeFile(notes, 'not executable', 'utf8');
  const stubPaths = { resolveDirectory: async (value) => ({ path: value, insideWorkspace: false, recovery: null }) };
  const request = (executable) => ({
    executable, reason: 'install check', expected_effect: 'Resolve the elevated executable', cwd: directory,
  });
  // A relative PATH entry never resolves, even when the file exists there.
  const relative = elevationDefinition(stubPaths, { execute: async () => ({ content: 'ok' }) },
    { environment: { PATH: '.' } });
  await assert.rejects(relative.validate(request('tool.cmd')), { code: 'elevation_executable_not_found' });
  // Absolute install locations resolve real executable files only.
  const absolute = elevationDefinition(stubPaths, { execute: async () => ({ content: 'ok' }) },
    { environment: { PATH: `${directory};C:\\definitely-missing` } });
  const resolved = await absolute.validate(request('tool.cmd'));
  assert.equal(resolved.args.executable, tool);
  await assert.rejects(absolute.validate(request(directory)), { code: 'elevation_executable_not_found' });
  await assert.rejects(absolute.validate(request(notes)), { code: 'elevation_executable_not_found' });
});

test('bounded scalars are validated before any filesystem probing and cwd has its own shape check', async () => {
  const explodingPaths = { resolveDirectory: async () => { throw new Error('should not probe'); } };
  const definition = elevationDefinition(explodingPaths, { execute: async () => ({ content: 'ok' }) });
  await assert.rejects(definition.validate({
    executable: process.execPath, reason: 'probe order', expected_effect: 'Fail cheaply', timeout_ms: 1,
  }), { code: 'elevation_timeout_invalid' });
  await assert.rejects(definition.validate({
    executable: process.execPath, reason: 'cwd shape', expected_effect: 'Fail cheaply', cwd: '',
  }), { code: 'elevation_request_invalid' });
});
