// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseRoster, prepareUpdateFixture, startUpdateFeed } from '../scripts/update-smoke-fixture.mjs';

const execute = promisify(execFile);
const HEX40 = 'a'.repeat(40);

function roster(...records) { return `${records.join('\u0000')}\u0000`; }

test('the roster parser takes both record shapes and rejects gitlinks and escaping names', () => {
  const mixed = [`100644 ${HEX40} 0\tsrc/a.js`, `note.md`];
  assert.deepEqual(parseRoster(roster(...mixed)), ['src/a.js', 'note.md']);
  assert.throws(() => parseRoster(roster(`160000 ${HEX40} 0\tvendor/lib`)), /submodule \(gitlink\): vendor\/lib/u);
  for (const bad of ['src\\evil.js', 'C:/outside.js', '/etc/passwd', 'a/../../escape']) {
    assert.throws(() => parseRoster(roster(`100644 ${HEX40} 0\t${bad}`)), /non-relative path|traversal path/u, bad);
    assert.throws(() => parseRoster(roster(bad)), /non-relative path|traversal path/u, bad);
  }
  assert.throws(() => parseRoster(roster('\tleading-tab')), /malformed/u);
});

async function syntheticRepo(root, { files = 2, gitlink = false } = {}) {
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'VERSION'), '20260101-2\n');
  await writeFile(join(root, 'package.json'), `${JSON.stringify({ name: 'synthetic', version: '20260101.0.2', nna_version: '20260101-2' }, null, 2)}\n`);
  await writeFile(join(root, 'src', 'product.js'), '// SPDX-License-Identifier: Apache-2.0\nexport const VERSION = \'20260101-2\';\nexport const NAME = \'synthetic\';\n');
  await writeFile(join(root, 'SBOM.spdx.json'), `${JSON.stringify({
    SPDXID: 'SPDXRef-DOCUMENT', name: 'synthetic-20260101-2',
    packages: [{ SPDXID: 'SPDXRef-Package', name: 'not-native-agent', versionInfo: '20260101-2' }],
    relationships: [{ spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: 'SPDXRef-Package' }],
  }, null, 2)}\n`);
  for (let index = 0; index < files; index += 1) await writeFile(join(root, `filler-${index}.txt`), `filler ${index}\n`);
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  const init = git('init', '-q');
  assert.equal(init.status, 0, init.stderr);
  if (gitlink) git('update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},vendored-lib`);
}

async function withTemporary(label, run) {
  const base = await mkdtemp(join(tmpdir(), label));
  try { return await run(base); } finally { await rm(base, { recursive: true, force: true }); }
}

test('the fixture builder stamps a working baseline below the candidate version', async () => {
  await withTemporary('nna-update-fixture-', async (base) => {
    const repo = join(base, 'repo'); const evidence = join(base, 'evidence');
    await mkdir(repo, { recursive: true }); await mkdir(evidence, { recursive: true });
    await syntheticRepo(repo, { files: 105 });
    const fixture = await prepareUpdateFixture(repo, evidence);
    assert.equal(fixture.version, '20260101-2');
    assert.equal(fixture.baselineVersion, '20260101-1');
    assert.match(fixture.sha, /^[a-f0-9]{40}$/u);
    assert.ok(fixture.bytes.length > 0);
  });
});

test('the fixture builder refuses an evidence directory inside the repository', async () => {
  await withTemporary('nna-update-fixture-inside-', async (base) => {
    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    await assert.rejects(prepareUpdateFixture(repo, join(repo, 'evidence')), /outside the fixture repository/u);
  });
});

test('the fixture builder names the count when a checkout enumerates too few paths', async () => {
  await withTemporary('nna-update-fixture-count-', async (base) => {
    const repo = join(base, 'repo'); const evidence = join(base, 'evidence');
    await mkdir(repo, { recursive: true }); await mkdir(evidence, { recursive: true });
    await syntheticRepo(repo, { files: 2 });
    // 2 filler files + 4 metadata files = 6 enumerated paths, below the bound.
    await assert.rejects(prepareUpdateFixture(repo, evidence), /enumerated 6 paths/u);
  });
});

test('the fixture builder refuses a submodule instead of dying on an opaque copy error', async () => {
  await withTemporary('nna-update-fixture-gitlink-', async (base) => {
    const repo = join(base, 'repo'); const evidence = join(base, 'evidence');
    await mkdir(repo, { recursive: true }); await mkdir(evidence, { recursive: true });
    await syntheticRepo(repo, { files: 2, gitlink: true });
    await assert.rejects(prepareUpdateFixture(repo, evidence), /submodule \(gitlink\): vendored-lib/u);
  });
});

test('the loopback feed answers exactly the URLs the update client requests', async () => {
  await withTemporary('nna-update-feed-', async (base) => {
    const fixture = { version: '20260101-2', sha: HEX40, bytes: Buffer.from('archive-bytes') };
    const feed = await startUpdateFeed(fixture, base);
    try {
      const script = [
        `const commit=await (await fetch('https://api.github.com/repos/NotNative/NotNativeAgent/commits/main')).json();`,
        `const version=await (await fetch('https://api.github.com/repos/NotNative/NotNativeAgent/contents/VERSION?ref='+commit.sha)).text();`,
        `const body=await (await fetch('https://codeload.github.com/NotNative/NotNativeAgent/tar.gz/'+commit.sha)).text();`,
        `console.log(JSON.stringify({ sha: commit.sha, version, body }));`,
      ].join('');
      const child = await execute(process.execPath,
        ['--input-type=module', '--import', pathToFileURL(feed.preload).href, '-e', script], { windowsHide: true });
      assert.deepEqual(JSON.parse(child.stdout), { sha: HEX40, version: '20260101-2', body: 'archive-bytes' });
      assert.deepEqual(feed.requested, ['/commit', '/version', '/archive']);
      const stray = await execute(process.execPath,
        ['--input-type=module', '--import', pathToFileURL(feed.preload).href, '-e',
          "await fetch('https://api.github.com/repos/other/repository/commits/main');"], { windowsHide: true })
        .catch((error) => error);
      assert.match(`${stray.stderr ?? ''}${stray.message ?? ''}`, /Unexpected update acquisition URL/u);
    } finally {
      await feed.close();
    }
  });
});
