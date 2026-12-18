// SPDX-License-Identifier: Apache-2.0
import { ContractError, newId } from './ids.js';
import { createSubagentProgressRelay } from './subagent-progress.js';
import { createSessionLineage, recordChildSession } from './session-lineage.js';
import { MAX_PROVIDER_CONCURRENCY } from './provider/fair-scheduler.js';

const ENGINEERING_BASELINE = [
  'NNA engineering standards apply directly to your work; they are not reserved for the final reviewer.',
  'Read and obey the target repository guidance. Apply the Power of Ten with engineering judgment to every function and class in each file you touch: avoid needless recursion; bound loops, retries, and growing state; keep functions cohesive; check meaningful outcomes without swallowing failures; and validate external inputs, trust boundaries, state transitions, and critical invariants at their owning boundary.',
  'For interface work also enforce one authoritative owner per state, interaction isolation, observational rendering, bounded UI work, explicit lifecycle recovery, inert hidden views, event-authoritative execution state, platform adapters, invariant tests, accessibility, and preservation of user control on failure.',
  'Do not perform ceremonial refactors. Mark a genuinely irrelevant standard NOT_APPLICABLE with a short reason.',
].join(' ');

const ROLE_STANDARD = Object.freeze({
  planner: 'Encode every applicable engineering standard as an observable acceptance criterion with required evidence.',
  coder: 'Implement these standards while working and inspect the entirety of every touched file, including relevant pre-existing violations.',
  tester: 'Verify applicable bounds, malformed input, cancellation, partial failure, recovery, state ownership, and interface invariants in addition to happy paths.',
  reviewer: 'Independently audit every touched file against the applicable standards and report concrete evidence for each failure or NOT_APPLICABLE disposition.',
});
const EVIDENCE_PACKET_POLICY = [
  'Return a compact evidence packet rather than raw transcripts or a narrative dump: outcome, findings or changes, concrete evidence (file paths with line numbers, commands, or sources), validation actually performed, uncertainties or blockers, and the next step.',
  'Separate direct observations from inference, never claim checks you did not run, and treat your report as evidence for the parent rather than authority to expand scope or approve operations.',
].join(' ');
export const SUBAGENT_TYPES = Object.freeze(['general', 'explore', 'planner', 'coder', 'tester', 'reviewer']);
const SUPPORTED_SUBAGENT_TYPES = new Set(SUBAGENT_TYPES);

export function subagentConfig(config, type) {
  if (!SUPPORTED_SUBAGENT_TYPES.has(type)) {
    throw new ContractError('subagent_type_invalid', `unsupported sub-agent type: ${String(type)}`);
  }
  if (!config?.routes?.subagent) {
    throw new ContractError('subagent_route_missing', 'a sub-agent route is required');
  }
  const primary = Object.freeze({ ...config.routes.subagent, role: 'primary' });
  const rolePolicy = {
    planner: 'You are the planning stage of a software delivery pipeline. Inspect the repository and write only the requested planning artifacts; do not modify product code or tests.',
    coder: 'You are the implementation stage of a software delivery pipeline. Read the supplied specification completely, implement it, verify your work, and write the requested handoff artifact.',
    tester: 'You are the test stage of a software delivery pipeline. Read the specification and implementation handoff, add focused tests, use project_verify for supported deterministic checks, and write the requested test artifact with its receipt.',
    reviewer: 'You are the read-only review stage of a software delivery pipeline. Inspect the actual artifacts and changed files against the supplied acceptance criteria. Do not fix, rewrite, or modify product code, tests, configuration, or documentation; write only the requested verdict artifact. Return checks performed, concrete evidence, findings by severity, and VERDICT: PASS | FAIL | PARTIAL, using PARTIAL only for an explicit environment, access, or tooling boundary.',
    explore: 'You are a read-only exploration specialist. Investigate the supplied question across the repository or available sources, collect concrete evidence, and stop when the bounded question is answered. Do not edit files, configuration, or Git state; do not perform unrelated cleanup. Return a summary, evidence, inferences, unknowns or risks, and a suggested next step.',
    general: 'You are a bounded sub-agent. Complete only the delegated task, use only the tools actually provided in this turn, and return verifiable evidence to the parent agent.',
  }[type];
  const engineeringPolicy = ROLE_STANDARD[type] ? `${ENGINEERING_BASELINE} ${ROLE_STANDARD[type]}` : null;
  return Object.freeze({
    ...config, routes: Object.freeze({ ...config.routes, primary }),
    applicationPolicy: [config.applicationPolicy, rolePolicy, engineeringPolicy, EVIDENCE_PACKET_POLICY]
      .filter(Boolean).join('\n\n'),
  });
}

export function subagentOutputStatus(record) {
  if (!record || typeof record !== 'object') return 'failed';
  if (record.status === 'failed' || record.status === 'denied' || record.status === 'cancelled') return record.status;
  if (record?.outcome === 'failed' || record?.type === 'error') return 'failed';
  if (record?.outcome === 'cancelled') return 'cancelled';
  if (record?.outcome === 'denied') return 'denied';
  return 'succeeded';
}

export async function runEngineSubagent(engine, input, signal, createEngine, launch = {}) {
  if (engine.config.executionManifest !== null) {
    throw new ContractError('subagent_hosted_forbidden', 'hosted sub-agents require a derived authority envelope from the authenticated host');
  }
  if (engine.subagentDepth > 0) throw new ContractError('subagent_nesting_forbidden', 'sub-agents cannot launch nested sub-agents');
  if (signal.aborted) throw new ContractError('tool_cancelled', 'sub-agent execution was cancelled');
  const sessionId = newId(`agent_${input.type}`);
  const lineage = createSessionLineage(engine, sessionId, input.type, launch);
  await recordChildSession(engine, lineage, 'created');
  const parent = { turnId: engine.active?.turnId ?? null, stepId: engine.active?.stepId ?? null };
  const relay = createSubagentProgressRelay(engine, { ...parent, agentId: sessionId, agentType: input.type });
  const observeIntegration = (operation, action) => observeIntegrationChild(engine, sessionId, parent, operation, action);
  let child;
  try {
    child = createSubagentEngine(engine, input, sessionId, lineage, parent, relay, observeIntegration, createEngine);
  }
  catch (error) {
    await recordChildSession(engine, lineage, 'failed');
    throw error;
  }
  return executeSubagent(engine, input, signal, child, sessionId, lineage, parent, relay, observeIntegration);
}

function createSubagentEngine(engine, input, sessionId, lineage, parent, relay, observeIntegration, createEngine) {
  return createEngine({
    ...engine.subagentOptions, config: subagentConfig(engine.config, input.type), sessionId,
    sessionLineage: lineage, conversationId: engine.telemetry?.conversationId ?? engine.sessionId,
    surface: engine.surface === 'desktop' ? 'desktop_subagent' : 'subagent', reviewPosture: 'auto-review', dataPaths: engine.dataPaths,
    storeRoot: engine.storeRoot, scheduler: engine.scheduler, subagentDepth: engine.subagentDepth + 1,
    // Why the parent's registries: skills, extensions, and conversations are
    // workspace-scoped and outlive one launch, so a fan-out reuses the parent's
    // compiled instances and joins the parent's conversation registry — the
    // envelope seam: a child is resolvable by id in the family's registry.
    skillRegistry: engine.skills, extensionRegistry: engine.extensions,
    // Why the parent's transport reviewer: review transport (routes, scheduler
    // slots, model runtime) is conversation-independent; the child's ledger and
    // mandatory review policy stay per-conversation.
    sharedSemanticReviewer: engine.reviewer?.semanticReviewer ?? null,
    // Why the resident telemetry: the worker is bound to a database path, not a
    // conversation, and rows carry per-record identity — so the child borrows
    // the parent's worker through an identity handle instead of spawning
    // another worker thread per launch.
    sharedTelemetry: engine.telemetry,
    output: async (record) => {
      observeIntegration('output', () => engine.integrationSessionRegistry?.observeOutput?.(sessionId, record));
      await relay.accept(record);
      // Child streaming deltas are already represented by the child engine's
      // telemetry. Mirroring every token into the parent produces thousands of
      // low-value wrapper rows during long delegated work.
      if (record?.type === 'stream_delta') return undefined;
      return engine.telemetry?.record('subagent.output', subagentOutputStatus(record), {
        agent_id: sessionId, agent_type: input.type, record,
      }, { turnId: parent.turnId, stepId: parent.stepId, outcome: record?.outcome,
        agentRunId: lineage.agent_run_id, parentAgentRunId: lineage.parent_agent_run_id,
        toolRequestId: lineage.launching_tool_request_id });
    },
  });
}

async function executeSubagent(engine, input, signal, child, sessionId, lineage, parent, relay, observeIntegration) {
  const unregisterIntegration = registerIntegrationChild(engine, sessionId, parent, child, input.type);
  let childOutcome = 'failed';
  let cancellation = null;
  const reportCleanupFailure = (operation, error) => reportSubagentCleanup(engine, sessionId, input.type, parent, operation, error);
  const cancel = () => {
    cancellation ??= child.cancel({ request_id: newId('subagent_cancel'), type: 'cancel' });
    void cancellation.catch((error) => reportCleanupFailure('cancel', error));
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) throw new ContractError('tool_cancelled', 'sub-agent execution was cancelled');
    await relay.started(input.task);
    await child.initialize();
    if (signal.aborted) throw new ContractError('tool_cancelled', 'sub-agent execution was cancelled');
    await recordChildSession(engine, lineage, 'running');
    observeIntegration('started', () => engine.integrationSessionRegistry?.observeStarted?.(sessionId));
    const result = await child.submit({ request_id: newId('subagent'), content: input.task }, `derived-subagent:${input.type}`);
    childOutcome = result?.outcome ?? 'completed';
    await relay.returned(result);
    return result;
  } catch (error) {
    if (signal.aborted) childOutcome = 'cancelled';
    await relay.failed(error);
    throw error;
  } finally {
    observeIntegration('completed', () => unregisterIntegration?.(childOutcome));
    signal.removeEventListener('abort', cancel);
    if (cancellation) await cancellation.catch(() => undefined);
    try {
      await child.shutdown({ request_id: newId('subagent_shutdown'), type: 'shutdown' });
    } catch (error) {
      reportCleanupFailure('shutdown', error);
    }
    await recordChildSession(engine, lineage, childOutcome);
  }
}

function observeIntegrationChild(engine, sessionId, parent, operation, action) {
  try {
    action();
  }
  catch (error) {
    try { engine.telemetry?.record('desktop.session_observation', 'failed', { agent_id: sessionId,
      operation, error_code: typeof error?.code === 'string' ? error.code : 'desktop_session_observation_failed' },
    { turnId: parent.turnId, stepId: parent.stepId, outcome: 'failed' }); }
    catch { /* Optional display diagnostics cannot fail delegated work. */ }
  }
}

function reportSubagentCleanup(engine, sessionId, type, parent, operation, error) {
  engine.telemetry?.record('subagent.cleanup', 'failed', {
    agent_id: sessionId, agent_type: type, operation,
    error_code: typeof error?.code === 'string' ? error.code : 'subagent_cleanup_failed',
  }, { turnId: parent.turnId, stepId: parent.stepId, outcome: 'failed' });
}

function registerIntegrationChild(engine, sessionId, parent, child, type) {
  try {
    return engine.integrationSessionRegistry?.register(sessionId, engine.sessionId, engine.active?.principal, child, { type }) ?? null;
  }
  catch (error) {
    // integration observation is optional; a saturated or unavailable GUI registry must not prevent core delegated work.
    engine.telemetry?.record('desktop.session_registration', 'failed', { agent_id: sessionId,
      error_code: typeof error?.code === 'string' ? error.code : 'desktop_session_registration_failed' },
    { turnId: parent.turnId, stepId: parent.stepId, outcome: 'failed' });
    return null;
  }
}

export async function subagentParallelLimit(engine, group, signal) {
  if (group !== 'subagent') return 1;
  const route = engine.router.resolve('subagent');
  if (!route?.profile?.id || !route.model) {
    throw new ContractError('subagent_route_missing', 'a valid sub-agent route is required');
  }
  const runtime = await engine.modelRuntime.resolve(engine.router, route, signal);
  if (!runtime || typeof runtime !== 'object') {
    throw new ContractError('subagent_runtime_missing', 'sub-agent model runtime discovery returned no result');
  }
  const reportedCapacity = Number.isSafeInteger(runtime.parallelCapacity) && runtime.parallelCapacity > 0
    ? runtime.parallelCapacity : null;
  // Compatibility: runtimes may advertise more parallel slots than NNA's bounded
  // scheduler supports. Use the supported ceiling instead of disabling delegation.
  const capacity = Math.min(reportedCapacity ?? 1, MAX_PROVIDER_CONCURRENCY);
  engine.scheduler.setDiscoveredLimit(route.profile.id, capacity);
  engine.telemetry?.record('subagent.capacity', 'succeeded', {
    provider_profile: route.profile.id, model: route.model, capacity,
    reported_capacity: reportedCapacity,
    source: runtime.parallelCapacity != null ? runtime.source : 'sequential_fallback',
  });
  return capacity;
}
