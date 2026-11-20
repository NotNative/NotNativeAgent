// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { forceAt, hasDurableWriteResult, runChild, runForcedTerminationLab } from '../scripts/forced-termination-lab.js';

// A child that answers every protocol record the lab waits for, then exits cleanly.
function fakeCompletedChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  child.kill = () => { child.exitCode = 137; queueMicrotask(() => child.emit('exit', 137)); return true; };
  queueMicrotask(() => {
    child.stdin?.end?.();
    child.stdout.write(`${JSON.stringify({ kind: 'boundary', sequence: 1, type: 'turn_accepted' })}\n`);
    child.stdout.write(`${JSON.stringify({ kind: 'completed' })}\n`);
    child.exitCode = 0;
    child.stdout.end();
    child.stderr.end();
    child.emit('exit', 0);
    child.emit('close', 0, null);
  });
  return child;
}

test('FAIL-009 forced-termination harness validates real-engine durable prefixes without replay', async () => {
  const report = await runForcedTerminationLab({ maxBoundaries: 12 });
  assert.equal(report.passed, true);
  assert.equal(report.complete_matrix, false);
  assert.equal(report.exercised_boundaries, 12);
  assert.deepEqual(report.cases.map((item) => item.recovered_last_sequence), Array.from({ length: 12 }, (_, index) => index + 1));
  assert.equal(report.cases.every((item) => item.provider_calls_on_resume === 0), true);
  assert.equal(report.cases.every((item) => item.durable_tool_result === false), true);
  assert.equal(JSON.stringify(report).includes('before'), true);
  assert.equal(JSON.stringify(report).includes('Write after'), false);
});

test('forced-termination child timeout kills and observes the child', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => { child.exitCode = 137; child.emit('exit', 137); });
    return true;
  };
  await assert.rejects(runChild([], 'never', {
    spawn: () => child, recordTimeoutMs: 5, cleanupTimeoutMs: 100,
  }), { code: 'forced_termination_child_timeout' });
  assert.equal(child.killed, true);
  assert.equal(child.exitCode, 137);
});

test('a reused case root cannot inherit a previous run\'s journal or target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-force-kill-reuse-'));
  try {
    // A stale case: an "after" target and an old journal that would satisfy the assertion.
    const stale = join(root, 'boundary-1');
    await mkdir(join(stale, 'sessions'), { recursive: true });
    await writeFile(join(stale, 'target.txt'), 'after', 'utf8');
    await writeFile(join(stale, 'sessions', 'force-kill-session.journal.ndjson'), '{"stale":true}\n', 'utf8');
    await forceAt(root, { sequence: 1, type: 'turn_accepted' }, {
      spawn: () => fakeCompletedChild(),
      recoverJournal: async () => ({ records: [], corruptTail: false, lastSequence: 0 }),
      resume: async () => ({ provider_calls: 0, recovery_notice_count: 0, target_state: 'before' }),
    });
    assert.equal(await readFile(join(stale, 'target.txt'), 'utf8'), 'before');
    // The stale journal is gone; the stub child writes none of its own.
    await assert.rejects(readFile(join(stale, 'sessions', 'force-kill-session.journal.ndjson'), 'utf8'), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the child CLI refuses a missing root or target instead of a misleading child-exit failure', async () => {
  const run = (args) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/forced-termination-lab.js', import.meta.url)), ...args], { encoding: 'utf8' });
  for (const args of [['--child', '--root'], ['--child'], ['--child', '--root', '--target-sequence', 'abc'], ['--child', '--root', '--target-sequence', '-1']]) {
    const result = run(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /forced_termination_argument_invalid/u, args.join(' '));
  }
});

test('forced-termination durability detection uses the persisted lifecycle field', () => {
  const durable = [{
    type: 'tool_result',
    payload: {
      toolName: 'fs_write_text', toolLifecycleStatus: 'succeeded',
      effectCertainty: 'completed',
    },
  }];
  assert.equal(hasDurableWriteResult(durable), true);
  assert.equal(hasDurableWriteResult([{ ...durable[0], payload: {
    ...durable[0].payload, toolLifecycleStatus: undefined, status: 'succeeded',
  } }]), false);
});
