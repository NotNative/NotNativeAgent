// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCli, readPrompt, OPENCODE_ACTIONS } from '../src/cli-options.js';
import { runOpencodeCommand, opencodeCommandResult } from '../src/opencode/cli-operation.js';

test('the exported action vocabulary stays the single lifecycle authority', () => {
  assert.deepEqual([...OPENCODE_ACTIONS].sort(), ['disable', 'enable', 'run', 'serve', 'start', 'status', 'stop']);
});

test('opencode enable parses hostname and port', () => {
  const parsed = parseCli(['opencode', 'enable', '--hostname', '127.0.0.1', '--port', '4055']);
  assert.equal(parsed.mode, 'opencode');
  assert.equal(parsed.serveAction, 'enable');
  assert.equal(parsed.serveHostname, '127.0.0.1');
  assert.equal(parsed.servePort, 4055);
});

test('opencode enable rejects unavailable or malformed ports', () => {
  assert.throws(() => parseCli(['opencode', 'enable', '--port', '0']), { code: 'invalid_option' });
  assert.throws(() => parseCli(['opencode', 'enable', '--port', '70000']), { code: 'invalid_option' });
  assert.throws(() => parseCli(['opencode', 'enable', '--port', 'banana']), { code: 'invalid_option' });
  assert.throws(() => parseCli(['opencode', 'enable', '--port']), { code: 'option_value_missing' });
});

test('opencode without an action yields the lifecycle-action guard at the CLI layer', () => {
  const parsed = parseCli(['opencode']);
  assert.equal(parsed.mode, 'opencode');
  assert.equal(parsed.serveAction, null);
});

test('opencode lifecycle actions parse into single actions', () => {
  for (const action of ['status', 'start', 'stop', 'enable', 'disable', 'run']) {
    const parsed = parseCli(['opencode', action]);
    assert.equal(parsed.serveAction, action);
  }
});

test('uninstall can stop the OpenCode runtime without mutating shared environment', () => {
  assert.equal(parseCli(['opencode', 'stop', '--preserve-environment']).preserveEnvironment, true);
  assert.throws(() => parseCli(['opencode', 'start', '--preserve-environment']), { code: 'invalid_option' });
  assert.throws(() => parseCli(['gateway', '--preserve-environment']), { code: 'invalid_option' });
});

test('opencode enable accepts port and hostname overrides', () => {
  const parsed = parseCli(['opencode', 'enable', '--port', '4939', '--hostname', '0.0.0.0']);
  assert.equal(parsed.serveAction, 'enable');
  assert.equal(parsed.servePort, 4939);
  assert.equal(parsed.serveHostname, '0.0.0.0');
});

test('opencode rejects a second action and unknown options', () => {
  assert.throws(() => parseCli(['opencode', 'start', 'stop']), { code: 'invalid_option' });
  assert.throws(() => parseCli(['opencode', 'start', '--mode', 'x']), { code: 'invalid_option' });
});

test('unchanged modes keep their parse behavior', () => {
  const parsed = parseCli(['tui']);
  assert.equal(parsed.mode, 'tui');
  assert.equal(parsed.servePort, null);
});

test('opencode serve is the spawn-target name for the managed runtime', () => {
  // Why reversed: `serve` was once removed as a synonym for `run`. A host that
  // spawns NNA as its OpenCode passes exactly `serve --stdio --hostname --port`,
  // so the contract now requires the name. It maps to the same operation, so a
  // spawned child and a detached daemon cannot diverge.
  const parsed = parseCli(['opencode', 'serve']);
  assert.equal(parsed.serveAction, 'serve');
  assert.deepEqual(parsed.prompt, []);
});

test('opencode accepts the stdio lease and the host-chosen bind address', () => {
  const parsed = parseCli(['opencode', 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '4137']);
  assert.equal(parsed.serveStdioLease, true);
  assert.equal(parsed.serveHostname, '127.0.0.1');
  assert.equal(parsed.servePort, 4137);
  // A daemon invocation stays lease-free, so it still runs until a signal.
  assert.equal(parseCli(['opencode', 'run']).serveStdioLease, false);
});

test('runOpencodeCommand rejects a missing or unknown action with exit code 2', async () => {
  const written = [];
  const code = await runOpencodeCommand({ serveAction: 'deploy' }, {}, {
    diagnostics: { write: (message) => written.push(message) },
  });
  assert.equal(code, 2);
  assert.match(written.join(''), /valid actions are/u);
});

test('informational modes win regardless of their position in argv', () => {
  assert.equal(parseCli(['tui', '--help']).mode, 'help');
  assert.equal(parseCli(['text', '-h']).mode, 'help');
  assert.equal(parseCli(['opencode', 'run', '--version']).mode, 'version');
  assert.equal(parseCli(['-v']).mode, 'version');
});

test('a dash-prefixed token after -p is a missing value, never swallowed configuration', () => {
  assert.throws(() => parseCli(['text', '-p', '--manifest', 'x']), { code: 'option_value_missing' });
  assert.throws(() => parseCli(['-p', '-q']), { code: 'option_value_missing' });
  // A lone dash is content, and the prompt text itself may not start with a dash
  // (there is no end-of-options marker in this vocabulary; document that limit).
  assert.deepEqual(parseCli(['-p', '-']).prompt, ['-']);
  assert.deepEqual(parseCli(['-p', 'hello world']).prompt, ['hello world']);
  // No value token at all remains the stdin fallback.
  assert.deepEqual(parseCli(['-p']).prompt, []);
});

test('opencode bind flags are order independent and mode bound', () => {
  const reversed = parseCli(['--port', '4055', '--stdio', 'opencode', 'serve']);
  assert.equal(reversed.mode, 'opencode');
  assert.equal(reversed.servePort, 4055);
  assert.equal(reversed.serveStdioLease, true);
  assert.throws(() => parseCli(['tui', '--port', '4055']), { code: 'invalid_option' });
  assert.throws(() => parseCli(['gateway', '--stdio']), { code: 'invalid_option' });
});

test('a port is a strict decimal spelling, not a Number() coercion', () => {
  for (const bad of ['1e3', '0x1F90', ' 443 ', '+443', '4.4']) {
    assert.throws(() => parseCli(['opencode', 'serve', '--port', bad]), { code: 'invalid_option' }, bad);
  }
  assert.equal(parseCli(['opencode', 'serve', '--port', '443']).servePort, 443);
});

test('stdin prompts decode as whole UTF-8 text, not per chunk', async () => {
  const { PassThrough } = await import('node:stream');
  const stream = new PassThrough();
  const prompt = readPrompt(stream, []);
  // The emoji is four bytes; the chunk boundary falls inside it on purpose.
  stream.write(Buffer.from([0x61, 0xf0, 0x9f]));
  stream.write(Buffer.from([0x92, 0x9c, 0x62]));
  stream.end();
  assert.equal(await prompt, 'a\u{1F49C}b');
  // A non-Buffer chunk is bytes, not a stringified list of numbers.
  const typed = new PassThrough();
  const typedPrompt = readPrompt(typed, []);
  typed.write(new Uint8Array(Buffer.from('ok', 'utf8')));
  typed.end();
  assert.equal(await typedPrompt, 'ok');
  const bad = new PassThrough();
  const badPrompt = readPrompt(bad, []);
  bad.write(Buffer.from('ff fe', 'hex'));
  bad.end();
  await assert.rejects(badPrompt, { code: 'invalid_content' });
});

test('the opencode command result mapping reports lifecycle output and worker exit codes', () => {
  assert.equal(opencodeCommandResult({ serveAction: 'stop' }, { ok: 1 }).output, JSON.stringify({ ok: 1 }, null, 2));
  assert.equal(opencodeCommandResult({ serveAction: 'enable' }, { ok: 1 }).exitCode, 0);
  assert.equal(opencodeCommandResult({ serveAction: 'deploy' }, 2).exitCode, 2);
  assert.equal(opencodeCommandResult({ serveAction: 'deploy' }, 2).output, null);
  // A worker that does return — the --stdio lease stop, a failed stop — keeps its code.
  assert.equal(opencodeCommandResult({ serveAction: 'run' }, 7).exitCode, 7);
  assert.equal(opencodeCommandResult({ serveAction: 'serve' }, undefined).exitCode, 0);
  assert.equal(opencodeCommandResult({ serveAction: 'serve' }, null).output, null);
});
