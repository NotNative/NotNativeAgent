// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { TuiProjection } from '../src/experience/projection.js';

const HELP_SAMPLES = 30;
const PROJECTION_CAPACITY = 512;
const PROJECTION_EVENTS = 100_000;
// Why: a benchmark that blocks on a hung `--help` invocation reports nothing and
// looks identical to a slow machine, so each sample is bounded instead.
const HELP_TIMEOUT_MS = 30_000;
const CLI_ENTRY = fileURLToPath(new URL('../src/cli.js', import.meta.url));

try { run(); } catch (error) {
  process.stderr.write(`benchmark failed: ${error?.message ?? 'unknown error'}\n`);
  process.exitCode = 1;
}

function run() {
  const startup = [];
  for (let index = 0; index < HELP_SAMPLES; index += 1) {
    const startTime = performance.now();
    const result = spawnSync(process.execPath, [CLI_ENTRY, '--help'], { encoding: 'utf8', timeout: HELP_TIMEOUT_MS });
    if (result.error) throw new Error(`help invocation failed: ${result.error.code ?? ''} ${result.error.message}`, { cause: result.error });
    if (result.signal) throw new Error(`help invocation terminated by ${result.signal}`);
    if (result.status !== 0) throw new Error(`help invocation exited with ${result.status}: ${result.stderr?.trim() || 'no diagnostics'}`);
    startup.push(performance.now() - startTime);
  }

  const projection = new TuiProjection(PROJECTION_CAPACITY);
  projection.addSession('benchmark', 'Benchmark', { model: 'fixture', provider: 'fixture' });
  const projectionStartTime = performance.now();
  for (let eventIndex = 0; eventIndex < PROJECTION_EVENTS; eventIndex += 1) {
    projection.apply('benchmark', { type: 'stream_delta', turn_id: `turn-${eventIndex}`, sequence: eventIndex, text: 'x' });
  }
  const projectionMs = performance.now() - projectionStartTime;
  // Why: `active()` is declared to return null, so a missing session must report
  // the retention failure instead of masking it as a null dereference.
  const retainedRecords = projection.active()?.records.length ?? 0;
  if (retainedRecords !== PROJECTION_CAPACITY) {
    throw new Error(`projection retention benchmark did not exercise capacity (retained ${retainedRecords} of ${PROJECTION_CAPACITY})`);
  }
  const cpus = os.cpus();

  process.stdout.write(`${JSON.stringify({
    measured_at: new Date().toISOString(), node: process.version,
    platform: process.platform, arch: process.arch,
    cpus: cpus.length, cpu_model: cpus[0]?.model ?? 'unknown',
    memory_bytes: os.totalmem(), samples: startup.length,
    help_ms: summarize(startup), projection_ms: projectionMs,
    projection_events: PROJECTION_EVENTS, projection_retained_records: retainedRecords,
  }, null, 2)}\n`);
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99) };
}

function percentile(sorted, fraction) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}
