// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtemp, open, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { atomicWrite, DiagnosticBundle } from '../src/diagnostic-bundle.js';
import { handleSupportCommand } from '../src/tui/support-command.js';
import { decorateContent, decorateFooter } from '../src/tui/decoration.js';

test('written diagnostic bundles survive temporary-file cleanup failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-diagnostic-publish-'));
  const path = join(root, 'support.zip');
  let cleanupAttempts = 0;
  await atomicWrite(path, Buffer.from('bundle'), {
    open,
    unlink: async () => {
      cleanupAttempts += 1;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
  });
  assert.equal(cleanupAttempts, 1);
  assert.deepEqual(await readFile(path), Buffer.from('bundle'));
});

test('support command reports its exact local destination before and after creation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-support-command-'));
  const engine = {
    sessionId: 'session-support', config: {
      routes: { primary: { max_output_tokens: 262144 } },
      connectionRecords: { local: { id: 'local', outputLimitTokens: 131072 } },
    }, telemetry: {
      async flush() {}, async supportSnapshot() { return { format: 1, rows: [], open_spans: [] }; },
    },
    async health() { return { status: 'ready' }; },
    reviewerAudit() { return []; }, governanceAudit() { return []; },
  };
  const notices = []; let opened;
  const workspace = {
    options: { supportRoot: root }, activeEngine: () => engine,
    sessions: new Map([['session-support', { id: 'session-support', engine }]]),
    projection: {
      activeId: 'session-support', sessions: new Map([['session-support', {}]]),
      showNotice: (kind, text) => notices.push({ kind, text }),
      openOverlay: (overlay) => { opened = overlay; },
    },
    dream: null,
  };

  await handleSupportCommand('/support', '', workspace);

  assert.equal(notices.length, 2);
  assert.match(notices[0].text, /^Creating a local redacted ZIP at /u);
  assert.match(notices[1].text, /^Support bundle saved to /u);
  const path = notices[1].text.slice('Support bundle saved to '.length);
  assert.equal(path.startsWith(root), true);
  assert.equal(path.endsWith('.zip'), true);
  assert.match(opened.lines.join('\n'), new RegExp(escapeRegex(path), 'u'));
  assert.doesNotMatch(opened.lines.join('\n'), /upload|publish|send/iu);
  assert.equal((await readFile(path)).readUInt32LE(0), 0x04034b50);
});

test('support command scopes the archive to the active conversation only', async () => {
  const activeEngine = { sessionId: 'session-active' };
  const otherEngine = { sessionId: 'session-other' };
  let received;
  class CapturingBundle {
    constructor(options) { received = options; }
    defaultPath() { return 'support.zip'; }
    async create(path) { return { path, bytes: 123 }; }
  }
  const workspace = {
    options: {}, activeEngine: () => activeEngine,
    sessions: new Map([
      ['session-active', { id: 'session-active', engine: activeEngine }],
      ['session-other', { id: 'session-other', engine: otherEngine }],
    ]),
    projection: {
      activeId: 'session-active', sessions: new Map([['session-active', {}], ['session-other', {}]]),
      showNotice() {}, openOverlay() {},
    },
  };

  await handleSupportCommand('/support', '', workspace, { DiagnosticBundle: CapturingBundle });

  assert.equal(received.engine, activeEngine);
  assert.equal(received.activeSessionId, 'session-active');
  assert.deepEqual(received.sessions.map((session) => session.id), ['session-active']);
});

test('oversized support input opens a persistent red failure view instead of disappearing', async () => {
  class OversizedBundle {
    defaultPath() { return 'support.zip'; }
    async create() { throw Object.assign(new Error('too large'), { code: 'zip_input_too_large' }); }
  }
  const notices = []; let opened;
  const engine = { sessionId: 'session-active' };
  const workspace = {
    options: {}, activeEngine: () => engine,
    sessions: new Map([['session-active', { id: 'session-active', engine }]]),
    projection: {
      activeId: 'session-active', sessions: new Map([['session-active', {}]]),
      showNotice: (kind, text) => notices.push({ kind, text }),
      openOverlay: (overlay) => { opened = overlay; },
    },
  };

  await handleSupportCommand('/support', '', workspace, { DiagnosticBundle: OversizedBundle });

  assert.equal(opened.kind, 'support-error');
  assert.match(opened.lines.join('\n'), /ZIP_INPUT_TOO_LARGE.*NOT CREATED/su);
  assert.ok(opened.lineKinds.every((kind) => kind === 'error'));
  assert.equal(notices.at(-1).kind, 'error');
  assert.match(notices.at(-1).text, /ZIP_INPUT_TOO_LARGE/u);
  assert.match(decorateContent('SUPPORT BUNDLE FAILED', 80, true, 0, 'support-error', 'overlay:error'), /\u001b\[1;38;5;203m/u);
  assert.match(decorateFooter('[ERROR] failed', 1, 3, true, 0, 'error'), /\u001b\[1;38;5;203m/u);
});

test('privacy verification failures remain visible and leave no partial support bundle', async () => {
  class RedactionFailureBundle {
    defaultPath() { return 'support.zip'; }
    async create() { throw Object.assign(new Error('blocked'), { code: 'bundle_redaction_failed' }); }
  }
  const notices = []; let opened;
  const engine = { sessionId: 'session-active' };
  const workspace = {
    options: {}, activeEngine: () => engine,
    projection: {
      activeId: 'session-active', sessions: new Map([['session-active', {}]]),
      showNotice: (kind, text) => notices.push({ kind, text }),
      openOverlay: (overlay) => { opened = overlay; },
    },
  };
  await handleSupportCommand('/support', '', workspace, { DiagnosticBundle: RedactionFailureBundle });
  assert.equal(opened.kind, 'support-error');
  assert.match(opened.lines.join('\n'), /BUNDLE_REDACTION_FAILED.*NOT CREATED/su);
  assert.equal(notices.at(-1).kind, 'error');
});

test('support bundle recursively redacts secret-bearing diagnostics before privacy verification', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-support-privacy-'));
  const githubToken = `ghp_${'a'.repeat(30)}`;
  const bearerToken = 'Bearer abcdefghijklmnopqrstuvwxyz';
  const engine = {
    sessionId: 'session-privacy', config: {}, telemetry: { async flush() {}, async supportSnapshot() {
      return {
        format: 1,
        rows: [{ status_token: 'unavailable', token: 'trace-secret-value', detail: `${bearerToken} ${githubToken}` }],
        open_spans: [],
      };
    } },
    async health() { return { status_token: 'unavailable', credential: 'health-secret-value' }; },
    reviewerAudit() { return []; }, governanceAudit() { return []; },
  };
  const bundle = new DiagnosticBundle({ engine, supportRoot: root });
  const result = await bundle.create(join(root, 'redacted.zip'));
  const content = zipEntries(await readFile(result.path)).map((entry) => entry.content.toString('utf8')).join('\n');
  assert.doesNotMatch(content, /trace-secret-value|health-secret-value|abcdefghijklmnopqrstuv|ghp_/u);
  assert.match(content, /"credential":\s*"\[redacted\]"/u);
  assert.match(content, /"token":\s*"\[redacted\]"/u);
  assert.match(content, /Bearer \[redacted\]/u);
  assert.match(content, /"status_token":\s*"unavailable"/u);
});

test('support bundle redacts namespaced and camel-case credential fields while preserving safe source references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-support-field-privacy-'));
  const fields = {
    openai_api_key: 'opaque-openai-value', accessToken: 'opaque-access-value',
    clientSecret: 'opaque-client-value', AWS_SECRET_ACCESS_KEY: 'opaque-aws-value',
    authorizationHeader: 'opaque-header-value', 'X-Api-Key': 'opaque-header-key',
    credentials: [{ value: 'opaque-credential-value' }], apiKeys: ['opaque-mapped-key'],
    sessionToken: 'opaque-session-token',
    status_token: 'unavailable', detail: 'token: process.env.OPENAI_API_KEY',
  };
  const engine = { sessionId: 'session-fields', config: {}, telemetry: { async flush() {} },
    async health() { return fields; }, reviewerAudit() { return []; }, governanceAudit() { return []; } };
  const path = join(root, 'fields.zip');
  await new DiagnosticBundle({ engine }).create(path);
  const entries = zipEntries(await readFile(path));
  const content = entries.map((entry) => entry.content.toString('utf8')).join('\n');
  const diagnostics = JSON.parse(entries.find((entry) => entry.name.endsWith('/diagnostics.json')).content);
  for (const value of Object.values(fields).filter((item) => typeof item === 'string' && item.startsWith('opaque-'))
    .concat(['opaque-credential-value', 'opaque-mapped-key'])) {
    assert.ok(!content.includes(value));
  }
  for (const key of ['openai_api_key', 'accessToken', 'clientSecret', 'AWS_SECRET_ACCESS_KEY',
    'authorizationHeader', 'X-Api-Key', 'credentials', 'apiKeys', 'sessionToken']) {
    assert.equal(diagnostics.health[key], '[redacted]');
  }
  assert.match(content, /"status_token":"unavailable"/u);
  assert.match(content, /token: process\.env\.OPENAI_API_KEY/u);
});

test('diagnostic bundle default path stays within its configured support directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-support-path-'));
  const bundle = new DiagnosticBundle({ engine: { sessionId: 'session-path' }, supportRoot: root });
  assert.equal(bundle.defaultPath().startsWith(root), true);
  assert.match(bundle.defaultPath(), /NotNativeAgent-support-.*\.zip$/u);
});

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function zipEntries(archive) {
  const entries = [];
  let offset = 0;
  while (offset + 30 <= archive.length && archive.readUInt32LE(offset) === 0x04034b50) {
    const method = archive.readUInt16LE(offset + 8);
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = archive.subarray(nameStart, nameStart + nameLength).toString('utf8');
    const contentStart = nameStart + nameLength + extraLength;
    const compressed = archive.subarray(contentStart, contentStart + compressedSize);
    entries.push({ name, content: method === 8 ? inflateRawSync(compressed) : compressed });
    offset = contentStart + compressedSize;
  }
  return entries;
}

test('credential material inside object keys is redacted before the archive is written', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-bundle-keyredact-'));
  const secretKey = `sk_live_${'a'.repeat(16)}`;
  const engine = {
    sessionId: 'session-key-privacy', config: {}, telemetry: { async flush() {}, async supportSnapshot() {
      return { format: 1, rows: [], open_spans: [] };
    } },
    // Why: a map keyed by the raw credential string — keys never went through the
    // redactor before this fix.
    async health() { return { status: 'ok', [secretKey]: 'material' }; },
    reviewerAudit() { return []; }, governanceAudit() { return []; },
  };
  const bundle = new DiagnosticBundle({ engine, supportRoot: root });
  const result = await bundle.create(join(root, 'keyredact.zip'));
  const content = zipEntries(await readFile(result.path)).map((entry) => entry.content.toString('utf8')).join('\n');
  assert.doesNotMatch(content, new RegExp(secretKey, 'u'));
});

test('every marker the redactors emit passes the privacy gate instead of aborting the bundle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-bundle-markers-'));
  const engine = {
    sessionId: 'session-marker-clean', config: {}, telemetry: { async flush() {}, async supportSnapshot() {
      return { format: 1, rows: [{ credentials_note: '[redacted:depth-limit]', other_credentials: '[nna-redacted:secret_1]',
        access_token: '[redacted private key]', session_token: '[redacted:cycle]' }], open_spans: [] };
    } },
    async health() { return { status: 'ok' }; },
    reviewerAudit() { return []; }, governanceAudit() { return []; },
  };
  const bundle = new DiagnosticBundle({ engine, supportRoot: root });
  const result = await bundle.create(join(root, 'markers.zip'));
  assert.match(result.path, /\.zip$/u);
});

test('an unsupported telemetry snapshot degrades one trace without aborting the bundle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-bundle-tracegap-'));
  const engine = {
    sessionId: 'session-trace-gap', config: {}, telemetry: { async flush() {} },
    async health() { return { status: 'ok' }; },
    reviewerAudit() { return []; }, governanceAudit() { return []; },
  };
  const bundle = new DiagnosticBundle({ engine, supportRoot: root });
  const result = await bundle.create(join(root, 'tracegap.zip'));
  const manifest = JSON.parse(zipEntries(await readFile(result.path))
    .find((entry) => entry.name === 'manifest.json').content.toString('utf8'));
  assert.equal(manifest.sessions[0].trace_coverage.reason, 'snapshot_unsupported');
  // A snapshot missing rows/open_spans degrades to empty arrays, not a TypeError.
  const sparseEngine = {
    sessionId: 'session-trace-sparse', config: {}, telemetry: { async flush() {}, async supportSnapshot() {
      return { format: 1 };
    } },
    async health() { return { status: 'ok' }; },
    reviewerAudit() { return []; }, governanceAudit() { return []; },
  };
  const sparse = new DiagnosticBundle({ engine: sparseEngine, supportRoot: root });
  const sparseResult = await sparse.create(join(root, 'sparse.zip'));
  assert.match(sparseResult.path, /\.zip$/u);
});
