// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ContractError, newId } from './ids.js';
import { routeReasoningFields } from './provider/reasoning.js';
export { AttachmentObservationRouter } from './attachment-observation.js';
import { decodeText, observeText, TEXT_TYPE, MAX_TEXT_BYTES } from './attachment-observation.js';
import { reachedOutputCeiling } from './reliability/output-headroom.js';
import { declaredAttachmentKeys, managedCopyName, validAttachmentFilename, validLocalAttachmentPath } from './attachment-descriptor.js';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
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
    try {
      await this.#removeManaged(item);
    }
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
    let bytes;
    let sourceName;
    if (input.upload_id) {
      if (!this.resolveUpload) throw new ContractError('attachment_invalid', 'native upload resolver is unavailable');
      const uploaded = this.resolveUpload(input.upload_id, input.mime_type);
      bytes = uploaded.bytes;
      sourceName = uploaded.filename;
    } else {
      const source = await stat(input.path);
      if (!source.isFile() || source.size > this.config.maxBytes
        || input.mime_type === TEXT_TYPE && source.size > MAX_TEXT_BYTES) {
        throw new ContractError('attachment_size_invalid', 'attachment is not a bounded regular file');
      }
      bytes = await readFile(input.path);
      sourceName = basename(input.path);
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
        try {
          await this.#removeManaged(item);
        }
        catch (error) {
          return this.#recordCleanupFailure(fact, error);
        }
      }
      return fact;
    } catch (error) {
      const temporary = error.retryable === true;
      const state = temporary ? 'pending_failed' : 'rejected';
      let cleanupError = null;
      if (!temporary) {
        try {
          await this.#removeManaged(item);
        }
        catch (failure) {
          cleanupError = failure;
        }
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
    try {
      await this.removeFile(item.managedPath);
    }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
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
    let root;
    let parent;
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
    try {
      file = await lstat(item.managedPath);
    }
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
  if (mime === TEXT_TYPE) {
    decodeText(bytes);
    return;
  }
  if (!MAGIC_CHECKS.get(mime)?.(bytes)) {
    throw new ContractError('attachment_integrity_invalid', 'attachment bytes do not match declared MIME type');
  }
}

function freezeFact(value) {
  return Object.freeze(value);
}
