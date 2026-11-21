// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { declaredAttachmentKeys, validAttachmentFilename, validLocalAttachmentPath } from '../src/attachment-descriptor.js';
import { AttachmentManager } from '../src/attachments.js';

test('declared key checking answers false for non-records instead of throwing or accepting', () => {
  for (const bad of [null, undefined, 42, true, 'text', [], ['path']]) {
    assert.equal(declaredAttachmentKeys(bad), false, String(bad));
  }
  assert.equal(declaredAttachmentKeys({ path: 'notes.txt', mime_type: 'text/plain' }), true);
  assert.equal(declaredAttachmentKeys({ upload_id: 'up-1', mime_type: 'image/png', filename: 'a.png' }), true);
  assert.equal(declaredAttachmentKeys({ path: 'x', unexpected: 1 }), false);
});

test('attachment filenames refuse path components, reserved names, and byte-oversize names', () => {
  assert.equal(validAttachmentFilename(undefined), true);
  for (const good of ['photo-1.png', 'документ.txt', 'notes.md', 'a'.repeat(255)]) {
    assert.equal(validAttachmentFilename(good), true, good);
  }
  for (const bad of ['', '   ', '\u00a0', '.', '..', 'NUL', 'con.txt', 'COM1', 'lpt9.log',
    'trailing.', 'trailing ', 'a/b', 'a\\b', 'a:b', 'a*b', 'control\u0001char',
    'a'.repeat(256), '字'.repeat(86)]) {
    assert.equal(validAttachmentFilename(bad), false, bad);
  }
});

test('the local path validator stays an explicit syntax-only contract', () => {
  // Invariant: containment is enforced where the path is resolved, not here; these are
  // deliberately admitted so the pin fails loudly if anyone turns this into a fake sandbox.
  assert.equal(validLocalAttachmentPath('../relative/up.txt'), true);
  assert.equal(validLocalAttachmentPath('C:\\users\\op\\report.pdf'), true);
  assert.equal(validLocalAttachmentPath(''), false);
  assert.equal(validLocalAttachmentPath('   '), false);
  assert.equal(validLocalAttachmentPath('x'.repeat(4_097)), false);
});

async function managerWithUpload(root, filename) {
  const persist = async () => undefined;
  return new AttachmentManager({
    config: { enabled: true, maxBytes: 1_000_000, retain: true },
    root, router: null, persist, status: async () => undefined,
    resolveUpload: () => ({ bytes: Buffer.from('hello attachment'), filename }),
  });
}

test('a native upload with an escaping filename is stored under the attachment id, not its name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-attach-escape-'));
  try {
    const manager = await managerWithUpload(root, '../escape.txt');
    const { admitted, failures } = await manager.prepare([{ upload_id: 'up1', mime_type: 'text/plain' }], 'look', undefined);
    assert.equal(failures.length, 0);
    assert.equal(admitted.length, 1);
    const fact = admitted[0];
    assert.equal(basename(fact.managedPath), fact.id);
    assert.equal(fact.sourceName, '../escape.txt');
    await assert.rejects(stat(join(root, 'escape.txt')), { code: 'ENOENT' });
    assert.equal((await readFile(fact.managedPath, 'utf8')), 'hello attachment');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a native upload with a well-formed filename keeps that filename for the managed copy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-attach-name-'));
  try {
    const manager = await managerWithUpload(root, 'photo-note.txt');
    const { admitted } = await manager.prepare([{ upload_id: 'up2', mime_type: 'text/plain' }], 'look', undefined);
    assert.equal(admitted.length, 1);
    assert.equal(basename(admitted[0].managedPath), 'photo-note.txt');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a restored fact whose managed path escaped the attachment directory is refused, not read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-attach-restore-'));
  const outside = join(root, '..', 'nna-attach-escaped-victim.txt');
  try {
    await writeFile(outside, 'not this attachment', 'utf8');
    const manager = new AttachmentManager({
      config: { enabled: true, maxBytes: 1_000_000, retain: true },
      root, router: null, persist: async () => undefined, status: async () => undefined,
    });
    manager.restore([{
      type: 'attachment_fact',
      payload: {
        type: 'attachment_fact', id: 'attachment_escaped', state: 'pending_failed', mimeType: 'text/plain',
        sourceName: '../nna-attach-escaped-victim.txt', size: 19,
        sha256: '0'.repeat(64), managedPath: outside, createdAt: new Date().toISOString(),
      },
    }]);
    // The escaping fact is refused at restore (never adopted), so there is nothing to retry.
    await assert.rejects(manager.retry('attachment_escaped', 'look', undefined), { code: 'attachment_retry_invalid' });
    assert.equal(await readFile(outside, 'utf8'), 'not this attachment');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});
