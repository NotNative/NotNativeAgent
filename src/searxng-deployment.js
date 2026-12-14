// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractError } from './ids.js';
import { SearxngClient } from './searxng-client.js';

export const MANAGED_SEARXNG_ENDPOINT = 'http://127.0.0.1:8888';
const MANAGED_SEARXNG_URL = new URL(MANAGED_SEARXNG_ENDPOINT);
const MANAGED_SEARXNG_HOST = MANAGED_SEARXNG_URL.hostname;
const MANAGED_SEARXNG_PORT = Number(MANAGED_SEARXNG_URL.port);
const DEFAULT_RESOURCES = join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'searxng');
const HEALTH_ATTEMPTS = 30;
const HEALTH_POLL_INTERVAL_MS = 1_000;

export class SearxngDeployment {
  constructor(options = {}) {
    this.root = managedRoot(options.root);
    this.resources = options.resources ?? DEFAULT_RESOURCES;
    this.run = options.run ?? runProcess;
    this.client = options.client ?? new SearxngClient({ timeoutMs: 3_000 });
    this.portAvailable = options.portAvailable ?? isPortAvailable;
    this.wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async preflight() {
    await this.run('docker', ['version', '--format', '{{.Server.Version}}']);
    await this.run('docker', ['compose', 'version']);
    const platform = (await this.run('docker', ['info', '--format', '{{.OSType}}'])).stdout.trim();
    if (platform !== 'linux') throw new ContractError('docker_linux_required', 'Managed SearXNG requires Docker in Linux-container mode');
    return Object.freeze({ docker: true, compose: true, platform });
  }

  async deploy() {
    const preflight = await this.preflight();
    await this.#stage();
    const services = await this.#compose(['ps', '--status', 'running', '--services']).then((value) => value.stdout.trim(), () => '');
    const managedRunning = services.split(/\r?\n/u).includes('searxng');
    if (!managedRunning && !await this.portAvailable(MANAGED_SEARXNG_PORT, MANAGED_SEARXNG_HOST)) {
      throw new ContractError('web_search_port_unavailable', `Port ${MANAGED_SEARXNG_PORT} is already in use; configure that endpoint or free the port`);
    }
    const validation = await this.#startAndValidate(['up', '-d', '--force-recreate']);
    return Object.freeze({ ...preflight, ...validation, managed: true, root: this.root });
  }

  async refreshIfNeeded() {
    if (await this.#managedProfileIsCurrent()) {
      return Object.freeze({ refreshed: false, skipped: true, reason: 'current', managed: true, endpoint: MANAGED_SEARXNG_ENDPOINT });
    }
    return Object.freeze({ ...await this.deploy(), refreshed: true });
  }

  async start() {
    await this.preflight();
    await this.#stage();
    return this.#startAndValidate(['up', '-d']);
  }

  async stop() {
    await this.preflight();
    await this.#compose(['stop']);
    return Object.freeze({ stopped: true, managed: true, endpoint: MANAGED_SEARXNG_ENDPOINT });
  }

  async remove() {
    const composePath = join(this.root, 'compose.yaml');
    try {
      await access(this.root);
    } catch (error) {
      if (error.code === 'ENOENT') {
        return Object.freeze({ removed: false, managed: true, endpoint: MANAGED_SEARXNG_ENDPOINT });
      }
      throw error;
    }
    if (!await fileExists(composePath) || !await hasManagedSecret(join(this.root, '.env'))) {
      throw new ContractError('managed_root_unexpected', `Refusing to remove ${this.root}: no staged deployment found`);
    }
    await this.#compose(['down', '--remove-orphans']);
    await rm(this.root, { recursive: true, force: true });
    return Object.freeze({ removed: true, managed: true, endpoint: MANAGED_SEARXNG_ENDPOINT });
  }

  async status() {
    const search = await this.client.test(MANAGED_SEARXNG_ENDPOINT).catch((error) => ({ ok: false, error: error.code ?? error.message }));
    let container = 'unavailable';
    let containerError = null;
    try {
      container = (await this.#compose(['ps', '--status', 'running', '--services'])).stdout.trim() || 'stopped';
    } catch (error) {
      containerError = error.code ?? error.message;
    }
    return Object.freeze({ endpoint: MANAGED_SEARXNG_ENDPOINT, container, container_error: containerError, search });
  }

  async #stage() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await mkdir(join(this.root, 'config'), { recursive: true, mode: 0o700 });
    await mkdir(join(this.root, 'data'), { recursive: true, mode: 0o700 });
    await Promise.all([
      chmod(this.root, 0o700),
      chmod(join(this.root, 'config'), 0o700),
      chmod(join(this.root, 'data'), 0o700),
    ]);
    await copyFile(join(this.resources, 'compose.yaml'), join(this.root, 'compose.yaml'));
    await copyFile(join(this.resources, 'settings.yml'), join(this.root, 'config', 'settings.yml'));
    await copyFile(join(this.resources, 'limiter.toml'), join(this.root, 'config', 'limiter.toml'));
    await writeIfMissing(join(this.root, '.env'), `SEARXNG_SECRET=${randomBytes(32).toString('hex')}\n`);
    await chmod(join(this.root, '.env'), 0o600);
  }

  async #managedProfileIsCurrent() {
    const pairs = [
      ['compose.yaml', 'compose.yaml'],
      ['settings.yml', join('config', 'settings.yml')],
      ['limiter.toml', join('config', 'limiter.toml')],
    ];
    for (const [source, target] of pairs) {
      if (!await filesEqual(join(this.resources, source), join(this.root, target))) return false;
    }
    return hasManagedSecret(join(this.root, '.env'));
  }

  #compose(arguments_) {
    return this.run('docker', ['compose', '-f', join(this.root, 'compose.yaml'), '--env-file', join(this.root, '.env'), ...arguments_]);
  }

  async #startAndValidate(arguments_) {
    await this.#compose(arguments_);
    try {
      return await this.#waitUntilReady();
    } catch (error) {
      // Why: search-engine degradation does not mean the managed service is dead. Keep it running for recovery.
      if (error?.code === 'web_search_upstream_degraded') throw error;
      try {
        await this.#compose(['down', '--remove-orphans']);
      } catch (cleanupError) {
        error.cleanupFailureCode = cleanupError.code ?? 'docker_cleanup_failed';
      }
      throw error;
    }
  }

  async #waitUntilReady() {
    let latest;
    for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt += 1) {
      try {
        const checked = await this.client.test(MANAGED_SEARXNG_ENDPOINT);
        if (checked?.ok === true) return checked;
        latest = new ContractError('web_search_upstream_degraded',
          'Managed SearXNG did not return a usable search result');
      } catch (error) {
        latest = error;
      }
      if (attempt + 1 < HEALTH_ATTEMPTS) await this.wait(HEALTH_POLL_INTERVAL_MS);
    }
    if (latest?.code === 'web_search_upstream_degraded') throw latest;
    throw new ContractError('web_search_health_timeout', `Managed SearXNG did not become ready: ${latest?.code ?? 'health check failed'}`);
  }
}

function managedRoot(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) {
    throw new ContractError('managed_root_unsafe', 'Managed SearXNG root must be an absolute non-root path');
  }
  const normalized = resolve(value);
  if (normalized === parse(normalized).root) {
    throw new ContractError('managed_root_unsafe', 'Managed SearXNG root must be an absolute non-root path');
  }
  return normalized;
}

function runProcess(file, args) {
  return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout: 120_000, maxBuffer: 1_048_576 }, (error, stdout, stderr) => {
    if (error) {
      const result = new ContractError('docker_unavailable', String(stderr || error.message).trim().slice(0, 1024));
      result.cause = error;
      reject(result);
    } else resolve({ stdout: String(stdout), stderr: String(stderr) });
  }));
}

function isPortAvailable(port, host) {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

async function writeIfMissing(path, content) {
  try {
    await writeFile(path, content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function filesEqual(left, right) {
  try {
    const [leftContent, rightContent] = await Promise.all([readFile(left), readFile(right)]);
    return leftContent.equals(rightContent);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function hasManagedSecret(path) {
  try {
    return /^SEARXNG_SECRET=[0-9a-f]{64}$/u.test((await readFile(path, 'utf8')).trim());
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
