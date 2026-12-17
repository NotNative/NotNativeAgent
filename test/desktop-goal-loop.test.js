// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createScratch, disposeScratch } from './scratch.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';
import { startDesktopService } from '../src/desktop/service/service.js';
import { DesktopSessionStore } from '../src/desktop/service/sessions.js';
import {
  applyGoalLoopPatch,
  buildContinuationPrompt,
  decideGoalLoop,
  defaultGoalLoop,
  normalizeGoalLoopError,
  validateStoredGoalLoop,
} from '../src/desktop/service/goal-loop-policy.js';
import { goalLoopStateLabel, goalLoopTone } from '../src/desktop/client/js/goal-loop.js';
import { installWorkActions } from '../src/desktop/client/js/actions-work.js';
import { state } from '../src/desktop/client/js/state.js';
import { TypedSessionEngine } from './typed-provider-fixture.js';

function replyProvider(label = 'Fixture reply.') {
  return () => ({
    async *stream() {
      yield { type: 'text', text: label };
      yield { type: 'terminal' };
    },
  });
}

function gatedProvider() {
  const started = [];
  const releases = new Map();
  let calls = 0;
  const providerFactory = () => ({
    async *stream() {
      calls += 1;
      const call = calls;
      started.push(call);
      const gate = new Promise((resolve) => releases.set(call, resolve));
      await gate;
      yield { type: 'text', text: `Reply ${call}.` };
      yield { type: 'terminal' };
    },
  });
  return {
    providerFactory,
    calls: () => calls,
    started,
    release(call) {
      const resolve = releases.get(call);
      if (!resolve) throw new Error(`provider call ${call} has not started`);
      releases.delete(call);
      resolve();
    },
  };
}

async function createPaths(t, prefix = 'nna-desktop-goal-loop-') {
  const root = await createScratch(prefix);
  t.after(() => disposeScratch(root));
  const paths = await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: join(root, '.nna') } }));
  await mkdir(paths.config, { recursive: true });
  const projectDir = join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(paths.config, 'manifest.json'), JSON.stringify({
    format_version: 1,
    persistence: 'durable',
    workspace_root: projectDir,
    provider: { id: 'fixture', endpoint: 'http://127.0.0.1:9/v1', model: 'fixture-model', trust_zone: 'loopback' },
  }));
  return { root, projectDir, paths };
}

async function connect(t, paths, providerFactory = replyProvider()) {
  const service = await startDesktopService({
    paths, port: 0, providerFactory, engineClass: TypedSessionEngine,
  });
  t.after(() => service.close().catch(() => undefined));
  const base = service.baseUrl;
  const exchanged = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: service.auth.launchToken }),
  });
  assert.equal(exchanged.status, 200);
  const auth = await exchanged.json();
  const headers = {
    authorization: `Bearer ${auth.credential}`,
    'content-type': 'application/json',
    'x-nna-csrf': auth.csrfToken,
    origin: base,
  };
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const value = await response.json().catch(() => null);
    return { status: response.status, value };
  };
  return { service, base, auth, headers, api };
}

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition was not met before timeout');
}

function activeGoal(id = 'goal_1', status = 'active') {
  return { id, status, objective: 'Ship the report.', evidence: null, blockedReason: null, evidenceRef: null };
}

test('goal loop policy validates stored state, patches bounds, and decides every stop condition', () => {
  const empty = validateStoredGoalLoop(undefined);
  assert.deepEqual(empty, defaultGoalLoop());
  assert.equal(empty.enabled, false);
  assert.equal(empty.maxTurns, 10);
  assert.throws(() => validateStoredGoalLoop({}), { code: 'desktop_sessions_invalid' });
  assert.throws(() => validateStoredGoalLoop({ ...empty, enabled: true }), { code: 'desktop_sessions_invalid' });
  assert.throws(() => validateStoredGoalLoop({ ...empty, enabled: true, state: 'off' }), { code: 'desktop_sessions_invalid' });
  assert.throws(() => validateStoredGoalLoop({ ...empty, maxTurns: 51, state: 'off' }), { code: 'desktop_sessions_invalid' });
  for (const body of [null, [], {}, { enabled: 'yes' }, { maxTurns: 0 }, { maxTurns: 51 },
    { maxTurns: 1.5 }, { enabled: true, extra: true }]) {
    assert.throws(() => applyGoalLoopPatch(empty, body, 10), { code: 'desktop_goal_loop_invalid' });
  }
  const armed = applyGoalLoopPatch(empty, { enabled: true, maxTurns: 3 }, 10);
  assert.equal(armed.enabled, true);
  assert.equal(armed.state, 'armed');
  assert.equal(armed.reason, 'armed');
  assert.equal(armed.maxTurns, 3);
  assert.equal(armed.updatedAt, 10);
  const disabled = applyGoalLoopPatch(armed, { enabled: false }, 11);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.state, 'off');
  assert.equal(disabled.reason, 'operator_stopped');
  const atLimit = validateStoredGoalLoop({
    ...armed, turnsUsed: 3, state: 'limit_reached', reason: 'max_turns', goalId: 'goal_1',
  });
  const raised = applyGoalLoopPatch(atLimit, { maxTurns: 4 }, 12);
  assert.equal(raised.state, 'armed');
  assert.equal(raised.reason, 'armed');
  assert.equal(raised.maxTurns, 4);
  assert.equal(raised.turnsUsed, 3);

  const loop = { enabled: true, maxTurns: 3, turnsUsed: 0, goalId: 'goal_1' };
  const continuing = decideGoalLoop({ loop, goal: activeGoal(), outcome: 'completed' });
  assert.deepEqual(continuing, {
    state: 'continuing', reason: 'continuation_ready', shouldContinue: true, turnsUsed: 1, goalId: 'goal_1',
  });
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'incomplete' }).shouldContinue, true);
  assert.deepEqual(decideGoalLoop({ loop, goal: activeGoal('goal_1', 'completed'), outcome: 'completed' }), {
    state: 'complete', reason: 'goal_completed', shouldContinue: false, turnsUsed: 0, goalId: 'goal_1',
  });
  assert.equal(decideGoalLoop({ loop, goal: activeGoal('goal_1', 'blocked'), outcome: 'completed' }).reason, 'goal_blocked');
  assert.equal(decideGoalLoop({ loop, goal: null, outcome: 'completed' }).reason, 'goal_cleared');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'cancelled' }).reason, 'turn_cancelled');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'failed' }).reason, 'turn_failed');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'blocked' }).reason, 'turn_blocked');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'needs_input' }).reason, 'turn_needs_input');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'completed', waitingCount: 1 }).reason, 'operator_waiting');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'completed', queued: true }).reason, 'queued_message');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'completed', busy: true }).reason, 'session_busy');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'completed', archived: true }).reason, 'session_archived');
  assert.equal(decideGoalLoop({ loop, goal: activeGoal(), outcome: null }).reason, 'no_turn_outcome');
  assert.deepEqual(decideGoalLoop({ loop, goal: activeGoal(), outcome: 'completed' }), continuing);
  const limited = decideGoalLoop({ loop: { ...loop, turnsUsed: 3 }, goal: activeGoal(), outcome: 'completed' });
  assert.equal(limited.state, 'limit_reached');
  assert.equal(limited.reason, 'max_turns');
  assert.equal(limited.shouldContinue, false);
  const replaced = decideGoalLoop({
    loop: { ...loop, goalId: 'goal_old', turnsUsed: 3 }, goal: activeGoal('goal_new'), outcome: 'completed',
  });
  assert.equal(replaced.turnsUsed, 1);
  assert.equal(decideGoalLoop({ loop: { ...loop, enabled: false }, goal: activeGoal(), outcome: 'completed' }).state, 'off');

  const prompt = buildContinuationPrompt('  Ship the report.  ', 2, 5);
  assert.match(prompt, /Goal: Ship the report\./u);
  assert.match(prompt, /Continuation 2 of 5\./u);
  assert.equal(normalizeGoalLoopError({ code: 'busy', message: ' line\nnext ' }), 'busy: line next');
});

test('goal loop endpoints enforce auth and bounds, persist across restart, and publish events', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths);
  const created = await first.api('POST', '/api/sessions', { destination: { kind: 'chats' } });
  const sessionId = created.value.session.id;
  assert.equal(created.value.session.goalLoop.enabled, false);
  const unauthenticated = await fetch(`${first.base}/api/sessions/${sessionId}/goal-loop`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await first.api('PATCH', `/api/sessions/${sessionId}/goal-loop`, {})).status, 405);
  assert.equal((await first.api('GET', '/api/sessions/ses_missing/goal-loop')).status, 404);
  const missingWrite = await first.api('PUT', '/api/sessions/ses_missing/goal-loop', { enabled: true });
  assert.equal(missingWrite.status, 404);
  assert.equal(missingWrite.value.error.code, 'desktop_session_missing');
  for (const body of [{}, { enabled: 'yes' }, { maxTurns: 0 }, { maxTurns: 51 }, { maxTurns: 1.5 },
    { enabled: true, extra: true }]) {
    const response = await first.api('PUT', `/api/sessions/${sessionId}/goal-loop`, body);
    assert.equal(response.status, 400);
    assert.equal(response.value.error.code, 'desktop_goal_loop_invalid');
  }
  const tooLarge = await first.api('PUT', `/api/sessions/${sessionId}/goal-loop`, { enabled: true, padding: 'x'.repeat(5000) });
  assert.equal(tooLarge.status, 413);
  const initial = await first.api('GET', `/api/sessions/${sessionId}/goal-loop`);
  assert.equal(initial.value.goalLoop.maxTurns, 10);
  const enabled = await first.api('PUT', `/api/sessions/${sessionId}/goal-loop`, { enabled: true, maxTurns: 3 });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.value.goalLoop.enabled, true);
  assert.equal(enabled.value.goalLoop.state, 'armed');
  assert.equal(enabled.value.goalLoop.reason, 'armed');
  assert.equal(enabled.value.goalLoop.maxTurns, 3);
  assert.equal(enabled.value.session.goalLoop.enabled, true);
  const loopEvent = first.service.eventBus.events.findLast((event) => event.type === 'goal.loop.changed');
  assert.equal(loopEvent.sessionId, sessionId);
  assert.equal(loopEvent.goalLoop.enabled, true);
  const stored = JSON.parse(await readFile(paths.desktopSessions, 'utf8'));
  assert.equal(stored.sessions[0].goalLoop.enabled, true);
  assert.equal(stored.sessions[0].goalLoop.maxTurns, 3);
  const raised = await first.api('PUT', `/api/sessions/${sessionId}/goal-loop`, { maxTurns: 4 });
  assert.equal(raised.value.goalLoop.maxTurns, 4);
  assert.equal(raised.value.goalLoop.enabled, true);
  await first.service.close();
  const second = await connect(t, paths);
  const persisted = await second.api('GET', `/api/sessions/${sessionId}/goal-loop`);
  assert.equal(persisted.value.goalLoop.enabled, true);
  assert.equal(persisted.value.goalLoop.maxTurns, 4);
  assert.equal(persisted.value.goalLoop.state, 'armed');
  const stopped = await second.api('PUT', `/api/sessions/${sessionId}/goal-loop`, { enabled: false });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.value.goalLoop.enabled, false);
  assert.equal(stopped.value.goalLoop.state, 'off');
  assert.equal(stopped.value.goalLoop.reason, 'operator_stopped');
});

test('goal loop continues after a turn and stops when the durable goal completes', async (t) => {
  const { paths } = await createPaths(t);
  const gate = gatedProvider();
  const fx = await connect(t, paths, gate.providerFactory);
  const created = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, goal: 'Ship the fixture report',
  });
  const sessionId = created.value.session.id;
  const enabled = await fx.api('PUT', `/api/sessions/${sessionId}/goal-loop`, { enabled: true, maxTurns: 3 });
  assert.equal(enabled.status, 200);
  const prompt = await fx.api('POST', `/api/sessions/${sessionId}/prompt`, { content: 'Start the report' });
  assert.equal(prompt.status, 202);
  await waitFor(() => gate.started.includes(1));
  gate.release(1);
  await waitFor(() => gate.started.includes(2));
  const during = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(during.value.turns.length, 2);
  assert.match(during.value.turns[1].prompt.content, /Continue toward the active durable goal\./u);
  assert.match(during.value.turns[1].prompt.content, /Goal: Ship the fixture report/u);
  assert.match(during.value.turns[1].prompt.content, /Continuation 1 of 3\./u);
  assert.equal(during.value.session.goalLoop.state, 'continuing');
  assert.equal(during.value.session.goalLoop.turnsUsed, 1);
  assert.ok(during.value.session.goalLoop.goalId);
  const completed = await fx.api('POST', `/api/sessions/${sessionId}/work/goal/complete`, {
    evidence: 'Report finished.',
  });
  assert.equal(completed.status, 200);
  gate.release(2);
  const settled = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    const loop = messages.value.session.goalLoop;
    return messages.value.session.status === 'idle' && loop.state === 'complete' ? messages.value : null;
  });
  assert.equal(settled.session.goalLoop.reason, 'goal_completed');
  assert.equal(settled.session.goalLoop.turnsUsed, 0);
  assert.equal(settled.turns.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(gate.calls(), 2);
  const after = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(after.value.turns.length, 2);
});

test('goal loop stops at the turn budget', async (t) => {
  const { paths } = await createPaths(t);
  const gate = gatedProvider();
  const fx = await connect(t, paths, gate.providerFactory);
  const created = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, goal: 'Ship the fixture report',
  });
  const sessionId = created.value.session.id;
  await fx.api('PUT', `/api/sessions/${sessionId}/goal-loop`, { enabled: true, maxTurns: 1 });
  await fx.api('POST', `/api/sessions/${sessionId}/prompt`, { content: 'Start the report' });
  await waitFor(() => gate.started.includes(1));
  gate.release(1);
  await waitFor(() => gate.started.includes(2));
  gate.release(2);
  const limited = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    const loop = messages.value.session.goalLoop;
    return messages.value.session.status === 'idle' && loop.state === 'limit_reached' ? messages.value : null;
  });
  assert.equal(limited.session.goalLoop.reason, 'max_turns');
  assert.equal(limited.session.goalLoop.turnsUsed, 1);
  assert.equal(limited.turns.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(gate.calls(), 2);
});

test('goal loop stops after cancellation and after a needs-input turn', async (t) => {
  const { paths } = await createPaths(t);
  const gate = gatedProvider();
  const fx = await connect(t, paths, gate.providerFactory);
  const created = await fx.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, goal: 'Ship the fixture report',
  });
  const sessionId = created.value.session.id;
  await fx.api('PUT', `/api/sessions/${sessionId}/goal-loop`, { enabled: true, maxTurns: 3 });
  await fx.api('POST', `/api/sessions/${sessionId}/prompt`, { content: 'Start the report' });
  await waitFor(() => gate.started.includes(1));
  const interrupted = await fx.api('POST', `/api/sessions/${sessionId}/interrupt`);
  assert.equal(interrupted.status, 200);
  gate.release(1);
  const cancelled = await waitFor(async () => {
    const messages = await fx.api('GET', `/api/sessions/${sessionId}/messages`);
    const last = messages.value.turns.at(-1);
    const loop = messages.value.session.goalLoop;
    return messages.value.session.status === 'idle' && last?.outcome?.outcome === 'cancelled'
      && loop.state === 'stopped' ? messages.value : null;
  });
  assert.equal(cancelled.session.goalLoop.reason, 'turn_cancelled');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(gate.calls(), 1);

  const waitingPaths = await createPaths(t, 'nna-desktop-goal-wait-');
  let waitingCalls = 0;
  const waitingProvider = () => ({
    async *stream() {
      waitingCalls += 1;
      yield { type: 'text', text: 'Which channel should I use?' };
      yield { type: 'terminal' };
    },
  });
  const waitingFx = await connect(t, waitingPaths.paths, waitingProvider);
  const waitingCreated = await waitingFx.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, goal: 'Ship the fixture report',
  });
  const waitingId = waitingCreated.value.session.id;
  await waitingFx.api('PUT', `/api/sessions/${waitingId}/goal-loop`, { enabled: true, maxTurns: 3 });
  await waitingFx.api('POST', `/api/sessions/${waitingId}/prompt`, { content: 'Start the report' });
  const waiting = await waitFor(async () => {
    const messages = await waitingFx.api('GET', `/api/sessions/${waitingId}/messages`);
    const loop = messages.value.session.goalLoop;
    return messages.value.session.status === 'idle' && loop.state === 'waiting' ? messages.value : null;
  });
  assert.equal(waiting.session.goalLoop.reason, 'turn_needs_input');
  assert.equal(waiting.turns.at(-1).outcome.outcome, 'needs_input');
  assert.equal(waitingCalls, 1);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(waitingCalls, 1);
});

test('goal loop recovers a pending turn evaluation after restart and preserves completion', async (t) => {
  const { paths } = await createPaths(t);
  const first = await connect(t, paths, replyProvider('First reply.'));
  const created = await first.api('POST', '/api/sessions', {
    destination: { kind: 'chats' }, goal: 'Ship the fixture report',
  });
  const sessionId = created.value.session.id;
  await first.api('POST', `/api/sessions/${sessionId}/prompt`, { content: 'Start the report' });
  await waitFor(async () => {
    const messages = await first.api('GET', `/api/sessions/${sessionId}/messages`);
    return messages.value.session.status === 'idle' && messages.value.turns.length === 1 ? messages.value : null;
  });
  await first.service.close();
  const stored = JSON.parse(await readFile(paths.desktopSessions, 'utf8'));
  const record = stored.sessions.find((item) => item.id === sessionId);
  record.goalLoop = {
    enabled: true, maxTurns: 2, turnsUsed: 0, state: 'armed', reason: 'armed',
    goalId: null, lastTurnId: null, lastError: null, updatedAt: Date.now(),
  };
  await writeFile(paths.desktopSessions, JSON.stringify(stored, null, 2));

  const gate = gatedProvider();
  const second = await connect(t, paths, gate.providerFactory);
  await second.service.goalLoop.recovery;
  await waitFor(() => gate.started.includes(1));
  const recovered = await second.api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(recovered.value.turns.length, 2);
  assert.match(recovered.value.turns[1].prompt.content, /Continuation 1 of 2\./u);
  assert.equal(recovered.value.session.goalLoop.turnsUsed, 1);
  await second.api('POST', `/api/sessions/${sessionId}/work/goal/complete`, { evidence: 'Done.' });
  gate.release(1);
  const completed = await waitFor(async () => {
    const messages = await second.api('GET', `/api/sessions/${sessionId}/messages`);
    const loop = messages.value.session.goalLoop;
    return messages.value.session.status === 'idle' && loop.state === 'complete' ? messages.value : null;
  });
  assert.equal(completed.session.goalLoop.reason, 'goal_completed');
  await second.service.close();

  const auto = gatedProvider();
  const third = await connect(t, paths, auto.providerFactory);
  await third.service.goalLoop.recovery;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(auto.calls(), 0);
  const after = await third.api('GET', `/api/sessions/${sessionId}/messages`);
  assert.equal(after.value.turns.length, 2);
});

test('legacy sessions load an off goal loop and corrupt stored loop state fails closed', async (t) => {
  const root = await createScratch('nna-desktop-goal-legacy-');
  t.after(() => disposeScratch(root));
  const sessionsPath = join(root, 'sessions.json');
  await writeFile(sessionsPath, JSON.stringify({
    version: 1,
    sessions: [{
      id: 'ses_old', title: 'Legacy chat', destination: { kind: 'chats' }, directory: root,
      model: null, reviewPosture: 'auto-review', workState: 'open', activeAt: null, archivedAt: null,
      draft: false, parentSessionId: null, createdAt: 1, updatedAt: 2, lastActivityAt: 3,
    }],
  }));
  const store = await new DesktopSessionStore({ sessionsPath, trashRoot: join(root, 'trash') }).initialize();
  assert.deepEqual(store.get('ses_old').goalLoop, defaultGoalLoop());
  await writeFile(sessionsPath, JSON.stringify({
    version: 1,
    sessions: [{
      id: 'ses_bad', title: 'Bad loop', destination: { kind: 'chats' }, directory: root,
      model: null, reviewPosture: 'auto-review', workState: 'open', activeAt: null, archivedAt: null,
      goalLoop: { enabled: true }, draft: false, parentSessionId: null,
      createdAt: 1, updatedAt: 2, lastActivityAt: 3,
    }],
  }));
  await assert.rejects(
    () => new DesktopSessionStore({ sessionsPath, trashRoot: join(root, 'trash') }).initialize(),
    { code: 'desktop_sessions_invalid' },
  );
});

test('client goal loop actions map to the endpoint, update session state, and report failures', async () => {
  const prior = {
    sessions: state.sessions, selectedId: state.selectedId, view: state.view,
    sessionData: state.sessionData, contextPopoverOpen: state.contextPopoverOpen, newSession: state.newSession,
  };
  const calls = [];
  const toasts = [];
  let rendered = 0;
  const actions = { toast: (message, tone = 'neutral') => toasts.push({ message, tone }) };
  const initial = {
    id: 'ses_loop', title: 'Loop', destination: { kind: 'chats' }, workState: 'open',
    goalLoop: { ...defaultGoalLoop(), updatedAt: 1 },
  };
  state.sessions = [initial];
  state.selectedId = 'ses_loop';
  state.view = 'context';
  state.newSession = null;
  state.contextPopoverOpen = false;
  state.sessionData = new Map();
  const app = {
    state,
    api: {
      async put(path, body) {
        calls.push(['put', path, body]);
        if (body.maxTurns === 99) throw new Error('goal loop write failed');
        const priorLoop = state.sessions[0].goalLoop;
        const nextLoop = body.enabled === false
          ? { ...priorLoop, enabled: false, state: 'off', reason: 'operator_stopped', updatedAt: 2 }
          : body.enabled === true
            ? { ...priorLoop, enabled: true, state: 'armed', reason: 'armed', turnsUsed: 0, maxTurns: body.maxTurns ?? priorLoop.maxTurns, updatedAt: 2 }
            : { ...priorLoop, maxTurns: body.maxTurns ?? priorLoop.maxTurns, updatedAt: 2 };
        return { session: { ...state.sessions[0], goalLoop: nextLoop }, goalLoop: nextLoop };
      },
    },
    actions,
    renderCenterView: () => { rendered += 1; },
    renderTopbar: () => { rendered += 1; },
    renderPopover: () => { rendered += 1; },
  };
  installWorkActions(app, actions);
  try {
    const enabled = await actions.setGoalLoop('ses_loop', { enabled: true, maxTurns: 3 });
    assert.equal(enabled.enabled, true);
    assert.deepEqual(calls.at(-1), ['put', '/api/sessions/ses_loop/goal-loop', { enabled: true, maxTurns: 3 }]);
    assert.equal(state.sessions[0].goalLoop.state, 'armed');
    assert.equal(state.sessions[0].goalLoop.maxTurns, 3);
    assert.deepEqual(toasts.at(-1), { message: 'Goal loop enabled.', tone: 'neutral' });
    const updated = await actions.setGoalLoop('ses_loop', { maxTurns: 5 });
    assert.equal(updated.maxTurns, 5);
    assert.deepEqual(toasts.at(-1), { message: 'Goal loop updated.', tone: 'neutral' });
    const stopped = await actions.stopGoalLoop('ses_loop');
    assert.equal(stopped.enabled, false);
    assert.deepEqual(calls.at(-1), ['put', '/api/sessions/ses_loop/goal-loop', { enabled: false }]);
    assert.deepEqual(toasts.at(-1), { message: 'Goal loop stopped.', tone: 'neutral' });
    await actions.setGoalLoop('ses_loop', { maxTurns: 99 });
    assert.deepEqual(toasts.at(-1), { message: 'goal loop write failed', tone: 'error' });
    assert.ok(rendered > 0);
    assert.equal(goalLoopStateLabel({ enabled: false, state: 'off', reason: 'operator_stopped' }), 'Stopped');
    assert.equal(goalLoopStateLabel({ enabled: true, state: 'armed', reason: 'armed' }), 'Armed');
    assert.equal(goalLoopStateLabel({ enabled: true, state: 'continuing', reason: 'continuation_ready' }), 'Continuing');
    assert.equal(goalLoopStateLabel({ enabled: true, state: 'waiting', reason: 'turn_needs_input' }), 'Waiting for your input');
    assert.equal(goalLoopStateLabel({ enabled: true, state: 'limit_reached', reason: 'max_turns' }), 'Continuation limit reached');
    assert.equal(goalLoopStateLabel({ enabled: true, state: 'complete', reason: 'goal_completed' }), 'Goal complete');
    assert.equal(goalLoopStateLabel({ enabled: true, state: 'stopped', reason: 'dispatch_failed' }), 'Continuation failed');
    assert.equal(goalLoopTone({ enabled: true, state: 'continuing', reason: 'continuation_ready' }), 'success');
    assert.equal(goalLoopTone({ enabled: true, state: 'waiting', reason: 'turn_needs_input' }), 'warning');
    assert.equal(goalLoopTone({ enabled: true, state: 'stopped', reason: 'dispatch_failed' }), 'error');
  } finally {
    state.sessions = prior.sessions;
    state.selectedId = prior.selectedId;
    state.view = prior.view;
    state.sessionData = prior.sessionData;
    state.contextPopoverOpen = prior.contextPopoverOpen;
    state.newSession = prior.newSession;
  }
});
