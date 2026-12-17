// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';

const SCAN_TIMEOUT_MS = 2_500;
const PROBE_TIMEOUT_MS = 1_200;
const MAX_SCAN_BYTES = 524_288;
const MAX_PAGE_BYTES = 65_536;
const MAX_SERVERS = 32;
const MAX_TITLE_CHARS = 120;
const MAX_COMMAND_CHARS = 120;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const WILDCARD_HOSTS = new Set(['*', '0.0.0.0', '[::]', '::']);
const IGNORED_PORTS = new Set([
  22, 53, 445, 631, 5432, 3306, 6379, 27017, 9229,
]);

export class DesktopDevServerDiscovery {
  constructor(options = {}) {
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = options.timeoutMs ?? SCAN_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.maxServers = options.maxServers ?? MAX_SERVERS;
    this.getOwnPorts = options.getOwnPorts ?? (() => []);
    this.getOwnPids = options.getOwnPids ?? (() => []);
    this.ignoredPorts = options.ignoredPorts;
  }

  async list() {
    const discovered = await discoverLoopbackListeners({
      spawnProcess: this.spawnProcess,
      platform: this.platform,
      timeoutMs: this.timeoutMs,
      ownPorts: this.getOwnPorts(),
      ownPids: this.getOwnPids(),
      ignoredPorts: this.ignoredPorts,
    });
    if (!discovered.ok) return discovered;
    const selected = discovered.listeners.slice(0, this.maxServers);
    const servers = await Promise.all(selected.map(async (listener) => {
      const probe = await probeLoopbackPort(listener.port, {
        fetchImpl: this.fetchImpl,
        timeoutMs: this.probeTimeoutMs,
      });
      return {
        ...listener,
        url: `http://localhost:${listener.port}/`,
        ready: probe.ready,
        statusCode: probe.statusCode,
        title: probe.title,
      };
    }));
    return { ok: true, servers, truncated: discovered.listeners.length > selected.length };
  }
}

export async function discoverLoopbackListeners(options) {
  const { spawnProcess, platform, timeoutMs = SCAN_TIMEOUT_MS } = options;
  const command = platform === 'win32' ? 'netstat' : 'lsof';
  const args = platform === 'win32'
    ? ['-ano']
    : ['-iTCP', '-sTCP:LISTEN', '-P', '-n', '-F', 'pcn'];
  const result = await runCommandBounded(spawnProcess, command, args, timeoutMs);
  if (!result.ok) {
    return { ok: false, reason: platform === 'win32' ? 'netstat-unavailable' : 'lsof-unavailable' };
  }
  const listeners = platform === 'win32'
    ? parseNetstatListeners(result.output)
    : parseLsofListeners(result.output);
  return {
    ok: true,
    listeners: selectListeners(listeners, {
      ownPorts: options.ownPorts ?? [],
      ownPids: options.ownPids ?? [],
      ignoredPorts: options.ignoredPorts,
    }),
  };
}

export function parseNetstatListeners(output) {
  const byPort = new Map();
  for (const line of String(output ?? '').split(/\r?\n/u)) {
    const parts = line.trim().split(/\s+/u);
    if (parts.length < 5) continue;
    if (!/^tcp(?:v6)?$/iu.test(parts[0])) continue;
    if (!/^LISTENING$/iu.test(parts[3])) continue;
    const parsed = splitHostPort(parts[1]);
    if (!parsed || !isLocallyReachableHost(parsed.host)) continue;
    const port = toPort(parsed.port);
    if (port === null || byPort.has(port)) continue;
    const pid = Number.parseInt(parts[4] ?? '', 10);
    byPort.set(port, { port, pid: Number.isInteger(pid) ? pid : null, command: '' });
  }
  return [...byPort.values()].sort((left, right) => left.port - right.port);
}

export function parseLsofListeners(output) {
  const byPort = new Map();
  let pid = null;
  let command = '';
  for (const line of String(output ?? '').split(/\r?\n/u)) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      const parsed = Number.parseInt(value, 10);
      pid = Number.isInteger(parsed) ? parsed : null;
      command = '';
      continue;
    }
    if (tag === 'c') {
      command = value.trim().slice(0, MAX_COMMAND_CHARS);
      continue;
    }
    if (tag !== 'n') continue;
    if (value.includes('->')) continue;
    const parsed = splitHostPort(value);
    if (!parsed || !isLocallyReachableHost(parsed.host)) continue;
    const port = toPort(parsed.port);
    if (port === null) continue;
    const existing = byPort.get(port);
    if (existing && existing.pid !== null) continue;
    byPort.set(port, { port, pid, command });
  }
  return [...byPort.values()].sort((left, right) => left.port - right.port);
}

export function selectListeners(listeners, options = {}) {
  const excludedPorts = new Set((options.ownPorts ?? []).filter((port) => Number.isInteger(port)));
  const excludedPids = new Set((options.ownPids ?? []).filter((pid) => Number.isInteger(pid)));
  const ignored = options.ignoredPorts instanceof Set
    ? options.ignoredPorts
    : new Set(options.ignoredPorts ?? IGNORED_PORTS);
  const byPort = new Map();
  for (const entry of listeners) {
    if (!entry || !Number.isInteger(entry.port) || entry.port <= 0 || entry.port > 65535) continue;
    if (byPort.has(entry.port)) continue;
    if (excludedPorts.has(entry.port) || ignored.has(entry.port)) continue;
    if (Number.isInteger(entry.pid) && excludedPids.has(entry.pid)) continue;
    byPort.set(entry.port, entry);
  }
  return [...byPort.values()].sort((left, right) => left.port - right.port);
}

export async function probeLoopbackPort(port, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/`, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.5' },
    });
    const contentType = String(response?.headers?.get?.('content-type') ?? '');
    let title = null;
    if (contentType.toLowerCase().includes('text/html')) {
      const body = await readBoundedBody(response, MAX_PAGE_BYTES);
      title = extractTitle(body);
    }
    return { ready: true, statusCode: Number.isInteger(response?.status) ? response.status : null, title };
  } catch {
    // Why: a listener that does not answer HTTP in time is still listed as not ready.
    return { ready: false, statusCode: null, title: null };
  } finally {
    clearTimeout(timer);
  }
}

function splitHostPort(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close < 0) return null;
    const rest = raw.slice(close + 1);
    if (!rest.startsWith(':')) return null;
    return { host: raw.slice(0, close + 1), port: rest.slice(1) };
  }
  const separator = raw.lastIndexOf(':');
  if (separator < 0) return null;
  return { host: raw.slice(0, separator), port: raw.slice(separator + 1) };
}

function isLocallyReachableHost(host) {
  const value = String(host ?? '').trim().toLowerCase();
  return LOOPBACK_HOSTS.has(value) || WILDCARD_HOSTS.has(value);
}

function toPort(value) {
  if (!/^\d+$/u.test(String(value ?? '').trim())) return null;
  const port = Number.parseInt(String(value).trim(), 10);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

function runCommandBounded(spawnProcess, command, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnProcess(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve({ ok: false, output: '' });
      return;
    }
    let output = '';
    let bytes = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      safeChildKill(child);
      finish({ ok: false, output: '' });
    }, timeoutMs);
    child?.stdout?.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = MAX_SCAN_BYTES - bytes;
      if (remaining <= 0) {
        safeChildKill(child);
        finish({ ok: true, output });
        return;
      }
      const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
      bytes += slice.length;
      output += slice.toString('utf8');
    });
    child?.on('error', () => finish({ ok: false, output: '' }));
    child?.on('close', (code) => {
      finish(code === 0 || output ? { ok: true, output } : { ok: false, output: '' });
    });
  });
}

async function readBoundedBody(response, limit) {
  if (!response?.body?.getReader) {
    if (typeof response?.text === 'function') {
      const text = await response.text();
      return String(text ?? '').slice(0, limit);
    }
    return '';
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    // Why: a truncated or reset page body still allows the port to report readiness.
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Why: cancelling an already closed body is harmless.
    }
  }
  return text.slice(0, limit);
}

function extractTitle(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(String(html ?? ''));
  if (!match) return null;
  const text = match[1].replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  return text.slice(0, MAX_TITLE_CHARS);
}

function safeChildKill(child) {
  try {
    child?.kill?.();
  } catch {
    // Why: a scan child may already have exited when the byte bound or timeout triggers.
  }
}
