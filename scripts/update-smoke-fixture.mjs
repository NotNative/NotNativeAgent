// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdir, readFile, stat, writeFile, copyFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { bumpVersion } from './bump-version.js';
const execute = promisify(execFile);

// Why: the redirect keys, the archive top-level directory, and the live verification must
// name the same repository; duplicated literals could drift apart and leave the feed
// answering 'Unexpected update acquisition URL' for a renamed slug.
const GITHUB_REPOSITORY = 'NotNative/NotNativeAgent';
const GITHUB_API = `https://api.github.com/repos/${GITHUB_REPOSITORY}`;
const GITHUB_CODELOAD = `https://codeload.github.com/${GITHUB_REPOSITORY}/tar.gz`;
const ARCHIVE_DIRECTORY = 'NotNativeAgent';
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MIN_LISTED_FILES = 100;
const MAX_LISTED_FILES = 20_000;

// Why: --stage is the only enumeration that exposes submodule entries (mode 160000);
// copying a gitlink as a file dies later as an opaque EISDIR/EPERM. -z keeps git from
// quoting unusual paths. Record shape depends on index state: staged entries carry
// "mode hash stage\t" while untracked paths appear bare. Absolute, drive-qualified,
// backslash or traversal names must never be joined onto the fixture destinations.
export function parseRoster(recordText) {
  const paths = [];
  for (const record of recordText.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    assert.ok(tab !== 0, `git roster record is malformed: ${record.slice(0, 80)}`);
    let mode = null;
    let path = record;
    if (tab > 0) {
      mode = record.slice(0, tab).split(' ')[0];
      path = record.slice(tab + 1);
    }
    if (mode === '160000') throw new Error(`fixture repository holds a submodule (gitlink): ${path}`);
    assert.ok(!path.includes('\\') && !path.startsWith('/') && !/^[A-Za-z]:/u.test(path),
      `git roster holds a non-relative path: ${path}`);
    assert.ok(!path.split('/').includes('..'), `git roster holds a traversal path: ${path}`);
    paths.push(path);
  }
  return paths;
}

export async function prepareUpdateFixture(repo, evidence) {
  const resolvedRepo = resolve(repo);
  const resolvedEvidence = resolve(evidence);
  // Why: enumerating a repository that contains the evidence directory would feed a
  // previous fixture run's output back in as candidate content.
  assert.ok(!resolvedEvidence.startsWith(resolvedRepo + sep),
    'the evidence directory must live outside the fixture repository');
  const candidate = join(resolvedEvidence, 'candidate', ARCHIVE_DIRECTORY), baseline = join(resolvedEvidence, 'baseline');
  await mkdir(candidate, { recursive: true }); await mkdir(baseline, { recursive: true });
  const { stdout } = await execute('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--stage', '-z'], { cwd: resolvedRepo, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  const files = parseRoster(stdout);
  assert.ok(files.length > MIN_LISTED_FILES && files.length < MAX_LISTED_FILES,
    `the fixture repository enumerated ${files.length} paths; expected between ${MIN_LISTED_FILES} and ${MAX_LISTED_FILES} (a wrong cwd or a fully ignored checkout enumerates none)`);
  for (const relative of files) {
    for (const destination of [candidate, baseline]) {
      await mkdir(dirname(join(destination, relative)), { recursive: true });
      await copyFile(join(resolvedRepo, relative), join(destination, relative));
    }
  }
  const version = (await readFile(join(candidate, 'VERSION'), 'utf8')).trim();
  const [date, sequence] = version.split('-'); assert.ok(Number(sequence) > 1);
  const previous = await bumpVersion(baseline, { date, iteration: Number(sequence) - 1, allowLowerVersion: true });
  const archive = join(resolvedEvidence, 'candidate.tar.gz');
  await execute('tar', ['-czf', archive, '-C', join(resolvedEvidence, 'candidate'), ARCHIVE_DIRECTORY], { windowsHide: true });
  // Why: bound before reading; asserting the size after readFile means an oversized
  // archive was already held fully in memory when the bound fired.
  const { size } = await stat(archive);
  assert.ok(size < MAX_ARCHIVE_BYTES, `candidate archive holds ${size} bytes, above the ${MAX_ARCHIVE_BYTES} bound`);
  const bytes = await readFile(archive);
  return { baseline, version, baselineVersion: previous.version, bytes, sha: createHash('sha1').update(bytes).digest('hex') };
}

/** Only the acquisition transport is substituted; CLI, extraction and installation remain real. */
export async function startUpdateFeed(fixture, evidence) {
  const requested = [];
  const server = createServer((request, response) => {
    requested.push(request.url);
    if (request.url === '/commit') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ sha: fixture.sha })); }
    else if (request.url === '/version') response.end(fixture.version);
    else if (request.url === '/archive') { response.setHeader('Content-Length', fixture.bytes.length); response.end(fixture.bytes); }
    else { response.writeHead(404); response.end(); }
  });
  // Why: without an error listener a failed listen (port exhaustion, ACL) is emitted with
  // no handler, killing the process while this promise never settles.
  await new Promise((settled, failed) => {
    server.once('error', failed);
    server.once('listening', settled);
    server.listen(0, '127.0.0.1');
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const mappings = {
    [`${GITHUB_API}/commits/main`]: `${base}/commit`,
    [`${GITHUB_API}/contents/VERSION?ref=${fixture.sha}`]: `${base}/version`,
    [`${GITHUB_CODELOAD}/${fixture.sha}`]: `${base}/archive`,
  };
  const preload = join(evidence, 'acquisition-transport.mjs');
  await writeFile(preload, `const routes=${JSON.stringify(mappings)}; const original=globalThis.fetch;
globalThis.fetch=(input,init)=>{const destination=routes[String(input)]; if(!destination)throw new Error('Unexpected update acquisition URL');return original(destination,init);};\n`);
  return { preload, requested, close: () => new Promise(resolveClose => server.close(resolveClose)) };
}

async function failureDetail(response) {
  const body = await response.text().catch(() => '');
  return body ? `: ${body.slice(0, 200)}` : '';
}

export async function verifyGithubAcquisition(evidence) {
  const options = { headers: { 'User-Agent': 'NNA-installed-update-acceptance' }, signal: AbortSignal.timeout(60000) };
  const commitResponse = await fetch(`${GITHUB_API}/commits/main`, options);
  if (!commitResponse.ok) throw new Error(`GitHub commit lookup failed: HTTP ${commitResponse.status}${await failureDetail(commitResponse)}`);
  const { sha } = await commitResponse.json();
  assert.equal(typeof sha, 'string', 'GitHub commit lookup returned no commit sha');
  assert.match(sha, /^[a-f0-9]{40}$/u);
  const versionResponse = await fetch(`${GITHUB_API}/contents/VERSION?ref=${sha}`, { ...options, headers: { ...options.headers, Accept: 'application/vnd.github.raw+json' } });
  if (!versionResponse.ok) throw new Error(`GitHub VERSION lookup failed: HTTP ${versionResponse.status}${await failureDetail(versionResponse)}`);
  const version = (await versionResponse.text()).trim(); assert.match(version, /^\d{8}-[1-9]\d*$/u);
  const response = await fetch(`${GITHUB_CODELOAD}/${sha}`, options);
  if (!response.ok) throw new Error(`GitHub archive download failed: HTTP ${response.status}${await failureDetail(response)}`);
  assert.ok(response.body, 'GitHub archive response carried no body to stream');
  const chunks = []; let size = 0;
  for await (const chunk of response.body) { size += chunk.length; assert.ok(size < MAX_ARCHIVE_BYTES); chunks.push(chunk); }
  const archive = join(evidence, 'github-main.tar.gz'); await writeFile(archive, Buffer.concat(chunks));
  const { stdout } = await execute('tar', ['-tzf', archive], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  const entries = stdout.split(/\r?\n/u);
  const versionEntry = entries.find(name => name.endsWith('/VERSION') && name.split('/').length === 2);
  assert.ok(versionEntry);
  const embedded = await execute('tar', ['-xOf', archive, versionEntry], { windowsHide: true });
  assert.equal(embedded.stdout.trim(), version);
  return { version, sha, archive_bytes: size };
}
