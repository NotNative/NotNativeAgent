// SPDX-License-Identifier: Apache-2.0
const ATTACHMENT_KEYS = new Set(['path', 'upload_id', 'mime_type', 'filename']);
// Why: NAME_MAX is byte-based, not code-unit based; a 255-character CJK name is 765 bytes
// and fails on disk with ENAMETOOLONG after passing a code-unit bound. This stays a local
// constant rather than a PROTOCOL_LIMITS entry because it bounds one filesystem component,
// not protocol traffic.
const MAX_ATTACHMENT_FILENAME_BYTES = 255;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const FILENAME_FORBIDDEN_CHARACTERS = /[\\/:*?"<>|]/u;
// Why: Windows strips trailing dots and spaces and reserves device names, so these names
// collide or fail on disk even though they contain no separator.
const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

// Invariant: this is a SYNTAX check only. Absolute paths, drive specs, UNC prefixes and
// '..' segments are admitted on purpose because the local client names real files; the
// value's containment is the resolver's job (resolve plus prefix/realpath confinement).
// A true result here must never be read as "inside the workspace".
export function validLocalAttachmentPath(value, maxChars = 4_096) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars
    && value.trim().length > 0 && !CONTROL_CHARACTERS.test(value);
}

export function declaredAttachmentKeys(value) {
  // Why: a boolean predicate answers non-records with false; it neither throws on null nor
  // vacuously accepts a coerced primitive or an array, keeping the contract independent of
  // whatever isRecord guard a call site happens to run first.
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).every((key) => ATTACHMENT_KEYS.has(key));
}

export function validAttachmentFilename(value) {
  if (value === undefined) return true;
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  if (Buffer.byteLength(value, 'utf8') > MAX_ATTACHMENT_FILENAME_BYTES) return false;
  // Why: '.' and '..' are path components and trailing dots/spaces are stripped on Windows;
  // AttachmentManager#stage joins an accepted name into a managed path, so neither passes.
  if (value === '.' || value === '..' || /[. ]$/u.test(value)) return false;
  if (FILENAME_FORBIDDEN_CHARACTERS.test(value) || CONTROL_CHARACTERS.test(value)) return false;
  return !WINDOWS_RESERVED_NAMES.test(value);
}

// Why: the managed copy may only be named by a safe single component; anything else falls
// back to a caller-supplied deterministic name. Shared by the staging writer and the path
// ownership check so the two can never disagree about the on-disk name.
export function managedCopyName(sourceName, fallback) {
  return typeof sourceName === 'string' && validAttachmentFilename(sourceName) ? sourceName : fallback;
}
