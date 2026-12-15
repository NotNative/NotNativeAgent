// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { ContractError } from '../ids.js';
import { startDesktopService } from './service/service.js';

const LOOPBACK_BIND = new Set(['127.0.0.1', 'localhost', '::1']);

export async function runDesktopUiCommand(options = {}, paths, streams = {}) {
  const output = streams.output ?? process.stdout;
  const diagnostics = streams.diagnostics ?? process.stderr;
  const host = options.serveHostname ?? '127.0.0.1';
  if (!LOOPBACK_BIND.has(host)) {
    throw new ContractError('desktop_bind_invalid', 'desktop service must bind to loopback');
  }
  const noOpen = Array.isArray(options.prompt) && options.prompt.includes('--no-open');
  const service = await startDesktopService({
    paths,
    host,
    port: options.servePort ?? 0,
    manifestPath: options.manifestPath ?? undefined,
  });
  output.write(`NNA Desktop: ${service.launchUrl}\n`);
  output.write(`Data root: ${paths.root}\n`);
  if (!noOpen) openBrowser(service.launchUrl);
  await waitForShutdown(service, diagnostics);
  return 0;
}

function waitForShutdown(service, diagnostics) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = async () => {
      if (finished) return;
      finished = true;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('SIGBREAK', onSignal);
      try {
        await service.close();
      } catch (error) {
        diagnostics.write(`NNA Desktop shutdown failed: ${error?.code ?? error?.message ?? 'unknown'}\n`);
      }
      resolve();
    };
    const onSignal = () => {
      void finish();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.on('SIGBREAK', onSignal);
    service.server.once('close', () => {
      void finish();
    });
  });
}

function openBrowser(url) {
  const platform = process.platform;
  let command;
  let args;
  if (platform === 'win32') {
    command = process.env.ComSpec || 'cmd.exe';
    args = ['/d', '/s', '/c', 'start', '', url];
  } else if (platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Why: failing to open a browser never stops the loopback service or its printed URL.
  }
}
