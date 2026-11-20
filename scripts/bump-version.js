// SPDX-License-Identifier: Apache-2.0
import { open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProcessIdentity } from '../src/reliability/process-identity.js';

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function bumpVersion(root, options = {}, io = {}) {
  // Why: an unresolved relative root would place the lock wherever the caller's cwd
  // happens to be, so the root is canonical before anything is written into it.
  const resolvedRoot = resolve(root);
  if (!(await stat(resolvedRoot)).isDirectory()) throw new Error(`version bump root is not a directory: ${resolvedRoot}`);
  return withVersionLock(resolvedRoot, () => bumpVersionLocked(resolvedRoot, options, io), io.processIdentity);
}

async function bumpVersionLocked(root, options, io) {
  const read = io.readFile ?? readFile;
  const write = io.writeFile ?? atomicWrite;
  const versionPath = join(root, 'VERSION');
  const packagePath = join(root, 'package.json');
  const productPath = join(root, 'src', 'product.js');
  const sbomPath = join(root, 'SBOM.spdx.json');
  const originals = await Promise.all([
    read(versionPath, 'utf8'), read(packagePath, 'utf8'),
    read(productPath, 'utf8'), read(sbomPath, 'utf8'),
  ]);
  const current = originals[0].trim();
  const match = /^(\d{8})-([1-9]\d*)$/u.exec(current);
  if (!match) throw new Error('VERSION does not use YYYYMMDD-iteration');
  const date = options.date ?? localDate(new Date());
  if (!/^\d{8}$/u.test(date) || !validDate(date)) throw new Error('--date must be a real YYYYMMDD date');
  const iteration = options.iteration ?? (date === match[1] ? Number(match[2]) + 1 : 1);
  if (!Number.isSafeInteger(iteration) || iteration < 1) throw new Error('--iteration must be a positive integer');
  // Why: release gates check only mutual consistency, so a rewrite to a lower date
  // (or a repeated iteration) would pass as a "bump" and corrupt version order.
  // Compatibility: a deliberate backwards stamp (update fixtures) opts out explicitly.
  if (options.allowLowerVersion !== true) {
    if (date < match[1]) throw new Error(`--date ${date} precedes the current version date ${match[1]}`);
    if (date === match[1] && iteration <= Number(match[2])) {
      throw new Error(`--iteration ${iteration} must exceed the current iteration ${match[2]}`);
    }
  }
  const version = `${date}-${iteration}`;
  const packageVersion = `${date}.0.${iteration}`;
  const packageJson = parseMetadata(originals[1], packagePath);
  const nextProduct = originals[2].replace(/export const VERSION = ['"][^'"]*['"];/u, `export const VERSION = '${version}';`);
  if (nextProduct === originals[2]) throw new Error('runtime VERSION declaration was not found');
  const sbom = parseMetadata(originals[3], sbomPath);
  const primaryPackage = describedProductPackage(sbom);
  packageJson.version = packageVersion;
  packageJson.nna_version = version;
  sbom.name = `NotNativeAgent-${version}`;
  sbom.documentNamespace = `https://example.invalid/not-native-agent/sbom/${version}`;
  primaryPackage.versionInfo = version;
  const entries = [
    { path: versionPath, before: originals[0], after: `${version}\n` },
    { path: packagePath, before: originals[1], after: `${JSON.stringify(packageJson, null, 2)}\n` },
    { path: productPath, before: originals[2], after: nextProduct },
    { path: sbomPath, before: originals[3], after: `${JSON.stringify(sbom, null, 2)}\n` },
  ];
  await writeSynchronized(entries, write, io.writeFile ? {} : { read });
  return Object.freeze({ current, version });
}

export async function writeSynchronized(entries, write = writeFile, options = {}) {
  // Why: rollback must be able to tell "never written" from "written then failed", so
  // every attempted entry is verified regardless of which writers were injected.
  const read = options.read ?? readFile;
  const attempted = [];
  try {
    for (const entry of entries) {
      if (await read(entry.path, 'utf8') !== entry.before) {
        throw new Error(`version source changed during publication: ${entry.path}`);
      }
      // A write can truncate the destination before rejecting. Include that path in rollback.
      attempted.push(entry);
      await write(entry.path, entry.after, 'utf8');
    }
  } catch (error) {
    const rollbackFailures = []; const affected = [];
    for (const entry of [...attempted].reverse()) {
      try {
        const current = await read(entry.path, 'utf8');
        if (current === entry.before) continue;
        if (current !== entry.after) throw new Error(`version destination changed before rollback: ${entry.path}`);
        await write(entry.path, entry.before, 'utf8');
      }
      catch (rollbackError) { rollbackFailures.push(rollbackError); affected.push(entry.path); }
    }
    if (rollbackFailures.length > 0) {
      throw new AggregateError([error, ...rollbackFailures], `version update and rollback failed for: ${affected.join(', ')}`, { cause: error });
    }
    throw error;
  }
}

async function withVersionLock(root, action, processIdentity = new ProcessIdentity()) {
  const path = join(root, '.nna-version-bump.lock');
  let handle;
  let acquired = false;
  for (let attempt = 0; attempt < 3 && !acquired; attempt += 1) {
    try { handle = await open(path, 'wx', 0o600); acquired = true; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stale = await inspectStaleLock(path, processIdentity);
      if (!stale) throw new Error(`version bump is already active; verify no bump is running before removing ${path}`);
      // Preserve the stale record rather than deleting the evidence of who held it.
      await rename(path, `${path}.stale.${Date.now()}.${randomUUID()}`);
    }
  }
  if (!acquired) throw new Error(`version bump lock could not be acquired: ${path}`);
  let actionFailure;
  try {
    await handle.writeFile(`${process.pid}\n`, 'utf8');
    await handle.sync();
    return await action();
  } catch (error) { actionFailure = error; throw error; }
  finally {
    // Why: a cleanup failure must not replace the diagnostic that explains the failed bump.
    const cleanup = [];
    try { await handle.close(); } catch (error) { cleanup.push(error); }
    try { await unlink(path); } catch (error) { if (error.code !== 'ENOENT') cleanup.push(error); }
    if (actionFailure === undefined && cleanup.length > 0) throw cleanup[0];
  }
}

// Why: a bump killed mid-run leaves its lock behind forever, so a lock is reclaimed only
// when its owner is verifiably gone; unreadable or unverifiable owners are never reclaimed.
async function inspectStaleLock(path, processIdentity) {
  let pid;
  try { pid = Number((await readFile(path, 'utf8')).trim()); }
  catch { return false; }
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) return false;
  return !processIdentity.live(pid);
}

async function atomicWrite(path, content) {
  const staged = `${path}.nna-bump-${process.pid}-${randomUUID()}.tmp`;
  let handle;
  try {
    // Invariant: replacement preserves POSIX readability and executable bits of the source.
    const mode = process.platform === 'win32' ? null : (await stat(path)).mode & 0o777;
    handle = await open(staged, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    if (mode !== null) await handle.chmod(mode);
    await handle.sync();
    await handle.close(); handle = null;
    await rename(staged, path);
    if (process.platform !== 'win32') {
      const directory = await open(dirname(path), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } finally {
    if (handle) await handle.close();
    await unlink(staged).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

function describedProductPackage(sbom) {
  const packages = Array.isArray(sbom.packages) ? sbom.packages : [];
  const relationships = Array.isArray(sbom.relationships) ? sbom.relationships : [];
  const validId = (value) => typeof value === 'string' && value.trim().length > 0;
  const packageIds = packages.map((entry) => entry?.SPDXID);
  // Invariant: a document relationship must identify one unambiguous package before its version changes.
  if (!validId(sbom.SPDXID) || packageIds.some((id) => !validId(id) || id === sbom.SPDXID)
    || new Set(packageIds).size !== packageIds.length) {
    throw new Error('SBOM must describe exactly one NotNativeAgent package');
  }
  const descriptions = relationships.filter((relation) => relation?.spdxElementId === sbom.SPDXID
    && relation.relationshipType === 'DESCRIBES');
  const matches = packages.filter((entry) => entry?.name === 'not-native-agent'
    && typeof entry.versionInfo === 'string'
    && descriptions.filter((relation) => relation.relatedSpdxElement === entry.SPDXID).length === 1);
  if (matches.length !== 1) throw new Error('SBOM must describe exactly one NotNativeAgent package');
  return matches[0];
}

function parseMetadata(source, path) {
  let value;
  try { value = JSON.parse(source); }
  catch (error) { throw new Error(`${path} is not valid JSON`, { cause: error }); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return value;
}

export function argumentsFrom(values) {
  const result = {}; const seen = new Set();
  for (let index = 0; index < values.length; index += 1) {
    const option = values[index];
    if (option !== '--date' && option !== '--iteration') throw new Error(`unknown option ${option}`);
    if (seen.has(option)) throw new Error(`duplicate option ${option}`);
    seen.add(option);
    if (index + 1 >= values.length || values[index + 1].startsWith('--')) throw new Error(`missing value for ${option}`);
    const value = values[++index];
    if (option === '--date') result.date = value;
    else {
      // Compatibility: the CLI and the library enforce the same positive-integer rule,
      // so `--iteration 0` fails here with the message a caller would see either way.
      if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
        throw new Error('--iteration must be a positive integer');
      }
      result.iteration = Number(value);
    }
  }
  return result;
}

function localDate(value) {
  const year = value.getFullYear().toString().padStart(4, '0');
  const month = (value.getMonth() + 1).toString().padStart(2, '0');
  const day = value.getDate().toString().padStart(2, '0');
  return `${year}${month}${day}`;
}

function validDate(value) {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  if (year < 1 || month < 1 || month > 12) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= days[month - 1];
}

async function main() {
  const result = await bumpVersion(scriptRoot, argumentsFrom(process.argv.slice(2)));
  process.stdout.write(`Advanced NotNativeAgent from ${result.current} to ${result.version}.\n`);
  process.stdout.write('Platform conformance and release hashes intentionally remain stale until rerun.\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`version bump failed: ${error?.message ?? 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
