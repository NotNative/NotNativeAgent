// SPDX-License-Identifier: Apache-2.0
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ContractError } from './ids.js';
import { PRODUCT_NAME, userDataPaths, VERSION } from './product.js';
import { redactText } from './redaction.js';
import { createZipWriter } from './zip-archive.js';
import { discoverSupportSessions, supportAuditJournals } from './support-session-discovery.js';
import { supportConfiguration } from './support-configuration.js';

const PRIVACY_SECRET_KEY = /(?:^|[_-])(?:api[_-]?keys?|authorization|auth[_-]?tokens?|bearer|credentials?|passwords?|private[_-]?keys?|secrets?|access[_-]?tokens?|refresh[_-]?tokens?|session[_-]?tokens?)(?:$|[_-])|^tokens?(?:$|[_-](?:bearer|hash|reset|value)$)/iu;
const STANDALONE_CREDENTIAL = /\b(?:AKIA[A-Z0-9]{16}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk_live_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/giu;
// Why: matched against the redactors' marker vocabulary, not a hand-maintained literal
// set — a correctly redacted value must never fail the privacy gate and abort the bundle.
const SAFE_SECRET_FIELD = /^(?:\[(?:redacted|reference configured|none)\]|\[redacted[^\]]*\]|\[nna-redacted:[^\]]*\])$/u;
const MAX_AUDIT_RECORDS = 1000;

export class DiagnosticBundle {
  constructor(options) {
    if (!options?.engine) throw new ContractError('bundle_engine_required', 'diagnostic bundle requires an engine');
    this.engine = options.engine;
    this.logger = options.logger;
    this.maintenance = options.maintenance ?? null;
    this.supportRoot = options.supportRoot ?? userDataPaths().support;
    this.sessions = Array.isArray(options.sessions) && options.sessions.length > 0
      ? options.sessions
      : [{ id: options.engine.sessionId, engine: options.engine }];
    this.activeSessionId = options.activeSessionId ?? options.engine.sessionId;
  }

  async preview() {
    return Object.freeze({
      categories: ['health', 'effective_configuration', 'structured_logs', 'reviewer_audit', 'governance_audit', 'forensic_trace', 'idle_maintenance', 'related_sessions', 'coverage'],
      skipped: ['raw_transcript_content', 'raw_prompt_content', 'raw_tool_content', 'memory_content', 'credentials'],
      redactions: ['secret-like keys', 'credential values', 'free-form content'],
      archive: 'zip', destination: 'local_file', layout: 'one folder per conversation session',
    });
  }

  defaultPath() {
    return join(this.supportRoot, supportFileName());
  }

  async create(path = null) {
    const outputPath = path || this.defaultPath();
    if (typeof outputPath !== 'string' || !outputPath.toLowerCase().endsWith('.zip')) {
      throw new ContractError('bundle_path_invalid', 'support bundle path must end in .zip');
    }
    const preview = await this.preview();
    const sessions = await discoverSupportSessions(this.sessions);
    await this.logger?.flush?.();
    // Invariant: archived children share their source engine's telemetry store.
    for (const engine of new Set(sessions.map((session) => session.sourceEngine ?? session.engine))) {
      await engine.telemetry?.flush?.();
    }
    const createdAt = new Date().toISOString();
    const logSnapshot = this.logger?.snapshot() ?? emptyLogs();
    if (containsSecret(preview)) throw new ContractError('bundle_redaction_failed', 'diagnostic bundle failed privacy verification');
    const manifestSessions = [];
    const bytes = await atomicWriteZip(outputPath, async (writer) => {
      // Why: evidence assembly fans out per session (each involves journal recovery and
      // a paged telemetry export); only the zip appends stay sequential so entry order
      // is preserved.
      const evidence = await Promise.all(sessions.map((session, index) =>
        bundleSessionEvidence(this, session, index, createdAt, logSnapshot)));
      for (const [index, prepared] of evidence.entries()) {
        if (containsSecret(prepared.diagnostics) || containsSecret(prepared.forensicTrace)) {
          throw new ContractError('bundle_redaction_failed', 'diagnostic bundle failed privacy verification');
        }
        await writer.append({ name: `${prepared.folder}/diagnostics.json`, content: `${JSON.stringify(prepared.diagnostics)}\n` });
        await writer.append({ name: `${prepared.folder}/forensic-trace.json`, content: `${JSON.stringify(prepared.forensicTrace)}\n` });
        manifestSessions.push({ session_id: prepared.sessionId, folder: prepared.folder,
          active: prepared.sessionId === this.activeSessionId,
          lineage: sessions[index].lineage ?? sessions[index].engine.sessionLineage ?? null,
          discovery: sessions[index].discovery,
          trace_coverage: prepared.forensicTrace.coverage ?? { complete: false, reason: 'legacy_export' } });
      }
      const manifest = redactBundleData({
        format: 3, created_at: createdAt, product: { name: PRODUCT_NAME, version: VERSION },
        preview, sessions: manifestSessions, logs_dropped: logSnapshot.dropped ?? 0,
      });
      const readme = redactPrivacyText(supportReadme(createdAt));
      if (containsSecret(manifest) || containsSecret(readme)) {
        throw new ContractError('bundle_redaction_failed', 'diagnostic bundle failed privacy verification');
      }
      await writer.append({ name: 'manifest.json', content: `${JSON.stringify(manifest, null, 2)}\n` });
      await writer.append({ name: 'README.txt', content: readme });
    });
    return Object.freeze({ path: outputPath, bytes, manifest: preview });
  }
}

async function bundleSessionEvidence(bundle, session, index, createdAt, logSnapshot) {
  // Why: one normalization point — discoverSupportSessions already guarantees the id,
  // so the folder name, manifest session_id and diagnostics session_id cannot drift.
  const sessionId = session.id;
  const forensicTrace = redactBundleData(await safeForensicTrace(session.engine, bundle.logger));
  // Invariant: archived engines have no live in-memory audit ledger; their durable journals are separate evidence.
  const archivedAudit = { value: [], coverage: { complete: false, reason: 'archived_session_audit_unavailable' } };
  const [journals, health, configuration, reviewer, governance] = await Promise.all([
    safeSnapshot(() => supportAuditJournals(session), unavailableAuditJournals(), 'audit_journals_unavailable', bundle.logger),
    safeSnapshot(() => session.engine.health(), { status: 'degraded' }, 'health_snapshot_failed', bundle.logger),
    safeSnapshot(() => session.engine.diagnosticConfiguration ?? supportConfiguration(session.engine.config),
      { status: 'unavailable' }, 'configuration_snapshot_failed', bundle.logger),
    session.sourceEngine ? archivedAudit : safeSnapshot(() => session.engine.reviewerAudit(MAX_AUDIT_RECORDS), [], 'reviewer_audit_unavailable', bundle.logger),
    session.sourceEngine ? archivedAudit : safeSnapshot(() => session.engine.governanceAudit(MAX_AUDIT_RECORDS), [], 'governance_audit_unavailable', bundle.logger),
  ]);
  const diagnostics = redactBundleData({
    format: 3, created_at: createdAt, product: { name: PRODUCT_NAME, version: VERSION },
    session_id: sessionId, active: sessionId === bundle.activeSessionId,
    statistics: session.statistics ?? null,
    health: health.value, configuration: configuration.value,
    lineage: session.lineage ?? session.engine.sessionLineage ?? null,
    related_session_discovery: session.discovery,
    reviewer_trace: journals.value.reviewer, governance_trace: journals.value.governance,
    logs: sessionLogs(logSnapshot, sessionId),
    reviewer_audit: reviewer.value,
    governance_audit: governance.value,
    snapshot_coverage: { health: health.coverage, configuration: configuration.coverage,
      reviewer_audit: reviewer.coverage, governance_audit: governance.coverage },
    idle_maintenance: sessionId === bundle.activeSessionId ? safeMaintenance(bundle.maintenance, bundle.logger) : { status: 'not_active_session' },
    forensic_trace: { format: forensicTrace.format, rows: forensicTrace.rows.length,
      open_spans: forensicTrace.open_spans.length, coverage: forensicTrace.coverage ?? null },
  });
  return { sessionId, folder: sessionFolder(sessionId, index), diagnostics, forensicTrace };
}

async function safeSnapshot(read, fallback, reason, logger) {
  try {
    return { value: await read(),
    coverage: { complete: true } };
  }
  catch (error) {
    logSnapshotFailure(logger, reason, error);
    return { value: fallback, coverage: { complete: false, reason } };
  }
}

// Why: the discarded error must stay diagnosable — a programming error presented as
// "evidence unavailable" is undiagnosable after the fact without the underlying code.
function logSnapshotFailure(logger, reason, error) {
  try {
    logger?.record?.({
      type: 'bundle_snapshot_failed', reason, code: error?.code ?? null,
      message: typeof error?.message === 'string' ? error.message.slice(0, 200) : null,
    });
  } catch { /* the bundle logger is best effort */ }
}

function unavailableAuditJournals() {
  const trace = { records: [], coverage: { complete: false, reason: 'audit_journals_unavailable' } };
  return { reviewer: trace, governance: trace };
}

function emptyLogs() {
  return { product: { name: PRODUCT_NAME, version: VERSION }, records: [], dropped: 0 };
}

function sessionLogs(snapshot, sessionId) {
  return {
    product: snapshot.product ?? { name: PRODUCT_NAME, version: VERSION },
    records: (snapshot.records ?? []).filter((record) => record.session_id === sessionId),
  };
}

function sessionFolder(sessionId, index) {
  const source = String(sessionId ?? `session-${index + 1}`);
  const label = source.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64) || `session-${index + 1}`;
  const digest = createHash('sha256').update(source).digest('hex').slice(0, 10);
  return `sessions/${label}-${digest}`;
}

function safeMaintenance(source, logger) {
  try {
    const value = typeof source === 'function' ? source() : source;
    if (!value || typeof value !== 'object') return { status: 'unavailable' };
    const recent = Array.isArray(value.recent) ? value.recent.slice(0, 10) : [];
    return {
      status: value.state ?? 'unknown', enabled: value.enabled === true, reason: value.reason ?? null,
      watermark: value.watermark ? {
        turn_sequence: value.watermark.turn_sequence ?? null,
        stage: value.watermark.stage ?? null, updated_at: value.watermark.updated_at ?? null,
      } : null,
      runs: value.store?.runs ?? {},
      candidates: value.store?.candidates ?? {},
      recent: recent.map((run) => ({
        stage: run.stage ?? null, state: run.state ?? null, trigger: run.trigger ?? null,
        result_code: run.result_code ?? null, duration_ms: run.duration_ms ?? null,
        finished_at: run.finished_at ?? null,
      })),
    };
  } catch (error) {
    logSnapshotFailure(logger, 'maintenance_snapshot_failed', error);
    return { status: 'degraded', code: error?.code ?? 'maintenance_snapshot_failed' };
  }
}

async function safeForensicTrace(engine, logger) {
  if (!engine.telemetry) return emptyTrace('telemetry_disabled');
  if (typeof engine.telemetry.supportSnapshot !== 'function') return emptyTrace('snapshot_unsupported');
  try {
    const result = await engine.telemetry.supportSnapshot({ sessionId: engine.sessionId });
    // Why: normalize — a snapshot that omits rows or open_spans must degrade that one
    // session's trace, not abort the whole bundle with a TypeError.
    return {
      format: result?.format ?? 1,
      rows: Array.isArray(result?.rows) ? result.rows : [],
      open_spans: Array.isArray(result?.open_spans) ? result.open_spans : [],
      coverage: result?.coverage ?? null,
      disabled: false,
    };
  } catch (error) {
    logSnapshotFailure(logger, 'telemetry_export_failed', error);
    return { ...emptyTrace('telemetry_export_failed'), degraded: true, code: error?.code ?? 'telemetry_export_failed' };
  }
}

function emptyTrace(reason) {
  return { format: 1, rows: [], open_spans: [], disabled: true, coverage: { complete: false, reason } };
}

export async function atomicWrite(path, content, operations = {}) {
  const openFile = operations.open ?? open;
  const linkFile = operations.link ?? link;
  const removeFile = operations.unlink ?? unlink;
  await withExclusiveTemporaryFile(path, async (temporary) => {
    const handle = await openFile(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }, { link: linkFile, unlink: removeFile });
}

async function withExclusiveTemporaryFile(path, write, operations = {}) {
  const linkFile = operations.link ?? link;
  const removeFile = operations.unlink ?? unlink;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.nna-diagnostic-${randomUUID()}.tmp`);
  try {
    await write(temporary);
    await linkFile(temporary, path);
  } catch (error) {
    await removeFile(temporary).catch(() => undefined);
    if (error.code === 'EEXIST') {
      throw new ContractError('bundle_exists', 'support bundle destination already exists; choose a new .zip path');
    }
    throw error;
  }
  // Cleanup failures cannot replace a completed local write.
  await removeFile(temporary).catch(() => undefined);
}

async function atomicWriteZip(path, generate) {
  let bytes;
  await withExclusiveTemporaryFile(path, async (temporary) => {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      const writer = createZipWriter(handle);
      await generate(writer);
      bytes = await writer.finish();
      await handle.sync();
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  });
  return bytes;
}

function supportFileName() {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  return `${PRODUCT_NAME}-support-${VERSION}-${stamp}.zip`;
}

function supportReadme(createdAt) {
  return [
    `${PRODUCT_NAME} Support Bundle`,
    `Version: ${VERSION}`,
    `Created: ${createdAt}`,
    '',
    'This archive was generated as a local troubleshooting file.',
    'manifest.json lists the included conversations. Each sessions/<id>/ folder contains that conversation\'s diagnostics.json and forensic-trace.json.',
    'The selected conversation includes its durably associated child sessions. Coverage records identify unavailable, pruned, or export-limited evidence.',
    'Forensic traces page all retained events up to the explicit export bound. Safe reviewer and governance journal projections are included in diagnostics.json.',
    'Raw transcript, prompt, tool-result, memory, and credential content are excluded.',
    'The operator controls whether and how this file is shared.',
    '',
  ].join('\n');
}

function redactBundleData(value, active = new WeakSet(), depth = 0) {
  if (typeof value === 'string') return redactPrivacyText(value);
  if (!value || typeof value !== 'object') return value;
  // Why: normalize evidence-bearing non-plain objects before the walk — Object.entries
  // yields nothing for a Date, Map, Set or toJSON-capable value, which would silently
  // collapse real evidence (timestamps, span stores) to {} in the archive.
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map) return redactBundleData(Object.fromEntries(value), active, depth + 1);
  if (value instanceof Set) return redactBundleData([...value], active, depth + 1);
  if (typeof value.toJSON === 'function') return redactBundleData(value.toJSON(), active, depth + 1);
  if (depth > 32) return '[redacted:depth-limit]';
  if (active.has(value)) return '[redacted:cycle]';
  active.add(value);
  const redacted = Array.isArray(value) ? value.map((child) => redactBundleData(child, active, depth + 1)) : {};
  if (!Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      // Why: keys carry text too — a credential that ended up in a key name is neither
      // redacted nor detected when keys are copied verbatim.
      const safeKey = redactPrivacyText(String(key));
      redacted[safeKey] = secretBearingKey(key) && !safeSecretField(child)
        ? '[redacted]' : redactBundleData(child, active, depth + 1);
    }
  }
  active.delete(value);
  return redacted;
}

function redactPrivacyText(value) {
  return redactText(value).replaceAll(STANDALONE_CREDENTIAL, '[redacted]');
}

function containsSecret(value, active = new WeakSet()) {
  if (typeof value === 'string') return containsSecretText(value);
  if (!value || typeof value !== 'object') return false;
  if (active.has(value)) return true;
  active.add(value);
  const entries = Array.isArray(value) ? value.map((child) => [null, child]) : Object.entries(value);
  for (const [key, child] of entries) {
    // Why: key content is screened like key names — a secret inside a key body must
    // fail the privacy gate, not ride through it.
    if (key !== null && (containsSecretText(key)
      || (secretBearingKey(key) && !safeSecretField(child)))) return true;
    if (containsSecret(child, active)) return true;
  }
  active.delete(value);
  return false;
}

function safeSecretField(value) {
  return value === null || value === undefined || value === ''
    || (typeof value === 'string' && SAFE_SECRET_FIELD.test(value));
}

function secretBearingKey(key) {
  const words = key.replace(/([a-z0-9])([A-Z])/gu, '$1_$2');
  return PRIVACY_SECRET_KEY.test(words);
}

function containsSecretText(value) {
  // Why: the verifier must agree with the redactor about safe source-code references.
  // A changed value still contains material the redactor would remove on another pass.
  return redactPrivacyText(value) !== value;
}
