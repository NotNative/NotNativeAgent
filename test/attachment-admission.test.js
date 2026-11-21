// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentManager, AttachmentObservationRouter, validateAttachmentBytes } from '../src/attachments.js';
import { CapabilityCache } from '../src/capability-cache.js';
import { ContractError } from '../src/ids.js';

const PNG_A = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_B = Buffer.from('89504e470d0a1a0a00ff00ff49445200', 'hex');

function resolution() {
  return { profile: { id: 'p1' }, model: 'm1', maxOutputTokens: 128, deadlineMs: null };
}

function stubRouter(stream) {
  return {
    config: { version: 'test' },
    resolve: () => resolution(),
    provider: () => ({ stream }),
  };
}

function observationRouter(options = {}) {
  const requests = [];
  const router = new AttachmentObservationRouter(stubRouter(async function * (request) {
    requests.push(request);
    const inner = options.stream ?? (async function * () {
      yield { type: 'text', text: 'observed' };
      yield { type: 'terminal', finishReason: 'stop' };
    });
    yield * inner();
  }), undefined, options);
  return { router, requests };
}

async function managedItem(root, bytes) {
  await writeFile(join(root, 'managed.bin'), bytes);
  return {
    id: 'attachment_test', mimeType: 'image/png', managedPath: join(root, 'managed.bin'),
    sha256: (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex'),
  };
}

async function withTemporary(label, run) {
  const root = await mkdtemp(join(tmpdir(), label));
  try { return await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('a failing token receipt neither discards the observation nor masks the provider error', async () => {
  await withTemporary('nna-attach-receipt-', async (root) => {
    const { router } = observationRouter({ recordTokenReceipt: () => { throw new Error('receipt store down'); } });
    const item = await managedItem(root, PNG_A);
    const result = await router.observe(item, 'look at this', undefined);
    assert.equal(result.text, 'observed');
    // The provider failure must keep its own code; the broken receipt must not replace it.
    const failing = observationRouter({
      recordTokenReceipt: () => { throw new Error('receipt store down'); },
      stream: async function * () { throw new ContractError('attachment_route_timeout', 'slow route', true); },
    });
    await assert.rejects(failing.router.observe(await managedItem(root, PNG_A), 'x', undefined),
      { code: 'attachment_route_timeout' });
  });
});

test('a text event without a text field contributes nothing instead of the string undefined', async () => {
  await withTemporary('nna-attach-undefined-', async (root) => {
    const { router } = observationRouter({ stream: async function * () {
      yield { type: 'text' };
      yield { type: 'text', text: 'clean' };
      yield { type: 'terminal', finishReason: 'stop' };
    } });
    const result = await router.observe(await managedItem(root, PNG_A), 'ctx', undefined);
    assert.equal(result.text, 'clean');
  });
});

test('only a definitive image refusal is memoised as a capability verdict', async () => {
  await withTemporary('nna-attach-capability-', async (root) => {
    const cache = new CapabilityCache();
    const vision = { profile: { id: 'vision' }, model: 'v', maxOutputTokens: 8, deadlineMs: null };
    const primary = { profile: { id: 'primary' }, model: 'p', maxOutputTokens: 8, deadlineMs: null };
    const failing = (code) => new AttachmentObservationRouter({
      config: { version: 1 },
      resolve: (role) => (role === 'vision' ? vision : primary),
      provider: () => ({ stream: async function * () { throw new ContractError(code, 'down'); } }),
    }, cache);
    // A transient failure is not a capability fact and must not poison the route.
    await assert.rejects(failing('attachment_route_timeout').observe(await managedItem(root, PNG_A), 'x', undefined),
      { code: 'attachment_route_timeout' });
    assert.equal(cache.get(vision, 'image_input', 1), 'unknown');
    // The model's explicit refusal is the definitive verdict.
    await assert.rejects(failing('provider_image_unsupported').observe(await managedItem(root, PNG_A), 'x', undefined),
      { code: 'provider_image_unsupported' });
    assert.equal(cache.get(vision, 'image_input', 1), false);
  });
});

test('image bytes are re-hashed before they reach the route', async () => {
  await withTemporary('nna-attach-swap-', async (root) => {
    const { router } = observationRouter();
    const item = await managedItem(root, PNG_A);
    // A different regular file at the same path passes every lstat check but is not the
    // bytes staging recorded.
    await writeFile(item.managedPath, PNG_B);
    await assert.rejects(router.observe(item, 'ctx', undefined), { code: 'attachment_source_changed' });
  });
});

test('the vision context budget truncates the prompt at the named bound and tolerates no prompt', async () => {
  await withTemporary('nna-attach-context-', async (root) => {
    const { router, requests } = observationRouter();
    await router.observe(await managedItem(root, PNG_A), 'x'.repeat(5_000), undefined);
    assert.equal(requests[0].messages[0].content[0].text.length,
      `Observe this image for the primary agent. User context: `.length + 4_096);
    const quiet = observationRouter();
    const result = await quiet.router.observe(await managedItem(root, PNG_A), undefined, undefined);
    assert.doesNotMatch(result.text, /undefined/u);
  });
});

test('magic verification pins container headers for every declared image family', () => {
  assert.doesNotThrow(() => validateAttachmentBytes(PNG_A, 'image/png'));
  assert.throws(() => validateAttachmentBytes(Buffer.from('not a png at all'), 'image/png'),
    { code: 'attachment_integrity_invalid' });
  assert.doesNotThrow(() => validateAttachmentBytes(Buffer.from('ffd8ffe000044a46', 'hex'), 'image/jpeg'));
  assert.throws(() => validateAttachmentBytes(Buffer.from('ffd8', 'hex'), 'image/jpeg'),
    { code: 'attachment_integrity_invalid' });
  assert.doesNotThrow(() => validateAttachmentBytes(Buffer.from('GIF89a0100'), 'image/gif'));
  assert.doesNotThrow(() => validateAttachmentBytes(Buffer.from('GIF87a0100'), 'image/gif'));
  assert.throws(() => validateAttachmentBytes(Buffer.from('GIFxxa0100'), 'image/gif'),
    { code: 'attachment_integrity_invalid' });
  assert.doesNotThrow(() => validateAttachmentBytes(Buffer.from('RIFF0000WEBPVP8L'), 'image/webp'));
  // WEBP at offset 8 without the RIFF header is exactly the collision the old check admitted.
  assert.throws(() => validateAttachmentBytes(Buffer.from('000000000000WEBP0000'), 'image/webp'),
    { code: 'attachment_integrity_invalid' });
  assert.doesNotThrow(() => validateAttachmentBytes(Buffer.from('plain utf-8 text'), 'text/plain'));
});

test('a managed-copy write failure leaves no orphaned attachment directory', async () => {
  await withTemporary('nna-attach-orphan-', async (root) => {
    const makeManager = (writeFileImpl) => new AttachmentManager({
      config: { enabled: true, maxBytes: 1_000_000, retain: true },
      root, router: null, persist: async () => undefined, status: async () => undefined,
      resolveUpload: () => ({ bytes: Buffer.from('hello attachment'), filename: 'note.txt' }),
      writeFile: writeFileImpl,
    });
    // The write fails cleanly: the directory it created must be gone.
    await assert.rejects(makeManager(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); })
      .prepare([{ upload_id: 'up1', mime_type: 'text/plain' }], 'ctx', undefined), { code: 'ENOSPC' });
    assert.deepEqual(await readdir(root), []);
    // A partial write must also be undone, not left as litter inside the directory.
    await assert.rejects(makeManager(async (path, bytes) => {
      await writeFile(path, bytes.subarray(0, 2));
      throw Object.assign(new Error('abort'), { code: 'EABORT' });
    }).prepare([{ upload_id: 'up2', mime_type: 'text/plain' }], 'ctx', undefined), { code: 'EABORT' });
    assert.deepEqual(await readdir(root), []);
  });
});
