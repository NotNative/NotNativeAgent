// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationWork } from '../src/conversation-work.js';
import { conversationWorkDefinitions } from '../src/conversation-work-tools.js';
import { buildContext } from '../src/context.js';
import { planOverlay, taskOverlay } from '../src/tui/overlays.js';
import { sessionStatusLine } from '../src/tui/status-line.js';
import { workSummaryRows } from '../src/tui/work-summary.js';
import { TuiProjection } from '../src/experience/projection.js';
import { TuiRenderer } from '../src/tui/renderer.js';
import { handleMouse } from '../src/tui/mouse.js';
import { handleWorkCommand, handleWorkSelection } from '../src/tui/work-command.js';

test('conversation work enforces one active task and evidence-based completion', async () => {
  const records = [];
  const work = new ConversationWork({ persist: async (type, payload) => records.push({ type, payload }) });
  await work.setGoal('Ship a reliable planning workflow');
  await work.addTask('Implement durable state');
  await work.addTask('Verify restart behavior');
  await work.updateTask('T1', 'in_progress');
  await assert.rejects(work.updateTask('T2', 'in_progress'), { code: 'task_active_conflict' });
  await assert.rejects(work.updateTask('T1', 'completed'), { code: 'work_text_invalid' });
  await work.updateTask('T1', 'completed', 'State-machine tests pass.');
  await work.updateTask('T2', 'completed', 'Journal replay test passes.');
  await work.completeGoal('All planned acceptance checks pass.');
  assert.equal(work.snapshot().goal.status, 'completed');
  assert.equal(records.at(-1).type, 'work_state');
  assert.equal(records.at(-1).payload.revision, 7);
});

test('active-turn goal completion remains staged until its deliverable is durable', async () => {
  const records = [];
  const work = new ConversationWork({
    persist: async (type, payload) => records.push({ type, payload }),
    deferCompletion: () => true,
  });
  await work.setGoal('Deliver the final report');
  await work.addTask('Write the report');
  await work.updateTask('T1', 'completed', 'Report content is ready for delivery.');
  await work.completeGoal('The final response contains the report.');
  assert.equal(work.snapshot().goal.status, 'active');
  assert.equal(work.snapshot().pendingCompletion.goal.status, 'completed');

  await work.commitPendingCompletion('assistant_message:turn-1:step-2');
  assert.equal(work.snapshot().goal.status, 'completed');
  assert.equal(work.snapshot().goal.evidenceRef, 'assistant_message:turn-1:step-2');
  assert.equal(work.snapshot().pendingCompletion, null);
  assert.deepEqual(records.slice(-2).map((item) => item.payload.goal.status), ['active', 'completed']);
});

test('failed completion persistence preserves the staged active goal', async () => {
  let rejectCompletion = false;
  const work = new ConversationWork({
    deferCompletion: () => true,
    persist: async (_type, payload) => {
      if (rejectCompletion && payload.goal?.status === 'completed') throw new Error('journal unavailable');
    },
  });
  await work.setGoal('Deliver a durable response');
  await work.completeGoal('Response delivery is pending.');
  rejectCompletion = true;
  await assert.rejects(
    work.commitPendingCompletion('assistant_message:turn-1:step-1'),
    /journal unavailable/u,
  );
  assert.equal(work.snapshot().goal.status, 'active');
  assert.equal(work.snapshot().pendingCompletion.goal.status, 'completed');
});

test('post-commit telemetry and output failures do not turn durable work into a failed mutation', async () => {
  const records = []; const observations = [];
  const work = new ConversationWork({
    persist: async (type, payload) => records.push({ type, payload }),
    telemetry: { record: (...args) => { observations.push(args); if (args[0] === 'work.state') throw new Error('telemetry down'); } },
    output: async () => { throw Object.assign(new Error('output down'), { code: 'output_disconnected' }); },
  });
  const first = await work.setGoal('Durably track progress');
  assert.equal(first.revision, 1);
  assert.equal(records.length, 1);
  assert.deepEqual(observations.map((item) => item.slice(0, 2)), [
    ['work.state', 'succeeded'], ['work.output', 'failed'],
  ]);
  assert.equal(observations[1][2].reason, 'output_disconnected');
  const second = await work.addTask('Continue after observation failure');
  assert.equal(second.revision, 2);
  assert.deepEqual(records.map((item) => item.payload.revision), [1, 2]);
});

test('conversation work restores the latest durable snapshot exactly', async () => {
  const records = [];
  const first = new ConversationWork({ persist: async (type, payload) => records.push({ type, payload }) });
  await first.setGoal('Survive resume and compaction');
  await first.addTask('Persist current progress');
  await first.updateTask('T1', 'blocked', 'Waiting for external evidence.');
  const resumed = new ConversationWork();
  resumed.restore([{ type: 'work_state', payload: { schema: 'nna.conversation_work.v1', revision: 0, nextTaskNumber: 1, goal: null, tasks: [] } }, ...records]);
  assert.deepEqual(resumed.snapshot(), first.snapshot());
});

test('conversation work records and reopens a terminal blocked goal', async () => {
  const work = new ConversationWork();
  await work.setGoal('Complete work that depends on a host capability');
  await work.addTask('Use the required host capability');
  await assert.rejects(work.blockGoal('The host capability is unavailable.'), { code: 'goal_tasks_actionable' });
  await work.updateTask('T1', 'blocked', 'The host capability is unavailable.');
  await work.blockGoal('No authorized route can provide the required host capability.');
  assert.equal(work.snapshot().goal.status, 'blocked');
  assert.equal(work.snapshot().goal.blockedReason, 'No authorized route can provide the required host capability.');
  await work.reopenGoal();
  assert.equal(work.snapshot().goal.status, 'active');
  assert.equal(work.snapshot().goal.blockedReason, null);
});

test('agent work tools share the same durable state machine', async () => {
  const work = new ConversationWork();
  const definitions = new Map(conversationWorkDefinitions(work).map((item) => [item.name, item]));
  const goal = definitions.get('work_goal');
  const add = definitions.get('work_task_add');
  await goal.executor({ args: { action: 'set', objective: 'Track model work' } }, new AbortController().signal);
  const output = await add.executor({ args: { title: 'Collect evidence' } }, new AbortController().signal);
  assert.match(output.content, /Collect evidence/u);
  assert.equal(work.snapshot().tasks[0].id, 'T1');
  await assert.rejects(
    goal.validate({ action: 'invent', objective: 'invalid' }),
    { code: 'tool_schema_invalid' },
  );
});

test('work status keeps tasks visible before a goal is set', async () => {
  const work = new ConversationWork();
  await work.addTask('Investigate the report');
  const status = conversationWorkDefinitions(work).find((item) => item.name === 'work_status');
  const projected = JSON.parse((await status.executor({ args: {} }, new AbortController().signal)).content);
  assert.equal(projected.objective, null);
  assert.deepEqual(projected.tasks, [{ id: 'T1', title: 'Investigate the report', status: 'pending' }]);
});

test('work plan and status expose one lossless round-trip contract', async () => {
  const work = new ConversationWork();
  const definitions = new Map(conversationWorkDefinitions(work).map((item) => [item.name, item]));
  const plan = definitions.get('work_plan');
  const status = definitions.get('work_status');
  const signal = new AbortController().signal;
  const initial = await plan.validate({
    objective: 'Keep durable work lossless',
    tasks: [
      { title: 'Preserve completion proof', status: 'completed', detail: 'Proof retained.' },
      { title: 'Preserve blocking reason', status: 'blocked', detail: 'Waiting for operator evidence.' },
    ],
  });
  await plan.executor(initial, signal);
  const before = work.snapshot();
  const exposed = JSON.parse((await status.executor({ args: {} }, signal)).content);

  assert.deepEqual(exposed, {
    revision: 1,
    objective: 'Keep durable work lossless',
    goal_status: 'active',
    tasks: [
      { id: 'T1', title: 'Preserve completion proof', status: 'completed', detail: 'Proof retained.' },
      { id: 'T2', title: 'Preserve blocking reason', status: 'blocked', detail: 'Waiting for operator evidence.' },
    ],
  });
  assert.equal(JSON.stringify(exposed).includes('blockedReason'), false);
  assert.equal(JSON.stringify(exposed).includes('createdAt'), false);

  const roundTrip = await plan.validate(exposed);
  await plan.executor(roundTrip, signal);
  const after = work.snapshot();
  assert.deepEqual(
    after.tasks.map(({ id, title, status, evidence, blockedReason }) => ({ id, title, status, evidence, blockedReason })),
    before.tasks.map(({ id, title, status, evidence, blockedReason }) => ({ id, title, status, evidence, blockedReason })),
  );
  assert.equal(after.goal.objective, before.goal.objective);
  assert.equal(after.goal.status, before.goal.status);
});

test('work plan accepts only the exact next NNA-owned id for a new task', async () => {
  const work = new ConversationWork();
  const plan = conversationWorkDefinitions(work).find((item) => item.name === 'work_plan');
  const taskSchema = plan.inputSchema.properties.tasks.items;

  assert.match(taskSchema.properties.id.description, /Omit for new tasks; NNA assigns ids/u);
  assert.match(taskSchema.properties.id.description, /Never invent ids/u);
  assert.match(taskSchema.properties.id.description, /Copy the exact NNA id from work_status or work_plan/u);
  assert.match(taskSchema.properties.title.description, /including for an existing id/u);
  assert.deepEqual(taskSchema.required, ['title']);

  const initial = await plan.validate({ objective: 'Accept a predictable initial id', tasks: [{ id: 'T1', title: 'New task' }] });
  const result = JSON.parse((await plan.executor(initial, new AbortController().signal)).content);
  assert.equal(result.tasks[0].id, 'T1');
  assert.equal(work.snapshot().nextTaskNumber, 2);

  const before = work.snapshot();
  await assert.rejects(work.replacePlan({
    objective: 'Reject unknown identities', tasks: [{ id: 'T3', title: 'Unknown task' }],
  }), { code: 'work_plan_invalid', message: 'task id T3 is not in the current work plan; omit id for a new task (NNA will assign T2)' });
  assert.deepEqual(work.snapshot(), before);

  const added = await work.replacePlan({
    objective: 'Accept mixed existing and new tasks',
    tasks: [{ id: 'T1', title: 'Existing task' }, { id: 'T2', title: 'Second task' }],
  });
  assert.deepEqual(added.tasks.map((task) => task.id), ['T1', 'T2']);
  await assert.rejects(
    work.replacePlan({
      objective: 'Reject duplicate identities',
      tasks: [{ id: 'T1', title: 'First copy' }, { id: 'T1', title: 'Second copy' }],
    }),
    { code: 'work_plan_invalid', message: 'task id T1 appears more than once; include each existing task id at most once' },
  );
});

test('work plan round-trips a terminal blocked goal with its reason', async () => {
  const work = new ConversationWork();
  const definitions = new Map(conversationWorkDefinitions(work).map((item) => [item.name, item]));
  const plan = definitions.get('work_plan');
  const status = definitions.get('work_status');
  const signal = new AbortController().signal;
  const normalized = await plan.validate({
    objective: 'Finish a host-dependent operation', goal_status: 'blocked',
    goal_blocked_reason: 'Native elevation was not authorized.',
    tasks: [{ title: 'Run the elevated operation', status: 'blocked', detail: 'Native elevation was not authorized.' }],
  });
  await plan.executor(normalized, signal);
  const exposed = JSON.parse((await status.executor({ args: {} }, signal)).content);
  assert.equal(exposed.goal_status, 'blocked');
  assert.equal(exposed.goal_blocked_reason, 'Native elevation was not authorized.');
  await plan.executor(await plan.validate(exposed), signal);
  assert.equal(work.snapshot().goal.blockedReason, 'Native elevation was not authorized.');
});

test('work plan normalizes unambiguous durable-state detail aliases', async () => {
  const work = new ConversationWork();
  const plan = conversationWorkDefinitions(work).find((item) => item.name === 'work_plan');
  const normalized = await plan.validate({
    objective: 'Repair a provider-visible plan without ceremony',
    tasks: [
      { title: 'Completed task', status: 'completed', evidence: 'Verified output.' },
      { title: 'Blocked task', status: 'blocked', blockedReason: 'Waiting for operator input.' },
    ],
  });
  assert.deepEqual(normalized.args.tasks, [
    { title: 'Completed task', status: 'completed', detail: 'Verified output.' },
    { title: 'Blocked task', status: 'blocked', detail: 'Waiting for operator input.' },
  ]);
  const exposed = JSON.parse((await plan.executor(normalized, new AbortController().signal)).content);
  assert.equal(exposed.tasks[0].detail, 'Verified output.');
  assert.equal(exposed.tasks[1].detail, 'Waiting for operator input.');
  await assert.rejects(plan.validate({
    objective: 'Reject ambiguous aliases',
    tasks: [{ title: 'Conflicted task', status: 'completed', detail: 'One value.', evidence: 'Another value.' }],
  }), { code: 'tool_schema_invalid' });
});

test('work plan rejects a stale returned revision without mutation', async () => {
  const work = new ConversationWork();
  const plan = conversationWorkDefinitions(work).find((item) => item.name === 'work_plan');
  const signal = new AbortController().signal;
  const initial = await plan.validate({ objective: 'Protect current work', tasks: [{ title: 'Do not overwrite this task' }] });
  const stale = JSON.parse((await plan.executor(initial, signal)).content);
  await work.addTask('Newer task');
  const before = work.snapshot();

  const normalized = await plan.validate(stale);
  await assert.rejects(plan.executor(normalized, signal), { code: 'work_revision_conflict' });
  assert.deepEqual(work.snapshot(), before);
});

test('work plan task identities remain valid after more than 64 lifetime additions', async () => {
  const records = [];
  const work = new ConversationWork({ persist: async (type, payload) => records.push({ type, payload }) });
  for (let index = 1; index <= 65; index += 1) {
    await work.replacePlan({ objective: 'Keep task identities durable', tasks: [{ title: `Task ${index}` }] });
  }
  assert.equal(work.snapshot().tasks[0].id, 'T65');
  await work.updateTask('T65', 'completed', 'The sixty-fifth task remains addressable.');

  const resumed = new ConversationWork();
  assert.doesNotThrow(() => resumed.restore(records));
  assert.equal(resumed.snapshot().tasks[0].id, 'T65');
  assert.equal(resumed.snapshot().tasks[0].status, 'completed');
});

test('durable recovery rejects terminal tasks that lack their evidence', async () => {
  const work = new ConversationWork();
  await work.addTask('Verify the build');
  await work.updateTask('T1', 'completed', 'The build passed.');
  const snapshot = work.snapshot();
  for (const task of [
    { ...snapshot.tasks[0], evidence: null },
    { ...snapshot.tasks[0], status: 'blocked', blockedReason: null },
  ]) {
    const resumed = new ConversationWork();
    assert.throws(() => resumed.restore([{ type: 'work_state', payload: {
      ...snapshot, tasks: [task],
    } }]), { code: 'work_text_invalid' });
  }
});

test('durable recovery classifies malformed task records as invalid work state', () => {
  const snapshot = new ConversationWork().snapshot();
  for (const task of [null, false, []]) {
    const resumed = new ConversationWork();
    assert.throws(() => resumed.restore([{ type: 'work_state', payload: {
      ...snapshot, tasks: [task],
    } }]), { code: 'work_state_invalid' });
  }
});

test('durable recovery rejects task identity and status contradictions', async () => {
  const work = new ConversationWork();
  await work.setGoal('Verify the build');
  await work.addTask('Run the checks');
  const snapshot = work.snapshot();
  const task = snapshot.tasks[0];
  for (const changed of [
    { nextTaskNumber: 1 },
    { tasks: [{ ...task, status: 'in_progress' }, { ...task, id: 'T2', status: 'in_progress' }], nextTaskNumber: 3 },
    { goal: { ...snapshot.goal, status: 'completed', evidence: 'Done' } },
    { goal: { ...snapshot.goal, status: 'blocked', blockedReason: 'Cannot proceed' } },
  ]) {
    const resumed = new ConversationWork();
    assert.throws(() => resumed.restore([{ type: 'work_state', payload: {
      ...snapshot, ...changed,
    } }]), { code: 'work_state_invalid' });
  }
});

test('clearing conversation work records a durable empty revision', async () => {
  const records = [];
  const work = new ConversationWork({ persist: async (type, payload) => records.push({ type, payload }) });
  await work.setGoal('Temporary work');
  await work.addTask('Temporary task');
  await work.clear();
  assert.equal(work.snapshot().goal, null);
  assert.deepEqual(work.snapshot().tasks, []);
  assert.equal(records.at(-1).payload.revision, 3);
});

test('conversation clear marker resets work even when its later work snapshot was never written', async () => {
  const records = [];
  const work = new ConversationWork({ persist: async (type, payload) => records.push({ type, payload }) });
  await work.setGoal('Old goal');
  await work.addTask('Old task');
  const marker = { type: 'conversation_cleared', payload: { workRevision: 3 } };
  const resumed = new ConversationWork();
  resumed.restore([...records, marker]);
  assert.equal(resumed.snapshot().goal, null);
  assert.deepEqual(resumed.snapshot().tasks, []);
  assert.equal(resumed.snapshot().revision, 3);
  await resumed.setGoal('New goal');
  assert.equal(resumed.snapshot().revision, 4);

  const legacy = new ConversationWork();
  legacy.restore([...records, { type: 'conversation_cleared', payload: {} }]);
  assert.equal(legacy.snapshot().goal, null);
  assert.equal(legacy.snapshot().revision, 3);

  const later = new ConversationWork();
  later.restore([...records, marker, { type: 'work_state', payload: resumed.snapshot() }]);
  assert.equal(later.snapshot().goal.objective, 'New goal');
  assert.equal(later.snapshot().revision, 4);
});

test('conversation clear marker cannot rewind the preceding durable work revision', async () => {
  const work = new ConversationWork();
  const prior = { type: 'work_state', payload: { schema: 'nna.conversation_work.v1',
    revision: 7, nextTaskNumber: 1, goal: null, tasks: [], pendingCompletion: null } };
  for (const workRevision of [0, 6, 7]) {
    assert.throws(() => work.restore([prior, { type: 'conversation_cleared', payload: { workRevision } }]),
      { code: 'work_state_invalid' });
  }
  assert.equal(work.snapshot().revision, 0);
  assert.equal(work.restore([prior, { type: 'conversation_cleared', payload: { workRevision: 8 } }]).revision, 8);
});

test('failed work persistence leaves authoritative in-memory state unchanged', async () => {
  let unavailable = true;
  const work = new ConversationWork({ persist: async () => {
    if (unavailable) throw new Error('disk unavailable');
  } });
  await assert.rejects(work.addTask('Must remain uncommitted'), /disk unavailable/u);
  assert.deepEqual(work.snapshot(), {
    schema: 'nna.conversation_work.v1', revision: 0, nextTaskNumber: 1, goal: null, tasks: [], pendingCompletion: null,
  });
  unavailable = false;
  await work.addTask('Retry after storage recovers');
  assert.equal(work.snapshot().tasks[0].id, 'T1');
});

test('overlapping work mutations reject stale state before a second durable append', async () => {
  let releaseFirst, signalFirst;
  const firstStarted = new Promise((resolve) => { signalFirst = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const records = [];
  const work = new ConversationWork({ persist: async (type, payload) => {
    if (records.length === 0) { signalFirst(); await firstGate; }
    records.push({ type, payload });
  } });
  const first = work.addTask('First task');
  await firstStarted;
  const second = work.addTask('Second task');
  releaseFirst();
  await first;
  await assert.rejects(second, { code: 'work_revision_conflict' });
  assert.equal(records.length, 1);
  assert.deepEqual(work.snapshot().tasks.map((task) => task.title), ['First task']);
  assert.equal(work.snapshot().revision, 1);
});

test('durable work state is kernel-grounded independently of compacted transcript records', () => {
  const config = { workspaceRoot: 'D:/work', limits: { maxContextBytes: 1_000_000 }, executionManifest: null, applicationPolicy: null };
  const work = { schema: 'nna.conversation_work.v1', revision: 4, nextTaskNumber: 2,
    goal: { id: 'goal_1', objective: 'Finish the slice', status: 'active' },
    tasks: [{ id: 'T1', title: 'Run tests', status: 'in_progress' }] };
  const context = buildContext(config,
    [{ type: 'compaction', summary: 'Older history compacted.', retainedRecords: [] }],
    'Continue.', { work, workCadence: { revision: 4, stepsSinceUpdate: 7 } });
  const state = context.find((item) => item.provenance === 'conversation_work');
  assert.equal(state.trust, 'kernel');
  assert.match(state.content, /Finish the slice/u);
  assert.match(state.content, /current task T1 "Run tests"/u);
  assert.match(state.content, /model steps since the durable work revision changed: 7/u);
  assert.match(state.content, /descriptive, not a demand to update/u);
  assert.match(state.content, /canonical work_plan shape and can be passed back unchanged/u);
  const exposed = JSON.parse(state.content.slice(state.content.lastIndexOf('\n') + 1));
  assert.deepEqual(exposed, {
    revision: 4, objective: 'Finish the slice', goal_status: 'active',
    tasks: [{ id: 'T1', title: 'Run tests', status: 'in_progress' }],
  });
  assert.equal(Object.hasOwn(exposed, 'schema'), false);
  assert.equal(Object.hasOwn(exposed, 'nextTaskNumber'), false);
});

test('plan and task overlays expose structured progress with a compact footer indicator', () => {
  const work = { revision: 2, goal: { objective: 'Build it', status: 'active' }, tasks: [
    { id: 'T1', title: 'First', status: 'completed', evidence: 'done', blockedReason: null },
    { id: 'T2', title: 'Second', status: 'pending', evidence: null, blockedReason: null },
  ] };
  const plan = planOverlay(work);
  assert.equal(plan.kind, 'plan');
  assert.ok(plan.items.some((item) => item.id === 'task:T2'));
  assert.ok(plan.items.some((item) => item.id === 'action:clear-plan'));
  assert.equal(taskOverlay(work, 'T2').parent, 'plan');
  const status = sessionStatusLine({
    metadata: { endpoint: 'local', model: 'model' }, usage: null, viewportEnd: null, viewportLineCount: 0,
    pendingAttachments: [], state: 'idle', reviewPosture: 'auto-review', contextLimitTokens: null,
    contextLimitBytes: null, work,
  }, 240);
  assert.match(status, /plan 1\/2/u);
});

test('/plan manage opens the manager and clears durable work only after confirmation', async () => {
  const work = new ConversationWork();
  await work.setGoal('Remove this temporary plan');
  await work.addTask('Remove this temporary task');
  const projection = new TuiProjection();
  projection.addSession('s1', 'Main', { provider: 'local', model: 'model' });
  let changes = 0;
  const engine = {
    workStatus: () => work.snapshot(),
    clearWork: () => work.clear(),
  };
  const workspace = {
    projection,
    activeEngine: () => engine,
    onChange: () => { changes += 1; },
  };

  await handleWorkCommand('/plan', 'manage', workspace);
  assert.equal(projection.overlay.kind, 'plan');
  const clearAction = projection.overlay.items.find((item) => item.id === 'action:clear-plan');
  await handleWorkSelection(clearAction, workspace, projection.overlay);
  assert.equal(projection.overlay.kind, 'plan-clear-confirm');
  assert.equal(projection.overlay.items[projection.overlay.selected].id, 'cancel');
  assert.notEqual(work.snapshot().goal, null);

  await handleWorkSelection({ id: 'cancel' }, workspace, projection.overlay);
  assert.equal(projection.overlay.kind, 'plan');
  assert.notEqual(work.snapshot().goal, null);
  await handleWorkSelection(clearAction, workspace, projection.overlay);
  await handleWorkSelection({ id: 'clear' }, workspace, projection.overlay);

  assert.equal(work.snapshot().goal, null);
  assert.deepEqual(work.snapshot().tasks, []);
  assert.equal(projection.overlay.kind, 'plan');
  assert.equal(projection.overlay.items.some((item) => item.id === 'action:clear-plan'), false);
  assert.match(projection.notice.text, /transcript was preserved/u);
  assert.equal(changes, 1);
});

test('/plan rejects arguments other than the documented manage alias', async () => {
  const projection = new TuiProjection();
  projection.addSession('s1', 'Main', { provider: 'local', model: 'model' });
  const workspace = { projection, activeEngine: () => ({ workStatus: () => ({ goal: null, tasks: [] }) }) };
  await assert.rejects(handleWorkCommand('/plan', 'wipe', workspace), {
    code: 'work_command_invalid',
    message: '/plan accepts only "manage"; use /goal or /task to update progress',
  });
});

test('responsive work shelf keeps goal and ordered tasks visible beside the composer', () => {
  const work = { revision: 5, goal: { objective: 'Ship visible conversation work', status: 'active' }, tasks: [
    { id: 'T1', title: 'Persist the goal', status: 'completed' },
    { id: 'T2', title: 'Render the task list', status: 'in_progress' },
    { id: 'T3', title: 'Verify compact mode', status: 'pending' },
  ] };
  const rows = workSummaryRows(work, 100, 30);
  assert.deepEqual(rows.map((row) => row.kind), [
    'work:goal:active', 'work:task:completed', 'work:task:in_progress', 'work:task:pending', 'work:hint',
  ]);
  assert.match(rows.map((row) => row.text).join('\n'), /GOAL ACTIVE · Ship visible conversation work · 1\/3 tasks complete/u);
  assert.match(rows.map((row) => row.text).join('\n'), /\[>\] T2  Render the task list/u);
  assert.equal(rows.at(-1).text.trim(), '/plan manage');

  const projection = new TuiProjection();
  projection.addSession('s1', 'Main', { provider: 'local', model: 'model' });
  projection.active().work = work;
  const frame = new TuiRenderer().frame(projection, { width: 100, height: 30, color: false });
  assert.match(frame, /GOAL ACTIVE · Ship visible conversation work/u);
  assert.match(frame, /\[x\] T1  Persist the goal/u);
  assert.match(frame, /\[>\] T2  Render the task list/u);
  assert.match(frame, /\/plan manage\n> \|/u);
});

test('narrow work shelf stays open by default and provides a live collapsed summary', () => {
  const work = { goal: { objective: 'A very long durable goal that cannot fit in one narrow terminal row', status: 'active' }, tasks: [
    { id: 'T1', title: 'Completed setup', status: 'completed' },
    { id: 'T2', title: 'Render a compact live summary', status: 'in_progress' },
  ] };
  const expanded = workSummaryRows(work, 44, 20);
  assert.ok(expanded.length > 1);
  assert.match(expanded[0].text, /^▾ GOAL ACTIVE/u);
  const collapsed = workSummaryRows(work, 44, 20, true);
  assert.equal(collapsed.length, 1);
  assert.match(collapsed[0].text, /^▸ GOAL ACTIVE · task 2\/2/u);
  assert.match(collapsed[0].text, /…$/u);
  assert.equal(workSummaryRows({ goal: { objective: 'Hidden only when no safe room exists', status: 'active' }, tasks: [] }, 80, 8).length, 0);
});

test('collapsed work summary reflects pending, blocked, and completed progress', () => {
  const goal = { objective: 'Complete every slice', status: 'active' };
  const pending = workSummaryRows({ goal, tasks: [
    { id: 'T1', title: 'Start the next slice', status: 'pending' },
  ] }, 100, 24, true);
  assert.match(pending[0].text, /next 1\/1 · Start the next slice/u);
  const blocked = workSummaryRows({ goal, tasks: [
    { id: 'T1', title: 'Finished', status: 'completed' },
    { id: 'T2', title: 'Waiting for evidence', status: 'blocked' },
  ] }, 100, 24, true);
  assert.match(blocked[0].text, /blocked 2\/2 · Waiting for evidence/u);
  const completed = workSummaryRows({ goal, tasks: [
    { id: 'T1', title: 'Finished', status: 'completed' },
  ] }, 100, 24, true);
  assert.match(completed[0].text, /1\/1 complete · Complete every slice/u);
});

test('goal header click toggles the per-conversation shelf and updates its hint', async () => {
  const projection = new TuiProjection();
  projection.addSession('s1', 'Main', { provider: 'local', model: 'model' });
  projection.active().work = { goal: { objective: 'Ship the interface', status: 'active' }, tasks: [
    { id: 'T1', title: 'Implement the toggle', status: 'in_progress' },
  ] };
  const renderer = new TuiRenderer();
  const capabilities = { width: 100, height: 24, color: false };
  const expanded = renderer.frame(projection, capabilities);
  assert.match(expanded, /Click GOAL to collapse/u);
  const target = projection.mouseTargets.find((item) => item.type === 'work-summary');
  assert.ok(target);
  const workspace = {
    projection, async toggleWorkSummary() { return projection.toggleWorkSummary(); },
  };
  await handleMouse({ action: 'mouse', pressed: true, button: 0, wheel: false, row: target.row },
    workspace, () => null, async () => undefined, { async rightClick() {} });
  const collapsed = renderer.frame(projection, capabilities);
  assert.equal(projection.active().workCollapsed, true);
  assert.match(collapsed, /▸ GOAL ACTIVE · task 1\/1 · Implement the toggle/u);
  assert.match(collapsed, /Click GOAL to expand/u);
});

test('footer uses deliberate wide and medium compositions', () => {
  const session = {
    metadata: { endpoint: 'http://provider-host.example:1234/v1', model: 'qwen-model', workspace: 'D:\\ProjectRepo\\NotNativeAgent' },
    usage: null, viewportEnd: null, viewportLineCount: 0, pendingAttachments: [], state: 'idle',
    reviewPosture: 'auto-review', contextLimitTokens: null, contextLimitBytes: null, work: null,
  };
  const wide = sessionStatusLine(session, 240);
  assert.match(wide, /IDLE \| D:\\ProjectRepo\\NotNativeAgent \| http:\/\/provider-host\.example:1234\/v1\/qwen-model/u);
  const narrow = sessionStatusLine(session, 100);
  assert.match(narrow, /IDLE \| NotNativeAgent \| qwen-model/u);
  assert.doesNotMatch(narrow, /provider-host/u);
  assert.doesNotMatch(narrow, /D:\\ProjectRepo/u);
});

test('footer compact composition prioritizes state, model, context, and viewport', () => {
  const session = {
    metadata: { endpoint: 'http://provider.example/v1', model: 'small-model', workspace: 'D:\\long\\workspace' },
    usage: { total_tokens: 99 }, viewportEnd: 4, viewportLineCount: 10, pendingAttachments: [], state: 'idle',
    reviewPosture: 'auto-review', contextTokens: 25, rawContextTokens: 25,
    contextLimitTokens: 100, contextLimitBytes: null, work: null,
  };
  const compact = sessionStatusLine(session, 60);
  assert.match(compact, /^IDLE \| small-model \| context ▇▂▂▂▂ 25% \| 6 unseen$/u);
  assert.doesNotMatch(compact, /auto-review|workspace|provider|tokens/u);
});

test('footer reports one current context percentage and active compaction', () => {
  const session = {
    metadata: { endpoint: 'local', model: 'model', workspace: 'D:\\work' }, usage: null,
    viewportEnd: null, viewportLineCount: 0, pendingAttachments: [], state: 'running_tool',
    reviewPosture: 'auto-review', contextTokens: 6_000, rawContextTokens: 222_000,
    contextLimitTokens: 61_440, contextMeasurement: 'estimated', contextLimitBytes: null,
    contextCompaction: { beforeTokens: 222_000, targetTokens: 61_440 }, work: null,
  };
  assert.match(sessionStatusLine(session, 180), /context ▇▇▇▇▇ ~361% \| compacting/u);
  assert.doesNotMatch(sessionStatusLine(session, 180), /prompt|raw/u);
});

test('footer names the fallback window when planning capacity is unknown', () => {
  const session = {
    metadata: { model: 'spark', workspace: 'D:\\work' }, usage: null,
    viewportEnd: null, viewportLineCount: 0, pendingAttachments: [], state: 'idle',
    reviewPosture: 'auto-review', contextTokens: 33_140, rawContextTokens: 33_140,
    contextLimitTokens: 65_536, contextLimitBytes: null,
    contextMeasurement: 'estimated', contextSource: 'conservative_unknown', work: null,
  };
  assert.match(sessionStatusLine(session, 180), /context ▇▇▇▂▂ ~51% \(65k-fallback\)/u);
  const discovered = { ...session, contextLimitTokens: 1_048_576, contextSource: 'provider' };
  assert.match(sessionStatusLine(discovered, 180), /context ▂▂▂▂▂ ~3%/u);
  assert.doesNotMatch(sessionStatusLine(discovered, 180), /fallback/u);
});

test('context projection tracks raw pressure and only marks active compaction', () => {
  const projection = new TuiProjection();
  projection.addSession('main', 'Main', { endpoint: 'local', model: 'model' });
  projection.apply('main', {
    type: 'context_status', bytes: 18_000, limit_bytes: 1_000_000,
    estimated_tokens: 6_000, raw_estimated_tokens: 222_000, limit_tokens: 61_440,
  });
  projection.apply('main', {
    type: 'context_usage', current_estimated_tokens: 240_000, limit_tokens: 61_440,
    measurement: 'estimated',
  });
  projection.apply('main', {
    type: 'context_compaction_status', status: 'started',
    before_estimated_tokens: 222_000, target_tokens: 61_440,
  });
  assert.equal(projection.active().rawContextTokens, 240_000);
  assert.deepEqual(projection.active().contextCompaction, { beforeTokens: 222_000, targetTokens: 61_440 });
  projection.apply('main', {
    type: 'context_compaction_status', status: 'completed',
    before_estimated_tokens: 222_000, after_estimated_tokens: 48_000,
  });
  assert.equal(projection.active().contextCompaction, null);
  assert.deepEqual(projection.active().lastContextReduction, { beforeTokens: 222_000, afterTokens: 48_000 });
});

test('footer quietly right-aligns an update notice only when room is available', () => {
  const session = {
    metadata: { endpoint: 'local', model: 'model', workspace: 'D:\\work' }, usage: null,
    viewportEnd: null, viewportLineCount: 0, pendingAttachments: [], state: 'idle',
    reviewPosture: 'auto-review', contextLimitTokens: null, contextLimitBytes: null, work: null,
  };
  const wide = sessionStatusLine(session, 140, 'update available');
  assert.equal(wide.endsWith('update available'), true);
  assert.equal(wide.length, 140);
  const narrow = sessionStatusLine(session, 30, 'update available');
  assert.doesNotMatch(narrow, /update available/u);
});

test('footer shows elapsed time for the active turn and clears it when idle', () => {
  const session = {
    metadata: { endpoint: 'local', model: 'model', workspace: 'D:\\work' }, usage: null,
    viewportEnd: null, viewportLineCount: 0, pendingAttachments: [], state: 'running_tool',
    activeTurnId: 'turn_1', turnStartedAt: 1_000, reviewPosture: 'auto-review',
    contextLimitTokens: null, contextLimitBytes: null, work: null,
  };
  assert.match(sessionStatusLine(session, 180, '', 126_000), /RUNNING_TOOL 2m 05s/u);
  session.state = 'idle';
  session.activeTurnId = null;
  assert.doesNotMatch(sessionStatusLine(session, 180, '', 126_000), /2m 05s/u);
});

test('a rejected snapshot names the invariant that failed, not just the code', async () => {
  const { requireConversationWorkSnapshot } = await import('../src/conversation-work-projection.js');
  const task = (id, status = 'pending') => ({ id, title: 't', status });
  assert.throws(() => requireConversationWorkSnapshot({ revision: -1, tasks: [], goal: null }), /revision/u);
  assert.throws(() => requireConversationWorkSnapshot({ revision: 0, tasks: [task('T1'), task('T1')], goal: null }), /unique/u);
  assert.throws(() => requireConversationWorkSnapshot({ revision: 0,
    tasks: Array.from({ length: 65 }, (_, index) => task(`T${index + 1}`)), goal: null }), /at most 64/u);
  assert.throws(() => requireConversationWorkSnapshot({ revision: 0,
    tasks: [task('T1', 'in_progress'), task('T2', 'in_progress')], goal: null }), /in progress/u);
});

test('the work tool validator enforces the nested task schema and conditional invariants', async () => {
  const definitions = new Map(conversationWorkDefinitions(new ConversationWork()).map((item) => [item.name, item]));
  const plan = definitions.get('work_plan');
  // A task item missing its required title is rejected, not waved through.
  await assert.rejects(plan.validate({ objective: 'goal', tasks: [{ status: 'pending' }] }),
    { code: 'tool_schema_invalid' });
  // An unknown task-item property is rejected (additionalProperties: false).
  await assert.rejects(plan.validate({ objective: 'goal', tasks: [{ title: 't', extra: 1 }] }),
    { code: 'tool_schema_invalid' });
  // A completed goal without evidence fails at the schema boundary with field guidance.
  await assert.rejects(plan.validate({ objective: 'goal', goal_status: 'completed', tasks: [] }),
    /goal_evidence/u);
  // A completed task without detail fails at the schema boundary.
  await assert.rejects(plan.validate({ objective: 'goal', tasks: [{ title: 't', status: 'completed' }] }),
    /tasks\..*detail/u);
  // Prototype-chain keys do not pass the unknown-argument check.
  await assert.rejects(plan.validate({ objective: 'goal', tasks: [], toString: 'inherited' }),
    { code: 'tool_schema_invalid' });
  // A non-BMP title at the declared code-point bound is accepted (UTF-16 length no).
  const title = '字'.repeat(512);
  const valid = await plan.validate({ objective: 'goal', tasks: [{ title }] });
  assert.equal(valid.resolved.scope, 'conversation_work');
});

test('goal-invariant mutations cannot journal a state that restore refuses', async () => {
  const records = [];
  const work = new ConversationWork({ persist: async (type, payload) => records.push({ type, payload }) });
  await work.setGoal('Ship the release');
  await work.addTask('Write the notes');
  await work.updateTask('T1', 'completed', 'notes written');
  await work.completeGoal('shipped and verified');
  // A completed goal cannot regain unfinished tasks: the journaled state would be
  // unrecoverable on the next restore.
  await assert.rejects(work.updateTask('T1', 'pending'), { code: 'goal_tasks_unfinished' });
  await assert.rejects(work.addTask('sneaky new task'), { code: 'goal_tasks_unfinished' });
  // A blocked goal cannot gain actionable tasks either.
  const blocked = new ConversationWork({ persist: async () => undefined });
  await blocked.setGoal('Blocked goal');
  await blocked.addTask('Only task');
  await blocked.updateTask('T1', 'blocked', 'waiting on vendor');
  await blocked.blockGoal('vendor outage');
  await assert.rejects(blocked.updateTask('T1', 'in_progress'), { code: 'goal_tasks_actionable' });
  await assert.rejects(blocked.addTask('sneaky new task'), { code: 'goal_tasks_actionable' });
  // The journaled records restore cleanly — the original hole made restore throw.
  const restored = new ConversationWork({ persist: async () => undefined });
  restored.restore(records.map((record) => ({ type: record.type, payload: record.payload })));
  assert.equal(restored.snapshot().goal.status, 'completed');
});

test('clearing is always journaled, whatever the caller passes', async () => {
  const records = [];
  const work = new ConversationWork({ persist: async (type, payload) => records.push({ type, payload }) });
  await work.setGoal('Doomed goal');
  await work.clear({ persist: false });
  assert.equal(records.filter((record) => record.type === 'work_state').length, 2);
  const restored = new ConversationWork({ persist: async () => undefined });
  restored.restore(records.map((record) => ({ type: record.type, payload: record.payload })));
  assert.equal(restored.snapshot().goal, null);
  assert.equal(restored.snapshot().tasks.length, 0);
});

test('committing a completion that was never staged is a conflict, not success', async () => {
  const work = new ConversationWork({ persist: async () => undefined });
  await work.setGoal('Active goal');
  await assert.rejects(work.commitPendingCompletion('deliverable:1'), { code: 'completion_not_staged' });
});

test('an async telemetry rejection cannot crash the process after a committed mutation', async () => {
  const work = new ConversationWork({
    persist: async () => undefined,
    telemetry: { record: () => Promise.reject(new Error('telemetry socket down')) },
  });
  const snapshot = await work.setGoal('Observed goal');
  assert.equal(snapshot.revision, 1);
  // Give the rejected promise a tick; an unhandled rejection would fail the test run.
  await new Promise((tick) => setTimeout(tick, 20));
});

test('the mutation lock is released before the observation phase', async () => {
  let releaseOutput;
  const outputGate = new Promise((settled) => { releaseOutput = settled; });
  const work = new ConversationWork({ persist: async () => undefined, output: () => outputGate });
  const clearing = work.setGoal('Goal during slow output');
  await new Promise((tick) => setTimeout(tick, 10));
  // The state has committed; a concurrent mutation must not be rejected with
  // work_revision_conflict merely because the consumer is slow.
  const adding = work.addTask('Task during slow output');
  releaseOutput();
  const [goalSnapshot, taskSnapshot] = await Promise.all([clearing, adding]);
  assert.equal(goalSnapshot.revision, 1);
  assert.equal(taskSnapshot.revision, 2);
});

test('a restore older than the live state is refused instead of rewinding', async () => {
  const work = new ConversationWork({ persist: async () => undefined });
  await work.setGoal('Live goal');
  const stale = JSON.parse(JSON.stringify(work.snapshot()));
  await work.addTask('Live task');
  assert.throws(() => work.restore([{ type: 'work_state', payload: stale }]),
    { code: 'work_state_invalid' });
  assert.equal(work.snapshot().tasks.length, 1);
  // Replay of the identical state stays idempotent.
  work.restore([{ type: 'work_state', payload: JSON.parse(JSON.stringify(work.snapshot())) }]);
  assert.equal(work.snapshot().revision, 2);
});
