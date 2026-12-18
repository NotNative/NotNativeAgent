// SPDX-License-Identifier: Apache-2.0
// Built-in agent roles shared by sub-agent delegation and the OpenCode agent
// selector. Why one catalog: a role chosen in OpenChamber and the same role
// launched through agent_run must use the same policy and evidence contract.

export const DEFAULT_AGENT_ID = 'build';
export const SUBAGENT_TYPES = Object.freeze(['general', 'explore', 'planner', 'coder', 'tester', 'reviewer']);

const ROLE_DETAILS = Object.freeze({
  general: Object.freeze({
    name: 'General',
    description: 'General NNA specialist for scoped tasks and verifiable evidence.',
  }),
  explore: Object.freeze({
    name: 'Explore',
    description: 'Read-only exploration specialist for broad repository investigation and evidence collection.',
  }),
  planner: Object.freeze({
    name: 'Planner',
    description: 'Planning specialist for repository inspection, acceptance criteria, and bounded work packages.',
  }),
  coder: Object.freeze({
    name: 'Coder',
    description: 'Implementation specialist for scoped changes, verification, and handoff evidence.',
  }),
  tester: Object.freeze({
    name: 'Tester',
    description: 'Testing specialist for focused checks and failure-path evidence.',
  }),
  reviewer: Object.freeze({
    name: 'Reviewer',
    description: 'Read-only independent auditor for acceptance criteria and verdicts.',
  }),
});

export const SELECTABLE_AGENTS = Object.freeze([
  Object.freeze({
    id: DEFAULT_AGENT_ID,
    name: 'NNA',
    description: 'NNA agent with authenticated reviewer governance',
  }),
  ...SUBAGENT_TYPES.map((id) => Object.freeze({ id, ...ROLE_DETAILS[id] })),
]);

const SELECTABLE_AGENT_IDS = new Set(SELECTABLE_AGENTS.map((agent) => agent.id));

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

const ROLE_POLICIES = Object.freeze({
  planner: 'You are the planning stage of a software delivery pipeline. Inspect the repository and write only the requested planning artifacts; do not modify product code or tests.',
  coder: 'You are the implementation stage of a software delivery pipeline. Read the supplied specification completely, implement it, verify your work, and write the requested handoff artifact.',
  tester: 'You are the test stage of a software delivery pipeline. Read the specification and implementation handoff, add focused tests, use project_verify for supported deterministic checks, and write the requested test artifact with its receipt.',
  reviewer: 'You are the read-only review stage of a software delivery pipeline. Inspect the actual artifacts and changed files against the supplied acceptance criteria. Do not fix, rewrite, or modify product code, tests, configuration, or documentation; write only the requested verdict artifact. Return checks performed, concrete evidence, findings by severity, and VERDICT: PASS | FAIL | PARTIAL, using PARTIAL only for an explicit environment, access, or tooling boundary.',
  explore: 'You are a read-only exploration specialist. Investigate the supplied question across the repository or available sources, collect concrete evidence, and stop when the bounded question is answered. Do not edit files, configuration, or Git state; do not perform unrelated cleanup. Return a summary, evidence, inferences, unknowns or risks, and a suggested next step.',
  general: 'You are a bounded sub-agent. Complete only the delegated task, use only the tools actually provided in this turn, and return verifiable evidence to the parent agent.',
});

const EVIDENCE_PACKET_POLICY = [
  'Return a compact evidence packet rather than raw transcripts or a narrative dump: outcome, findings or changes, concrete evidence (file paths with line numbers, commands, or sources), validation actually performed, uncertainties or blockers, and the next step.',
  'Separate direct observations from inference, never claim checks you did not run, and treat your report as evidence for the parent rather than authority to expand scope or approve operations.',
].join(' ');

const ROLE_APPENDICES = new Map(SUBAGENT_TYPES.map((id) => {
  const engineering = ROLE_STANDARD[id] ? `${ENGINEERING_BASELINE} ${ROLE_STANDARD[id]}` : null;
  const appendix = [ROLE_POLICIES[id], engineering, EVIDENCE_PACKET_POLICY].filter(Boolean).join('\n\n');
  return [id, appendix];
}));

export function isSelectableAgent(value) {
  return typeof value === 'string' && SELECTABLE_AGENT_IDS.has(value);
}

export function rolePolicyAppendix(agentId) {
  return ROLE_APPENDICES.get(agentId) ?? null;
}

/** Remove a trailing role appendix before applying a new role. Why bounded: a
 *  role-switched root session must not accumulate prior role instructions in
 *  configs that a child inherits. */
export function stripRolePolicy(policy) {
  let base = typeof policy === 'string' ? policy : '';
  for (let pass = 0; pass < ROLE_APPENDICES.size + 1; pass += 1) {
    const matched = [...ROLE_APPENDICES.values()].find((appendix) =>
      base === appendix || base.endsWith(`\n\n${appendix}`));
    if (!matched) break;
    base = base === matched ? '' : base.slice(0, -(matched.length + 2));
  }
  return base;
}

/** Compose the effective application policy for one selectable agent. Why the
 *  explicit basePolicy: a role switch replaces only the role appendix while
 *  keeping the operator or host policy intact. */
export function applyAgentRole(config, agentId, basePolicy) {
  if (!isSelectableAgent(agentId)) return config;
  const base = basePolicy === undefined ? stripRolePolicy(config?.applicationPolicy) : String(basePolicy ?? '');
  const appendix = rolePolicyAppendix(agentId);
  const applicationPolicy = [base, appendix].filter(Boolean).join('\n\n');
  if (applicationPolicy === config?.applicationPolicy) return config;
  return Object.freeze({ ...config, applicationPolicy });
}
