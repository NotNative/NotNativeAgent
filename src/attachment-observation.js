// SPDX-License-Identifier: Apache-2.0
// Why: vision/text observation routing is one cohesive capability unit; keeping it out of
// attachments.js lets each file stay under the 500-line gate without scattering the
// byte-integrity invariants both halves depend on.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ContractError, newId } from './ids.js';
import { routeReasoningFields } from './provider/reasoning.js';
import { CapabilityCache } from './capability-cache.js';
import { reachedOutputCeiling } from './reliability/output-headroom.js';

const MAX_OBSERVATION_BYTES = 131_072;
const MAX_OBSERVATION_EVENTS = 65_536;
const OBSERVATION_OUTPUT_TOKENS = 8192;
const OBSERVATION_CONTEXT_CHARS = 4_096;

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

export async function observeText(item, signal) {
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

export const TEXT_TYPE = 'text/plain';
export const MAX_TEXT_BYTES = 64 * 1024;
export function decodeText(bytes) {
  let value;
  try {
    value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  catch {
    throw new ContractError('attachment_integrity_invalid', 'text attachment must be valid UTF-8');
  }
  if (value.length === 0 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new ContractError('attachment_integrity_invalid', 'text attachment contains unsupported control bytes');
  }
  return value;
}

