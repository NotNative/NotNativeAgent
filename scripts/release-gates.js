// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const RELEASE_EXCLUDED_ROOT_PREFIXES = Object.freeze([
  'docs/planning/', 'docs/benchmarks/', 'docs/conformance/',
  'docs/architecture/',
]);
// Why: these names mean the same thing at any depth. Matched only against the repository root,
// `src/node_modules/...` or `test/.git/...` started with an included prefix instead and were
// hashed into the manifest and the version seal, while the root-anchored forms could never match
// anything the include list admits.
const RELEASE_EXCLUDED_SEGMENTS = Object.freeze([
  'node_modules', '.git', '.nna', '.tmp', '.tmp-npm-cache', '.npm-cache',
]);
// docs/ ships product documentation only; planning/development artifacts,
// architecture records, generated graphs, benchmark reports, and release
// evidence are local/operator-owned and stay out of the manifest
// (the conformance JSON is still read for its required-evidence checks).
const RELEASE_INCLUDED_PREFIXES = Object.freeze(['src/', 'resources/', 'docs/', 'scripts/', 'test/']);
const RELEASE_INCLUDED_ROOT_FILES = new Set([
  'package.json', 'README.md', 'VERSION', 'LICENSE', 'NOTICE', 'SECURITY.md', 'SUPPORT.md',
  'THIRD_PARTY_NOTICES.md', 'SBOM.spdx.json', 'RELEASE_MANIFEST.sha256', 'RELEASE_VERSIONS.json',
  'install.ps1', 'install.sh', 'uninstall.ps1', 'uninstall.sh',
]);
const releaseVersion = (await requiredText('VERSION'))?.trim() ?? '';
const packageJson = await json('package.json');
const sbom = await json('SBOM.spdx.json');
const thirdPartyNotices = await readFile(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8').catch(() => '');
const conformancePath = await latestConformancePath();
const conformance = conformancePath ? await json(conformancePath) : null;
const versionLedger = await json('RELEASE_VERSIONS.json');
const productSource = await requiredText('src/product.js') ?? '';
if (packageJson && packageJson.license !== 'Apache-2.0') errors.push('package license is not Apache-2.0');
verifyRuntimeDependencies();
if (sbom && sbom.spdxVersion !== 'SPDX-2.3') errors.push('SBOM format is invalid');
verifyDependencies();
const versionMatch = /^(\d{8})-([1-9]\d*)$/u.exec(releaseVersion);
if (!versionMatch) errors.push('VERSION does not use YYYYMMDD-iteration');
const mappedPackageVersion = versionMatch ? `${versionMatch[1]}.0.${versionMatch[2]}` : null;
if (packageJson && (packageJson.nna_version !== releaseVersion || packageJson.version !== mappedPackageVersion)) errors.push('package versions disagree with VERSION');
if (sbom) {
  const productPackage = sbomProductPackage();
  if (!productPackage) errors.push('SBOM does not describe the product package');
  else if (productPackage.versionInfo !== releaseVersion) errors.push('SBOM version disagrees with VERSION');
}
if (!productSource.includes(`VERSION = '${releaseVersion}'`)) errors.push('runtime version disagrees with VERSION');
if (conformance && conformance.release !== releaseVersion) errors.push('platform conformance version disagrees with VERSION');
for (const result of conformance?.results ?? []) {
  if (result.release !== releaseVersion) {
    errors.push(`platform evidence version disagrees: ${result.environment ?? 'unnamed environment'}`);
  }
}
if (conformance?.results?.some((item) => item.installer_lifecycle !== 'passed')) errors.push('platform installer conformance is incomplete');
if (conformance?.results?.some((item) => !item.missing_node_bootstrap?.startsWith('passed'))) errors.push('dependency bootstrap conformance is incomplete');
if (conformance?.results?.some((item) => !item.reinstall_replacement?.includes('data preserved'))) errors.push('reinstall preservation conformance is incomplete');
if (conformance?.results?.some((item) => !item.bare_launch_onboarding?.startsWith('passed'))) errors.push('bare launch conformance is incomplete');
for (const platform of ['windows', 'linux', 'macos']) {
  if (conformance && !conformance.results?.some((item) => item.environment?.toLowerCase().includes(platform))) {
    errors.push(`native ${platform} conformance evidence is missing`);
  }
}
for (const required of [
  'VERSION', 'RELEASE_VERSIONS.json', 'LICENSE', 'NOTICE', 'SECURITY.md', 'SUPPORT.md', 'THIRD_PARTY_NOTICES.md',
  'SBOM.spdx.json', 'docs/RELEASE_READINESS.md', 'docs/INSTALLATION.md', 'docs/VERSIONING.md',
  'scripts/bump-version.js',
  conformancePath,
  'install.ps1', 'uninstall.ps1', 'install.sh', 'uninstall.sh',
]) {
  if (!required) { errors.push('platform conformance evidence is missing'); continue; }
  try { await readFile(join(root, required)); } catch { errors.push(`${required} is missing`); }
}
run(process.execPath, ['scripts/quality-gates.js']);
// Serial: tests that spawn installers and loopback servers contend on shared machine
// state — parallel runners make them flake.
run(process.execPath, ['--test', '--test-concurrency=1', 'test/*.test.js']);
const writeRequested = process.argv.includes('--write-hashes');
// Invariant: --write-hashes records the CURRENT content set even when unrelated gates are
// red (e.g. operator-owned platform conformance awaiting its rerun); writing
// hashes certifies nothing — this gate still exits 1 below on those errors,
// and the verify path (no flag) still enforces the recorded hashes.
try { await finishReleaseHashes(writeRequested, errors.length); }
catch (error) { errors.push(`release file validation failed: ${error.message}`); }
if (errors.length > 0) {
  process.stderr.write(`${errors.join('\n')}\n`); process.exitCode = 1;
} else process.stdout.write('automated release-candidate gates passed\n');

async function finishReleaseHashes(writeRequested, priorGateErrorCount) {
  // Security: A conflicting or invalid seal is an integrity failure, not an unrelated gate error.
  const mayWriteHashes = await verifyVersionLedger(
    writeRequested && priorGateErrorCount === 0, !writeRequested || priorGateErrorCount === 0,
  );
  if (writeRequested && mayWriteHashes && priorGateErrorCount > 0) {
    // Why: in this mode verifyVersionLedger deliberately records no seal and reports nothing, so
    // without this line the manifest visibly changes while nothing states that the release is
    // still unsealed and that a verify run will refuse it.
    errors.push(`release remains unsealed for ${releaseVersion}: hashes were rewritten while ${priorGateErrorCount} gate error(s) stand`);
  }
  if (writeRequested) {
    if (mayWriteHashes) await writeHashes();
  } else await verifyReleaseHashes();
}

// Why: this file already identifies the product package by name (verifyDependencies filters its
// dependency list on it), so the version check must not trust generation order. Position zero can
// hold a dependency after a regenerated SBOM, which would fail spuriously or, worse, mask real
// drift in the product's own versionInfo.
function sbomProductPackage() {
  const packages = Array.isArray(sbom?.packages) ? sbom.packages : [];
  return packages.find((candidate) => candidate.name === packageJson?.name) ?? null;
}

// Why: npm installs optional dependencies by default and resolves peer dependencies, so both
// describe code that can load at runtime. Checking only `dependencies` let a dependency move to
// another map and pass the gate, while the SBOM checks only see what the SBOM happens to list.
function verifyRuntimeDependencies() {
  if (!packageJson) return;
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    if (Object.keys(packageJson[field] ?? {}).length > 0) errors.push(`runtime dependencies are not empty: ${field}`);
  }
}

function verifyDependencies() {
  if (!sbom || !packageJson) return;
  const packages = Array.isArray(sbom.packages) ? sbom.packages : [];
  for (const item of packages.filter((candidate) => candidate.name !== packageJson.name)) {
    if (item.versionInfo !== undefined
      && (typeof item.versionInfo !== 'string' || item.versionInfo.length === 0)) {
      errors.push(`SBOM dependency version is invalid: ${item.name}`);
    }
    if (item.versionInfo === undefined && (typeof item.comment !== 'string' || item.comment.length === 0)) {
      errors.push(`SBOM dependency without a known version needs an explanatory comment: ${item.name}`);
    }
    if (typeof item.licenseDeclared !== 'string' || typeof item.licenseConcluded !== 'string') errors.push(`SBOM dependency license is missing: ${item.name}`);
    if (!thirdPartyNotices.includes(item.name)) errors.push(`third-party notice is missing for SBOM dependency: ${item.name}`);
  }
  const searxng = packages.find((candidate) => candidate.name === 'SearXNG');
  if (!searxng?.checksums?.some((checksum) => (
    checksum.algorithm === 'SHA256' && /^[0-9a-f]{64}$/u.test(checksum.checksumValue)
  ))) {
    errors.push('SearXNG checksum is missing from SBOM');
  }
}

async function writeHashes() {
  const lines = [];
  for (const file of await releaseContentFiles()) {
    const hash = createHash('sha256').update(await readReleaseFile(file.path, file.name)).digest('hex');
    lines.push(`${hash} *${file.name}`);
  }
  await writeAtomic(join(root, 'RELEASE_MANIFEST.sha256'), `${lines.join('\n')}\n`);
}

async function verifyReleaseHashes() {
  let manifest;
  try { manifest = await readFile(join(root, 'RELEASE_MANIFEST.sha256'), 'utf8'); }
  catch { errors.push('RELEASE_MANIFEST.sha256 is missing; run release:check -- --write-hashes'); return; }
  const expected = new Map();
  for (const line of manifest.split(/\r?\n/u).filter(Boolean)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/u.exec(line);
    // Why: several hundred hashed paths make a nameless "malformed line" message unfindable, and
    // a later duplicate silently overwrote an earlier hash for the same file.
    if (!match) { errors.push(`release manifest line is malformed: ${line.slice(0, 160)}`); continue; }
    if (expected.has(match[2])) errors.push(`release manifest lists the same file twice: ${match[2]}`);
    expected.set(match[2], match[1]);
  }
  const actualPaths = (await releaseContentFiles()).map((file) => file.name).sort();
  const differences = [];
  for (const name of actualPaths) {
    const actualHash = createHash('sha256').update(await readReleaseFile(join(root, name), name)).digest('hex');
    const expectedHash = expected.get(name);
    if (!expectedHash) { differences.push(`release manifest missing file: ${name}`); continue; }
    if (actualHash !== expectedHash) differences.push(`release artifact mismatch: ${name}`);
    expected.delete(name);
  }
  for (const name of expected.keys()) differences.push(`release manifest references missing file: ${name}`);
  if (differences.length > 0) {
    const visible = differences.slice(0, 20);
    errors.push(...visible);
    if (differences.length > visible.length) {
      errors.push(`release manifest has ${differences.length - visible.length} additional difference(s)`);
    }
  }
}

async function verifyVersionLedger(recordMissing, reportMissing = true) {
  if (!versionLedger || versionLedger.schema_version !== 1 || !Array.isArray(versionLedger.releases)) {
    errors.push('release version ledger is invalid'); return false;
  }
  const seenVersions = new Set();
  for (const item of versionLedger.releases) {
    if (!item || typeof item.version !== 'string' || !/^\d{8}-[1-9]\d*$/u.test(item.version)
      || typeof item.content_sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(item.content_sha256)
      || seenVersions.has(item.version)) {
      errors.push('release version ledger has an invalid or duplicate seal'); return false;
    }
    seenVersions.add(item.version);
  }
  const digest = await candidateDigest();
  const existing = versionLedger.releases.find((item) => item.version === releaseVersion);
  if (existing && existing.content_sha256 !== digest) {
    errors.push(`version ${releaseVersion} is already sealed with different content; bump VERSION`);
    return false;
  }
  if (existing) return true;
  if (!recordMissing) {
    if (reportMissing) errors.push(`version ${releaseVersion} is not sealed; run release:check -- --write-hashes`);
    return true;
  }
  versionLedger.releases.push({ version: releaseVersion, content_sha256: digest });
  await writeAtomic(join(root, 'RELEASE_VERSIONS.json'), `${JSON.stringify(versionLedger, null, 2)}\n`);
  return true;
}

async function candidateDigest() {
  const excluded = new Set(['RELEASE_MANIFEST.sha256', 'RELEASE_VERSIONS.json']);
  const files = (await collect(root)).map((path) => ({
    path, name: relative(root, path).replaceAll('\\', '/'),
  })).filter((item) => !excluded.has(item.name) && releaseEligible(item.path))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const digest = createHash('sha256');
  for (const file of files) {
    digest.update(file.name); digest.update('\0');
    digest.update(await readReleaseFile(file.path, file.name)); digest.update('\0');
  }
  return digest.digest('hex');
}

async function readReleaseFile(path, name) {
  try { return await readFile(path); }
  catch (error) {
    throw new Error(`release file could not be read: ${name}: ${error.code ?? error.message}`, { cause: error });
  }
}

async function collect(directory) {
  const result = [];
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    throw new Error(`release file scan failed at ${relative(root, directory) || '.'}: ${error.code ?? error.message}`, { cause: error });
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!releaseEligible(path, true)) continue;
      for (const child of await collect(path)) result.push(child);
      continue;
    }
    // Why: only regular files can be release content. A symlink would have the manifest certify
    // bytes from outside the tree, and a device or FIFO would hang the unbounded read downstream,
    // so a non-regular entry stops the scan instead of being packaged silently.
    if (!entry.isFile()) {
      throw new Error(`release tree holds a non-regular entry: ${relative(root, path).replaceAll('\\', '/')}`);
    }
    result.push(path);
  }
  return result;
}

function releaseEligible(path, isDirectory = false) {
  // Invariant: path.relative strips trailing separators on both POSIX and Windows.
  const name = relative(root, path).replaceAll('\\', '/') + (isDirectory ? '/' : '');
  if (RELEASE_EXCLUDED_ROOT_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
  if (name.split('/').some((segment) => RELEASE_EXCLUDED_SEGMENTS.includes(segment))) return false;
  return RELEASE_INCLUDED_ROOT_FILES.has(name)
    || RELEASE_INCLUDED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function run(command, args) {
  // Why: this spawns the quality gates and the whole test suite, whose combined output passes the
  // 1 MiB spawnSync default on any red run. Node then truncates and reports a null status, and the
  // operator was handed a stderr fragment as the cause with the real error dropped.
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status === 0) return;
  const detail = [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join('\n');
  errors.push([
    `${args.join(' ')} failed: status ${result.status ?? 'null'}`,
    result.error ? `spawn error: ${result.error.message}` : null,
    result.signal ? `signal: ${result.signal}` : null,
    // Bounded: a full suite dump would bury the other gate errors this script reports.
    detail ? `output (last 4000 chars):\n${detail.slice(-4_000)}` : 'no output captured',
  ].filter(Boolean).join('\n'));
}

async function json(path) {
  try { return JSON.parse(await readFile(join(root, path), 'utf8')); }
  catch (error) { errors.push(`${path} could not be read as JSON: ${error.code ?? error.message}`); return null; }
}

async function requiredText(path) {
  try { return await readFile(join(root, path), 'utf8'); }
  catch (error) { errors.push(`${path} could not be read: ${error.code ?? error.message}`); return null; }
}

async function latestConformancePath() {
  const directory = 'docs/conformance';
  try {
    const candidates = (await readdir(join(root, directory)))
      .filter((name) => /^windows-linux-\d{4}-\d{2}-\d{2}\.json$/u.test(name)).sort();
    return candidates.length > 0 ? `${directory}/${candidates.at(-1)}` : null;
  } catch (error) {
    errors.push(`${directory} could not be scanned: ${error.code ?? error.message}`);
    return null;
  }
}

// Why: the manifest excludes exactly itself, not every path whose name happens to end with its
// name — a suffix match let `docs/notesRELEASE_MANIFEST.sha256` opt out of integrity coverage.
// One shared walk also keeps the writer and the verifier listing the same content set.
async function releaseContentFiles() {
  const files = [];
  for (const path of await collect(root)) {
    const name = relative(root, path).replaceAll('\\', '/');
    if (name === 'RELEASE_MANIFEST.sha256' || !releaseEligible(path)) continue;
    files.push({ path, name });
  }
  return files.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

// Why: RELEASE_VERSIONS.json is the seal ledger, and a truncated copy no longer parses, which
// leaves the gate red with no supported way to re-seal. Writing a sibling and renaming is atomic on
// one volume, so an interrupted run leaves the previous ledger and manifest intact.
async function writeAtomic(path, contents) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, contents, 'utf8');
  await rename(temporary, path);
}
