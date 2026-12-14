// SPDX-License-Identifier: Apache-2.0
import { ContractError, newId } from './ids.js';
import { deepFreeze } from './values.js';

const TASK_STATES = new Set(['pending', 'in_progress', 'completed', 'blocked']);
const GOAL_STATES = new Set(['active', 'completed', 'blocked']);
const MAX_TASKS = 64;
const MAX_TASK_NUMBER = 999_999;
const MAX_GOAL_TEXT = 2048;
const MAX_TASK_TITLE = 512;
const MAX_DETAIL = 1024;
const WORK_SCHEMA = 'nna.conversation_work.v1';
// Why: derived — the id grammar's digit count IS the task-number cap; hardcoding the
// quantifier separately let the two drift silently if the cap were raised.
const TASK_ID_GRAMMAR = new RegExp(`^T([1-9][0-9]{0,${String(MAX_TASK_NUMBER).length - 1}})$`, 'u');
// Why: exported — the projection validator and the tool schema must read the same
// limits and status sets, or raising a bound in the durable layer would make the
// projection reject already-persisted valid snapshots as state corruption.
export const WORK_LIMITS = Object.freeze({
  maxTasks: MAX_TASKS, maxTaskNumber: MAX_TASK_NUMBER, maxGoalText: MAX_GOAL_TEXT,
  maxTaskTitle: MAX_TASK_TITLE, maxDetail: MAX_DETAIL,
});
export const WORK_TASK_STATES = TASK_STATES;
export const WORK_GOAL_STATES = GOAL_STATES;
export const WORK_TERMINAL_TASK_STATES = new Set(['completed', 'blocked']);

export class ConversationWork {
  #committing = false;

  constructor(options = {}) {
    this.persist = options.persist ?? (async () => undefined);
    this.output = options.output ?? (async () => undefined);
    this.telemetry = options.telemetry ?? null;
    this.sessionId = options.sessionId ?? null;
    this.deferCompletion = options.deferCompletion ?? (() => false);
    this.state = emptyState();
  }

  snapshot() {
    return deepFreeze(structuredClone(this.state));
  }

  restore(records = []) {
    const boundary = records.findLast((record) => record.type === 'work_state'
      || record.type === 'conversation_cleared');
    if (!boundary) return this.snapshot();
    if (boundary.type === 'conversation_cleared') {
      const prior = records.findLast((record) => record.type === 'work_state')?.payload;
      const priorRevision = prior ? validateSnapshot(prior).revision : -1;
      const revision = boundary.payload?.workRevision ?? priorRevision + 1;
      if (!Number.isSafeInteger(revision) || revision < 0 || revision <= priorRevision) {
        throw new ContractError('work_state_invalid', 'durable conversation clear revision is invalid');
      }
      this.#acceptRestoredState(Object.freeze({ ...emptyState(), revision }));
      return this.snapshot();
    }
    this.#acceptRestoredState(validateSnapshot(boundary.payload));
    return this.snapshot();
  }

  // Why: a restore onto an instance that already served mutations must not silently
  // rewind live work or move the revision counter behind revisions already published
  // via work_status; replaying the identical state stays idempotent.
  #acceptRestoredState(state) {
    if (state.revision < this.state.revision) {
      throw new ContractError('work_state_invalid', 'restored work state is older than the live work state');
    }
    this.state = state;
  }

  async setGoal(objective) {
    const text = boundedText(objective, 'goal objective', MAX_GOAL_TEXT);
    const goal = this.#nextGoalState({ status: 'active', objective: text });
    return this.#commitGoal(goal, 'goal_set');
  }

  async completeGoal(evidence) {
    if (!this.state.goal) throw new ContractError('goal_missing', 'this conversation has no active goal');
    if (this.state.goal.status === 'completed') {
      throw new ContractError('goal_already_completed', 'the conversation goal is already completed');
    }
    const unfinished = this.state.tasks.filter((task) => task.status !== 'completed');
    if (unfinished.length > 0) throw new ContractError('goal_tasks_unfinished', `${unfinished.length} task(s) are not complete`);
    const proof = boundedText(evidence, 'goal completion evidence', MAX_DETAIL);
    const goal = this.#nextGoalState({ status: 'completed', evidence: proof });
    if (this.deferCompletion()) {
      return this.#stageCompletion({ goal, tasks: this.state.tasks });
    }
    return this.#commitGoal(goal, 'goal_completed');
  }

  async reopenGoal() {
    if (!this.state.goal) throw new ContractError('goal_missing', 'this conversation has no goal to reopen');
    if (!['completed', 'blocked'].includes(this.state.goal.status)) {
      throw new ContractError('goal_not_terminal', 'only a completed or blocked conversation goal can be reopened');
    }
    const goal = this.#nextGoalState({ status: 'active' });
    return this.#commitGoal(goal, 'goal_reopened');
  }

  async blockGoal(reason) {
    if (!this.state.goal) throw new ContractError('goal_missing', 'this conversation has no active goal');
    if (this.state.goal.status === 'completed') {
      throw new ContractError('goal_already_completed', 'a completed conversation goal cannot be blocked');
    }
    if (this.state.goal.status === 'blocked') {
      throw new ContractError('goal_already_blocked', 'the conversation goal is already blocked');
    }
    const actionable = this.state.tasks.filter((task) => !['completed', 'blocked'].includes(task.status));
    if (actionable.length > 0) {
      throw new ContractError('goal_tasks_actionable', `${actionable.length} task(s) must be completed or blocked first`);
    }
    const goal = this.#nextGoalState({ status: 'blocked', blockedReason: boundedText(reason, 'goal blocking reason', MAX_DETAIL) });
    return this.#commitGoal(goal, 'goal_blocked');
  }

  // Why: one helper owns revision bumping and the proof-field triplet, so a new goal
  // field cannot be silently dropped by one of the transition paths.
  #nextGoalState(patch) {
    const prior = this.state.goal;
    const now = new Date().toISOString();
    return Object.freeze({
      id: prior?.id ?? newId('goal'),
      objective: patch.objective ?? prior?.objective,
      status: patch.status,
      evidence: patch.evidence ?? null,
      evidenceRef: null,
      blockedReason: patch.blockedReason ?? null,
      createdAt: prior?.createdAt ?? now, updatedAt: now,
    });
  }

  #commitGoal(goal, action) {
    const next = { ...this.state, revision: this.state.revision + 1, pendingCompletion: null, goal };
    return this.#commit(next, action);
  }

  // Why: clearing is destructive and always journaled — caller options can never make
  // it non-durable, or a restart would resurrect the cleared state the user believes
  // is gone and leave the emitted revision without a durable counterpart.
  async clear() {
    const revision = this.state.revision + 1;
    const next = Object.freeze({ ...emptyState(), revision });
    return this.#commit(next, 'work_cleared');
  }

  async replacePlan(value) {
    if (value?.revision !== undefined && value.revision !== this.state.revision) {
      throw new ContractError(
        'work_revision_conflict',
        `work plan revision ${value.revision} is stale; current revision is ${this.state.revision}`,
      );
    }
    const plan = normalizePlan(value, this.state);
    const now = new Date().toISOString();
    let nextTaskNumber = this.state.nextTaskNumber;
    const priorTasks = new Map(this.state.tasks.map((task) => [task.id, task]));
    const newTaskCount = plan.tasks.filter((item) => item.id === null).length;
    if (newTaskCount > (MAX_TASK_NUMBER + 1) - nextTaskNumber) {
      throw new ContractError('task_capacity', 'the conversation task identity sequence is exhausted');
    }
    const tasks = plan.tasks.map((item) => {
      // Invariant: normalizePlan only yields a non-null id that exists in the current
      // tasks; anything else already failed above.
      const prior = item.id ? priorTasks.get(item.id) : null;
      const id = prior?.id ?? `T${nextTaskNumber++}`;
      return Object.freeze({
        id, title: item.title, status: item.status,
        evidence: item.status === 'completed' ? item.detail : null,
        blockedReason: item.status === 'blocked' ? item.detail : null,
        createdAt: prior?.createdAt ?? now, updatedAt: now,
      });
    });
    const priorGoal = this.state.goal;
    const goal = Object.freeze({
      id: priorGoal?.id ?? newId('goal'), objective: plan.objective, status: plan.goalStatus,
      evidence: plan.goalStatus === 'completed' ? plan.goalEvidence : null,
      evidenceRef: null,
      blockedReason: plan.goalStatus === 'blocked' ? plan.goalBlockedReason : null,
      createdAt: priorGoal?.createdAt ?? now, updatedAt: now,
    });
    if (plan.goalStatus === 'completed' && this.deferCompletion()) {
      return this.#stageCompletion({ goal, tasks: Object.freeze(tasks), nextTaskNumber });
    }
    const next = {
      ...this.state, revision: this.state.revision + 1, nextTaskNumber, pendingCompletion: null,
      goal, tasks: Object.freeze(tasks),
    };
    return this.#commit(next, 'plan_replaced');
  }

  async commitPendingCompletion(deliverableRef) {
    const pending = this.state.pendingCompletion;
    // Why: a missing staged completion is a conflict, not a no-op — returning success
    // here let the caller believe a goal was completed while the staged evidence was
    // already discarded by an intervening mutation.
    if (!pending) throw new ContractError('completion_not_staged', 'no goal completion is staged for this conversation');
    const reference = boundedText(deliverableRef, 'completion deliverable reference', MAX_DETAIL);
    const next = {
      ...this.state, revision: this.state.revision + 1,
      nextTaskNumber: pending.nextTaskNumber ?? this.state.nextTaskNumber,
      goal: Object.freeze({ ...pending.goal, evidenceRef: reference }),
      tasks: pending.tasks,
      pendingCompletion: null,
    };
    return this.#commit(next, 'goal_completion_committed');
  }

  async #stageCompletion(target) {
    const pendingCompletion = Object.freeze({
      goal: target.goal, tasks: target.tasks,
      nextTaskNumber: target.nextTaskNumber ?? this.state.nextTaskNumber,
      requestedAt: new Date().toISOString(),
    });
    const next = {
      ...this.state, revision: this.state.revision + 1,
      nextTaskNumber: pendingCompletion.nextTaskNumber,
      goal: Object.freeze({
        ...pendingCompletion.goal, status: 'active', evidence: null, evidenceRef: null,
      }),
      tasks: pendingCompletion.tasks,
      pendingCompletion,
    };
    return this.#commit(next, 'goal_completion_staged');
  }

  async addTask(title) {
    if (this.state.tasks.length >= MAX_TASKS) throw new ContractError('task_capacity', `a conversation may contain at most ${MAX_TASKS} tasks`);
    // Security: the goal invariant must hold on every mutation path — a task appended
    // under a completed or blocked goal produces a state validateSnapshot refuses, so
    // the journaled mutation would make the whole work tracker unrecoverable on the
    // next restore.
    assertGoalAcceptsPendingTask(this.state.goal);
    const text = boundedText(title, 'task title', MAX_TASK_TITLE);
    const now = new Date().toISOString();
    const number = this.state.nextTaskNumber;
    if (number > MAX_TASK_NUMBER) throw new ContractError('task_capacity', 'the conversation task identity sequence is exhausted');
    const task = Object.freeze({
      id: `T${number}`, title: text, status: 'pending', evidence: null, blockedReason: null,
      createdAt: now, updatedAt: now,
    });
    const next = {
      ...this.state, revision: this.state.revision + 1, nextTaskNumber: number + 1, pendingCompletion: null,
      tasks: Object.freeze([...this.state.tasks, task]),
    };
    return this.#commit(next, 'task_added', task.id);
  }

  async updateTask(id, status, detail = null) {
    const taskId = normalizeTaskId(id);
    if (!TASK_STATES.has(status)) throw new ContractError('task_status_invalid', 'task status must be pending, in_progress, completed, or blocked');
    const index = this.state.tasks.findIndex((task) => task.id === taskId);
    if (index < 0) throw new ContractError('task_missing', `task ${taskId} does not exist`);
    if (status === 'in_progress' && this.state.tasks.some((task, taskIndex) => taskIndex !== index && task.status === 'in_progress')) {
      throw new ContractError('task_active_conflict', 'complete, block, or return the current in-progress task to pending first');
    }
    // Security: same goal invariant as addTask — the journaled result must be a state
    // restore() accepts, or the work tracker dies as opaque corruption on restart.
    assertGoalAllowsTaskStatus(this.state.goal, status);
    const evidence = status === 'completed' ? boundedText(detail, 'task completion evidence', MAX_DETAIL) : null;
    const blockedReason = status === 'blocked' ? boundedText(detail, 'task blocking reason', MAX_DETAIL) : null;
    const tasks = [...this.state.tasks];
    tasks[index] = Object.freeze({
      ...tasks[index], status, evidence, blockedReason, updatedAt: new Date().toISOString(),
    });
    const next = { ...this.state, revision: this.state.revision + 1, tasks: Object.freeze(tasks), pendingCompletion: null };
    return this.#commit(next, `task_${status}`, taskId);
  }

  async #commit(next, action, taskId = null) {
    if (this.#committing || next.revision !== this.state.revision + 1) {
      throw new ContractError('work_revision_conflict', 'conversation work changed during this update; read work_status and retry');
    }
    this.#committing = true;
    let snapshot;
    try {
      snapshot = deepFreeze(structuredClone(next));
      await this.persist('work_state', snapshot);
      this.state = snapshot;
    } finally {
      // Why: the lock covers only the durable swap. Holding it across output I/O
      // rejected unrelated mutations with a misleading work_revision_conflict while a
      // consumer was merely slow, and made any reentrant call from the output adapter
      // fail unconditionally.
      this.#committing = false;
    }
    // The durable state has committed. Observation failures cannot turn this
    // successful mutation into a retryable error with a second revision.
    try {
      // Why: wrapped — a telemetry adapter that returns a rejecting promise must not
      // become an unhandledRejection that aborts the process after a committed mutation.
      void Promise.resolve(this.telemetry?.record('work.state', 'succeeded', {
        action, revision: snapshot.revision, goal_status: snapshot.goal?.status ?? null,
        task_id: taskId, task_counts: taskCounts(snapshot.tasks),
      })).catch(() => { /* telemetry is best effort after the journal commit */ });
    } catch { /* a synchronous telemetry throw is equally best effort */ }
    try {
      await this.output({
        version: '1.0', type: 'work_status', session_id: this.sessionId,
        action, work: snapshot,
      });
    } catch (error) {
      try {
        void Promise.resolve(this.telemetry?.record('work.output', 'failed', {
          action, revision: snapshot.revision, reason: error?.code ?? 'output_unavailable',
        })).catch(() => { /* output failure still cannot undo the commit */ });
      } catch { /* a synchronous telemetry throw is equally best effort */ }
    }
    return snapshot;
  }
}

function assertGoalAcceptsPendingTask(goal) {
  if (!goal) return;
  if (goal.status === 'completed') {
    throw new ContractError('goal_tasks_unfinished', 'a completed goal cannot gain new tasks; reopen the goal first');
  }
  if (goal.status === 'blocked') {
    throw new ContractError('goal_tasks_actionable', 'a blocked goal cannot gain actionable tasks; reopen the goal first');
  }
}

function assertGoalAllowsTaskStatus(goal, status) {
  if (!goal) return;
  if (goal.status === 'completed' && status !== 'completed') {
    throw new ContractError('goal_tasks_unfinished', 'a completed goal cannot regain unfinished tasks; reopen the goal first');
  }
  if (goal.status === 'blocked' && !['completed', 'blocked'].includes(status)) {
    throw new ContractError('goal_tasks_actionable', 'a blocked goal cannot regain actionable tasks; reopen the goal first');
  }
}

function emptyState() {
  return Object.freeze({ schema: WORK_SCHEMA, revision: 0, nextTaskNumber: 1, goal: null, tasks: Object.freeze([]), pendingCompletion: null });
}

function validateSnapshot(value) {
  // A snapshot is the durable state-machine boundary. Reject structural drift
  // rather than coercing it so corrupt state cannot silently acquire authority.
  if (!value || value.schema !== WORK_SCHEMA || !Number.isSafeInteger(value.revision)
    || value.revision < 0 || !Number.isSafeInteger(value.nextTaskNumber) || value.nextTaskNumber < 1
    || value.nextTaskNumber > MAX_TASK_NUMBER + 1
    || !Array.isArray(value.tasks) || value.tasks.length > MAX_TASKS) {
    throw new ContractError('work_state_invalid', 'durable conversation work state is invalid');
  }
  const ids = new Set();
  const tasks = value.tasks.map((task) => {
    if (!task || typeof task !== 'object' || Array.isArray(task)) {
      throw new ContractError('work_state_invalid', 'durable task record is invalid');
    }
    const id = normalizeTaskId(task.id);
    if (ids.has(id) || Number(id.slice(1)) >= value.nextTaskNumber || !TASK_STATES.has(task.status)) {
      throw new ContractError('work_state_invalid', 'durable task identity or status is invalid');
    }
    ids.add(id);
    return Object.freeze({
      id, title: boundedText(task.title, 'task title', MAX_TASK_TITLE), status: task.status,
      evidence: task.status === 'completed'
        ? boundedText(task.evidence, 'task completion evidence', MAX_DETAIL) : optionalText(task.evidence),
      blockedReason: task.status === 'blocked'
        ? boundedText(task.blockedReason, 'task blocking reason', MAX_DETAIL) : optionalText(task.blockedReason),
      createdAt: String(task.createdAt), updatedAt: String(task.updatedAt),
    });
  });
  if (tasks.filter((task) => task.status === 'in_progress').length > 1) {
    throw new ContractError('work_state_invalid', 'durable conversation work contains more than one in-progress task');
  }
  if (value.goal !== null && (!value.goal || typeof value.goal !== 'object'
    || !GOAL_STATES.has(value.goal.status))) {
    throw new ContractError('work_state_invalid', 'durable goal status is invalid');
  }
  const goal = value.goal === null ? null : Object.freeze({
    id: String(value.goal.id), objective: boundedText(value.goal.objective, 'goal objective', MAX_GOAL_TEXT),
    status: value.goal.status,
    evidence: value.goal.status === 'completed'
      ? boundedText(value.goal.evidence, 'goal completion evidence', MAX_DETAIL) : optionalText(value.goal.evidence),
    blockedReason: value.goal.status === 'blocked'
      ? boundedText(value.goal.blockedReason, 'goal blocking reason', MAX_DETAIL) : optionalText(value.goal.blockedReason),
    evidenceRef: optionalText(value.goal.evidenceRef),
    createdAt: String(value.goal.createdAt), updatedAt: String(value.goal.updatedAt),
  });
  if ((goal?.status === 'completed' && tasks.some((task) => task.status !== 'completed'))
    || (goal?.status === 'blocked' && tasks.some((task) => !['completed', 'blocked'].includes(task.status)))) {
    throw new ContractError('work_state_invalid', 'durable goal status conflicts with task status');
  }
  const pendingCompletion = validatePendingCompletion(value.pendingCompletion, value.nextTaskNumber);
  return Object.freeze({ ...emptyState(), revision: value.revision, nextTaskNumber: value.nextTaskNumber, goal, tasks: Object.freeze(tasks), pendingCompletion });
}

function validatePendingCompletion(value, nextTaskNumber) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== 'object' || value.goal?.status !== 'completed' || !Array.isArray(value.tasks)) {
    throw new ContractError('work_state_invalid', 'pending goal completion is invalid');
  }
  const validated = validateSnapshot({
    schema: WORK_SCHEMA, revision: 0,
    nextTaskNumber: value.nextTaskNumber ?? nextTaskNumber,
    goal: value.goal, tasks: value.tasks, pendingCompletion: null,
  });
  if (validated.tasks.some((task) => task.status !== 'completed')) {
    throw new ContractError('work_state_invalid', 'pending goal completion contains unfinished tasks');
  }
  return deepFreeze(structuredClone({
    goal: validated.goal, tasks: validated.tasks,
    nextTaskNumber: validated.nextTaskNumber,
    requestedAt: String(value.requestedAt),
  }));
}

function boundedText(value, label, maximum) {
  if (typeof value !== 'string' || value.trim().length < 1 || value.length > maximum) {
    throw new ContractError('work_text_invalid', `${label} must be between 1 and ${maximum} characters`);
  }
  return value.trim();
}

function optionalText(value) {
  return value === null || value === undefined ? null : boundedText(value, 'work detail', MAX_DETAIL);
}
function normalizeTaskId(value) {
  const id = String(value ?? '').toUpperCase();
  const match = TASK_ID_GRAMMAR.exec(id);
  if (!match) {
    throw new ContractError('task_id_invalid', `task id must be between T1 and T${MAX_TASK_NUMBER}`);
  }
  return id;
}
function taskCounts(tasks) {
  return Object.freeze(Object.fromEntries([...TASK_STATES].map((status) => [status, tasks.filter((task) => task.status === status).length])));
}

function normalizePlan(value, state) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.objective !== 'string' || !Array.isArray(value.tasks) || value.tasks.length > MAX_TASKS) {
    throw new ContractError('work_plan_invalid', `work plan requires one objective and at most ${MAX_TASKS} tasks`);
  }
  const objective = boundedText(value.objective, 'goal objective', MAX_GOAL_TEXT);
  const goalStatus = value.goal_status ?? 'active';
  if (!GOAL_STATES.has(goalStatus)) throw new ContractError('work_plan_invalid', 'goal_status must be active, completed, or blocked');
  const goalEvidence = goalStatus === 'completed'
    ? boundedText(value.goal_evidence, 'goal completion evidence', MAX_DETAIL) : null;
  const goalBlockedReason = goalStatus === 'blocked'
    ? boundedText(value.goal_blocked_reason, 'goal blocking reason', MAX_DETAIL) : null;
  const known = new Set(state.tasks.map((task) => task.id));
  const ids = new Set();
  let inProgress = 0;
  let nextTaskNumber = state.nextTaskNumber;
  const tasks = value.tasks.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ContractError('work_plan_invalid', 'each work-plan task must be an object');
    const suppliedId = item.id === undefined ? null : normalizeTaskId(item.id);
    if (suppliedId && ids.has(suppliedId)) {
      throw new ContractError('work_plan_invalid', `task id ${suppliedId} appears more than once; include each existing task id at most once`);
    }
    if (suppliedId) ids.add(suppliedId);
    // Compatibility: accept the next predictable id as a provisional label.
    // NNA still assigns it; an unknown existing-task id cannot bind to new work.
    if (suppliedId && !known.has(suppliedId) && suppliedId !== `T${nextTaskNumber}`) {
      throw new ContractError('work_plan_invalid',
        `task id ${suppliedId} is not in the current work plan; omit id for a new task (NNA will assign T${nextTaskNumber})`);
    }
    const id = suppliedId && known.has(suppliedId) ? suppliedId : null;
    if (id === null) nextTaskNumber += 1;
    const title = boundedText(item.title, 'task title', MAX_TASK_TITLE);
    const status = item.status ?? 'pending';
    if (!TASK_STATES.has(status)) throw new ContractError('work_plan_invalid', 'task status is invalid');
    if (status === 'in_progress') inProgress += 1;
    const detail = ['completed', 'blocked'].includes(status)
      ? boundedText(item.detail, status === 'completed' ? 'task completion evidence' : 'task blocking reason', MAX_DETAIL)
      : null;
    return Object.freeze({ id, title, status, detail });
  });
  if (inProgress > 1) throw new ContractError('task_active_conflict', 'a work plan may contain at most one in-progress task');
  if (goalStatus === 'completed' && tasks.some((task) => task.status !== 'completed')) {
    throw new ContractError('goal_tasks_unfinished', 'a completed goal cannot contain unfinished tasks');
  }
  if (goalStatus === 'blocked' && tasks.some((task) => !['completed', 'blocked'].includes(task.status))) {
    throw new ContractError('goal_tasks_actionable', 'a blocked goal can contain only completed or blocked tasks');
  }
  return Object.freeze({ objective, goalStatus, goalEvidence, goalBlockedReason, tasks: Object.freeze(tasks) });
}
