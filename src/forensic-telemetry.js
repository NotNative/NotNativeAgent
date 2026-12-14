// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ContractError, newId } from './ids.js';
import { userDataPaths, VERSION } from './product.js';
import { sanitizeTelemetry, supportTelemetryProjection } from './forensic-telemetry-sanitize.js';
import { TERMINAL_TELEMETRY_STATUSES } from './forensic-telemetry-statuses.js';

const TERMINAL = new Set(TERMINAL_TELEMETRY_STATUSES);
const DEFAULT_MAX_AGE_MS = 30 * 86_400_000;
const DEFAULT_VOLATILE_MAX_AGE_MS = 3 * 86_400_000;
const DEFAULT_MAX_BYTES = 1_073_741_824;
const REQUEST_TIMEOUT_MS = 5_000;
// Invariant: a support trace is bounded before the archive writer receives it.
const SUPPORT_SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;

export class ForensicTelemetry {
  #worker = null;
  #ready = null;
  #requests = new Map();
  #requestSequence = 0;
  #recordSequence = 0;
  #health;
  #closed = false;
  #closing = null;

  constructor(options) {
    assertTelemetryOptions(options);
    this.workspaceRoot = options.workspaceRoot;
    this.sessionId = options.sessionId;
    this.runtimeId = options.runtimeId;
    this.conversationId = options.conversationId ?? options.sessionId;
    this.agentRunId = options.agentRunId ?? null;
    this.parentAgentRunId = options.parentAgentRunId ?? null;
    this.dbPath = options.dbPath ?? join(options.root ?? userDataPaths().projects, workspaceIdentity(options.workspaceRoot), 'events.db');
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.volatileMaxAgeMs = options.volatileMaxAgeMs ?? DEFAULT_VOLATILE_MAX_AGE_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#health = { status: 'starting', dbPath: this.dbPath, writes: 0, lastWriteAt: null, bytes: 0,
      retentionDays: this.maxAgeMs / 86_400_000, maxBytes: this.maxBytes };
  }

  async initialize() {
    if (this.#closed || this.#closing) return this.health();
    if (this.#ready) return this.#ready;
    this.#ready = new Promise((resolve) => {
      const worker = new Worker(new URL('./forensic-telemetry-worker.js', import.meta.url), {
        execArgv: ['--disable-warning=ExperimentalWarning'],
        workerData: {
          dbPath: this.dbPath, maxAgeMs: this.maxAgeMs, volatileMaxAgeMs: this.volatileMaxAgeMs,
          maxBytes: this.maxBytes, activeSessionId: this.sessionId,
        },
      });
      this.#worker = worker;
      const timer = setTimeout(() => {
        this.#degrade('telemetry_startup_timeout', settle);
        void worker.terminate().catch(() => undefined);
      }, REQUEST_TIMEOUT_MS);
      const settle = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      worker.on('message', (message) => this.#message(message, settle));
      worker.on('error', (error) => this.#degrade('telemetry_worker_failed', settle, error?.code ?? error?.name));
      worker.on('exit', (code) => {
        if (!this.#closed && !this.#closing && this.#health.status !== 'degraded') {
          this.#degrade('telemetry_worker_exited', settle, `exit_${code}`);
        } else settle(this.#health);
        if (this.#worker === worker) this.#worker = null;
      });
    });
    await this.#ready;
    if (!this.#closed && !this.#closing && this.#health.status === 'ready') {
      this.record('telemetry.session', 'started', {
        product_version: VERSION, workspace: this.workspaceRoot, retention_days: this.maxAgeMs / 86_400_000,
        max_bytes: this.maxBytes, local_only: true, rich_capture: true,
        volatile_retention_days: this.volatileMaxAgeMs / 86_400_000,
      }, { spanId: `telemetry:${this.sessionId}` });
    }
    return this.health();
  }

  record(eventName, status, payload = {}, correlation = {}) {
    if (this.#closed || this.#closing || !this.#worker || this.#health.status === 'degraded') return false;
    const row = rowFrom(this, eventName, status, payload, correlation, ++this.#recordSequence);
    try {
      this.#worker.postMessage({ type: 'record', row });
      return true;
    }
    catch {
      this.#degrade('telemetry_write_failed');
      return false;
    }
  }

  eventObserver() {
    return Object.freeze({
      dispatchStarted: (event) => this.record('engine.phase', 'started', event, eventCorrelation(event)),
      dispatchFinished: (event, result, durationMs) => this.record(
        'engine.phase', terminalStatus(result?.decision), { event, dispatch: result },
        { ...eventCorrelation(event), durationMs, outcome: result?.decision ?? event.outcome },
      ),
      dispatchFailed: (event, error, durationMs) => this.record(
        'engine.phase', 'failed', { event, failure: failureShape(error) },
        { ...eventCorrelation(event), durationMs, reasonCode: error?.code },
      ),
      subscriberStarted: (event, subscription, spanId) => this.record(
        'engine.subscriber', 'started', { event_name: event.event_name, subscription },
        { ...eventCorrelation(event), spanId, parentSpanId: event.event_id },
      ),
      subscriberFinished: (event, subscription, spanId, result, durationMs) => this.record(
        'engine.subscriber', subscriberStatus(result), { event_name: event.event_name, subscription, result },
        { ...eventCorrelation(event), spanId, parentSpanId: event.event_id, durationMs,
          outcome: result?.decision, reasonCode: subscriberReason(result) },
      ),
      subscriberFailed: (event, subscription, spanId, error, durationMs) => this.record(
        'engine.subscriber', 'failed', { event_name: event.event_name, subscription, failure: failureShape(error) },
        { ...eventCorrelation(event), spanId, parentSpanId: event.event_id, durationMs, reasonCode: error?.code },
      ),
    });
  }

  stateObserver() {
    return Object.freeze({
      transitionStarted: (fact) => this.record('state.transition', 'started', fact, transitionCorrelation(fact)),
      transitionFinished: (fact, status) => this.record('state.transition', status, fact, {
        ...transitionCorrelation(fact), outcome: fact.to,
      }),
      transitionFailed: (fact, error) => this.record('state.transition', 'failed', {
        ...fact, failure: failureShape(error),
      }, { ...transitionCorrelation(fact), reasonCode: error?.code }),
    });
  }

  lifecycleObserver() {
    return Object.freeze({
      lifecycleStarted: (record) => this.record('lifecycle.record', 'started', record, lifecycleCorrelation(record)),
      lifecycleFinished: (record) => this.record(
        'lifecycle.record', terminalStatus(record.outcome), record,
        { ...lifecycleCorrelation(record), outcome: record.outcome },
      ),
    });
  }

  async query(options = {}) {
    await this.#ready;
    return this.#request('query', { options }, []);
  }

  async openSpans(limit = 200) {
    await this.#ready;
    return this.#request('open_spans', { limit }, []);
  }

  async supportSnapshot(options = {}) {
    await this.#ready;
    const sessionId = options.sessionId ?? this.sessionId;
    const maximum = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(100000, options.limit)) : 100000;
    const rows = [];
    let page = null;
    let first = null;
    let exportedBytes = 0;
    let sizeLimited = false;
    for (let index = 0; index < 1000; index += 1) {
      page = await this.#request('support_page', { options: { sessionId, afterId: page?.next_after_id ?? 0,
        boundaryId: first?.boundary_id, limit: Math.min(100, maximum - rows.length) } }, null);
      if (!page) break;
      first ??= { available_rows: page.available_rows, boundary_id: page.boundary_id };
      for (const row of page.rows) {
        const projected = supportTelemetryProjection(row);
        const bytes = Buffer.byteLength(JSON.stringify(projected)) + 1;
        if (exportedBytes + bytes > SUPPORT_SNAPSHOT_MAX_BYTES) {
          sizeLimited = true;
          break;
        }
        rows.push(projected);
        exportedBytes += bytes;
      }
      if (sizeLimited || !page.has_more || rows.length >= maximum) break;
    }
    const allOpen = await this.openSpans(2000);
    const open = [];
    let openSizeLimited = false;
    for (const row of allOpen) {
      if (row.session_id !== sessionId) continue;
      const projected = supportTelemetryProjection(row);
      const bytes = Buffer.byteLength(JSON.stringify(projected)) + 1;
      if (exportedBytes + bytes > SUPPORT_SNAPSHOT_MAX_BYTES) {
        openSizeLimited = true;
        break;
      }
      open.push(projected);
      exportedBytes += bytes;
    }
    const complete = Boolean(page && !sizeLimited && !page.has_more && rows.length === first.available_rows);
    return Object.freeze({
      format: 2, local_source: this.dbPath, rows: Object.freeze(rows),
      coverage: { complete, basis: 'retained_events', available_rows: first?.available_rows ?? null,
        exported_rows: rows.length, exported_bytes: exportedBytes, export_limit_bytes: SUPPORT_SNAPSHOT_MAX_BYTES,
        snapshot_boundary_id: first?.boundary_id ?? null,
        first_id: rows[0]?.id ?? null, last_id: rows.at(-1)?.id ?? null,
        omission_reason: complete ? null : sizeLimited ? 'export_size_limit'
          : page ? 'export_limit_or_retention_change' : 'telemetry_unavailable',
        open_span_limit: 2000, open_spans_complete: allOpen.length < 2000 && !openSizeLimited,
        retention_days: this.maxAgeMs / 86400000, retention_max_bytes: this.maxBytes },
      open_spans: Object.freeze(open),
    });
  }

  async health() {
    if (!this.#worker || this.#health.status === 'degraded') return Object.freeze({ ...this.#health });
    const health = await this.#request('health');
    if (health) this.#health = health;
    return Object.freeze({ ...this.#health });
  }

  async flush() {
    if (!this.#worker) return this.health();
    const health = await this.#request('flush');
    if (health) this.#health = health;
    return this.health();
  }

  async close() {
    if (this.#closing) return this.#closing;
    this.#closing = this.#closeOnce();
    return this.#closing;
  }

  async #closeOnce() {
    if (this.#closed) return;
    if (!this.#worker) {
      this.#closed = true;
      this.#health = { ...this.#health,
      status: 'closed' };
      return;
    }
    if (this.#health.status !== 'degraded') {
      this.record('telemetry.session', 'succeeded', { product_version: VERSION }, { spanId: `telemetry:${this.sessionId}` });
      await this.flush();
      await this.#request('close', {}, { closed: false });
    }
    this.#closed = true;
    try {
      await this.#worker.terminate();
    }
    catch (error) {
      this.#degrade('telemetry_termination_failed', undefined, error?.code ?? error?.name);
    }
    this.#worker = null;
    if (this.#health.status !== 'degraded') this.#health = { ...this.#health, status: 'closed' };
  }

  #request(type, payload = {}, fallback = null) {
    if (!this.#worker || this.#closed || this.#health.status === 'degraded') return Promise.resolve(fallback);
    const id = `telemetry_request_${++this.#requestSequence}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#requests.delete(id);
        this.#degrade('telemetry_timeout');
        resolve(fallback);
      }, REQUEST_TIMEOUT_MS);
      this.#requests.set(id, { resolve, timer, fallback });
      try {
        this.#worker.postMessage({ type, id, ...payload });
      }
      catch {
        clearTimeout(timer);
        this.#requests.delete(id);
        this.#degrade('telemetry_request_failed');
        resolve(fallback);
      }
    });
  }

  #message(message, readyResolve) {
    if (message.type === 'ready' && (this.#closed || this.#closing || this.#health.status === 'degraded')) {
      readyResolve(this.#health);
      return;
    }
    if (message.type === 'ready') {
      this.#health = { ...this.#health,
      status: 'ready',
      dbPath: message.dbPath };
      readyResolve(this.#health);
      return;
    }
    if (message.type === 'fatal' || message.type === 'degraded') {
      this.#degrade(message.code, readyResolve, message.message);
      return;
    }
    if (message.type !== 'response') return;
    const pending = this.#requests.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#requests.delete(message.id);
    if (message.error) {
      this.#degrade(message.error);
      pending.resolve(pending.fallback);
    }
    else pending.resolve(message.value);
  }

  #degrade(code, readyResolve = () => undefined, detail = null) {
    this.#health = {
      ...this.#health, status: 'degraded', code, lastErrorAt: new Date().toISOString(),
      ...(typeof detail === 'string' && detail.length > 0 ? { detail: detail.slice(0, 160) } : {}),
    };
    readyResolve(this.#health);
    for (const pending of this.#requests.values()) {
      clearTimeout(pending.timer);
      pending.resolve(pending.fallback);
    }
    this.#requests.clear();
  }
}

function subscriberStatus(result) {
  if (result?.code === 'hook_timeout') return 'timed_out';
  if (result?.code === 'hook_cancelled') return 'cancelled';
  if (typeof result?.code === 'string' && result.code.startsWith('hook_')
    && !['hook_completed', 'hook_context', 'hook_event_filtered', 'hook_denied'].includes(result.code)) return 'failed';
  return result?.decision === undefined ? 'succeeded' : terminalStatus(result.decision);
}

function subscriberReason(result) {
  const status = subscriberStatus(result);
  return ['failed', 'cancelled', 'timed_out'].includes(status) ? result?.code : undefined;
}

export class NullTelemetry {
  async initialize() {
    return this.health();
  }
  record() {
    return false;
  }
  eventObserver() {
    return NULL_EVENT_OBSERVER;
  }
  stateObserver() {
    return NULL_STATE_OBSERVER;
  }
  lifecycleObserver() {
    return NULL_LIFECYCLE_OBSERVER;
  }
  async query() {
    return [];
  }
  async openSpans() {
    return [];
  }
  async supportSnapshot() {
    return { format: 1,
    rows: [],
    open_spans: [],
    disabled: true };
  }
  async health() {
    return Object.freeze({ status: 'disabled', reason: 'telemetry_disabled' });
  }
  async flush() {
    return this.health();
  }
  async close() {}
}

const NULL_EVENT_OBSERVER = Object.freeze({
  dispatchStarted() {}, dispatchFinished() {}, dispatchFailed() {},
  subscriberStarted() {}, subscriberFinished() {}, subscriberFailed() {},
});
const NULL_STATE_OBSERVER = Object.freeze({
  transitionStarted() {}, transitionFinished() {}, transitionFailed() {},
});
const NULL_LIFECYCLE_OBSERVER = Object.freeze({ lifecycleStarted() {}, lifecycleFinished() {} });

export function createForensicTelemetry(options) {
  if (options.telemetry === false || process.env.NODE_TEST_CONTEXT) return new NullTelemetry();
  if (options.telemetry && typeof options.telemetry.record === 'function') return options.telemetry;
  return new ForensicTelemetry(options);
}

/** A telemetry identity view over a resident ForensicTelemetry. Why this class:
 *  the worker is bound to a database path, not to a conversation, and row
 *  stamping already takes session identity from per-record correlation — so a
 *  hosted fan-out can share one worker and one write queue while every row
 *  still carries its own conversation identity. Lifecycle stays explicit: the
 *  borrower never closes the resident telemetry it borrowed. */
export class SharedTelemetryHandle {
  #resident;
  #identity;
  constructor(resident, identity = {}) {
    if (!resident || typeof resident.record !== 'function') {
      throw new ContractError('telemetry_handle_invalid', 'a telemetry handle requires a resident telemetry');
    }
    this.#resident = resident;
    this.#identity = Object.freeze({ ...identity });
  }
  record(eventName, status, payload = {}, correlation = {}) {
    return this.#resident.record(eventName, status, payload, { ...correlation, ...this.#identity });
  }
  eventObserver() {
    const record = (eventName, status, payload, correlation) => this.record(eventName, status, payload, correlation);
    return Object.freeze({
      dispatchStarted: (event) => record('engine.phase', 'started', event, eventCorrelation(event)),
      dispatchFinished: (event, result, durationMs) => record(
        'engine.phase', terminalStatus(result?.decision), { event, dispatch: result },
        { ...eventCorrelation(event), durationMs, outcome: result?.decision ?? event.outcome },
      ),
      dispatchFailed: (event, error, durationMs) => record(
        'engine.phase', 'failed', { event, failure: failureShape(error) },
        { ...eventCorrelation(event), durationMs, reasonCode: error?.code },
      ),
      subscriberStarted: (event, subscription, spanId) => record(
        'engine.subscriber', 'started', { event_name: event.event_name, subscription },
        { ...eventCorrelation(event), spanId, parentSpanId: event.event_id },
      ),
      subscriberFinished: (event, subscription, spanId, result, durationMs) => record(
        'engine.subscriber', subscriberStatus(result), { event_name: event.event_name, subscription, result },
        { ...eventCorrelation(event), spanId, parentSpanId: event.event_id, durationMs,
          outcome: result?.decision, reasonCode: subscriberReason(result) },
      ),
      subscriberFailed: (event, error, durationMs) => record(
        'engine.subscriber', 'failed', { event_name: event.event_name, subscription, failure: failureShape(error) },
        { ...eventCorrelation(event), spanId, parentSpanId: event.event_id, durationMs, reasonCode: error?.code },
      ),
    });
  }
  stateObserver() {
    return Object.freeze({
      transitionStarted: (fact) => this.record('state.transition', 'started', fact, transitionCorrelation(fact)),
      transitionFinished: (fact, status) => this.record('state.transition', status, fact, {
        ...transitionCorrelation(fact), outcome: fact.to,
      }),
      transitionFailed: (fact, error) => this.record('state.transition', 'failed', {
        ...fact, failure: failureShape(error),
      }, { ...transitionCorrelation(fact), reasonCode: error?.code }),
    });
  }
  lifecycleObserver() {
    return Object.freeze({
      lifecycleStarted: (record) => this.record('lifecycle.record', 'started', record, lifecycleCorrelation(record)),
      lifecycleFinished: (record) => this.record(
        'lifecycle.record', terminalStatus(record.outcome), record,
        { ...lifecycleCorrelation(record), outcome: record.outcome },
      ),
    });
  }
  // Why passthroughs, not full delegation: a borrower must never close or query
  // the resident as itself, but initialization is idempotent and health is
  // read-only, so both are safe to borrow.
  async initialize() {
    return this.#resident.initialize();
  }
  async health() {
    return this.#resident.health();
  }
}

function rowFrom(owner, eventName, status, payload, correlation, sequence) {
  return Object.freeze({
    timestamp: new Date().toISOString(), monotonic_ns: process.hrtime.bigint().toString(),
    event_name: boundedName(eventName), source: correlation.source ?? 'nna', status,
    outcome: correlation.outcome ?? null, reason_code: correlation.reasonCode ?? payload?.reason_code ?? payload?.code ?? null,
    effect_certainty: correlation.effectCertainty ?? payload?.effect_certainty ?? null,
    duration_ms: finite(correlation.durationMs), sequence,
    runtime_id: correlation.runtimeId ?? owner.runtimeId, session_id: correlation.sessionId ?? owner.sessionId,
    conversation_id: correlation.conversationId ?? owner.conversationId,
    turn_id: correlation.turnId ?? payload?.turn_id ?? null, step_id: correlation.stepId ?? payload?.step_id ?? null,
    attempt_id: correlation.attemptId ?? payload?.attempt_id ?? null,
    agent_run_id: correlation.agentRunId ?? payload?.agent_run_id ?? owner.agentRunId ?? null,
    parent_agent_run_id: correlation.parentAgentRunId ?? payload?.parent_agent_run_id ?? owner.parentAgentRunId ?? null,
    provider_request_id: correlation.providerRequestId ?? payload?.provider_request_id ?? null,
    tool_request_id: correlation.toolRequestId ?? payload?.tool_request_id ?? null,
    hook_invocation_id: correlation.hookInvocationId ?? payload?.hook_invocation_id ?? null,
    span_id: correlation.spanId ?? newId('span'), parent_span_id: correlation.parentSpanId ?? null,
    payload: sanitizeTelemetry(payload),
  });
}

function eventCorrelation(event) {
  return {
    runtimeId: event.runtime_id, sessionId: event.session_id, conversationId: event.conversation_id,
    turnId: event.turn_id, stepId: event.step_id, attemptId: event.attempt_id,
    toolRequestId: event.tool_request_id, spanId: event.event_id,
    parentSpanId: event.parent_span_id, outcome: event.outcome,
  };
}

function transitionCorrelation(fact) {
  return { turnId: fact.turnId, spanId: fact.id };
}

function lifecycleCorrelation(record) {
  const correlation = { spanId: record.id, parentSpanId: record.parentId };
  if (record.kind === 'turn') correlation.turnId = record.id;
  if (record.kind === 'model_step') correlation.stepId = record.id;
  if (record.kind === 'provider_attempt') correlation.attemptId = record.id;
  if (record.kind === 'tool_call') correlation.toolRequestId = record.id;
  return correlation;
}

function terminalStatus(decision) {
  if (TERMINAL.has(decision)) return decision;
  if (['deny', 'hard_denied', 'denied_with_guidance'].includes(decision)) return 'denied';
  return ['continue', 'completed', 'applied', 'consumed', 'duplicate_ignored'].includes(decision) ? 'succeeded' : 'unknown';
}

function failureShape(error) {
  return { code: error?.code ?? 'unclassified_failure', retryable: error?.retryable === true, name: error?.name ?? 'Error' };
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function boundedName(value) {
  const text = String(value ?? 'runtime.event');
  return text.length <= 128 ? text : text.slice(0, 128);
}

function workspaceIdentity(path) {
  const label = basename(path).replace(/[^A-Za-z0-9._-]+/gu, '-').slice(0, 48) || 'workspace';
  const digest = createHash('sha256').update(path.toLowerCase()).digest('hex').slice(0, 16);
  return `${label}-${digest}`;
}

function assertTelemetryOptions(options) {
  if (!options || typeof options !== 'object') throw new ContractError('telemetry_options_invalid', 'telemetry options are required');
  for (const field of ['workspaceRoot', 'sessionId', 'runtimeId']) {
    if (typeof options[field] !== 'string' || options[field].length === 0) {
      throw new ContractError('telemetry_identity_invalid', `telemetry ${field} must be a non-empty string`);
    }
  }
  if (options.maxBytes !== undefined
    && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0)) {
    throw new ContractError('telemetry_options_invalid', 'telemetry maxBytes must be a positive safe integer');
  }
}
