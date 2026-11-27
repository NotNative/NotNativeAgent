// SPDX-License-Identifier: Apache-2.0
import { lstat } from 'node:fs/promises';

// Any permission bit for group or other users degrades the private data-root posture.
const GROUP_OR_OTHER_PERMISSION_BITS = 0o077;

export async function inspectDataPermissions(root, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return Object.freeze({
      status: 'unknown', root, enforcement: 'windows_installer_acl',
      warning: 'ACL verification requires the native Windows release audit',
    });
  }
  try {
    // Why: lstat by default — the posture claim is about the physical directory; an
    // injected stat (which follows links) is for adapters that already resolved the
    // real path themselves.
    const info = await (options.lstat ?? options.stat ?? lstat)(root);
    if (!info.isDirectory?.()) {
      return Object.freeze({
        status: 'degraded', root, code: 'data_root_not_private_directory',
        warning: 'data root is not a private physical directory',
      });
    }
    // Why: fail closed — an adapter stats object without a mode cannot attest the
    // private-directory posture, and coercing undefined to 0 would report a false
    // "ready" on a security check.
    if (typeof info.mode !== 'number') {
      return Object.freeze({
        status: 'degraded', root, code: 'data_root_not_private_directory',
        warning: 'data root mode could not be determined',
      });
    }
    // Why: permission bits alone do not prove privacy — a 0700 root owned by another
    // account is not private to this process. Platforms without getuid skip the check.
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null && typeof info.uid === 'number' && info.uid !== uid) {
      return Object.freeze({
        status: 'degraded', root, code: 'data_root_not_private_directory',
        mode: `0${(info.mode & 0o777).toString(8).padStart(3, '0')}`,
        warning: 'data root is owned by another account',
      });
    }
    const exposed = info.mode & GROUP_OR_OTHER_PERMISSION_BITS;
    return Object.freeze({
      status: exposed === 0 ? 'ready' : 'degraded', root,
      mode: `0${(info.mode & 0o777).toString(8).padStart(3, '0')}`,
      ...(exposed === 0 ? {} : { warning: 'data root permits group or other access' }),
    });
  } catch (error) {
    return Object.freeze({
      status: 'degraded', root, code: error?.code ?? 'permission_check_failed',
      // Why: a redacted excerpt of the underlying failure — EACCES, ENOENT and EPERM
      // otherwise collapse into one indistinguishable warning.
      detail: typeof error?.message === 'string' ? error.message.slice(0, 200) : undefined,
      warning: 'data-root permissions could not be inspected; consult local diagnostics for the underlying failure',
    });
  }
}
