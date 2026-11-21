// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveManifest, SessionEngine } from '../src/index.js';
import { VERSION } from '../src/product.js';
import { WIRED_OPENCODE_VERSION } from '../src/opencode/version.js';

const execute = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROVIDER_ID = 'offline-smoke';
const FIXTURE_MODEL = 'fixture';
const REQUEST_TEXT = 'offline smoke request';
const RESPONSE_TEXT = 'offline smoke response';
// Why: the provider manifest demands an endpoint, but providerFactory below replaces the
// transport so nothing is ever sent. Port 1 is reserved: a later edit that drops the factory
// fails immediately instead of quietly pointing a smoke run at a reachable host.
const UNREACHABLE_ENDPOINT = 'http://127.0.0.1:1/v1';
const SMOKE_DEADLINE_MS = 60_000;

export function createSmokeProvider() {
  const calls = [];
  return {
    calls,
    provider: {
      async *stream(request) {
        calls.push({ model: request.model, lastContent: request.messages.at(-1)?.content });
        if (calls.length === 1) {
          yield { type: 'tool_fragment', fragments: [{
            index: 0, id: 'offline-smoke-finish', function: { name: 'turn_finish', arguments: '{"outcome":"completed"}' },
          }] };
          yield { type: 'terminal', finishReason: 'tool_calls' };
          return;
        }
        if (calls.length === 2) {
          yield { type: 'text', text: RESPONSE_TEXT };
          yield { type: 'terminal', finishReason: 'stop', usage: { input_tokens: 3, output_tokens: 3, total_tokens: 6 } };
          return;
        }
        // Why: an assert thrown here travels through the engine's provider-failure path, and a
        // retry was then satisfied by canned text so the visible symptom became a confusing
        // call-count mismatch. Request facts are recorded for main() to assert after submit, and
        // a call beyond the scripted two fails the turn naming itself as the cause.
        throw new Error(`offline smoke provider received unexpected call ${calls.length}`);
      },
    },
  };
}

export async function runEngineSmoke(engine, {
  content = REQUEST_TEXT, expectedText = RESPONSE_TEXT,
  requestId = 'offline-smoke', shutdownRequestId = 'offline-smoke-shutdown',
  deadlineMs = SMOKE_DEADLINE_MS, diagnose = (text) => process.stderr.write(text),
} = {}) {
  let primary = null;
  let result = null;
  try {
    await withDeadline('initialize', engine.initialize(), deadlineMs);
    result = await withDeadline('submit', engine.submit({ request_id: requestId, content }, 'operator'), deadlineMs);
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, expectedText);
  } catch (error) {
    primary = error;
  }
  // Why: initialize may already have taken the session lock and opened log handles when it
  // failed, so shutdown is attempted whether or not initialization completed. Its own failure
  // is reported on its own line and may never displace the primary error; it decides the run
  // only when the turn itself succeeded (the rollback convention used by experience/create).
  let cleanup = null;
  try {
    await withDeadline('shutdown', engine.shutdown({ request_id: shutdownRequestId }), deadlineMs);
  } catch (error) {
    cleanup = error;
  }
  if (cleanup) diagnose(`offline smoke shutdown failed: ${cleanup?.stack ?? cleanup}\n`);
  if (primary) throw primary;
  if (cleanup) throw cleanup;
  return result;
}

// Why: only the CLI child had a timeout; a hang inside initialize (MCP, hooks, store) or a
// turn that never settled would block the CI smoke run until the job itself was cancelled,
// with no output naming the stage. The timer is unref'd so a settled race cannot hold the loop.
function withDeadline(stage, promise, deadlineMs) {
  let timer = null;
  const guarded = new Promise((resolveTo, rejectTo) => {
    timer = setTimeout(() => rejectTo(new Error(`offline smoke ${stage} exceeded ${deadlineMs}ms`)), deadlineMs);
    timer.unref();
  });
  return Promise.race([promise, guarded]).finally(() => clearTimeout(timer));
}

async function main() {
  const version = await execute(process.execPath, ['--no-warnings', join(root, 'src', 'cli.js'), '--version'], {
    cwd: root, windowsHide: true, timeout: 15_000,
  });
  // Why: --version reports the OpenCode contract version carrying the product version, not
  // the product version alone; the regression this guards is a wrong or contaminated version
  // line, so the label names the version check rather than surfacing a bare expected-'' assert.
  assert.equal(version.stderr, '', `--version wrote to stderr: ${JSON.stringify(version.stderr)}`);
  assert.equal(version.stdout.trim(), `${WIRED_OPENCODE_VERSION}+nna.${VERSION}`,
    `--version printed ${JSON.stringify(version.stdout.trim())}, expected ${WIRED_OPENCODE_VERSION}+nna.${VERSION}`);

  const config = resolveManifest({
    persistence: 'ephemeral',
    providers: [{
      id: PROVIDER_ID, endpoint: UNREACHABLE_ENDPOINT, model: FIXTURE_MODEL,
      trust_zone: 'loopback', capabilities: { tools: true, images: false, structured_output: true },
    }],
    routes: { primary: { provider_id: PROVIDER_ID, budget: 1 } },
  });
  const stub = createSmokeProvider();
  const engine = new SessionEngine({ config, providerFactory: () => stub.provider });
  await runEngineSmoke(engine);

  assert.equal(stub.calls.length, 2, `the smoke turn reached the provider ${stub.calls.length} times; exactly two calls are expected`);
  assert.deepEqual(stub.calls.map((call) => call.model), [FIXTURE_MODEL, FIXTURE_MODEL]);
  assert.equal(stub.calls[0].lastContent, REQUEST_TEXT);
  process.stdout.write(`NotNativeAgent ${VERSION} offline smoke test passed.\n`);
}

// Why: argv[1] can name this file through a symlinked or differently-cased root; a textual
// compare then skipped the whole run and exited 0 (same rule as scripts/repository-graph.js).
export function isMainModule(argvPath, moduleUrl = import.meta.url) {
  if (!argvPath) return false;
  const self = fileURLToPath(moduleUrl);
  try { return realpathSync(resolve(argvPath)) === realpathSync(self); }
  catch { return resolve(argvPath) === self; }
}

if (isMainModule(process.argv[1])) {
  // Why: this line is the only diagnostic a CI smoke run produces, so it keeps the stack
  // instead of just the message of the first thing that threw.
  await main().catch((error) => {
    process.stderr.write(`offline smoke test failed: ${error?.stack ?? error?.message ?? 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
