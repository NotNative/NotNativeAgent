// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';
import { WORK_GOAL_STATES, WORK_LIMITS, WORK_TASK_STATES, WORK_TERMINAL_TASK_STATES } from './conversation-work.js';

export function projectConversationWork(snapshot) {
  requireConversationWorkSnapshot(snapshot);
  const tasks = snapshot.tasks.map((task) => Object.freeze({
    id: task.id,
    title: task.title,
    status: task.status,
    ...terminalDetail(task),
  }));
  // Compatibility: the plan-less display shape with objective/goal_status nulls is
  // pinned by test/conversation-work.test.js ('work status keeps tasks visible before
  // a goal is set', asserting objective === null); the work_plan input schema is a
  // different surface and the tool descriptions own the distinction.
  if (snapshot.goal === null) {
    return Object.freeze({ revision: snapshot.revision, objective: null, goal_status: null, tasks: Object.freeze(tasks) });
  }
  // Why: provider-visible work state must use the exact work_plan input shape so
  // injected context and work_status cannot teach conflicting field names.
  return Object.freeze({
    revision: snapshot.revision,
    objective: snapshot.goal.objective,
    goal_status: snapshot.goal.status,
    ...(snapshot.goal.status === 'completed' ? { goal_evidence: snapshot.goal.evidence } : {}),
    ...(snapshot.goal.status === 'blocked' ? { goal_blocked_reason: snapshot.goal.blockedReason } : {}),
    tasks: Object.freeze(tasks),
  });
}

// Why: one helper owns the 'which field feeds detail' rule — the provider-visible
// contract field mirrors the work_plan schema, and splitting it across ternaries
// made a mis-edit silent.
function terminalDetail(task) {
  if (!WORK_TERMINAL_TASK_STATES.has(task.status)) return {};
  return task.status === 'completed'
    ? { detail: task.evidence } : { detail: task.blockedReason };
}

export function requireConversationWorkSnapshot(snapshot) {
  // Why: one code, one failing invariant per message — operators debugging a rejected
  // snapshot need to know which rule fired, like the durable validator reports.
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw snapshotInvalid('snapshot must be an object');
  }
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
    throw snapshotInvalid('revision must be a non-negative integer');
  }
  if (!Array.isArray(snapshot.tasks) || snapshot.tasks.length > WORK_LIMITS.maxTasks) {
    throw snapshotInvalid(`tasks must be an array of at most ${WORK_LIMITS.maxTasks}`);
  }
  for (const task of snapshot.tasks) {
    if (!validTask(task)) throw snapshotInvalid(`task ${task && task.id !== undefined ? task.id : '(unidentified)'} is invalid`);
  }
  const ids = new Set(snapshot.tasks.map((task) => task.id));
  if (ids.size !== snapshot.tasks.length) throw snapshotInvalid('task ids must be unique');
  if (snapshot.tasks.filter((task) => task.status === 'in_progress').length > 1) {
    throw snapshotInvalid('at most one task may be in progress');
  }
  if (!validGoal(snapshot.goal, snapshot.tasks)) throw snapshotInvalid('the goal is invalid or conflicts with task states');
}

function snapshotInvalid(reason) {
  return new ContractError('work_snapshot_invalid', `conversation work returned an invalid snapshot: ${reason}`);
}

function validTask(task) {
  return task && typeof task === 'object' && !Array.isArray(task)
    && typeof task.id === 'string' && /^T[1-9][0-9]{0,5}$/u.test(task.id)
    && validText(task.title, WORK_LIMITS.maxTaskTitle)
    && WORK_TASK_STATES.has(task.status)
    && (task.status !== 'completed' || validText(task.evidence, WORK_LIMITS.maxDetail))
    && (task.status !== 'blocked' || validText(task.blockedReason, WORK_LIMITS.maxDetail));
}

function validGoal(goal, tasks) {
  if (goal === null) return true;
  if (!goal || typeof goal !== 'object' || Array.isArray(goal)
    || !validText(goal.objective, WORK_LIMITS.maxGoalText)
    || !WORK_GOAL_STATES.has(goal.status)) return false;
  if (goal.status === 'completed') {
    return validText(goal.evidence, WORK_LIMITS.maxDetail) && tasks.every((task) => task.status === 'completed');
  }
  if (goal.status === 'blocked') {
    return validText(goal.blockedReason, WORK_LIMITS.maxDetail)
      && tasks.every((task) => WORK_TERMINAL_TASK_STATES.has(task.status));
  }
  return true;
}

function validText(value, maximum) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maximum;
}
