// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { main } from '../src/cli-main.js';

function textStream(isTTY = false) {
  let text = '';
  return { isTTY, write(chunk) { text += String(chunk); }, text: () => text };
}

function runtimePaths() {
  return {
    root: 'C:/nna', rootTui: 'C:/nna/tui', logs: 'C:/nna/logs', config: 'C:/nna/config',
    sessions: 'C:/nna/sessions', reviewerLedger: 'C:/nna/reviewer', skills: 'C:/nna/skills',
  };
}

function harness(overrides = {}) {
  const stdout = textStream(overrides.stdoutIsTTY === true);
  const stderr = textStream();
  let exitCode = null;
  const io = {
    stdin: overrides.stdin ?? Readable.from([]),
    stdout,
    stderr,
    cwd: process.cwd(),
    load: overrides.load,
    runtimePaths: overrides.runtimePaths,
    fatalBoundary: overrides.fatalBoundary ?? { dispose() {} },
    setExitCode(code) { exitCode = code; },
  };
  return { io, stdout, stderr, exitCode: () => exitCode };
}

test('headless operator configuration memoizes one promise across concurrent requests', async () => {
  let loads = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let captured;
  const modules = {
    './headless.js': {
      async runHeadless(_input, _output, _diagnostics, options) { captured = options; },
    },
    './onboarding.js': {
      async loadStartupManifestDocument() {
        loads += 1;
        await gate;
        return { marker: 'ready' };
      },
    },
    './config.js': { resolveManifest(raw) { return { config: raw }; } },
  };
  const h = harness({ load: async (name) => modules[name], runtimePaths: async () => runtimePaths() });
  await main(['headless'], h.io);
  const first = captured.loadOperatorConfig();
  const second = captured.loadOperatorConfig();
  assert.equal(first, second);
  assert.equal(loads, 1);
  release();
  assert.deepEqual(await first, { config: { marker: 'ready' } });
  assert.deepEqual(await second, { config: { marker: 'ready' } });
});

test('fatal boundary disposal preserves the primary failure code', async () => {
  const h = harness({
    fatalBoundary: { dispose() { throw Object.assign(new Error('cleanup failed'), { code: 'cleanup_failed' }); } },
  });
  await main(['opencode', 'start', 'stop'], h.io);
  assert.equal(h.exitCode(), 2);
  assert.equal(h.stderr.text(), 'nna: invalid_option\n');
});

test('fatal boundary disposal failure is reported when the run had no failure', async () => {
  const h = harness({
    fatalBoundary: { dispose() { throw Object.assign(new Error('cleanup failed'), { code: 'cleanup_failed' }); } },
  });
  await main(['--help'], h.io);
  assert.equal(h.exitCode(), 2);
  assert.equal(h.stderr.text(), 'nna: cleanup_failed\n');
  assert.match(h.stdout.text(), /NotNativeAgent/u);
});

test('the session audit log flushes again after the interactive session ends', async () => {
  let flushes = 0;
  const events = [];
  let runOptions;
  const modules = {
    './structured-log.js': {
      StructuredLog: class {
        async initialize() { return this; }
        record(event) { events.push(event); }
        async flush() { flushes += 1; }
      },
    },
    './startup-configuration.js': {
      async loadEffectiveStartupConfiguration(options) {
        options.securityAudit({ event: 'startup' });
        return { config: { marker: true }, project: null, persistedSource: null, sourceSnapshots: null };
      },
      runtimeHookRoots() { return [{ scope: 'root' }]; },
      runtimeSkillRoots() { return [{ scope: 'skill' }]; },
    },
    './provider/launch-overrides.js': { applyLaunchProviderOverrides(config) { return config; } },
    './tui.js': {
      async runTui(_input, _output, _diagnostics, options) {
        assert.equal(flushes, 1);
        runOptions = options;
      },
    },
  };
  const h = harness({
    load: async (name) => modules[name],
    runtimePaths: async () => runtimePaths(),
    stdin: { isTTY: true },
    stdoutIsTTY: true,
  });
  await main(['tui'], h.io);
  assert.equal(flushes, 2);
  assert.deepEqual(events, [{ event: 'startup' }]);
  assert.equal(runOptions.config.marker, true);
  assert.equal(runOptions.fatalBoundary, h.io.fatalBoundary);
  assert.deepEqual(runOptions.hookRoots, [{ scope: 'root' }]);
  assert.deepEqual(runOptions.skillRoots, [{ scope: 'skill' }]);
});

test('a command loads only its own command module', async () => {
  const loaded = [];
  const modules = {
    './skills-cli.js': {
      async runSkillsCommand(_args, _paths, output) { output.write('ok\n'); },
    },
  };
  const h = harness({
    load: async (name) => {
      loaded.push(name);
      return modules[name];
    },
    runtimePaths: async () => runtimePaths(),
  });
  await main(['skills'], h.io);
  assert.deepEqual(loaded, ['./skills-cli.js']);
  assert.equal(h.stdout.text(), 'ok\n');
});
