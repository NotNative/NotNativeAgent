// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { link, mkdir, open, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ContractError } from '../ids.js';
import { assertImageTarget, WindowsClipboardBroker } from './clipboard-broker.js';

const MAX_CLIPBOARD_BYTES = 100_000;
const TIMEOUT_MS = 10_000;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function nativeClipboard(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' && !options.runner && !options.imageRunner && !options.imageProcessRunner) {
    return new WindowsClipboardBroker(options);
  }
  const runner = options.runner ?? runClipboardProcess;
  const commands = clipboardCommands(platform);
  return Object.freeze({
    async read() {
      const value = normalizeClipboardRead(await tryCommands(commands.read, runner), platform);
      if (Buffer.byteLength(value, 'utf8') > MAX_CLIPBOARD_BYTES) {
        throw new ContractError('clipboard_content_too_large', `clipboard content exceeds ${MAX_CLIPBOARD_BYTES} bytes`);
      }
      return value;
    },
    async write(value) {
      // Why: a non-string must fail the clipboard contract — coercing would write
      // "undefined" or "[object Object]" into the operator's OS clipboard as success.
      if (typeof value !== 'string') throw new ContractError('clipboard_content_invalid', 'clipboard writes require a string');
      const text = value;
      if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
        throw new ContractError('clipboard_content_too_large', `clipboard content exceeds ${MAX_CLIPBOARD_BYTES} bytes`);
      }
      await tryCommands(commands.write, runner, text);
      return { copied: true, bytes: Buffer.byteLength(text, 'utf8') };
    },
    async readImage(path, maxBytes) {
      assertImageTarget(path, maxBytes);
      const temporary = `${path}.nna-clipboard-${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await readClipboardImage(platform, temporary, maxBytes, options.imageRunner, options.imageProcessRunner);
        const details = await stat(temporary);
        if (!details.isFile() || details.size === 0 || details.size > maxBytes) {
          throw new ContractError('clipboard_image_size_invalid', 'clipboard image is empty or exceeds the attachment limit');
        }
        const signature = await readFilePrefix(temporary, PNG_SIGNATURE.length);
        if (!isPng(signature)) throw new ContractError('clipboard_image_invalid', 'clipboard image could not be encoded as PNG');
        try {
          await link(temporary, path);
        }
        catch (error) {
          if (error?.code === 'EEXIST') {
            throw new ContractError('clipboard_image_path_invalid', 'clipboard image destination already exists', { cause: error });
          }
          throw error;
        }
        return { path, mime_type: 'image/png', size: details.size };
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError('clipboard_image_unavailable', 'the clipboard does not contain a readable image', { cause: error });
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    },
  });
}

async function readClipboardImage(platform, path, maxBytes, injected, processRunner = runImageProcess) {
  if (injected) return injected(path, maxBytes, platform);
  if (platform === 'win32') {
    const script = '$p=[Environment]::GetEnvironmentVariable("NNA_CLIPBOARD_IMAGE_PATH"); '
      + 'Add-Type -AssemblyName System.Drawing; '
      + '$i=Get-Clipboard -Format Image -ErrorAction SilentlyContinue; if($null -eq $i) { exit 3 }; '
      + 'try { $i.Save($p,[Drawing.Imaging.ImageFormat]::Png) } finally { $i.Dispose() }';
    return processRunner(
      'powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], path, maxBytes, false,
      { NNA_CLIPBOARD_IMAGE_PATH: path },
    );
  }
  if (platform === 'darwin') return processRunner('pngpaste', [path], path, maxBytes, false);
  try {
    return await processRunner('wl-paste', ['--no-newline', '--type', 'image/png'], path, maxBytes, true);
  }
  catch {
    return processRunner('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], path, maxBytes, true);
  }
}

function runImageProcess(command, args, path, maxBytes, captureStdout, extraEnv = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'ignore'],
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    let bytes = 0;
    const chunks = [];
    // Why: settled-once — a SIGTERM-resistant child must not hang the caller past the
    // deadline; the timeout rejects deterministically and kills the process.
    let settled = false;
    const settle = (settleReject, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settleReject(error);
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(reject, new ContractError('clipboard_timeout', 'the clipboard command did not respond in time'));
    }, TIMEOUT_MS);
    if (captureStdout) child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        child.kill();
        settle(reject, new ContractError('clipboard_content_too_large', 'clipboard image exceeds its size bound'));
      } else chunks.push(chunk);
    });
    child.on('error', (error) => settle(reject, error));
    child.on('close', async (code) => {
      if (code !== 0) return settle(reject, new Error(`clipboard image process failed (${code ?? 'terminated'})`));
      if (bytes > maxBytes) return settle(reject, new ContractError('clipboard_content_too_large', 'clipboard image exceeds its size bound'));
      try {
        if (captureStdout) await import('node:fs/promises').then(({ writeFile }) => writeFile(path, Buffer.concat(chunks), { mode: 0o600 }));
        settle(resolve, undefined);
      } catch (error) {
        settle(reject, error);
      }
    });
  });
}

function isPng(value) {
  return value.length >= PNG_SIGNATURE.length && value.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

async function readFilePrefix(path, length) {
  const handle = await open(path, 'r');
  try {
    const value = Buffer.alloc(length);
    const { bytesRead } = await handle.read(value, 0, length, 0);
    return value.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function clipboardCommands(platform) {
  if (platform === 'win32') return {
    read: [['powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', 'Get-Clipboard -Raw -Format Text']]],
    write: [['powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', windowsClipboardWriteCommand()]]],
  };
  if (platform === 'darwin') return { read: [['pbpaste', []]], write: [['pbcopy', []]] };
  return {
    read: [['wl-paste', ['--no-newline']], ['xclip', ['-selection', 'clipboard', '-out']], ['xsel', ['--clipboard', '--output']]],
    write: [['wl-copy', []], ['xclip', ['-selection', 'clipboard', '-in']], ['xsel', ['--clipboard', '--input']]],
  };
}

function normalizeClipboardRead(value, platform) {
  // Why: the runner contract resolves strings — a non-string must fail the contract,
  // not surface as a TypeError that hides the real boundary violation.
  if (typeof value !== 'string') throw new ContractError('clipboard_content_invalid', 'clipboard read returned a non-string payload');
  if (platform !== 'win32') return value;
  if (value.endsWith('\r\n')) return value.slice(0, -2);
  if (value.endsWith('\n')) return value.slice(0, -1);
  return value;
}

function windowsClipboardWriteCommand() {
  return '$value=[Console]::In.ReadToEnd(); if($value.Length -eq 0) '
    + '{ Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.Clipboard]::Clear() } '
    + 'else { Set-Clipboard -Value $value }';
}

async function tryCommands(commands, runner, input = undefined) {
  const failures = [];
  for (const [command, args] of commands) {
    try {
      return await runner(command, args, input);
    } catch (error) {
      // Why: a typed contract outcome (content too large, timeout) is definitive —
      // it must surface, not be retried as "this binary is unavailable".
      if (error instanceof ContractError) throw error;
      failures.push(error);
    }
  }
  throw new ContractError('clipboard_unavailable', 'the operating-system clipboard is unavailable', {
    cause: new AggregateError(failures, 'all clipboard commands failed'),
  });
}

export function runClipboardProcess(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const settle = (settleResolve, settleReject, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (settleReject) settleReject(value);
      else settleResolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(resolve, reject, new ContractError('clipboard_timeout', 'the clipboard command did not respond in time'));
    }, TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_CLIPBOARD_BYTES) {
        child.kill();
        settle(resolve, reject, new ContractError('clipboard_content_too_large', `clipboard content exceeds ${MAX_CLIPBOARD_BYTES} bytes`));
      } else chunks.push(chunk);
    });
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => settle(resolve, reject, error));
    child.on('close', (code) => {
      if (code !== 0) return settle(resolve, reject, new Error(`clipboard process failed (${code ?? 'terminated'})`));
      if (bytes > MAX_CLIPBOARD_BYTES) {
        return settle(resolve, reject, new ContractError('clipboard_content_too_large', `clipboard content exceeds ${MAX_CLIPBOARD_BYTES} bytes`));
      }
      settle(resolve, reject, Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(input, 'utf8');
  });
}
