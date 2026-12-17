// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ContractError, newId } from './ids.js';
import { GuidanceCatalog } from './guidance/catalog.js';
import { guidanceDefinitions } from './guidance/tools.js';
import { PathPolicy } from './path-policy.js';
import { userDataPaths } from './product.js';
import { webSearchDefinition } from './web-search-tool.js';
import { webFetchDefinition } from './web-fetch-tool.js';
import { rankToolDefinitions, toolSearchDefinition } from './tools/search.js';
import { processRunDefinition, shellRunDefinition } from './tools/process.js';
import { projectVerifyDefinition } from './tools/project-verification.js';
import { filesystemExtraDefinitions } from './tools/filesystem-extra.js';
import { lspDiagnosticsDefinition } from './tools/lsp-diagnostics.js';
import { filesystemReadDefinitions, ReadReceiptLedger } from './tools/filesystem-read.js';
import { filesystemEditDefinition } from './tools/filesystem-edit.js';
import { filesystemDiscoveryDefinitions } from './tools/filesystem-discovery.js';
import { canonicalFilesystemDefinitions } from './tools/filesystem-canonical.js';
import { imageInspectDefinition } from './tools/image-inspection.js';
import { skillToolDefinitions } from './skill-registry.js';
import { FileChangeLedger } from './persistence/file-change-ledger.js';
import { selfDiagnosticsDefinitions } from './tools/self-diagnostics.js';
import { harnessInsightDefinitions } from './tools/harness-insight.js';
import { mcpControlDefinitions } from './mcp-control-tools.js';
import { subagentDefinition } from './subagent-tool.js';
import { gitInspectionDefinition } from './tools/git-inspection.js';
import { prepareLineEdit } from './stale-edit-recovery.js';
import { providerSchema, schemaShapeValidator, schemaValidator } from './tools/schema.js';
import { conversationWorkDefinitions } from './conversation-work-tools.js';
import { ReferenceStore, referenceDefinitions } from './tools/reference-store.js';
import { allowedByManifest, catalogVisible, compactPurpose, isToolSurfaceEligible } from './tools/provider-surface.js';
import { workspaceIdentityGuard } from './tools/workspace-identity-guard.js';
import { withPreparedWriteTarget } from './tools/write-target.js';
import { normalizeArgumentAliases } from './tools/argument-normalization.js';
import { requireCanonicalToolName } from './tool-name.js';
import { advanceFromAuthoredState, mutationEvidence, transactionalSnapshot,
  withAuthoredAdvanceMetadata } from './tools/filesystem-mutation-state.js';
import { telegramNotificationDefinition } from './notifications/telegram.js';
import { sessionHistoryDefinitions } from './session-history-tools.js';
import { systemTimeDefinition } from './tools/system-time.js';
import { integrationMemoryDefinition } from './integration-memory-tool.js';
import { leadDelegateDefinition } from './lead-session-tool.js';
import { installBrowserTool } from './browser-tool-selection.js';
import { workspaceChangeDefinition } from './tools/workspace.js';
import { turnFinishDefinition } from './tools/turn-completion.js';
import { questionDefinition } from './tools/question.js';
import { logicalLines, replaceLineRange } from './tools/text-edit-helpers.js';
import { planProviderToolNames } from './tools/provider-surface-planner.js';
import { sessionRankedToolNames } from './tools/tool-rank.js';
import { FOUNDATIONAL_TOOL_NAMES } from './tools/core-names.js';
import { consumeWorkflowLease, grantWorkflowLeases } from './tools/workflow-leases.js';
import { objectSchema } from './tools/schema.js';
import { deepFreeze } from './values.js';
import { sha256Hex } from './digests.js';
const MAX_TEXT_BYTES = 1_048_576;
const MAX_MODEL_AUTHORED_TEXT_BYTES = 32_768;
const registryPlaywrightOptions = (registry) => ({ manager: registry.browserManager, root: registry.browserRoot, paths: registry.paths,
  managedPlaywrightRoot: registry.managedPlaywrightRoot, configPath: registry.webFetchConfigPath, secretBroker: registry.secretBroker, sessionId: registry.sessionId });
export class ToolRegistry {
  #workspaceIdentityGuard;
  #definitions = new Map();
  #history = new Map();
  #providerIds = new Set();
  #workflowLeases = new Map();
  #readReceipts = new ReadReceiptLedger();
  #references = new ReferenceStore();
  #sessionRankedNames = [];
  #changes;
  constructor(workspaceRoot, options = {}) {
    this.enabled = options.enabled !== false;
    this.hosted = options.hosted === true;
    // `none` is real: the OpenChamber surface drives the pane, not a local browser.
    this.browserSurface = ['desktop', 'none'].includes(options.browserSurface) ? options.browserSurface : 'playwright';
    this.allowedTools = Array.isArray(options.allowedTools) ? new Set(options.allowedTools) : null;
    // Ranked specialists from ledger evidence, frozen for the session; discovery priority only.
    this.#sessionRankedNames = Object.freeze(sessionRankedToolNames({ ...options.sessionRankedOptions, root: options.sessionRankedOptions?.root ?? null, exclude: FOUNDATIONAL_TOOL_NAMES }));
    this.#workspaceIdentityGuard = workspaceIdentityGuard(options.workspaceIdentityCheck);
    this.paths = new PathPolicy(workspaceRoot, { boundedToWorkspace: options.boundedToWorkspace, protectedRoots: [userDataPaths().root] });
    this.#changes = new FileChangeLedger(this.paths.inputRoot);
    this.guidance = new GuidanceCatalog(options.guidanceRoot);
    this.webSearchConfigPath = options.webSearchConfigPath ?? userDataPaths().webSearchConfig;
    this.webSearchClient = options.webSearchClient;
    this.hostedWebSearchClient = options.hostedWebSearchClient;
    this.webFetchConfigPath = options.webFetchConfigPath ?? userDataPaths().webFetchConfig;
    this.browserManager = options.browserManager;
    this.secretBroker = options.secretBroker;
    this.sessionId = options.sessionId;
    this.observeImage = options.observeImage;
    this.imageMaxBytes = options.imageMaxBytes;
    this.lspSpawnProcess = options.lspSpawnProcess;
    this.browserRoot = options.browserRoot ?? join(userDataPaths().root, 'runtime', 'browser', options.sessionId ?? 'standalone');
    this.managedPlaywrightRoot = options.managedPlaywrightRoot ?? userDataPaths().managedPlaywright;
    this.lspConfigPath = options.lspConfigPath ?? join(userDataPaths().config, 'lsp.json');
    this.skills = options.skillRegistry;
    this.diagnosticContext = options.diagnosticContext;
    this.mcpControl = options.mcpControl;
    this.subagentControl = options.subagentControl;
    this.workspaceControl = options.workspaceControl;
    this.conversationWork = options.conversationWork;
    this.telegramNotifications = options.telegramNotifications;
    this.activeTurnId = options.activeTurnId;
    this.sessionHistory = options.sessionHistory;
    this.terminalControl = options.terminalControl;
    this.questionBroker = options.questionBroker ?? null;
    this.integrationBrowserCallback = options.integrationBrowserCallback ?? null;
    this.integrationAgentToolCallback = options.integrationAgentToolCallback ?? null;
    this.leadControl = options.leadControl ?? null;
    // Separate from the integration callback: a hosting surface shows the page through
    // its own router, so it needs a transport rather than a callback URL, and a
    // conversation may have both a local browser and a hosted pane.
    this.hostedBrowserTransport = options.hostedBrowserTransport ?? null;
    this.hostedBrowserContext = options.hostedBrowserContext ?? null;
    this.administrator = options.administrator ?? null;
  }
  async initialize() {
    await this.paths.initialize();
    await this.guidance.initialize();
    if (!this.enabled) return;
    for (const definition of referenceDefinitions(this.#references, this.paths)) this.#install(definition);
    const legacyFilesystem = [
      ...filesystemReadDefinitions(this.paths, this.#readReceipts, this.#references), ...filesystemDiscoveryDefinitions(this.paths),
    ];
    for (const definition of legacyFilesystem) this.#install(definition);
    this.#install(writeDefinition(this.paths, this.#changes, this.#readReceipts));
    this.#install(filesystemEditDefinition(this.paths, this.#changes, this.#readReceipts, atomicWrite, verifyExpectedState));
    this.#install(editLinesDefinition(this.paths, this.#changes, this.#readReceipts));
    this.#install(deleteDefinition(this.paths, this.#changes, this.#readReceipts));
    const filesystemExtras = filesystemExtraDefinitions(this.paths, this.#changes, this.#readReceipts);
    for (const definition of filesystemExtras) this.#install(definition);
    const legacyFilesystemMap = new Map([...legacyFilesystem, ...filesystemExtras].map((definition) => [definition.name, definition]));
    for (const definition of canonicalFilesystemDefinitions(this.paths, legacyFilesystemMap)) this.#install(definition);
    for (const definition of guidanceDefinitions(this.guidance)) this.#install(definition);
    for (const definition of selfDiagnosticsDefinitions(this.diagnosticContext)) this.#install(definition);
    for (const definition of harnessInsightDefinitions(this.diagnosticContext)) this.#install(definition);
    for (const definition of mcpControlDefinitions(this.mcpControl)) this.#install(definition);
    this.#install(webSearchDefinition({ configPath: this.webSearchConfigPath, client: this.webSearchClient,
      hostedClient: this.hostedWebSearchClient, secretBroker: this.secretBroker, sessionId: this.sessionId ?? null,
      references: this.#references }));
    this.#install(webFetchDefinition({ configPath: this.webFetchConfigPath, references: this.#references }));
    this.#install(imageInspectDefinition(this.paths, this.observeImage, { maxBytes: this.imageMaxBytes }));
    this.#install(toolSearchDefinition(this));
    this.#install(processRunDefinition(this.paths, this.#references));
    if (!this.hosted) this.#install(shellRunDefinition(this.paths, this.#references, process.platform, this.administrator));
    this.#install(projectVerifyDefinition(this.paths));
    this.#install(gitInspectionDefinition(this.paths));
    this.#install(lspDiagnosticsDefinition(this.paths, { configPath: this.lspConfigPath, spawnProcess: this.lspSpawnProcess }));
    if (this.skills) for (const definition of skillToolDefinitions(this.skills)) this.#install(definition);
    if (this.subagentControl && !this.hosted) this.#install(subagentDefinition(this.subagentControl));
    if (this.conversationWork) for (const definition of conversationWorkDefinitions(this.conversationWork)) this.#install(definition);
    const turnFinish = turnFinishDefinition(this.terminalControl);
    if (turnFinish) this.#install(turnFinish);
    if (this.questionBroker) this.#install(questionDefinition(this.questionBroker));
    if (this.telegramNotifications) this.#install(telegramNotificationDefinition(this.telegramNotifications, this.activeTurnId));
    for (const definition of sessionHistoryDefinitions(this.sessionHistory)) this.#install(definition);
    this.#install(systemTimeDefinition());
    if (this.browserSurface === 'desktop' && this.integrationAgentToolCallback && !this.hosted) this.#install(integrationMemoryDefinition(this.integrationAgentToolCallback, { contextDirectory: () => this.paths.root }));
    if (this.leadControl && !this.hosted) this.#install(leadDelegateDefinition(this.leadControl));
    installBrowserTool({ install: (definition) => this.#install(definition), browserRoot: this.browserRoot, sessionId: this.sessionId ?? null,
      surface: this.browserSurface, hosted: this.hosted, hostedTransport: this.hostedBrowserTransport,
      hostedContext: this.hostedBrowserContext, integrationCallback: this.browserSurface === 'desktop' ? this.integrationBrowserCallback : null,
      playwright: !this.hosted && this.browserSurface === 'playwright' ? registryPlaywrightOptions(this) : null });
    if (!this.hosted && this.workspaceControl) this.#install(workspaceChangeDefinition(this.paths, this.workspaceControl));
  }
  async close() {
    await this.definition('web_browse')?.manager?.close?.();
  }
  snapshot() {
    return Object.freeze([...this.#definitions.values()].map(({ executor: _executor, validate: _validate, ...item }) => deepFreeze(structuredClone(item))));
  }
  catalogSnapshot() {
    return Object.freeze(this.snapshot().filter((item) => (item.name !== 'process_run' || this.hosted || this.allowedTools?.has(item.name))
      && (catalogVisible(item.name) || this.allowedTools?.has(item.name))));
  }
  providerDefinitions(query = '') {
    return this.providerSurface(query).definitions;
  }
  providerSurface(query = '') {
    const selectionContext = typeof query === 'string' ? query : '';
    const snapshot = this.snapshot();
    const callable = snapshot.filter((item) => isToolSurfaceEligible(
      item.name, this.#workflowLeases.has(item.name),
    ) || this.allowedTools?.has(item.name));
    const projected = new Map(callable.map((item) => [item.name, {
      type: 'function',
      // Keep human-readable field semantics on the wire. The compact projection
      // removed every property description, leaving local models to infer
      // conditional contracts from names alone while runtime validation still
      // enforced the omitted rules.
      function: { name: item.name, description: compactPurpose(item), parameters: providerSchema(item.inputSchema, { mode: 'documented' }) },
    }]));
    const plan = planProviderToolNames({
      availableNames: callable.map((item) => item.name), workflowLeaseNames: this.#workflowLeases.keys(),
      allowedNames: this.allowedTools, sessionRankedNames: this.#sessionRankedNames,
      encodedDefinition: (name) => Buffer.byteLength(JSON.stringify(projected.get(name)), 'utf8'),
    });
    const definitions = Object.freeze(plan.names.map((name) => Object.freeze(projected.get(name))));
    const receiptCore = {
      schema: 'nna.provider-tool-surface.v2', policyVersion: 'bounded-foundation-with-leases-v1',
      composition: plan.composition, selectedToolNames: plan.names, omittedToolNames: plan.omitted,
      schemaBytes: plan.schemaBytes, limits: plan.limits, limitsExceeded: plan.limitsExceeded, selectionReasons: plan.reasons,
      selectionContextBytes: Buffer.byteLength(selectionContext, 'utf8'),
      selectionContextFingerprint: createHash('sha256').update(selectionContext).digest('hex'),
    };
    return Object.freeze({ definitions,
      receipt: Object.freeze({ ...receiptCore, fingerprint: createHash('sha256').update(JSON.stringify(receiptCore)).digest('hex') }) });
  }
  search(query, limit = 12) {
    return rankToolDefinitions(this.snapshot(), query, limit);
  }
  searchCatalog(query, limit = 12) {
    return rankToolDefinitions(this.catalogSnapshot(), query, limit);
  }
  diff(path = null) {
    return this.#changes.diff(path);
  }
  changeSnapshot() {
    return this.#changes.snapshot();
  }
  prepareWorkspaceRoot(root) {
    return this.paths.prepareWorkspaceRoot(root);
  }
  commitWorkspaceRoot(prepared) {
    this.paths.commitWorkspaceRoot(prepared);
    this.#changes.rebase(prepared.root);
    if (this.subagentControl) this.subagentControl.workspaceRoot = prepared.root;
  }
  grantWorkflowLease(names, options = {}) {
    return grantWorkflowLeases(this.#workflowLeases, names, {
      ...options, hasDefinition: (name) => this.#definitions.has(name),
    }, (leaseNames) => this.#workflowLeaseCapacity(leaseNames));
  }
  async assertWorkspaceIdentity() {
    await this.#workspaceIdentityGuard.assert();
  }
  async seal(call, context) {
    await this.assertWorkspaceIdentity();
    if (this.#providerIds.has(call.providerCallId)) {
      throw new ContractError('duplicate_tool_call', 'provider tool-call identity was already used');
    }
    const definition = this.#definitions.get(call.name);
    if (!definition) {
      const migratedName = typeof call.name === 'string' ? call.name.replaceAll('.', '_') : '';
      const migrationHint = migratedName !== call.name ? `; use ${migratedName}` : '';
      // Why: dotted names are not executable aliases. This bounded hint lets an older
      // retained model context recover even when its canonical tool is conditionally
      // unavailable; a later canonical request will report that availability honestly.
      throw new ContractError('unknown_tool', `tool ${call.name} is unavailable${migrationHint}`);
    }
    const binding = call.name.startsWith('ref_')
      ? { args: call.args, bindings: [] } : this.#references.bindArguments(call.args);
    const validated = await definition.validate(binding.args);
    const normalized = binding.bindings.length === 0 ? validated : {
      ...validated, resolved: { ...validated.resolved, referenceBindings: binding.bindings },
    };
    this.#assertReadBeforeMutation(call.name, normalized);
    this.#providerIds.add(call.providerCallId);
    consumeWorkflowLease(this.#workflowLeases, call.name);
    return deepFreeze({
      id: newId('tool'), providerCallId: call.providerCallId, toolName: call.name,
      args: normalized.args, publicArgs: normalized.publicArgs ?? normalized.args, resolved: normalized.resolved,
      definitionVersion: definition.version, policyVersion: context.policyVersion,
      authorityId: context.authority.id, authorityVersion: context.authority.version,
      authorityRestrictionVersion: context.authority.restrictionVersion ?? 0,
      stateRevision: context.stateRevision ?? 0,
      stepId: context.stepId, caller: context.caller, surface: context.surface,
      workspaceRoot: this.paths.root, createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    });
  }
  #workflowLeaseCapacity(leaseNames) {
    const snapshot = this.snapshot();
    const callable = snapshot.filter((item) => isToolSurfaceEligible(item.name, leaseNames.has(item.name)) || this.allowedTools?.has(item.name));
    const projected = new Map(callable.map((item) => [item.name, {
      type: 'function', function: { name: item.name, description: compactPurpose(item),
        parameters: providerSchema(item.inputSchema, { mode: 'documented' }) },
    }]));
    return planProviderToolNames({
      availableNames: callable.map((item) => item.name), workflowLeaseNames: leaseNames, allowedNames: this.allowedTools,
      encodedDefinition: (name) => Buffer.byteLength(JSON.stringify(projected.get(name)), 'utf8'),
    });
  }
  #assertReadBeforeMutation(name, normalized) {
    if (!name.startsWith('fs_') || !normalized?.args?.expected_sha256) return;
    const target = normalized.resolved?.source?.path ?? normalized.resolved?.path;
    if (!target || normalized.resolved?.exists === false) return;
    if (normalized.resolved?.staleEditRecovered === true) return;
    const transaction = normalized.resolved?.transactionalReceipt;
    if (transaction) {
      if (!['fs_write_text', 'fs_edit_text'].includes(name)
        || transaction.origin !== 'runtime_transaction'
        || transaction.path !== target
        || transaction.digest !== normalized.args.expected_sha256) {
        throw new ContractError('read_receipt_required', 'runtime transaction snapshot is invalid for this mutation');
      }
      return;
    }
    if (name === 'fs_edit_lines' || (name === 'fs_edit_text' && normalized.args.edit_mode === 'lines')) {
      this.#readReceipts.require(target, normalized.args.expected_sha256, {
        start: normalized.args.start_line, end: normalized.args.end_line,
      });
    } else this.#readReceipts.require(target, normalized.args.expected_sha256, { full: true });
  }
  definition(name, version = null) {
    return version === null ? this.#definitions.get(name) : this.#history.get(`${name}@${version}`);
  }
  installExternal(definition) {
    if (!definition || typeof definition.executor !== 'function') {
      throw new ContractError('invalid_external_tool', 'external tool requires an executor');
    }
    requireCanonicalToolName(definition.name);
    this.#install({ ...definition, validate: definition.validate ?? schemaValidator(definition.inputSchema) });
  }
  revokeSource(source) {
    for (const [name, definition] of this.#definitions) {
      if (definition.source === source) {
        // Why: a lease cannot outlive the exact dynamic definition whose projected size was
        // admitted. A refreshed source must earn a new lease for its new schema version.
        this.#definitions.delete(name);
        this.#workflowLeases.delete(name);
      }
    }
  }
  #install(definition) {
    requireCanonicalToolName(definition?.name, 'invalid_tool_name');
    if (this.hosted && definition.name === 'agent_run') return false;
    if (!allowedByManifest(this.allowedTools, definition.name)) return false;
    if (this.#definitions.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
    const maxOutputBytes = definition.maxOutputBytes ?? 1_048_576;
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 2_097_152) {
      throw new ContractError('invalid_tool_output_bound', 'tool output policy must be 1 to 2097152 bytes');
    }
    const validate = definition.validate ?? schemaValidator(definition.inputSchema);
    const validateShape = schemaShapeValidator(definition.inputSchema);
    const normalizeArgs = definition.normalizeArgs ?? ((args) => args);
    const { normalizeArgs: _normalizeArgs, ...installedDefinition } = definition;
    const frozen = Object.freeze({
      ...installedDefinition, maxOutputBytes,
      executor: this.#workspaceIdentityGuard.wrap(installedDefinition.executor),
      validate: async (args) => {
        const aliased = normalizeArgs(args);
        const normalized = await validateShape(aliased);
        const validated = await validate(normalized);
        return { ...validated, publicArgs: normalized };
      },
    });
    this.#definitions.set(definition.name, frozen);
    this.#history.set(`${definition.name}@${definition.version}`, frozen);
    return true;
  }
}

function writeDefinition(paths, changes, receipts) {
  return {
    name: 'fs_write_text', version: 2, purpose: 'Atomically write one bounded UTF-8 file payload, creating missing parent directories for a new target and recording the resulting authored state.',
    // Installed Windows workspace revalidation can consume the former 10-second
    // budget before an otherwise bounded atomic write reaches the filesystem.
    sideEffect: 'reversible', scope: 'workspace', cancellation: true, timeoutMs: 30_000,
    inputSchema: objectSchema({
      path: { type: 'string', maxLength: 4096, description: 'Required destination file path.' },
      content: { type: 'string', maxLength: MAX_MODEL_AUTHORED_TEXT_BYTES, maxUtf8Bytes: MAX_MODEL_AUTHORED_TEXT_BYTES, description: 'Required complete UTF-8 content, at most 32 KiB. Split larger implementations across files or use subsequent anchored edits.' },
    }, ['path', 'content']),
    normalizeArgs: (args) => normalizeArgumentAliases(args, {
      path: ['filePath', 'file_path'], content: ['text'],
    }),
    validate: async (args) => {
      requireShape(args, ['path', 'content']);
      if (Buffer.byteLength(args.content, 'utf8') > MAX_MODEL_AUTHORED_TEXT_BYTES) {
        throw new ContractError('tool_arguments_too_large', 'write content exceeds the provider-safe 32 KiB payload bound; split the implementation across files or edits');
      }
      const resolved = await paths.withRecovery(await paths.resolveWriteWithParents(args.path));
      const existingSize = resolved.exists ? (await stat(resolved.path)).size : 0;
      if (existingSize > MAX_TEXT_BYTES) {
        throw new ContractError('tool_target_too_large', 'existing file exceeds transactional write bound');
      }
      const explicitReceipt = resolved.exists ? receipts.peek(resolved.path, { full: true }) : null;
      const transaction = resolved.exists && !explicitReceipt && resolved.insideWorkspace
        ? await transactionalSnapshot(resolved) : null;
      if (resolved.exists && !explicitReceipt && !transaction) receipts.latest(resolved.path, { full: true });
      const digest = explicitReceipt?.digest ?? transaction?.digest ?? null;
      return {
        args: { path: args.path, content: args.content, expected_sha256: digest },
        resolved: {
          ...resolved, readReceiptId: explicitReceipt?.id ?? null, transactionalReceipt: transaction,
          mutationEvidence: mutationEvidence('replace', digest, args.content, existingSize),
        },
      };
    },
    executor: (request, signal) => executeFullWrite(paths, receipts, request, signal, changes),
  };
}
async function executeFullWrite(paths, receipts, request, signal, changes) {
  const prepared = await advanceFromAuthoredState(request, receipts);
  const result = await withPreparedWriteTarget(paths, prepared.request, signal,
    () => atomicWrite(prepared.request, signal, {}, changes));
  receipts.recordAuthored(prepared.request.resolved.path, sha256Hex(prepared.request.args.content), prepared.request.args.content);
  return withAuthoredAdvanceMetadata(result, prepared.advanced);
}
function editLinesDefinition(paths, changes, receipts) {
  return {
    name: 'fs_edit_lines', version: 3,
    purpose: 'Replace one inclusive line range in an existing UTF-8 file after snapshot revalidation.',
    sideEffect: 'reversible', scope: 'workspace', cancellation: true, timeoutMs: 10_000,
    inputSchema: objectSchema({
      path: { type: 'string', maxLength: 4096, description: 'Required path previously read with fs_read or fs_read_lines.' },
      start_line: { type: 'integer', minimum: 1, maximum: 10_000_000, description: 'Required first one-based line in the inclusive replacement range.' },
      end_line: { type: 'integer', minimum: 1, maximum: 10_000_000, description: 'Required last one-based line in the inclusive replacement range.' },
      replacement: { type: 'string', maxLength: MAX_MODEL_AUTHORED_TEXT_BYTES, maxUtf8Bytes: MAX_MODEL_AUTHORED_TEXT_BYTES, description: 'Required replacement text, at most 32 KiB. Keep the range focused and use multiple edits for larger rewrites; use an empty string to remove the selected lines.' },
    }, ['path', 'start_line', 'end_line', 'replacement']),
    normalizeArgs: (args) => normalizeArgumentAliases(args, {
      path: ['filePath', 'file_path'], start_line: ['startLine'], end_line: ['endLine'],
      replacement: ['content', 'text', 'new_text', 'newText'],
    }),
    validate: async (args) => {
      requireShape(args, ['path', 'start_line', 'end_line', 'replacement']);
      if (!Number.isSafeInteger(args.start_line) || !Number.isSafeInteger(args.end_line)
        || args.start_line < 1 || args.end_line < args.start_line || args.end_line - args.start_line >= 400) {
        throw new ContractError('tool_schema_invalid', 'line range must be ordered, positive, and at most 400 lines');
      }
      if (typeof args.replacement !== 'string' || Buffer.byteLength(args.replacement, 'utf8') > MAX_MODEL_AUTHORED_TEXT_BYTES) {
        throw new ContractError('tool_arguments_too_large', 'replacement exceeds the provider-safe 32 KiB payload bound; edit a smaller line range');
      }
      const resolved = await paths.withRecovery(await paths.resolveRead(args.path));
      const receipt = receipts.latest(resolved.path, { start: args.start_line, end: args.end_line });
      const content = await readFile(resolved.path, 'utf8');
      const actual = sha256Hex(content);
      const boundArgs = { ...args, expected_sha256: receipt.digest };
      const prepared = prepareLineEdit(receipts, resolved.path, boundArgs, content, actual);
      if (prepared.endLine > logicalLines(content).length) {
        throw new ContractError('edit_line_out_of_range', 'line range exceeds the file snapshot');
      }
      return {
        args: { ...boundArgs, start_line: prepared.startLine, end_line: prepared.endLine, expected_sha256: prepared.expectedSha256 },
        resolved: { ...resolved, staleEditRecovered: prepared.recovered, readReceiptId: receipt.id, readReceiptSha256: receipt.digest },
      };
    },
    executor: async (request, signal) => {
      if (signal.aborted) throw new ContractError('tool_cancelled', 'tool was cancelled');
      await verifyExpectedState(request);
      const content = await readFile(request.resolved.path, 'utf8');
      const updated = replaceLineRange(content, request.args.start_line, request.args.end_line, request.args.replacement);
      if (Buffer.byteLength(updated, 'utf8') > MAX_TEXT_BYTES) {
        throw new ContractError('tool_arguments_too_large', 'edited content exceeds bound');
      }
      return atomicWrite({ ...request, args: { ...request.args, content: updated } }, signal, {
        message: 'anchored line edit completed', replacements: request.args.end_line - request.args.start_line + 1,
      }, changes);
    },
  };
}
function deleteDefinition(paths, changes, receipts) {
  return {
    name: 'fs_delete_file', version: 1,
    purpose: 'Permanently delete one accessible regular file after exact-content revalidation and mandatory review.',
    sideEffect: 'irreversible', scope: 'workspace', cancellation: true, timeoutMs: 10_000,
    inputSchema: objectSchema({
      path: { type: 'string', maxLength: 4096, description: 'Required path to the existing regular file.' },
    }, ['path']),
    normalizeArgs: (args) => normalizeArgumentAliases(args, { path: ['filePath', 'file_path'] }),
    validate: async (args) => {
      requireShape(args, ['path']);
      const resolved = await paths.withRecovery(await paths.resolveRead(args.path));
      const receipt = receipts.latest(resolved.path, { full: true });
      return {
        args: { path: args.path, expected_sha256: receipt.digest },
        resolved: { ...resolved, readReceiptId: receipt.id },
      };
    },
    executor: (request, signal) => executeDelete(request, signal, changes),
  };
}
async function executeDelete(request, signal, changes) {
  if (signal.aborted) throw new ContractError('tool_cancelled', 'tool was cancelled');
  await verifyExpectedState(request);
  const before = await readFile(request.resolved.path);
  if (signal.aborted) throw new ContractError('tool_cancelled', 'tool was cancelled before commit');
  await unlink(request.resolved.path);
  changes.record(request.resolved.path, before, null, 'fs_delete_file');
  return { content: 'file deleted', metadata: { path: request.args.path } };
}
async function atomicWrite(request, signal, detail = {}, changes = null) {
  if (signal.aborted) throw new ContractError('tool_cancelled', 'tool was cancelled');
  await verifyExpectedState(request);
  const before = request.resolved.exists ? await readFile(request.resolved.path) : null;
  const temporary = join(dirname(request.resolved.path), `.nna-write-${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(request.args.content, 'utf8');
    await handle.sync();
    if (signal.aborted) throw new ContractError('tool_cancelled', 'tool was cancelled before commit');
    await handle.close();
    await rename(temporary, request.resolved.path);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  changes?.record(request.resolved.path, before, Buffer.from(request.args.content, 'utf8'), request.toolName ?? 'fs_write_text');
  return {
    content: detail.message ?? 'write completed',
    metadata: {
      bytes: Buffer.byteLength(request.args.content), path: request.args.path,
      sha256: sha256Hex(request.args.content),
      ...(detail.replacements === undefined ? {} : { replacements: detail.replacements }),
    },
  };
}
async function verifyExpectedState(request) {
  if (!request.resolved.exists) {
    try {
      await stat(request.resolved.path);
      throw new ContractError('tool_revalidation_drift', 'target was created after review');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
  const current = await readFile(request.resolved.path);
  const actual = createHash('sha256').update(current).digest('hex');
  if (actual !== request.args.expected_sha256) {
    throw new ContractError('tool_revalidation_drift', 'target changed after review');
  }
}
function requireShape(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractError('tool_schema_invalid', 'tool arguments must be an object');
  }
  const allowed = new Set([...required, ...optional]);
  const missing = required.find((key) => !Object.hasOwn(value, key));
  if (missing) throw new ContractError('tool_schema_invalid', `required argument "${missing}" is missing`);
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) throw new ContractError('tool_schema_invalid', `unknown argument "${unknown}"`);
  if (typeof value.path !== 'string' || (Object.hasOwn(value, 'content') && typeof value.content !== 'string')) {
    throw new ContractError('tool_schema_invalid', 'tool argument types are invalid');
  }
}
