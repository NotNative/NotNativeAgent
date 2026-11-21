// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ContractError, newId } from './ids.js';
import { routeReasoningFields } from './provider/reasoning.js';
import { CapabilityCache } from './capability-cache.js';
import { reachedOutputCeiling } from './reliability/output-headroom.js';
import { declaredAttachmentKeys, managedCopyName, validAttachmentFilename, validLocalAttachmentPath } from './attachment-descriptor.js';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TEXT_TYPE = 'text/plain';
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_OBSERVATION_BYTES = 131_072;
const MAX_OBSERVATION_EVENTS = 65_536;
const OBSERVATION_OUTPUT_TOKENS = 8192;
// Why: the user context handed to the vision route is a budget, not an accident of the
// template string; keeping it named makes the truncation auditable and testable.
const OBSERVATION_CONTEXT_CHARS = 4_096;

// Invariant: transitions for one attachment id are serialized by the engine gate, not by a
// per-id lock here: prepare/retry run only inside the single active turn, removeAttachment
// is refused while a turn is active (attachment_busy), and shutdown is bounded. A second
// concurrent driver of this class must reproduce that serialization.
export class AttachmentManager {
  #items = new Map();

  constructor(options) {
    this.config = options.config;
    this.root = options.root;
    this.router = options.router;
    this.persist = options.persist;
    this.status = options.status ?? (async () => undefined);
    this.removeFile = options.removeFile ?? unlink;
    this.writeFile = options.writeFile ?? writeFile;
    this.cleanupOnClose = options.cleanupOnClose === true;
    this.resolveUpload = options.resolveUpload ?? null;
  }

  async prepare(inputs, prompt, signal) {
    if (!this.config.enabled) throw new ContractError('attachments_disabled', 'attachments are disabled');
    const staged = [];
    try {
      for (const input of inputs) staged.push(await this.#stage(input));
    } catch (error) {
      await Promise.allSettled(staged.map((item) => this.remove(item.id)));
      throw error;
    }
    const admitted = [];
    const failures = [];
    for (const item of staged) {
      const result = await this.#admit(item, prompt, signal);
      if (result.admittedAt) admitted.push(result);
      else failures.push(result);
    }
    return Object.freeze({ admitted: Object.freeze(admitted), failures: Object.freeze(failures) });
  }

  async retry(id, prompt, signal) {
    const item = this.#items.get(id);
    if (!item || item.state !== 'pending_failed') {
      throw new ContractError('attachment_retry_invalid', 'only a pending-failed attachment may be retried');
    }
    return this.#admit(item, prompt, signal);
  }

  restore(records) {
    for (const record of records) {
      // Security: forked journals may contain parent attachment facts, but a
      // child must never adopt a path that it did not stage under its own root.
      if (record.type === 'attachment_fact' && ownedManagedPath(this.root, record.payload)) {
        this.#items.set(record.payload.id, Object.freeze(record.payload));
      }
    }
  }

  async remove(id) {
    const item = this.#items.get(id);
    if (!item || ['removed', 'rejected'].includes(item.state)) return false;
    try { await this.#removeManaged(item); }
    catch (error) {
      const fact = freezeFact({
        ...item, state: 'cleanup_failed', reason: 'attachment_cleanup_failed',
        guidance: 'The managed image could not be removed. Resolve the filesystem error, then retry removal.',
        cleanupError: error.code ?? 'filesystem_error', decidedAt: new Date().toISOString(),
      });
      this.#items.set(id, fact);
      await this.persist('attachment_fact', fact);
      await this.status(fact);
      throw new ContractError('attachment_cleanup_failed', 'managed attachment removal could not be verified', true);
    }
    const fact = freezeFact({ ...item, state: 'removed', removedAt: new Date().toISOString() });
    this.#items.set(id, fact);
    await this.persist('attachment_fact', fact);
    await this.status(fact);
    return true;
  }

  async close() {
    if (!this.cleanupOnClose) return;
    // Invariant: retention follows the journal. An ephemeral session keeps no durable
    // transcript, so no managed copy may outlive it whatever `attachments.retain` says;
    // a copy with no record describing it is unrecoverable data, not evidence.
    await Promise.allSettled([...this.#items.values()]
      .filter((item) => item.state !== 'removed')
      .map((item) => this.#removeManaged(item)));
  }

  async #stage(input) {
    validateInput(input);
    let bytes; let sourceName;
    if (input.upload_id) {
      if (!this.resolveUpload) throw new ContractError('attachment_invalid', 'native upload resolver is unavailable');
      const uploaded = this.resolveUpload(input.upload_id, input.mime_type);
      bytes = uploaded.bytes; sourceName = uploaded.filename;
    } else {
      const source = await stat(input.path);
      if (!source.isFile() || source.size > this.config.maxBytes
        || input.mime_type === TEXT_TYPE && source.size > MAX_TEXT_BYTES) {
        throw new ContractError('attachment_size_invalid', 'attachment is not a bounded regular file');
      }
      bytes = await readFile(input.path); sourceName = basename(input.path);
      if (bytes.length !== source.size) throw new ContractError('attachment_source_changed', 'attachment changed during staging');
    }
    if (bytes.length > this.config.maxBytes || input.mime_type === TEXT_TYPE && bytes.length > MAX_TEXT_BYTES) {
      throw new ContractError('attachment_size_invalid', 'attachment exceeds its size bound');
    }
    validateAttachmentBytes(bytes, input.mime_type);
    const id = newId('attachment');
    const directory = join(this.root, id);
    // Why: sourceName is a native upload's filename or a path basename, and neither passed
    // through the descriptor validators; it is joined into a managed path, so it must be one
    // safe component. An unsafe name costs only the on-disk display name: the managed copy
    // falls back to the attachment id and the original stays recorded in the fact.
    const managedName = managedCopyName(sourceName, id);
    const managedPath = join(directory, managedName);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await this.writeFile(managedPath, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // Why: no fact exists yet, so neither prepare() rollback nor close() will ever visit
      // this directory; without undoing the partial write here the 0o700 directory (and any
      // truncated file inside it) is undeletable litter in the session store. The path was
      // composed by this call from the session root, so direct removal is safe.
      await unlink(managedPath).catch(() => undefined);
      await rmdir(directory).catch(() => undefined);
      throw error;
    }
    const fact = freezeFact({
      type: 'attachment_fact', id, state: 'staged', mimeType: input.mime_type, sourceName,
      size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      managedPath, createdAt: new Date().toISOString(),
    });
    await this.persist('attachment_fact', fact);
    this.#items.set(id, fact);
    await this.status(fact);
    return fact;
  }

  async #admit(item, prompt, signal) {
    try {
      if (!await this.#managedPathAvailable(item) || !await this.#managedFileAvailable(item)) {
        throw new ContractError('attachment_source_changed', 'managed attachment is unavailable');
      }
      const observation = item.mimeType === TEXT_TYPE
        ? await observeText(item, signal) : await this.router.observe(item, prompt, signal);
      const fact = freezeFact({
        ...item, state: 'admitted', observation: observation.text,
        route: observation.route, logicalRequestId: observation.logicalRequestId,
        attempts: observation.attempts, admittedAt: new Date().toISOString(),
      });
      await this.persist('attachment_fact', fact);
      this.#items.set(item.id, fact);
      await this.status(fact);
      if (!this.config.retain) {
        try { await this.#removeManaged(item); }
        catch (error) { return this.#recordCleanupFailure(fact, error); }
      }
      return fact;
    } catch (error) {
      const temporary = error.retryable === true;
      const state = temporary ? 'pending_failed' : 'rejected';
      let cleanupError = null;
      if (!temporary) {
        try { await this.#removeManaged(item); }
        catch (failure) { cleanupError = failure; }
      }
      const unresolvedCleanup = cleanupError !== null;
      const fact = freezeFact({
        ...item, state: unresolvedCleanup ? 'cleanup_failed' : state,
        reason: unresolvedCleanup ? 'attachment_cleanup_failed' : error.code ?? 'attachment_admission_failed',
        logicalRequestId: error.logicalRequestId ?? null,
        attempts: error.routeAttempts ?? [],
        guidance: unresolvedCleanup
          ? 'The image was not analyzed, and its managed copy could not be removed. Resolve the filesystem error, then retry removal.'
          : attachmentGuidance(error, temporary),
        cleanupError: cleanupError?.code ?? null,
        decidedAt: new Date().toISOString(),
      });
      await this.persist('attachment_fact', fact);
      this.#items.set(item.id, fact);
      await this.status(fact);
      return fact;
    }
  }

  async #recordCleanupFailure(item, error) {
    const fact = freezeFact({
      ...item, state: 'cleanup_failed', reason: 'attachment_cleanup_failed',
      guidance: 'The attachment was analyzed, but its managed copy could not be removed. Resolve the filesystem error, then retry removal.',
      cleanupError: error.code ?? 'filesystem_error', decidedAt: new Date().toISOString(),
    });
    this.#items.set(item.id, fact);
    await this.persist('attachment_fact', fact);
    await this.status(fact);
    return fact;
  }

  async #removeManaged(item) {
    if (!await this.#managedPathAvailable(item)) return;
    try { await this.removeFile(item.managedPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Why: only the verified-owned directory is removed, and only when it is empty, so a
    // rejected or opted-out attachment cannot leave a directory behind in the session store.
    await rmdir(dirname(item.managedPath)).catch((error) => {
      if (!['ENOENT', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) throw error;
    });
  }

  async #managedPathAvailable(item) {
    if (!ownedManagedPath(this.root, item)) {
      throw new ContractError('attachment_source_changed', 'managed attachment path is not owned by this session');
    }
    let root; let parent;
    try {
      [root, parent] = await Promise.all([realpath(this.root), realpath(dirname(item.managedPath))]);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    // Security: a restored lexical path can cross a junction or symlink before unlink/read.
    if (relative(resolve(root, item.id), parent) !== '') {
      throw new ContractError('attachment_source_changed', 'managed attachment path leaves this session');
    }
    return true;
  }

  async #managedFileAvailable(item) {
    let file;
    try { file = await lstat(item.managedPath); }
    catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    // Security: a final-file link can escape an otherwise owned directory on read. The
    // link case is named first: with lstat, isFile() is already false for a symlink, so a
    // combined condition would leave the guard's intent to short-circuit accident.
    if (file.isSymbolicLink()) {
      throw new ContractError('attachment_source_changed', 'managed attachment is a symlink');
    }
    if (!file.isFile()) {
      throw new ContractError('attachment_source_changed', 'managed attachment is not a regular file');
    }
    return true;
  }
}

function ownedManagedPath(root, item) {
  if (!item || typeof item.id !== 'string' || typeof item.sourceName !== 'string'
    || typeof item.managedPath !== 'string' || item.id.length === 0 || item.sourceName.length === 0
    || isAbsolute(item.id)
    || basename(item.id) !== item.id
    || ['.', '..'].includes(item.id)) return false;
  // Why: staging names the managed copy from sourceName only when that is a safe single
  // component and falls back to the id otherwise; the check recomputes the same rule and
  // accepts exactly what the writer can produce. The previous shape, which demanded the
  // on-disk name equal sourceName, matched an escaping ('../'-bearing or absolute) upload
  // name against its own equally-escaping expected path and reported it as owned.
  const expected = resolve(root, item.id, managedCopyName(item.sourceName, item.id));
  return relative(expected, resolve(item.managedPath)) === '';
}

function attachmentGuidance(error, temporary) {
  if (temporary) return 'The image was not analyzed. Retry this attachment or remove it.';
  if (error.code === 'no_eligible_vision_route') {
    return 'The image was removed and not analyzed. Configure an image-capable primary or vision route, then reattach it.';
  }
  return 'The image was removed and not analyzed. Correct the reported configuration or image problem, then reattach it.';
}

export class AttachmentObservationRouter {
  constructor(router, cache = new CapabilityCache(), options = {}) {
    this.router = router;
    this.cache = cache;
    this.recordTokenReceipt = options.recordTokenReceipt;
    this.captureTokenReceiptOwner = options.captureTokenReceiptOwner;
  }

  async observe(item, prompt, signal) {
    const receiptOwner = this.captureTokenReceiptOwner?.();
    const logicalRequestId = newId('vision_request');
    const attempts = [];
    const primary = this.router.resolve('primary');
    const vision = this.router.resolve('vision');
    if (!sameRoute(primary, vision)) {
      try {
        const result = await observeWith(this.router, vision, 'vision', item, prompt, signal, this.recordTokenReceipt, receiptOwner);
        this.cache.record(vision, 'image_input', this.router.config.version, true);
        attempts.push(attemptFact(vision, 'consumed'));
        return { ...result, logicalRequestId, attempts };
      } catch (error) {
        // Why: only the model's explicit refusal is a capability fact. A timeout or a
        // transport reset memoised as "cannot take images" would poison the route for the
        // whole configuration version, so transient failures leave the verdict untouched.
        if (error.code === 'provider_image_unsupported') {
          this.cache.record(vision, 'image_input', this.router.config.version, false);
        }
        attempts.push(attemptFact(vision, error.code ?? 'failed'));
        throw annotateRouteError(error, logicalRequestId, attempts);
      }
    }
    try {
      const result = await observeWith(this.router, primary, 'primary', item, prompt, signal, this.recordTokenReceipt, receiptOwner);
      this.cache.record(primary, 'image_input', this.router.config.version, true);
      attempts.push(attemptFact(primary, 'consumed'));
      return { ...result, logicalRequestId, attempts };
    } catch (error) {
      if (error.code !== 'provider_image_unsupported') {
        attempts.push(attemptFact(primary, error.code ?? 'failed'));
        throw annotateRouteError(error, logicalRequestId, attempts);
      }
      this.cache.record(primary, 'image_input', this.router.config.version, false);
      attempts.push(attemptFact(primary, 'unsupported'));
      // Why: the vision role resolved to the primary selection, the only configured model,
      // and that model refused the image. Name the missing capability instead of retrying.
      throw annotateRouteError(
        new ContractError('no_eligible_vision_route',
          'no vision-capable model is configured: the resolved vision selection refused the image'),
        logicalRequestId, attempts,
      );
    }
  }
}

async function observeWith(router, resolution, role, item, prompt, signal, recordTokenReceipt, receiptOwner) {
  if (signal?.aborted) throw new ContractError('attachment_cancelled', 'attachment admission was cancelled', true);
  const bytes = await readFile(item.managedPath);
  // Security: the lstat check before this read cannot detect a swap to a different regular
  // file; the bytes handed to the route must hash to what staging recorded. observeText()
  // enforces the same guarantee for the text family.
  if (createHash('sha256').update(bytes).digest('hex') !== item.sha256) {
    throw new ContractError('attachment_source_changed', 'managed image attachment changed before admission');
  }
  if (signal?.aborted) throw new ContractError('attachment_cancelled', 'attachment admission was cancelled', true);
  const request = {
    model: resolution.model, temperature: 0,
    maxOutputTokens: Math.min(OBSERVATION_OUTPUT_TOKENS, resolution.maxOutputTokens ?? OBSERVATION_OUTPUT_TOKENS),
    ...routeReasoningFields(resolution),
    messages: [{ role: 'user', content: [
      // Why: a non-string prompt is treated as no context rather than coerced; 'undefined'
      // must never reach the route as observation context.
      { type: 'text', text: `Observe this image for the primary agent. User context: ${typeof prompt === 'string' ? prompt.slice(0, OBSERVATION_CONTEXT_CHARS) : ''}` },
      { type: 'image_url', image_url: { url: `data:${item.mimeType};base64,${bytes.toString('base64')}` } },
    ] }],
    tools: [],
  };
  const accounting = { usage: null, outputBytes: 0, outcome: 'failed', reasonCode: null };
  const attemptId = newId('vision_attempt');
  const started = process.hrtime.bigint();
  try {
    const text = await collectObservation(router.provider(resolution), request, signal, resolution, accounting);
    accounting.outcome = 'completed';
    return { text, route: role };
  } catch (error) {
    accounting.outcome = signal?.aborted ? 'cancelled' : 'failed';
    accounting.reasonCode = error?.code ?? 'attachment_observation_failed';
    throw error;
  } finally {
    // Invariant: token receipting is telemetry and never decides the admission; a failing
    // receipt must neither replace a successful observation nor mask the provider error
    // whose code classifies retryable versus rejected.
    try {
      await recordTokenReceipt?.({
        request, context: request.messages, route: resolution, role: `vision_${role}`, attemptId,
        receiptOwner,
        outcome: accounting.outcome, reasonCode: accounting.reasonCode,
        usage: accounting.usage, outputBytes: accounting.outputBytes,
        durationMs: Number(process.hrtime.bigint() - started) / 1_000_000,
      });
    } catch { /* the receipt is lost; the admission outcome is not */ }
  }
}

async function collectObservation(provider, request, signal, resolution, accounting) {
  const collected = { text: '', events: 0, outputLimitTokens: request.maxOutputTokens };
  const parentSignal = signal ?? new AbortController().signal;
  const deadline = resolution.deadlineMs == null ? null : AbortSignal.timeout(resolution.deadlineMs);
  const controller = new AbortController();
  const boundedSignal = AbortSignal.any([parentSignal, controller.signal, ...(deadline ? [deadline] : [])]);
  const iterator = provider.stream(request, boundedSignal)[Symbol.asyncIterator]();
  let abortHandler;
  const aborted = new Promise((_, reject) => {
    abortHandler = () => reject(new ContractError('attachment_cancelled', 'attachment admission was cancelled', true));
    if (boundedSignal.aborted) abortHandler();
    else boundedSignal.addEventListener('abort', abortHandler, { once: true });
  });
  try {
    while (true) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next.done) break;
      appendObservation(next.value, collected, accounting);
    }
  } catch (error) {
    if (deadline?.aborted && !parentSignal.aborted) {
      throw new ContractError('attachment_route_timeout', 'attachment route exceeded its deadline', true);
    }
    throw error;
  } finally {
    boundedSignal.removeEventListener('abort', abortHandler);
    controller.abort();
    // Iterator cleanup cannot replace the admission outcome.
    void Promise.resolve(iterator.return?.()).catch(() => undefined);
  }
  if (parentSignal.aborted || deadline?.aborted) {
    if (deadline?.aborted && !parentSignal.aborted) {
      throw new ContractError('attachment_route_timeout', 'attachment route exceeded its deadline', true);
    }
    throw new ContractError('attachment_cancelled', 'attachment admission was cancelled', true);
  }
  if (collected.text.trim().length === 0) throw new ContractError('attachment_empty_observation', 'vision route returned no observation', true);
  return collected.text;
}

function appendObservation(event, collected, accounting) {
  collected.events += 1;
  if (event.type === 'text' || event.type === 'reasoning') {
    accounting.outputBytes += Buffer.byteLength(event.text ?? '', 'utf8');
  }
  // Invariant: bound output before appending; a partial description is not admitted as complete evidence.
  if (accounting.outputBytes > MAX_OBSERVATION_BYTES || collected.events > MAX_OBSERVATION_EVENTS) {
    throw new ContractError('attachment_observation_too_large', 'vision output exceeded its byte or event limit');
  }
  if (event.type === 'terminal' && reachedOutputCeiling({
    finishReason: event.finishReason, usage: event.usage ?? accounting.usage, outputLimitTokens: collected.outputLimitTokens,
  })) {
    throw new ContractError('attachment_observation_truncated', 'vision output stopped before the observation completed');
  }
  if (event.type === 'text') collected.text += event.text ?? '';
  else if (event.type === 'usage') accounting.usage = event.usage;
}

function attemptFact(resolution, outcome) {
  return Object.freeze({
    id: newId('vision_attempt'), providerId: resolution.profile.id,
    model: resolution.model, outcome,
  });
}

function annotateRouteError(error, logicalRequestId, attempts) {
  error.logicalRequestId = logicalRequestId;
  error.routeAttempts = Object.freeze([...attempts]);
  return error;
}

function validateInput(input) {
  if (!input || typeof input !== 'object'
    || !declaredAttachmentKeys(input)
    || !(validLocalAttachmentPath(input.path) && input.upload_id === undefined
      || typeof input.upload_id === 'string' && input.path === undefined && /^[A-Za-z0-9_-]{1,128}$/u.test(input.upload_id))
    || !(IMAGE_TYPES.has(input.mime_type) || input.mime_type === TEXT_TYPE)
    || !validAttachmentFilename(input.filename)) {
    throw new ContractError('attachment_invalid', 'attachment requires a supported file path and MIME type');
  }
}

export function validateAttachmentBytes(bytes, mime) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0
    || !(IMAGE_TYPES.has(mime) || mime === TEXT_TYPE)
    || mime === TEXT_TYPE && bytes.length > MAX_TEXT_BYTES) {
    throw new ContractError('attachment_invalid', 'attachment bytes or MIME type are unsupported');
  }
  verifyMagic(bytes, mime);
}

// Why: a lookup table keeps each MIME family's magic auditable in one place and pins the
// bytes a container actually requires: WEBP without a RIFF header is a four-byte collision
// away from arbitrary content, GIF without its version field is three bytes of coincidence,
// and SOI alone would admit any FF-D8 pair rather than a JPEG marker sequence.
const MAGIC_CHECKS = new Map([
  ['image/png', (bytes) => bytes.length >= 8
    && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))],
  ['image/jpeg', (bytes) => bytes.length >= 3
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ['image/gif', (bytes) => bytes.length >= 6
    && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1'))],
  ['image/webp', (bytes) => bytes.length >= 12
    && bytes.subarray(0, 4).toString('latin1') === 'RIFF'
    && bytes.subarray(8, 12).toString('latin1') === 'WEBP'],
]);

function verifyMagic(bytes, mime) {
  if (mime === TEXT_TYPE) { decodeText(bytes); return; }
  if (!MAGIC_CHECKS.get(mime)?.(bytes)) {
    throw new ContractError('attachment_integrity_invalid', 'attachment bytes do not match declared MIME type');
  }
}

function decodeText(bytes) {
  let value;
  try { value = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ContractError('attachment_integrity_invalid', 'text attachment must be valid UTF-8'); }
  if (value.length === 0 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new ContractError('attachment_integrity_invalid', 'text attachment contains unsupported control bytes');
  }
  return value;
}

async function observeText(item, signal) {
  if (signal?.aborted) throw new ContractError('attachment_cancelled', 'attachment admission was cancelled', true);
  const bytes = await readFile(item.managedPath);
  if (bytes.length > MAX_TEXT_BYTES || createHash('sha256').update(bytes).digest('hex') !== item.sha256) {
    throw new ContractError('attachment_source_changed', 'managed text attachment changed before admission');
  }
  const text = decodeText(bytes);
  if (signal?.aborted) throw new ContractError('attachment_cancelled', 'attachment admission was cancelled', true);
  return { text, route: 'local_text', logicalRequestId: null, attempts: [] };
}

function sameRoute(left, right) {
  return left.profile.id === right.profile.id && left.model === right.model;
}

function freezeFact(value) {
  return Object.freeze(value);
}
