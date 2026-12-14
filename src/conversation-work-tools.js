// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';
import { projectConversationWork, requireConversationWorkSnapshot } from './conversation-work-projection.js';
import { WORK_LIMITS } from './conversation-work.js';
import { normalizeArgumentAliases } from './tools/argument-normalization.js';

const TASK_STATUSES = Object.freeze(['pending', 'in_progress', 'completed', 'blocked']);
const GOAL_STATUSES = Object.freeze(['active', 'completed', 'blocked']);

export function conversationWorkDefinitions(work) {
  return [planDefinition(work), statusDefinition(work), goalDefinition(work), taskAddDefinition(work), taskUpdateDefinition(work)];
}

function planDefinition(work) {
  return definition('work_plan', 'Replace the durable goal and complete ordered task snapshot. Use work_task_update to change one task without resending its title. Output from work_plan or work_status can be passed back unchanged.', 'reversible', {
    revision: { type: 'integer', minimum: 0, description: 'Copy the prior plan revision; omit for an initial plan. Stale revisions are rejected without changing work.' },
    objective: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxGoalText, description: 'Required current goal objective.' },
    goal_status: { type: 'string', enum: GOAL_STATUSES, description: 'Goal status. Defaults to active.' },
    goal_evidence: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxDetail, description: 'Required only when goal_status is completed.' },
    goal_blocked_reason: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxDetail, description: 'Required only when goal_status is blocked.' },
    tasks: {
      type: 'array', maxItems: WORK_LIMITS.maxTasks, description: 'Complete ordered task list. Every task requires title. Omitted prior tasks are removed.',
      items: {
        type: 'object', additionalProperties: false, required: ['title'], properties: {
          id: { type: 'string', pattern: '^T[1-9][0-9]{0,5}$', description: 'Copy the exact NNA id from work_status or work_plan for an existing task. Omit for new tasks; NNA assigns ids. Never invent ids.' },
          title: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxTaskTitle, description: 'Concise task title, including for an existing id.' },
          status: { type: 'string', enum: TASK_STATUSES, description: 'Defaults to pending.' },
          detail: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxDetail, description: 'Completion evidence or blocking reason.' },
        },
      },
    },
  }, ['objective', 'tasks'], async (args) => planResult(await work.replacePlan(args)), normalizeWorkPlanArgs,
  (args) => {
    // Why: these conditional invariants exist only as prose in the descriptions;
    // enforcing them here fails fast at the schema boundary with field-level
    // guidance instead of a domain error after the revision-conflict check.
    if (args.goal_status === 'completed' && args.goal_evidence === undefined) invalid('work_plan', 'goal_evidence');
    if (args.goal_status === 'blocked' && args.goal_blocked_reason === undefined) invalid('work_plan', 'goal_blocked_reason');
    for (const task of args.tasks ?? []) {
      if (task.status === 'completed' && task.detail === undefined) invalid('work_plan', `tasks.${task.id ?? ''}detail`);
      if (task.status === 'blocked' && task.detail === undefined) invalid('work_plan', `tasks.${task.id ?? ''}detail`);
    }
  });
}

function statusDefinition(work) {
  return definition('work_status', 'Read the current conversation goal and ordered task progress. When a plan exists, the output can be passed unchanged to work_plan.', 'read_only', {}, [],
    async () => planResult(work.snapshot()));
}

function goalDefinition(work) {
  return definition('work_goal', 'Create, update, complete, block, or reopen the one durable goal for this conversation.', 'reversible', {
    action: { type: 'string', enum: ['set', 'complete', 'block', 'reopen'], description: 'Required goal transition.' },
    objective: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxGoalText, description: 'Required goal text when action is set; omit otherwise.' },
    evidence: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxDetail, description: 'Required completion evidence when action is complete; omit otherwise.' },
    reason: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxDetail, description: 'Required blocking reason when action is block; omit otherwise.' },
  }, ['action'], async (args) => {
    if (args.action === 'set') return mutationResult(await work.setGoal(required(args.objective, 'objective')));
    if (args.action === 'complete') return mutationResult(await work.completeGoal(required(args.evidence, 'evidence')));
    if (args.action === 'block') return mutationResult(await work.blockGoal(required(args.reason, 'reason')));
    return mutationResult(await work.reopenGoal());
  });
}

function taskAddDefinition(work) {
  return definition('work_task_add', 'Add one ordered pending task to the durable conversation work list.', 'reversible', {
    title: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxTaskTitle, description: 'Required concise description of the new pending task.' },
  }, ['title'], async (args) => mutationResult(await work.addTask(args.title), { task: 'last' }));
}

function taskUpdateDefinition(work) {
  return definition('work_task_update', 'Move one durable conversation task to pending, in_progress, completed, or blocked. Completion requires evidence and blocking requires a reason.', 'reversible', {
    id: { type: 'string', pattern: '^T[1-9][0-9]{0,5}$', description: 'Required task id such as T1, returned by work_status or work_task_add.' },
    status: { type: 'string', enum: TASK_STATUSES, description: 'Required next task status.' },
    detail: { type: 'string', minLength: 1, maxLength: WORK_LIMITS.maxDetail, description: 'Concise completion evidence for completed or blocking reason for blocked, limited to 1,024 characters; omit for pending or in_progress.' },
  }, ['id', 'status'], async (args) => mutationResult(await work.updateTask(args.id, args.status, args.detail), { taskId: args.id }));
}

function definition(name, purpose, sideEffect, properties, requiredKeys, executor, normalizeArgs = null, invariants = null) {
  const patterns = Object.fromEntries(Object.entries(properties)
    .filter(([, schema]) => typeof schema.pattern === 'string')
    .map(([key, schema]) => [key, new RegExp(schema.pattern, 'u')]));
  return {
    name, version: 1, purpose, sideEffect, scope: 'conversation_work', cancellation: true, timeoutMs: 2_000,
    inputSchema: { type: 'object', properties, required: requiredKeys, additionalProperties: false },
    ...(normalizeArgs ? { normalizeArgs } : {}),
    validate: async (rawArgs) => {
      const args = normalizeArgs ? normalizeArgs(rawArgs) : rawArgs;
      if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some((key) => !Object.hasOwn(properties, key))
        || requiredKeys.some((key) => args[key] === undefined)) {
        throw new ContractError('tool_schema_invalid', `${name} received invalid arguments`);
      }
      for (const [key, value] of Object.entries(args)) {
        validateProperty(name, key, value, properties[key], patterns[key]);
      }
      invariants?.(args);
      return { args: { ...args }, resolved: { scope: 'conversation_work' } };
    },
    executor: async (request, signal) => {
      // Why: optional chaining — wrapped or direct executors may pass no signal, and a
      // raw TypeError must not replace the typed tool_cancelled contract.
      if (signal?.aborted) throw new ContractError('tool_cancelled', 'conversation work update was cancelled');
      return executor(request.args);
    },
  };
}

function planResult(snapshot) {
  const plan = projectConversationWork(snapshot);
  return { content: JSON.stringify(plan, null, 2), metadata: {
    revision: snapshot.revision, tasks: snapshot.tasks.length,
    completion_pending: Boolean(snapshot.pendingCompletion),
  } };
}
function mutationResult(snapshot, options = {}) {
  requireConversationWorkSnapshot(snapshot);
  const counts = Object.fromEntries(TASK_STATUSES
    .map((status) => [status, snapshot.tasks.filter((task) => task.status === status).length]));
  // Why: no upper-casing — the tool schema's case-sensitive pattern already guarantees
  // the canonical T-numbered form, and the domain normalizes on its own boundary.
  const task = options.task === 'last' ? snapshot.tasks.at(-1)
    : snapshot.tasks.find((item) => item.id === options.taskId);
  const summary = {
    revision: snapshot.revision, goal_status: snapshot.goal?.status ?? null,
    completion_pending: Boolean(snapshot.pendingCompletion),
    task: task ? { id: task.id, status: task.status, title: task.title } : undefined,
    task_counts: counts,
  };
  return { content: JSON.stringify(summary), metadata: { revision: snapshot.revision, tasks: snapshot.tasks.length } };
}
function validateProperty(tool, key, value, schema, pattern) {
  if (schema.type === 'string' && typeof value !== 'string') invalid(tool, key);
  if (schema.type === 'integer' && !Number.isSafeInteger(value)) invalid(tool, key);
  if (schema.minimum !== undefined && value < schema.minimum) invalid(tool, key);
  if (schema.enum && !schema.enum.includes(value)) invalid(tool, key);
  // Why: code points, matching the canonical schema validator — UTF-16 length rejects
  // non-BMP content that satisfies the declared bound.
  const length = typeof value === 'string' ? [...value].length : value?.length;
  if (schema.minLength !== undefined && length < schema.minLength) invalid(tool, key);
  if (schema.maxLength !== undefined && length > schema.maxLength) invalid(tool, key);
  if (pattern && !pattern.test(value)) invalid(tool, key);
  if (schema.type === 'array' && !Array.isArray(value)) invalid(tool, key);
  if (schema.type === 'array' && Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) invalid(tool, key);
    if (schema.items) {
      for (const [index, item] of value.entries()) {
        validateProperty(tool, `${key}[${index}]`, item, schema.items);
      }
    }
  }
  if (schema.type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const properties = schema.properties ?? {};
    if (schema.additionalProperties === false
      && Object.keys(value).some((key) => !Object.hasOwn(properties, key))) invalid(tool, key);
    for (const required of schema.required ?? []) {
      if (value[required] === undefined) invalid(tool, `${key}.${required}`);
    }
    for (const [child, childValue] of Object.entries(value)) {
      if (properties[child]) validateProperty(tool, `${key}.${child}`, childValue, properties[child]);
    }
  }
}
function invalid(tool, key) {
  throw new ContractError('tool_schema_invalid', `${tool} received an invalid ${key}`);
}
function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new ContractError('tool_schema_invalid', `${name} is required for this action`);
  return value;
}

function normalizeWorkPlanArgs(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.tasks)) return value;
  return {
    ...value,
    tasks: value.tasks.map((task) => normalizeArgumentAliases(task, {
      detail: ['evidence', 'blockedReason', 'blocked_reason'],
    })),
  };
}
