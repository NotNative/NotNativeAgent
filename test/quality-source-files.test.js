// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collectSourceFiles, causeDetail } from '../scripts/quality-source-files.js';

test('source limit counts checked JavaScript files, not assets or skipped directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-quality-source-'));
  try {
    await mkdir(join(root, 'nested'));
    await mkdir(join(root, 'node_modules'));
    await writeFile(join(root, 'first.js'), 'export const first = true;\n');
    await writeFile(join(root, 'nested', 'second.js'), 'export const second = true;\n');
    await writeFile(join(root, 'asset.txt'), 'asset\n');
    await writeFile(join(root, 'node_modules', 'ignored.js'), 'broken syntax');
    const files = await collectSourceFiles(root, 2);
    assert.deepEqual(files.sort(), [join(root, 'first.js'), join(root, 'nested', 'second.js')].sort());
    await assert.rejects(collectSourceFiles(root, 1), /source file count exceeds 1/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('source collector rejects symlinks instead of silently omitting linked code', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'nna-quality-link-'));
  try {
    const target = join(root, 'target');
    await mkdir(target);
    await writeFile(join(target, 'source.js'), 'export const value = true;\n');
    try { await symlink(target, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) {
      if (['EPERM', 'EACCES'].includes(error.code)) { context.skip('directory links unavailable'); return; }
      throw error;
    }
    await assert.rejects(collectSourceFiles(root, 2), /source entry is a symlink/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('source collector refuses a file limit that would silently unbind the cap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-quality-limit-'));
  try {
    await writeFile(join(root, 'first.js'), 'export const first = true;\n');
    for (const limit of [undefined, null, NaN, 0, -1, '5', 1.5]) {
      await assert.rejects(collectSourceFiles(root, limit), /source file limit is invalid/u, String(limit));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('source collector returns a stable order and counts every module extension', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-quality-order-'));
  try {
    for (const directory of ['beta', 'alpha']) await mkdir(join(root, directory));
    const expected = [
      join(root, 'alpha', 'a.js'), join(root, 'beta', 'b.js'), join(root, 'zeta.cjs'),
      join(root, 'mid.mjs'), join(root, 'aardvark.js'),
    ];
    for (const path of expected) await writeFile(path, 'export const value = true;\n');
    await writeFile(join(root, 'notes.txt'), 'not source\n');
    const files = await collectSourceFiles(root, 10);
    // A .mjs file that escaped the walk would also escape the size and syntax gates.
    assert.deepEqual(files, [...expected].sort());
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('source collector keeps a diagnostic when the failure is not an error object', () => {
  assert.equal(causeDetail('boom'), 'boom');
  assert.equal(causeDetail(new Error('plain message')), 'plain message');
  assert.equal(causeDetail(Object.assign(new Error(''), { code: 'EPERM' })), 'EPERM');
  assert.equal(causeDetail(undefined), 'undefined');
});
