// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveManifest } from '../src/config.js';
import { SessionEngine } from '../src/engine.js';
import { EventHub } from '../src/events.js';
import { RecoverySupervisor } from '../src/reliability/recovery-supervisor.js';
import { ToolRegistry } from '../src/tool-registry.js';
import { TuiProjection } from '../src/experience/projection.js';
import { TuiRenderer } from '../src/tui/renderer.js';
import { VERSION } from '../src/product.js';
import { runSoakTurns } from './performance-lab-soak.js';

const quick = process.argv.includes('--quick');
const samples = quick ? 3 : 30;
const streamEvents = quick ? 2_000 : 100_000;
const observerEvents = quick ? 256 : 10_000;
const soakTurns = quick ? 5 : 100;
const FIXTURE_ENDPOINT = 'http://127.0.0.1:9/v1'; // Deliberately unreachable, test-only endpoint.
const FIXTURE_MODEL = 'fixture';
const CLI_PATH = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PROJECTION_CAPACITY = 512;
// Why: these four values describe one queueing scenario and only mean something together.
// The simulated observer stays slower than the dispatch loop, so the bounded background
// queue saturates; keeping them adjacent prevents a lone edit from voiding that premise.
const OBSERVER_LATENCY_MS = 2;
const OBSERVER_TIMEOUT_MS = 1_000;
const OBSERVER_MAX_OUTPUT_BYTES = 1_024;
const OBSERVER_QUEUE_CAPACITY = 64;
const OBSERVER_MAX_CONCURRENT = OBSERVER_QUEUE_CAPACITY;

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main().catch((error) => {
    process.stderr.write(`performance lab failed: ${error?.message ?? 'unknown error'}\n`);
    process.exitCode = 1;
  });
}

async function main() {
  const root = await mkdtemp(join(os.tmpdir(), 'nna-performance-lab-'));
  try {
  const report = {
    schema_version: 1, product_version: VERSION, measured_at: new Date().toISOString(),
    environment: environment(), parameters: { quick, samples, streamEvents, observerEvents, soakTurns },
    help_startup_ms: benchmarkHelp(samples),
    engine_initialization_ms: await benchmarkInitialization(root, samples),
    first_frame_ms: benchmarkFirstFrame(samples),
    stream_projection: benchmarkProjection(streamEvents),
    observer_queue: await benchmarkObserverQueue(observerEvents),
    detector_and_context: await benchmarkDetectorAndContext(root, quick),
    resource_soak: await benchmarkSoak(root, soakTurns),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function benchmarkHelp(count) {
  return summarize(measure(count, () => {
    const result = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error(`help benchmark exited with ${result.status}: ${result.stderr?.trim() || 'no diagnostics'}`);
    }
  }));
}

export async function benchmarkInitialization(workspace, count, makeEngine = fixtureEngine) {
  const values = [];
  for (let index = 0; index < count; index += 1) {
    const engine = makeEngine(workspace, `init-${index}`);
    const startTime = performance.now();
    // Why: initialize() can reject after opening handles. Shutdown must still run, or the
    // engine keeps the event loop alive while main()'s finally deletes the root under it.
    try {
      await engine.initialize();
      values.push(performance.now() - startTime);
    } finally {
      await engine.shutdown({ version: '1.0', type: 'shutdown', request_id: `stop-${index}` });
    }
  }
  return summarize(values);
}

function benchmarkFirstFrame(count) {
  return summarize(measure(count, () => {
    const projection = new TuiProjection();
    projection.addSession('benchmark', 'Benchmark', { provider: 'fixture', model: 'fixture', workspace: '.' }, 'primary');
    new TuiRenderer().frame(projection, { width: 100, height: 30, color: false });
  }));
}

function benchmarkProjection(count) {
  const projection = new TuiProjection(PROJECTION_CAPACITY);
  projection.addSession('benchmark', 'Benchmark', { provider: 'fixture', model: 'fixture' });
  const startTime = performance.now();
  for (let eventIndex = 0; eventIndex < count; eventIndex += 1) {
    projection.apply('benchmark', { type: 'stream_delta', turn_id: `turn-${eventIndex}`, sequence: eventIndex, text: 'x' });
  }
  if (projection.active().records.length !== Math.min(count, PROJECTION_CAPACITY)) {
    throw new Error('stream projection benchmark did not exercise retention');
  }
  return { events: count, elapsed_ms: performance.now() - startTime, retained_records: projection.active().records.length };
}

async function benchmarkObserverQueue(count) {
  // Dispatches are intentionally sequential: this measures foreground forwarding
  // latency while the registered observer itself remains detached/non-blocking.
  const hub = new EventHub({ maxBackground: OBSERVER_QUEUE_CAPACITY });
  hub.register({
    id: 'lab.slow-observer', category: 'turn', phase: 'active', blocking: false,
    priority: 0, timeoutMs: OBSERVER_TIMEOUT_MS, failurePolicy: 'continue', cancellation: 'detach',
    inputContract: 'nna.performance-event/1.0', outputContract: 'nna.performance-result/1.0',
    origin: 'core:performance-lab', trust: 'local_diagnostic',
    resourceBounds: Object.freeze({ maxOutputBytes: OBSERVER_MAX_OUTPUT_BYTES, maxConcurrent: OBSERVER_MAX_CONCURRENT }),
  }, async () => new Promise((resolvePromise) => setTimeout(resolvePromise, OBSERVER_LATENCY_MS)));
  const latencies = [];
  for (let sequence = 0; sequence < count; sequence += 1) {
    const startTime = performance.now();
    await hub.dispatch({ category: 'turn', phase: 'active', sequence });
    latencies.push(performance.now() - startTime);
  }
  const beforeDrain = hub.health();
  await hub.close();
  // Why: a non-blocking observer is only scheduled by dispatch(), which returns once the
  // background queue accepts it. The queue is bounded and drops newest, so these percentiles
  // are scheduling latency, not observer completion latency; dropped says how many events
  // never reached the observer at all. Reporting both keeps the label honest.
  return {
    events: count, dispatch_ms: summarize(latencies),
    scheduled: count - beforeDrain.dropped, dropped: beforeDrain.dropped,
    before_drain: beforeDrain, after_drain: hub.health(),
  };
}

async function benchmarkDetectorAndContext(workspace, isQuick) {
  const sizes = isQuick ? [100, 1_000] : [1_000, 10_000, 100_000];
  const detector = sizes.map((size) => {
    const supervisor = new RecoverySupervisor();
    const startTime = performance.now();
    for (let index = 0; index < size; index += 1) supervisor.observeProgress(`evidence-${index}`);
    return { inputs: size, elapsed_ms: performance.now() - startTime, retained: supervisor.exhaustion().progress_fingerprints };
  });
  const registry = new ToolRegistry(workspace);
  let visible;
  try {
    await registry.initialize();
    visible = registry.providerDefinitions('');
  } finally {
    // Why: the registry owns the web_browse manager; leaking its handles here also skews the
    // resource_soak baseline, which is sampled immediately after this step.
    await registry.close();
  }
  return { detector, visible_tool_count: visible.length, visible_tool_schema_bytes: Buffer.byteLength(JSON.stringify(visible)) };
}

async function benchmarkSoak(workspace, count) {
  const before = resourceCounts();
  const startTime = performance.now();
  await runSoakTurns(count, (index) => fixtureEngine(workspace, `soak-${index}`));
  await new Promise((resolve) => setImmediate(resolve));
  const after = resourceCounts();
  return { turns: count, elapsed_ms: performance.now() - startTime, before, after, delta: resourceDelta(before, after) };
}

function fixtureEngine(workspace, sessionId) {
  const config = resolveManifest({
    persistence: 'ephemeral', workspace_root: workspace,
    provider: { endpoint: FIXTURE_ENDPOINT, model: FIXTURE_MODEL, trust_zone: 'loopback' },
  });
  return new SessionEngine({
    config, sessionId, hookRoot: join(workspace, 'hooks'),
    providerFactory: () => ({ async *stream() { yield { type: 'text', text: 'ok' }; yield { type: 'terminal' }; } }),
  });
}

function measure(count, operation) {
  const values = [];
  for (let index = 0; index < count; index += 1) {
    const startTime = performance.now();
    operation();
    values.push(performance.now() - startTime);
  }
  return values;
}

function summarize(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return { samples: sorted.length, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99) };
}

export function percentile(sorted, fraction) {
  // Why: a zero-sample run must surface as a null metric, not an out-of-bounds read that
  // JSON.stringify drops, which would silently emit a report with missing percentiles.
  if (sorted.length === 0) return null;
  const index = Math.ceil(sorted.length * fraction) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
}

function resourceCounts() {
  return Object.fromEntries(Object.entries(Object.groupBy(process.getActiveResourcesInfo(), (name) => name))
    .map(([name, values]) => [name, values.length]));
}

function resourceDelta(before, after) {
  return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])]
    .map((name) => [name, (after[name] ?? 0) - (before[name] ?? 0)]).filter(([, value]) => value !== 0));
}

function environment() {
  const cpus = os.cpus();
  return {
    node: process.version, platform: process.platform, release: os.release(), arch: process.arch,
    cpu_model: cpus[0]?.model ?? 'unknown', cpu_count: cpus.length, memory_bytes: os.totalmem(),
  };
}
