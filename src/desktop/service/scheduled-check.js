// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';

export const MAX_CHECK_OUTPUT = 65_536;
export const MAX_CHECK_CONTEXT = 8_000;
export const DEFAULT_CHECK_TIMEOUT_MS = 60_000;

export function runScheduledCheck(command, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnProcess = options.spawnProcess ?? spawn;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const maxOutput = options.maxOutputChars ?? MAX_CHECK_OUTPUT;
  const spec = checkShellSpec(platform, command);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnProcess(spec.command, spec.args, {
        cwd: options.cwd,
        env: { ...process.env, TERM: 'dumb', NO_COLOR: '1', FORCE_COLOR: '0' },
        shell: false,
        windowsHide: true,
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, error });
      return;
    }
    collectCheckResult(child, platform, spawnProcess, timeoutMs, maxOutput, resolve);
  });
}

function collectCheckResult(child, platform, spawnProcess, timeoutMs, maxOutput, resolve) {
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let settled = false;
  let timer = null;
  const finish = (value) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    resolve(value);
  };
  child.stdout?.on('data', (chunk) => {
    stdout = appendBounded(stdout, chunk, maxOutput);
  });
  child.stderr?.on('data', (chunk) => {
    stderr = appendBounded(stderr, chunk, maxOutput);
  });
  child.on('error', (error) => {
    finish({ exitCode: null, stdout, stderr, timedOut, error });
  });
  child.on('close', (code, signal) => {
    finish({
      exitCode: Number.isInteger(code) ? code : null,
      stdout,
      stderr,
      timedOut,
      error: signal ? new Error(`check stopped by ${signal}`) : null,
    });
  });
  timer = setTimeout(() => {
    timedOut = true;
    terminateCheck(child, platform, spawnProcess);
  }, timeoutMs);
  timer.unref?.();
}

function appendBounded(current, chunk, maxOutput) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
  if (current.length >= maxOutput) return current;
  return `${current}${text}`.slice(0, maxOutput);
}

function terminateCheck(child, platform, spawnProcess) {
  if (!child) return;
  if (platform === 'win32' && Number.isInteger(child.pid)) {
    try {
      spawnProcess('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      }).on?.('error', () => safeKill(child));
      return;
    } catch {
      safeKill(child);
      return;
    }
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    safeKill(child);
  }
}

function safeKill(child) {
  try {
    child?.kill?.();
  } catch {
    // Why: timeout cleanup remains best effort for an exited check process.
  }
}

export function checkShellSpec(platform, command) {
  if (platform === 'win32') {
    const script = `${command}\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`;
    return {
      command: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    };
  }
  return { command: process.env.SHELL || '/bin/sh', args: ['-c', command] };
}

export function checkOutcome(result) {
  if (!result || result.timedOut) {
    return { status: 'error', message: 'Scheduled check timed out.' };
  }
  if (result.error && !Number.isInteger(result.exitCode)) {
    const detail = typeof result.error.message === 'string' && result.error.message
      ? result.error.message.slice(0, 500) : 'check failed to start';
    return { status: 'error', message: `Scheduled check failed: ${detail}` };
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  const output = stdout.trim();
  if (result.exitCode === 0) {
    if (!output) return { status: 'skipped', message: 'Scheduled check returned no output.' };
    return { status: 'pass', context: output.slice(0, MAX_CHECK_CONTEXT) };
  }
  const detail = lastCheckLines(stderr || stdout || `exit ${result.exitCode}`);
  if (result.exitCode === 1) {
    return { status: 'skipped', message: `Scheduled check skipped the run (exit 1): ${detail}` };
  }
  return { status: 'error', message: `Scheduled check failed (exit ${result.exitCode ?? 'unknown'}): ${detail}` };
}

function lastCheckLines(text) {
  const lines = text.replace(/\r\n/gu, '\n').trim().split('\n').filter((line) => line.trim());
  const joined = lines.slice(-4).join(' | ').slice(-500);
  return joined || 'no detail';
}

export function appendCheckContext(prompt, context) {
  if (!context) return prompt;
  const longest = longestBacktickRun(context);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${prompt}\n\n${fence}\n${context}\n${fence}`;
}

function longestBacktickRun(text) {
  let longest = 0;
  let current = 0;
  for (const char of text) {
    if (char === '`') {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}
