// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionEngine } from '../../engine.js';
import { CanonicalIngress } from '../../ingress.js';
import { ContractError, newId } from '../../ids.js';
import { resolveManifest } from '../../config.js';
import { InteractivePermissionBroker } from '../../permission-broker.js';
import { QuestionBroker } from '../../question-broker.js';
import { withPrimaryRoute } from '../../provider/route-configuration.js';
import { IntegrationAttachmentUploads } from '../../integration-attachment-uploads.js';
import { resolveForkBoundary, forkPrefixRecords } from '../../persistence/fork-records.js';
import { integrationContextObservation } from '../../integration-context-observation.js';
import { runtimeHookRoots, runtimeSkillRoots } from '../../startup-configuration.js';
import { projectTranscript } from './transcript.js';
import { addWorkTask, notifyGoalLoop, readWork, runGoalAction, updateWorkTask, writeGoal } from './session-goals.js';
import { autoTitle, hasConnection } from './session-inspect.js';
import { applyTimelineRevert, applyTimelineUnrevert, defaultForkBoundary } from './session-timeline.js';
import { createChatDirectory, moveArtifactsToTrash, restoreArtifactsFromTrash } from './session-host-files.js';
import { contextInfo, contextSources, discardAttachment, mcpStatus, recordedChanges, recordedDiff, sessionSkills, trajectory } from './session-host-queries.js';
import { createSessionWorktree, removeSessionWorktree, sessionWorktreeInfo } from './session-worktrees.js';
import { waitForTurnIdle } from './session-turn-wait.js';
import { leadControlFor } from './lead-delegation.js';
import { applySessionRolePolicy } from '../../session-roles.js';

const DEFAULT_HOT_ENGINES = 12;
const HARD_HOT_LIMIT = 64;
const MAX_WAITING_META = 128;

export class DesktopSessionHost {
  #contexts = new Map();
  #creating = new Map();
  #pendingForks = new Map();
  #closed = false;
  constructor(options) {
    this.paths = options.paths;
    this.sessions = options.sessions;
    this.projects = options.projects;
    this.manifestPath = options.manifestPath;
    this.eventBus = options.eventBus;
    this.providerFactory = options.providerFactory;
    this.semanticReviewer = options.semanticReviewer;
    this.secretBroker = options.secretBroker;
    this.engineClass = options.engineClass ?? SessionEngine;
    this.maxHot = options.maxHot ?? DEFAULT_HOT_ENGINES;
    this.uploads = new IntegrationAttachmentUploads();
    this.pendingForks = [];
    this.messageQueue = null;
    this.goalLoopRunner = null;
    this.attention = null;
    this.sessionCreator = options.sessionCreator ?? null;
  }
  setMessageQueue(messageQueue) {
    this.messageQueue = messageQueue;
    return this;
  }
  setGoalLoopRunner(goalLoopRunner) {
    this.goalLoopRunner = goalLoopRunner;
    return this;
  }
  setAttention(attention) {
    this.attention = attention;
    return this;
  }
  list() {
    return this.sessions.list().map((session) => this.describe(session));
  }
  describe(session) {
    const ctx = this.#contexts.get(session.id);
    return {
      ...session,
      status: ctx ? this.#statusOf(ctx) : 'idle',
      waiting: ctx ? ctx.waiting : [],
      contextUsage: ctx?.contextUsage ?? null,
    };
  }
  detail(sessionId) {
    return this.describe(this.sessions.get(sessionId));
  }
  markActive(sessionId) {
    const session = this.sessions.get(sessionId);
    return session.activeAt !== null ? this.describe(session) : this.#patchSession(sessionId, { activeAt: Date.now() });
  }
  async messages(sessionId) {
    const ctx = await this.ensureContext(sessionId);
    const session = this.sessions.get(sessionId);
    const activeTurnId = ctx.engine.active && !ctx.engine.active.finalized ? ctx.engine.active.turnId : null;
    const queue = this.messageQueue ? this.messageQueue.snapshot(sessionId) : { sessionId, items: [] };
    return {
      transcript: ctx.engine.transcript,
      turns: projectTranscript(ctx.engine.transcript, ctx.engine.latestTurnOutcome, activeTurnId),
      outcome: ctx.engine.latestTurnOutcome ?? null,
      session: this.describe(session),
      waiting: ctx.waiting,
      queue,
    };
  }
  async transcriptUpdated(sessionId) {
    const ctx = await this.ensureContext(sessionId);
    const activeTurnId = ctx.engine.active && !ctx.engine.active.finalized ? ctx.engine.active.turnId : null;
    return projectTranscript(ctx.engine.transcript, ctx.engine.latestTurnOutcome, activeTurnId);
  }
  waitForTurnIdle = (sessionId, timeoutMs = 30_000) => waitForTurnIdle(this.#contexts.get(sessionId), timeoutMs, (item) => this.#isIdle(item));
  async submitPrompt(sessionId, input) {
    const ctx = await this.ensureContext(sessionId);
    this.#assertIdle(ctx, 'desktop_session_busy', 'session is busy; wait for the active turn');
    const content = typeof input?.content === 'string' ? input.content : '';
    if (!content.trim()) throw new ContractError('desktop_prompt_invalid', 'prompt content is required');
    const attachments = Array.isArray(input.attachments) ? input.attachments : undefined;
    const requestId = typeof input.requestId === 'string' && input.requestId ? input.requestId : newId('desktop_prompt');
    const command = {
      version: '1.0',
      type: 'submit',
      request_id: requestId,
      content,
      ...(attachments?.length ? { attachments } : {}),
    };
    const session = this.sessions.get(sessionId);
    const title = session.title === 'New chat' && session.draft ? autoTitle(content) : session.title;
    await this.sessions.patch(sessionId, { draft: false, title, lastActivityAt: Date.now() });
    const started = ctx.ingress.start(command, 'local-operator');
    if (started.duplicate) return { accepted: false, duplicate: true, request_id: requestId };
    ctx.busyOperation = started.operation;
    this.attention?.turnStarted(sessionId);
    started.operation.then(
      (result) => this.#afterTurn(ctx, result),
      (error) => this.#afterTurnError(ctx, error),
    );
    this.#publishState(ctx, true);
    return { accepted: true, request_id: requestId };
  }
  async steer(sessionId, content) {
    const ctx = await this.ensureContext(sessionId);
    if (typeof content !== 'string' || !content.trim()) {
      throw new ContractError('desktop_steer_invalid', 'steering content is required');
    }
    const command = { version: '1.0', type: 'steer', request_id: newId('desktop_steer'), content };
    const result = await ctx.ingress.submit(command, 'local-operator');
    this.#publishState(ctx, false);
    return result;
  }
  async interrupt(sessionId) {
    const ctx = await this.ensureContext(sessionId);
    const command = { version: '1.0', type: 'cancel', request_id: newId('desktop_cancel') };
    const result = await ctx.ingress.submit(command, 'local-operator');
    return result;
  }
  async decidePermission(sessionId, token, body) {
    const ctx = await this.ensureContext(sessionId);
    const meta = ctx.permissionMeta.get(token);
    const command = {
      version: '1.0',
      type: 'permission_decision',
      request_id: newId('desktop_permission'),
      permission_token: token,
      tool_request_id: typeof body?.tool_request_id === 'string' ? body.tool_request_id : meta?.tool_request_id,
      choice: body?.choice,
    };
    const result = await ctx.ingress.submit(command, 'local-operator');
    this.#publishState(ctx, false);
    return result;
  }
  async answerQuestion(sessionId, token, answers) {
    const ctx = await this.ensureContext(sessionId);
    const command = {
      version: '1.0',
      type: 'question_response',
      request_id: newId('desktop_question'),
      question_token: token,
      answers,
    };
    const result = await ctx.ingress.submit(command, 'local-operator');
    this.#publishState(ctx, false);
    return result;
  }
  async declineQuestion(sessionId, token, reason = 'dismissed') {
    const ctx = await this.ensureContext(sessionId);
    const command = {
      version: '1.0',
      type: 'question_decline',
      request_id: newId('desktop_question_decline'),
      question_token: token,
      reason,
    };
    const result = await ctx.ingress.submit(command, 'local-operator');
    this.#publishState(ctx, false);
    return result;
  }
  async uploadAttachment(sessionId, input) {
    const ctx = await this.ensureContext(sessionId);
    if (ctx.engine.config?.attachments?.enabled !== true) {
      throw new ContractError('attachments_disabled', 'attachments are disabled in provider configuration');
    }
    return this.uploads.upload(sessionId, 'local-operator', input, ctx.engine.config.attachments.maxBytes);
  }
  async setModel(sessionId, model) {
    const ctx = this.#contexts.get(sessionId);
    if (ctx) {
      this.#assertIdle(ctx, 'desktop_session_busy', 'model can change only while the session is idle');
      await this.#evict(sessionId);
    }
    return this.#patchSession(sessionId, { model });
  }

  async setDestination(sessionId, destination) {
    const session = this.sessions.get(sessionId);
    if (session.worktree) {
      throw new ContractError('desktop_worktree_locked', 'destination cannot change while a worktree is attached');
    }
    if (!session.draft) {
      throw new ContractError('desktop_destination_locked', 'destination can change only before the first prompt');
    }
    let directory;
    if (destination.kind === 'chats') {
      directory = await createChatDirectory(this.paths, sessionId);
    } else {
      const project = this.projects.get(destination.projectId);
      directory = project.directory;
    }
    const ctx = this.#contexts.get(sessionId);
    if (ctx) {
      this.#assertIdle(ctx, 'desktop_session_busy', 'session is busy');
      await this.#evict(sessionId);
    }
    return this.#patchSession(sessionId, { destination, directory });
  }

  async setReviewPosture(sessionId, posture) {
    const ctx = this.#contexts.get(sessionId);
    if (ctx) {
      this.#assertIdle(ctx, 'desktop_session_busy', 'review posture can change only while the session is idle');
      ctx.engine.reviewPosture = posture;
    }
    return this.#patchSession(sessionId, { reviewPosture: posture });
  }
  async rename(sessionId, title) {
    return this.#patchSession(sessionId, { title });
  }
  async archive(sessionId, archived) {
    return this.#patchSession(sessionId, { archivedAt: archived ? Date.now() : null });
  }

  async setDone(sessionId, done) {
    return this.#patchSession(sessionId, { workState: done ? 'done' : 'open' });
  }

  async track(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session.destination?.kind !== 'project') {
      throw new ContractError('desktop_track_invalid', 'only project conversations can be tracked as Active');
    }
    return this.#patchSession(sessionId, { workState: 'open', activeAt: Date.now() });
  }

  async pin(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session.pinnedAt !== null) return this.describe(session);
    return this.#patchSession(sessionId, { pinnedAt: Date.now() });
  }
  async unpin(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session.pinnedAt === null) return this.describe(session);
    return this.#patchSession(sessionId, { pinnedAt: null });
  }
  async setFolder(sessionId, folderId) {
    const session = this.sessions.get(sessionId);
    return session.folderId === folderId ? this.describe(session) : this.#patchSession(sessionId, { folderId });
  }
  async clearFolder(folderId) {
    const assigned = this.sessions.list().filter((session) => session.folderId === folderId);
    return Promise.all(assigned.map((session) => this.#patchSession(session.id, { folderId: null })));
  }

  async deleteSession(sessionId) {
    const session = this.sessions.get(sessionId);
    const ctx = this.#contexts.get(sessionId);
    if (ctx) {
      this.#assertIdle(ctx, 'desktop_session_busy', 'session is busy and cannot be deleted');
      await this.#evict(sessionId);
    }
    await this.messageQueue?.clearSession(sessionId).catch(() => undefined);
    await moveArtifactsToTrash(this.paths, sessionId);
    const record = await this.sessions.removeToTrash(sessionId);
    this.uploads.clearSession(sessionId);
    this.eventBus.publish('session.deleted', { sessionId, session: record.session, deletedAt: record.deletedAt });
    return record;
  }

  async listTrash() {
    const records = await this.sessions.listTrash();
    return records.map((record) => ({
      id: record.session.id,
      deletedAt: record.deletedAt,
      session: record.session,
    }));
  }

  async restoreTrash(sessionId) {
    const session = await this.sessions.restoreFromTrash(sessionId);
    await restoreArtifactsFromTrash(this.paths, this.sessions, sessionId);
    const described = this.describe(session);
    this.eventBus.publish('session.created', { sessionId, session: described });
    return described;
  }

  async compact(sessionId) {
    const ctx = await this.ensureContext(sessionId);
    this.#assertIdle(ctx, 'compaction_busy', 'wait for the active turn before compacting');
    const result = await ctx.engine.compactConversation();
    this.eventBus.publish('transcript.invalidated', { sessionId });
    this.#publishState(ctx, false);
    return { omitted: result.omitted, retained: result.retained, reduced: result.reduced };
  }

  async fork(sessionId, body = {}) {
    const ctx = await this.ensureContext(sessionId);
    this.#assertIdle(ctx, 'desktop_session_busy', 'session is busy and cannot be forked');
    const parent = this.sessions.get(sessionId);
    const boundary = typeof body.messageID === 'string' && body.messageID
      ? body.messageID : defaultForkBoundary(ctx.engine.transcript, sessionId);
    const { turnId, messageId } = resolveForkBoundary(ctx.engine.transcript, sessionId, boundary);
    if (!ctx.engine.store) throw new ContractError('desktop_fork_unavailable', 'session journal is unavailable');
    const { records } = await ctx.engine.store.readRecords();
    const prefix = forkPrefixRecords(records, turnId);
    const childId = newId('ses');
    const directory = parent.destination.kind === 'chats'
      ? await createChatDirectory(this.paths, childId) : parent.directory;
    const session = await this.sessions.create({
      id: childId,
      title: `${parent.title} (fork)`.slice(0, 200),
      destination: parent.destination,
      directory,
      model: parent.model,
      reviewPosture: parent.reviewPosture,
      parentSessionId: sessionId,
    });
    this.#pendingForks.set(childId, {
      records: prefix,
      sourceSessionId: sessionId,
      boundaryMessageId: messageId,
    });
    try {
      await this.ensureContext(childId);
    } catch (error) {
      this.#pendingForks.delete(childId);
      await this.sessions.removeToTrash(childId).catch(() => undefined);
      throw error;
    }
    const described = this.describe(session);
    this.eventBus.publish('session.created', { sessionId: childId, session: described });
    return described;
  }

  async revert(sessionId, body) {
    const result = await applyTimelineRevert(this, sessionId, body);
    this.eventBus.publish('transcript.invalidated', { sessionId });
    this.#publishState(this.#contexts.get(sessionId), false);
    return result;
  }

  async unrevert(sessionId) {
    const result = await applyTimelineUnrevert(this, sessionId);
    this.eventBus.publish('transcript.invalidated', { sessionId });
    this.#publishState(this.#contexts.get(sessionId), false);
    return result;
  }

  work = (sessionId) => readWork(this, sessionId);
  setGoal = (sessionId, objective) => writeGoal(this, sessionId, objective);
  addTask = (sessionId, title) => addWorkTask(this, sessionId, title);
  updateTask = (sessionId, taskId, status, detail) => updateWorkTask(this, sessionId, taskId, status, detail);
  goalAction = (sessionId, action, body = {}) => runGoalAction(this, sessionId, action, body);
  skills = (sessionId) => sessionSkills(this, sessionId);
  recordedChanges = (sessionId) => recordedChanges(this, sessionId);
  recordedDiff = (sessionId, path = null) => recordedDiff(this, sessionId, path);
  contextInfo = (sessionId) => contextInfo(this, sessionId);
  contextSources = (sessionId) => contextSources(this, sessionId);
  trajectory = (sessionId, options = {}) => trajectory(this, sessionId, options);
  mcpStatus = (sessionId) => mcpStatus(this, sessionId);
  discardAttachment = (sessionId, uploadId) => discardAttachment(this, sessionId, uploadId);
  createWorktree = (sessionId, input = {}) => createSessionWorktree(this, sessionId, input);
  removeWorktree = (sessionId, options = {}) => removeSessionWorktree(this, sessionId, options);
  worktreeInfo = (sessionId) => sessionWorktreeInfo(this, sessionId);

  async evictIdleContext(sessionId, code, message) {
    const ctx = this.#contexts.get(sessionId);
    if (!ctx) return;
    this.#assertIdle(ctx, code, message);
    await this.#evict(sessionId);
  }

  async patchSessionMetadata(sessionId, changes) {
    return this.#patchSession(sessionId, changes);
  }

  async ensureContext(sessionId) {
    if (this.#closed) throw new ContractError('desktop_service_closed', 'desktop service is closed');
    const existing = this.#contexts.get(sessionId);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const pending = this.#creating.get(sessionId);
    if (pending) return pending;
    const creation = this.#createContext(sessionId);
    this.#creating.set(sessionId, creation);
    try {
      return await creation;
    } finally {
      this.#creating.delete(sessionId);
    }
  }

  invalidateIdleEngines() {
    const operations = [];
    for (const ctx of [...this.#contexts.values()]) {
      if (this.#isIdle(ctx)) operations.push(this.#evict(ctx.sessionId));
    }
    return Promise.allSettled(operations);
  }

  async shutdown() {
    this.#closed = true;
    await Promise.allSettled([...this.#creating.values()]);
    for (const ctx of [...this.#contexts.values()]) {
      await this.#evict(ctx.sessionId).catch(() => undefined);
    }
    this.uploads.clear();
  }

  async #createContext(sessionId) {
    const session = this.sessions.get(sessionId);
    await this.#evictForCapacity(sessionId);
    const config = await this.#configFor(session);
    const ctx = {
      sessionId,
      engine: null,
      ingress: null,
      waiting: [],
      stateSignature: '',
      permissionMeta: new Map(),
      contextUsage: null,
      lastUsedAt: Date.now(),
      busyOperation: null,
    };
    let engine;
    const output = async (record) => this.#observeOutput(ctx, record);
    const permissionBroker = new InteractivePermissionBroker({ timeoutMs: null, output });
    const questionBroker = new QuestionBroker({
      output,
      emit: {
        settled: (pending, kind) => {
          void this.#observeOutput(ctx, {
            version: '1.0',
            type: 'question_settled',
            session_id: sessionId,
            question_token: pending.token,
            kind,
          }).catch(() => undefined);
        },
      },
    });
    const forkIngest = this.#pendingForks.get(sessionId) ?? null;
    engine = new this.engineClass({
      config,
      sessionId,
      surface: 'desktop',
      pinnedContext: session.contextPins ?? [],
      reviewPosture: session.reviewPosture,
      ...(session.role === 'lead' ? { leadControl: leadControlFor(this, sessionId) } : {}),
      storeRoot: this.paths.sessions,
      reviewerRoot: this.paths.reviewerLedger,
      dataPaths: this.paths,
      permissionBroker,
      questionBroker,
      providerFactory: this.providerFactory,
      semanticReviewer: this.semanticReviewer,
      secretBroker: this.secretBroker,
      hookRoot: this.paths.hooks,
      hookRoots: runtimeHookRoots(this.paths, {
        trusted: true,
        hookRoot: join(session.directory, '.nna', 'hooks'),
      }),
      skillRoots: runtimeSkillRoots(this.paths, {
        trusted: true,
        skillRoot: join(session.directory, '.nna', 'skills'),
      }),
      attachmentUploadRead: (uploadId, mimeType) => this.uploads.resolve(sessionId, uploadId, mimeType),
      output,
      emitContextStatus: true,
      ...(forkIngest ? { forkIngest } : {}),
    });
    ctx.engine = engine;
    ctx.ingress = new CanonicalIngress(engine, { interactive: true, questions: true });
    try {
      await engine.initialize();
    } catch (error) {
      await engine.shutdown({ request_id: newId('desktop_init_fail'), type: 'shutdown' }).catch(() => undefined);
      throw error;
    }
    this.#pendingForks.delete(sessionId);
    this.#contexts.set(sessionId, ctx);
    this.#syncWaiting(ctx);
    this.#publishState(ctx, true);
    this.messageQueue?.notifyIdle(sessionId);
    return ctx;
  }

  async #configFor(session) {
    let document;
    try {
      const source = await readFile(this.manifestPath, 'utf8');
      document = JSON.parse(source);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new ContractError('desktop_configuration_invalid', 'provider configuration could not be read');
      }
      document = { format_version: 1, persistence: 'durable', provider_setup: 'deferred' };
    }
    const baseDocument = { ...document, workspace_root: session.directory };
    let config = resolveManifest(baseDocument);
    if (session.model && hasConnection(config, session.model.providerId)) {
      try {
        const overridden = withPrimaryRoute(config, session.model.providerId, session.model.model);
        config = resolveManifest({ ...overridden.manifest, workspace_root: session.directory });
      } catch {
        config = resolveManifest(baseDocument);
      }
    }
    return applySessionRolePolicy(config, session.role);
  }

  async #observeOutput(ctx, record) {
    try {
      const sessionId = ctx.sessionId;
      this.eventBus.publish('engine.output', { sessionId, output: record });
      if (record.type === 'work_status' && record.work && typeof record.work === 'object') this.eventBus.publish('work.changed', { sessionId, work: record.work, action: record.action ?? null });
      const observed = integrationContextObservation(record);
      if (observed) ctx.contextUsage = observed;
      if (record.type === 'permission_prompt' && typeof record.permission_token === 'string') {
        ctx.permissionMeta.set(record.permission_token, { ...record, session_id: sessionId });
        if (ctx.permissionMeta.size > MAX_WAITING_META) ctx.permissionMeta.delete(ctx.permissionMeta.keys().next().value);
      }
      if (record.type === 'question_prompt' || record.type === 'question_settled'
        || record.type === 'permission_prompt' || record.type === 'tool_status'
        || record.type === 'turn_result' || record.type === 'state_status') {
        this.#syncWaiting(ctx);
        if (record.type === 'turn_result') {
          await this.sessions.patch(sessionId, { lastActivityAt: Date.now() }).catch(() => undefined);
          this.eventBus.publish('turn.completed', {
            sessionId,
            turnId: record.turn_id,
            outcome: record.outcome,
            requestId: record.request_id,
          });
          this.eventBus.publish('transcript.invalidated', { sessionId });
          this.attention?.turnSettled(sessionId, record.outcome);
        }
        this.#publishState(ctx, false);
      }
    } catch {
      // Why: display projection failure must never fail a governed engine turn.
    }
  }

  #syncWaiting(ctx) {
    if (!ctx.engine) return;
    const permissions = (ctx.engine.permissionBroker?.snapshot?.() ?? []).map((item) => {
      const meta = ctx.permissionMeta.get(item.token) ?? {};
      return {
        kind: 'permission',
        id: item.token,
        toolRequestId: item.requestId,
        tool: item.tool,
        action: meta.action ?? null,
        scope: meta.scope ?? null,
        effect: meta.effect ?? null,
        reversibility: meta.reversibility ?? null,
        risk: meta.risk ?? null,
        reasonCode: meta.reason_code ?? null,
        guidance: meta.guidance ?? null,
        arguments: meta.arguments ?? item.summary ?? null,
        choices: meta.choices ?? ['allow_once', 'allow_session', 'allow_workspace', 'deny', 'cancel'],
        expiresAt: item.expiresAt ?? null,
      };
    });
    const questions = (ctx.engine.questionBroker?.snapshot?.() ?? []).map((item) => ({
      kind: 'question',
      id: item.token,
      toolRequestId: item.tool_request_id,
      narrative: item.narrative,
      questions: item.questions,
      expiresAt: null,
    }));
    const waiting = [...permissions, ...questions];
    const signature = JSON.stringify(waiting);
    if (signature === JSON.stringify(ctx.waiting)) return;
    ctx.waiting = waiting;
    const activeTokens = new Set(permissions.map((item) => item.id));
    for (const token of [...ctx.permissionMeta.keys()]) {
      if (!activeTokens.has(token)) ctx.permissionMeta.delete(token);
    }
    this.eventBus.publish('waiting.changed', { sessionId: ctx.sessionId, waiting });
    this.attention?.onWaitingChanged(ctx.sessionId, waiting.length > 0);
  }

  #statusOf(ctx) {
    if (ctx.waiting.length > 0) return 'waiting';
    if (ctx.engine && !this.#isIdle(ctx)) return 'running';
    return 'idle';
  }

  #publishState(ctx, force) {
    if (!ctx.engine) return;
    this.#syncWaiting(ctx);
    const status = this.#statusOf(ctx);
    const signature = `${status}:${ctx.waiting.length}`;
    if (!force && signature === ctx.stateSignature) return;
    ctx.stateSignature = signature;
    let session = null;
    try {
      session = this.describe(this.sessions.get(ctx.sessionId));
    } catch {
      session = null;
    }
    this.eventBus.publish('session.updated', { sessionId: ctx.sessionId, session, status });
  }

  async #patchSession(sessionId, changes) {
    const session = await this.sessions.patch(sessionId, changes);
    const described = this.describe(session);
    this.eventBus.publish('session.updated', { sessionId, session: described });
    return described;
  }

  #assertIdle(ctx, code, message) {
    if (!this.#isIdle(ctx)) throw new ContractError(code, message);
  }

  #isIdle(ctx) {
    return ctx.engine.state.state === 'idle'
      && (!ctx.engine.active || ctx.engine.active.finalized === true);
  }

  async #afterTurn(ctx, result) {
    if (result?.accepted === false) {
      this.eventBus.publish('session.error', {
        sessionId: ctx.sessionId,
        error: { code: result.reason ?? 'desktop_turn_rejected', message: 'turn was not accepted' },
      });
      this.attention?.turnFailed(ctx.sessionId);
    }
    this.#syncWaiting(ctx);
    this.#publishState(ctx, true);
    await notifyGoalLoop(this, ctx, null);
    this.messageQueue?.notifyIdle(ctx.sessionId);
  }

  async #afterTurnError(ctx, error) {
    this.eventBus.publish('session.error', {
      sessionId: ctx.sessionId,
      error: { code: error?.code ?? 'desktop_turn_failed', message: error?.message ?? 'turn failed' },
    });
    this.attention?.turnFailed(ctx.sessionId);
    this.#syncWaiting(ctx);
    this.#publishState(ctx, true);
    await notifyGoalLoop(this, ctx, 'failed');
    this.messageQueue?.notifyIdle(ctx.sessionId);
  }

  async #evictForCapacity(protectedId) {
    if (this.#contexts.size < this.maxHot) return;
    const candidates = [...this.#contexts.values()]
      .filter((ctx) => ctx.sessionId !== protectedId && this.#statusOf(ctx) === 'idle' && this.#isIdle(ctx))
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt);
    if (candidates.length > 0) {
      await this.#evict(candidates[0].sessionId);
      return;
    }
    if (this.#contexts.size >= HARD_HOT_LIMIT) {
      throw new ContractError('desktop_engine_capacity', 'too many active sessions are open at once');
    }
  }

  async #evict(sessionId) {
    const ctx = this.#contexts.get(sessionId);
    if (!ctx) return;
    this.#contexts.delete(sessionId);
    if (ctx.engine && ctx.engine.state?.state !== 'shutting_down') {
      await ctx.engine.shutdown({ request_id: newId('desktop_evict'), type: 'shutdown' }).catch(() => undefined);
    }
    let session = null;
    try {
      session = this.describe(this.sessions.get(sessionId));
    } catch {
      session = null;
    }
    this.eventBus.publish('session.updated', { sessionId, session, status: 'idle' });
  }
}
