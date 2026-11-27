// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectDataPermissions } from '../src/data-permissions.js';

test('AC-PRIV-04 POSIX permission inspection warns on group or other access', async () => {
  const secure = await inspectDataPermissions('/data', {
    platform: 'linux', stat: async () => ({ mode: 0o40700, isDirectory: () => true, isSymbolicLink: () => false }),
  });
  const exposed = await inspectDataPermissions('/data', {
    platform: 'linux', stat: async () => ({ mode: 0o40755, isDirectory: () => true, isSymbolicLink: () => false }),
  });
  assert.deepEqual(secure, { status: 'ready', root: '/data', mode: '0700' });
  assert.equal(exposed.status, 'degraded');
  assert.match(exposed.warning, /group or other/u);
});

test('POSIX permission inspection rejects files and symlinked data roots', async () => {
  for (const info of [
    { mode: 0o100600, isDirectory: () => false, isSymbolicLink: () => false },
    { mode: 0o40700, isDirectory: () => false, isSymbolicLink: () => true },
  ]) {
    const status = await inspectDataPermissions('/data', { platform: 'linux', lstat: async () => info });
    assert.equal(status.status, 'degraded');
    assert.equal(status.code, 'data_root_not_private_directory');
  }
});

test('AC-PRIV-04 Windows reports native ACL verification status truthfully', async () => {
  const status = await inspectDataPermissions('C:\\Users\\operator\\.nna', { platform: 'win32' });
  assert.equal(status.status, 'unknown');
  assert.equal(status.enforcement, 'windows_installer_acl');
  assert.match(status.warning, /native Windows release audit/u);
});

test('data permission inspection fails closed and keeps the underlying failure visible', async () => {
  const { inspectDataPermissions } = await import('../src/data-permissions.js');
  const posix = { platform: 'linux' };
  // An adapter that rejects with a non-error must still return the frozen status.
  const noError = await inspectDataPermissions('/root', { ...posix, lstat: async () => { throw null; } });
  assert.equal(noError.status, 'degraded');
  assert.equal(noError.code, 'permission_check_failed');
  // The underlying failure message rides along, redacted to a bounded excerpt.
  const denied = await inspectDataPermissions('/root', {
    ...posix,
    lstat: async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); },
  });
  assert.equal(denied.status, 'degraded');
  assert.equal(denied.code, 'EACCES');
  assert.match(denied.detail, /EACCES: permission denied/u);
  // A stats object without a mode cannot attest privacy: fail closed, never "ready".
  const modeless = await inspectDataPermissions('/root', {
    ...posix,
    lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
  });
  assert.equal(modeless.status, 'degraded');
  assert.equal(modeless.warning, 'data root mode could not be determined');
  // A root owned by another uid is not private to this process (POSIX only).
  const original = process.getuid;
  process.getuid = () => 1000;
  try {
    const foreign = await inspectDataPermissions('/root', {
      ...posix,
      lstat: async () => ({ isDirectory: () => true, mode: 0o700, uid: 0 }),
    });
    assert.equal(foreign.status, 'degraded');
    assert.match(foreign.warning, /another account/u);
    const own = await inspectDataPermissions('/root', {
      ...posix,
      lstat: async () => ({ isDirectory: () => true, mode: 0o700, uid: 1000 }),
    });
    assert.equal(own.status, 'ready');
  } finally {
    if (original === undefined) delete process.getuid; else process.getuid = original;
  }
});
