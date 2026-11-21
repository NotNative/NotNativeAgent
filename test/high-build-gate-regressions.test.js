// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

const source = (name) => readFile(new URL(`../scripts/${name}`, import.meta.url), 'utf8');

async function fixture(name, content, spaced = false) {
  const root = await mkdtemp(join(tmpdir(), spaced ? 'nna gate % space-' : 'nna-gate-'));
  await mkdir(join(root, 'scripts')); await mkdir(join(root, 'src'));
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'scripts', name), content);
  if (name === 'quality-gates.js') {
    await writeFile(join(root, 'scripts', 'quality-source-files.js'), await source('quality-source-files.js'));
  }
  return root;
}

test('quality gate resolves encoded paths and counts newline-terminated source accurately', async () => {
  for (const spaced of [false, true]) {
    const root = await fixture('quality-gates.js', await source('quality-gates.js'), spaced);
    try {
      await writeFile(join(root, 'src', 'file.js'), '// SPDX-License-Identifier: Apache-2.0\n' + '// line\n'.repeat(499));
      for (const name of ['repository-graph.js', 'controlled-language-gates.js']) await writeFile(join(root, 'scripts', name), '');
      const result = spawnSync(process.execPath, [join(root, 'scripts', 'quality-gates.js')], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('quality function scanner does not identify control statements as functions', async () => {
  const text = await source('quality-gates.js');
  const scanner = vm.runInNewContext(`${text.slice(text.indexOf('function functionSpans('))}\nfunctionSpans`);
  for (const header of ['if (true) {', 'for (;;) {', 'while (true) {', 'switch (1) {', 'catch (error) {']) {
    assert.equal(scanner([header, ...Array(65).fill(''), '}']).length, 0);
  }
  assert.equal(scanner(['function actual() {', ...Array(65).fill(''), '}'])[0].length, 67);
});

test('quality function scanner measures bodies the old heuristic silently exempted', async () => {
  const text = await source('quality-gates.js');
  const scanner = vm.runInNewContext(`${text.slice(text.indexOf('function functionSpans('))}\nfunctionSpans`);
  const body = Array(61).fill('  value += 1;');
  // A destructuring parameter used to drive depth to zero on the signature line.
  // Array.from, not .map: the scanner returns an array from the vm realm, which strict
  // deep-equality rejects on prototype identity alone.
  const lengths = (lines) => Array.from(scanner(lines), (span) => span.length);
  assert.deepEqual(lengths([`const handler = ({ id }) => {`, ...body, '});']), [63]);
  assert.deepEqual(lengths(['render({ title, body }) {', ...body, '}']), [63]);
  // A wrapped parameter list used to never match, so the body was never measured.
  assert.deepEqual(lengths(['async function handle(', '  a,', '  b', ') {', ...body, '}']), [66]);
  // Braces that live only in comments or template text must not move the span boundary.
  assert.deepEqual(lengths(['// stray } brace', 'function quiet() {', '  return 1;', '}']), [3]);
  assert.deepEqual(lengths(['function quoted() {', '  const text = `a { b {`;', '  return text;', '}']), [4]);
  // A trailing call with an object argument is not a function body.
  assert.equal(scanner(['record({', '  a: 1,', '});', 'function later() {', '  return 2;', '}']).length, 1);
});

test('benchmark uses its own entry point and actually exercises record eviction', async () => {
  const root = await fixture('benchmark.js', await source('benchmark.js'));
  try {
    await mkdir(join(root, 'src', 'experience'));
    await writeFile(join(root, 'src', 'cli.js'), '');
    const projection = new URL('../src/experience/projection.js', import.meta.url).href;
    await writeFile(join(root, 'src', 'experience', 'projection.js'), `export { TuiProjection } from ${JSON.stringify(projection)};`);
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'benchmark.js')], { cwd: tmpdir(), encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).projection_retained_records, 512);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('benchmark reports an unretained session rather than a null dereference', async () => {
  const root = await fixture('benchmark.js', await source('benchmark.js'));
  try {
    await mkdir(join(root, 'src', 'experience'));
    await writeFile(join(root, 'src', 'cli.js'), '');
    // A projection whose `active()` returns null is legal per its contract.
    await writeFile(join(root, 'src', 'experience', 'projection.js'), 'export class TuiProjection { addSession() {} apply() {} active() { return null; } }');
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'benchmark.js')], { cwd: tmpdir(), encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not exercise capacity \(retained 0 of 512\)/u);
    assert.doesNotMatch(result.stderr, /reading 'records'/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('build subprocess failures expose spawn error and signal rather than null diagnostics', async () => {
  for (const script of ['benchmark.js', 'quality-gates.js']) {
    for (const failure of [{ error: { code: 'EACCES', message: 'denied fixture' } }, { signal: 'SIGTERM' }]) {
      const root = await fixture(script, await source(script));
      try {
        await mkdir(join(root, 'src', 'experience'));
        await writeFile(join(root, 'src', 'experience', 'projection.js'), 'export class TuiProjection {}');
        await writeFile(join(root, 'src', 'file.js'), '// SPDX-License-Identifier: Apache-2.0\n');
        const preload = join(root, 'preload.mjs');
        await writeFile(preload, `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'; cp.spawnSync = () => (${JSON.stringify({ status: null, stderr: null, ...failure })}); syncBuiltinESMExports();`);
        const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, join(root, 'scripts', script)], { encoding: 'utf8' });
        assert.equal(result.status, 1); assert.match(result.stderr, failure.signal ? /SIGTERM/u : /EACCES|denied fixture/u);
        assert.doesNotMatch(result.stderr, /reading 'trim'/u);
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});

test('release scan failure cannot return a partial file list for sealing', async () => {
  const text = await source('release-gates.js');
  const collect = vm.runInNewContext(`${text.slice(text.indexOf('async function collect('), text.indexOf('function releaseEligible('))}\ncollect`, {
    readdir: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    errors: [], relative: (_root, directory) => directory, root: '/root',
  });
  await assert.rejects(collect('/denied'), /release file scan failed.*EACCES/u);
});

test('release scan prunes excluded trees before traversal', async () => {
  const text = await source('release-gates.js');
  const visited = [];
  const collect = vm.runInNewContext(`${text.slice(text.indexOf('async function collect('), text.indexOf('function run('))}\ncollect`, {
    readdir: async (directory) => {
      visited.push(directory);
      if (directory === '/root') return [
        { name: 'src', isDirectory: () => true, isFile: () => false },
        { name: 'node_modules', isDirectory: () => true, isFile: () => false },
        { name: 'desktop', isDirectory: () => true, isFile: () => false },
      ];
      if (directory === '/root/src') return [{ name: 'product.js', isDirectory: () => false, isFile: () => true }];
      throw new Error(`excluded directory was traversed: ${directory}`);
    },
    join: posix.join, relative: posix.relative, root: '/root',
    RELEASE_EXCLUDED_ROOT_PREFIXES: [], RELEASE_EXCLUDED_SEGMENTS: ['node_modules', 'integration'],
    RELEASE_INCLUDED_ROOT_FILES: new Set(), RELEASE_INCLUDED_PREFIXES: ['src/'],
  });
  assert.deepEqual(Array.from(await collect('/root')), ['/root/src/product.js']);
  assert.deepEqual(visited, ['/root', '/root/src']);
});

test('release scan prunes excluded trees with Windows paths', async () => {
  const text = await source('release-gates.js');
  const root = 'D:\\repo';
  const visited = [];
  const collect = vm.runInNewContext(`${text.slice(text.indexOf('async function collect('), text.indexOf('function run('))}\ncollect`, {
    readdir: async (directory) => {
      visited.push(directory);
      if (directory === root) return [
        { name: 'docs', isDirectory: () => true, isFile: () => false },
        { name: 'node_modules', isDirectory: () => true, isFile: () => false },
      ];
      if (directory === `${root}\\docs`) return [
        { name: 'planning', isDirectory: () => true, isFile: () => false },
        { name: 'INSTALLATION.md', isDirectory: () => false, isFile: () => true },
      ];
      throw new Error(`excluded directory was traversed: ${directory}`);
    },
    join: win32.join, relative: win32.relative, root,
    RELEASE_EXCLUDED_ROOT_PREFIXES: ['docs/planning/'], RELEASE_EXCLUDED_SEGMENTS: ['node_modules'],
    RELEASE_INCLUDED_ROOT_FILES: new Set(), RELEASE_INCLUDED_PREFIXES: ['docs/'],
  });
  assert.deepEqual(Array.from(await collect(root)), [`${root}\\docs\\INSTALLATION.md`]);
  assert.deepEqual(visited, [root, `${root}\\docs`]);
});

test('release gate reports unreadable required source as a gate error', async () => {
  const text = await source('release-gates.js');
  const errors = [];
  const requiredText = vm.runInNewContext(`${text.slice(text.indexOf('async function requiredText('), text.indexOf('async function latestConformancePath('))}\nrequiredText`, {
    readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    join: (...parts) => parts.join('/'), root: '/root', errors,
  });
  assert.equal(await requiredText('src/product.js'), null);
  assert.deepEqual(errors, ['src/product.js could not be read: EACCES']);
});

test('a conflicting release seal blocks hash rewriting even when other gates fail', async () => {
  const text = await source('release-gates.js');
  const errors = [];
  const verifySource = text.slice(text.indexOf('async function verifyVersionLedger('), text.indexOf('async function candidateDigest('));
  const verify = vm.runInNewContext(`${verifySource}\nverifyVersionLedger`, {
    versionLedger: { schema_version: 1, releases: [{ version: '20261022-17', content_sha256: 'a'.repeat(64) }] },
    candidateDigest: async () => 'b'.repeat(64), releaseVersion: '20261022-17', errors,
    writeFile: async () => assert.fail('conflicting seal must not be replaced'), join: () => 'ledger', root: '/',
  });
  assert.equal(await verify(false), false);
  assert.match(errors.join(' '), /already sealed with different content/u);

  const orchestration = text.slice(text.indexOf('async function finishReleaseHashes('), text.indexOf('function verifyDependencies()'));
  const writes = [];
  const finish = vm.runInNewContext(`${orchestration}\nfinishReleaseHashes`, {
    verifyVersionLedger: async () => false, writeHashes: async () => writes.push('hashes'),
    verifyReleaseHashes: async () => writes.push('verify'),
  });
  await finish(true, 1);
  assert.deepEqual(writes, []);
});

test('duplicate historical seals cannot hide a conflicting current-version seal', async () => {
  const text = await source('release-gates.js');
  const verifySource = text.slice(text.indexOf('async function verifyVersionLedger('), text.indexOf('async function candidateDigest('));
  const errors = [];
  const verify = vm.runInNewContext(`${verifySource}\nverifyVersionLedger`, {
    versionLedger: { schema_version: 1, releases: [
      { version: '20261022-17', content_sha256: 'a'.repeat(64) },
      { version: '20261022-17', content_sha256: 'b'.repeat(64) },
    ] },
    candidateDigest: async () => 'a'.repeat(64), releaseVersion: '20261022-17', errors,
    writeFile: async () => assert.fail('duplicate seal must not be recorded'), join: () => 'ledger', root: '/',
  });
  assert.equal(await verify(false, false), false);
  assert.match(errors.join(' '), /duplicate seal/u);
});

test('release hash refresh remains possible with unrelated gate errors and stable path order', async () => {
  const text = await source('release-gates.js');
  const orchestration = text.slice(text.indexOf('async function finishReleaseHashes('), text.indexOf('function verifyDependencies()'));
  const calls = [];
  const errors = [];
  const finish = vm.runInNewContext(`${orchestration}\nfinishReleaseHashes`, {
    verifyVersionLedger: async (...args) => { calls.push(args); return true; },
    writeHashes: async () => calls.push('hashes'), verifyReleaseHashes: async () => assert.fail('write mode'),
    errors, releaseVersion: '20261120-9',
  });
  await finish(true, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [[false, false], 'hashes']);
  // Rewriting hashes while gates are red must still state that no seal was recorded.
  assert.match(errors.join('\n'), /release remains unsealed for 20261120-9/u);

  const digestSource = text.slice(text.indexOf('async function candidateDigest('), text.indexOf('async function readReleaseFile('));
  const order = [];
  const candidateDigest = vm.runInNewContext(`${digestSource}\ncandidateDigest`, {
    collect: async () => ['a', 'A'], root: '/', relative: (_root, path) => path,
    releaseEligible: () => true, readReleaseFile: async () => 'bytes',
    createHash: () => ({ update(value) { if (value === 'a' || value === 'A') order.push(value); return this; }, digest: () => 'digest' }),
  });
  assert.equal(await candidateDigest(), 'digest');
  assert.deepEqual(order, ['A', 'a']);
});

test('release candidate digest reads one included file at a time', async () => {
  const text = await source('release-gates.js');
  const digestSource = text.slice(text.indexOf('async function candidateDigest('), text.indexOf('async function readReleaseFile('));
  let active = 0;
  let maximum = 0;
  const candidateDigest = vm.runInNewContext(`${digestSource}\ncandidateDigest`, {
    collect: async () => ['file-a', 'file-b', 'file-c'], root: '/', relative: (_root, path) => path,
    releaseEligible: () => true,
    readReleaseFile: async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return Buffer.from('bytes');
    },
    createHash: () => ({ update() { return this; }, digest: () => 'digest' }),
  });
  assert.equal(await candidateDigest(), 'digest');
  assert.equal(maximum, 1);
});

test('release file read failure names the file and remains a gate error', async () => {
  const text = await source('release-gates.js');
  const readReleaseFile = vm.runInNewContext(`${text.slice(text.indexOf('async function readReleaseFile('), text.indexOf('async function collect('))}\nreadReleaseFile`, {
    readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
  });
  await assert.rejects(readReleaseFile('/root/VERSION', 'VERSION'), /release file could not be read: VERSION: EACCES/u);
});

test('release scan excludes vendor, VCS and cache directories at any depth', async () => {
  const text = await source('release-gates.js');
  const collect = vm.runInNewContext(`${text.slice(text.indexOf('async function collect('), text.indexOf('function run('))}\ncollect`, {
    readdir: async (directory) => {
      if (directory === '/root') return [{ name: 'src', isDirectory: () => true, isFile: () => false }];
      if (directory === '/root/src') return [
        { name: 'product.js', isDirectory: () => false, isFile: () => true },
        { name: 'node_modules', isDirectory: () => true, isFile: () => false },
        { name: '.tmp', isDirectory: () => true, isFile: () => false },
      ];
      throw new Error(`vendored or cache tree was traversed: ${directory}`);
    },
    join: posix.join, relative: posix.relative, root: '/root',
    RELEASE_EXCLUDED_ROOT_PREFIXES: [], RELEASE_EXCLUDED_SEGMENTS: ['node_modules', '.git', '.nna', '.tmp'],
    RELEASE_INCLUDED_ROOT_FILES: new Set(), RELEASE_INCLUDED_PREFIXES: ['src/'],
  });
  assert.deepEqual(Array.from(await collect('/root')), ['/root/src/product.js']);
});

test('release scan refuses a non-regular entry instead of certifying it', async () => {
  const text = await source('release-gates.js');
  const collect = vm.runInNewContext(`${text.slice(text.indexOf('async function collect('), text.indexOf('function run('))}\ncollect`, {
    readdir: async () => [{ name: 'secret', isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true }],
    join: posix.join, relative: posix.relative, root: '/root',
    RELEASE_EXCLUDED_ROOT_PREFIXES: [], RELEASE_EXCLUDED_SEGMENTS: [],
    RELEASE_INCLUDED_ROOT_FILES: new Set(), RELEASE_INCLUDED_PREFIXES: ['src/'],
  });
  await assert.rejects(collect('/root/src'), /non-regular entry/u);
});

test('manifest self-exclusion is exact, so a suffix lookalike stays certified', async () => {
  const text = await source('release-gates.js');
  const releaseContentFiles = vm.runInNewContext(`${text.slice(text.indexOf('async function releaseContentFiles('))}\nreleaseContentFiles`, {
    collect: async () => ['/root/RELEASE_MANIFEST.sha256', '/root/docs/notesRELEASE_MANIFEST.sha256', '/root/src/a.js'],
    relative: (base, path) => path.slice(`${base}/`.length), root: '/root', releaseEligible: () => true,
  });
  const files = await releaseContentFiles();
  assert.deepEqual(Array.from(files, (item) => item.name), ['docs/notesRELEASE_MANIFEST.sha256', 'src/a.js']);
});

test('release gate subprocess failure reports the spawn error rather than truncated output', async () => {
  const text = await source('release-gates.js');
  const errors = [];
  let options = null;
  const run = vm.runInNewContext(`${text.slice(text.indexOf('function run('), text.indexOf('async function json('))}\nrun`, {
    spawnSync: (command, args, spawnOptions) => {
      options = spawnOptions;
      return { status: null, error: new Error('maxBuffer exceeded'), stdout: 'partial output', stderr: '' };
    },
    errors, root: '/root',
  });
  run(process.execPath, ['--test']);
  assert.ok(options.maxBuffer >= 64 * 1024 * 1024, `maxBuffer was ${options.maxBuffer}`);
  assert.match(errors.join(' '), /status null/u);
  assert.match(errors.join(' '), /spawn error: maxBuffer exceeded/u);
});

test('SBOM product package is identified by name rather than by position', async () => {
  const text = await source('release-gates.js');
  const slice = text.slice(text.indexOf('function sbomProductPackage('), text.indexOf('function verifyRuntimeDependencies('));
  const lookup = (packages, name) => vm.runInNewContext(`${slice}\nsbomProductPackage`, {
    sbom: { packages }, packageJson: { name },
  })();
  // A regenerated SBOM that lists a dependency first must not move the version check.
  const found = lookup([{ name: 'SearXNG', versionInfo: 'other' }, { name: 'not-native-agent', versionInfo: 'v1' }], 'not-native-agent');
  assert.equal(found.versionInfo, 'v1');
  assert.equal(lookup([{ name: 'SearXNG' }], 'not-native-agent'), null);
});

test('the dependency gate checks optional and peer maps, not only dependencies', async () => {
  const text = await source('release-gates.js');
  const errors = [];
  const slice = text.slice(text.indexOf('function verifyRuntimeDependencies('), text.indexOf('function verifyDependencies()'));
  vm.runInNewContext(`${slice}\nverifyRuntimeDependencies`, {
    packageJson: { dependencies: {}, optionalDependencies: { leftpad: '1.0.0' }, peerDependencies: { react: '19.0.0' } },
    errors,
  })();
  assert.deepEqual(errors, ['runtime dependencies are not empty: optionalDependencies', 'runtime dependencies are not empty: peerDependencies']);
});

test('seal artifacts are written beside the target and renamed into place', async () => {
  const text = await source('release-gates.js');
  const writes = [];
  const renames = [];
  const writeAtomic = vm.runInNewContext(`${text.slice(text.indexOf('async function writeAtomic('))}\nwriteAtomic`, {
    writeFile: async (path, contents) => writes.push([path, contents]),
    rename: async (from, to) => renames.push([from, to]),
    process: { pid: 4242 },
  });
  await writeAtomic('/root/RELEASE_VERSIONS.json', '{}');
  assert.deepEqual(Array.from(writes), [['/root/RELEASE_VERSIONS.json.4242.tmp', '{}']]);
  assert.deepEqual(Array.from(renames), [['/root/RELEASE_VERSIONS.json.4242.tmp', '/root/RELEASE_VERSIONS.json']]);
});

test('a malformed or duplicated manifest line names itself instead of vanishing', async () => {
  const text = await source('release-gates.js');
  const errors = [];
  const manifest = ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa *src/a.js',
    'this line is not a hash entry',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb *src/a.js'].join('\n');
  const verify = vm.runInNewContext(`${text.slice(text.indexOf('async function verifyReleaseHashes('), text.indexOf('async function verifyVersionLedger('))}\nverifyReleaseHashes`, {
    readFile: async () => manifest,
    releaseContentFiles: async () => [{ name: 'src/a.js', path: '/root/src/a.js' }],
    readReleaseFile: async () => Buffer.from('bytes'),
    createHash: () => ({ update() { return this; }, digest: () => 'a'.repeat(64) }),
    join: (_root, name) => `/root/${name}`, root: '/root', errors,
  });
  await verify();
  assert.match(errors.join(' '), /malformed: this line is not a hash entry/u);
  assert.match(errors.join(' '), /lists the same file twice: src\/a\.js/u);
});
