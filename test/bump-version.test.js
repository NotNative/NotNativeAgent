// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { argumentsFrom, bumpVersion, writeSynchronized } from '../scripts/bump-version.js';

async function fixture(sbom = {
  SPDXID: 'SPDXRef-DOCUMENT', name: 'old',
  packages: [{ name: 'not-native-agent', SPDXID: 'SPDXRef-Package-NNA', versionInfo: '20260101-1' }],
  relationships: [{ spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: 'SPDXRef-Package-NNA' }],
}) {
  const root = await mkdtemp(join(tmpdir(), 'nna-bump-rollback-'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'VERSION'), '20260101-1\n', 'utf8');
  await writeFile(join(root, 'package.json'), '{"version":"20260101.0.1","nna_version":"20260101-1"}\n', 'utf8');
  await writeFile(join(root, 'src', 'product.js'), "export const VERSION = '20260101-1';\n", 'utf8');
  await writeFile(join(root, 'SBOM.spdx.json'), `${JSON.stringify(sbom)}\n`, 'utf8');
  return root;
}

test('version bump rolls back every completed write when publication fails', async () => {
  const root = await fixture();
  const paths = ['VERSION', 'package.json', join('src', 'product.js'), 'SBOM.spdx.json'];
  const before = await Promise.all(paths.map((path) => readFile(join(root, path), 'utf8')));
  let failed = false;
  try {
    await assert.rejects(bumpVersion(root, { date: '20261231', iteration: 2 }, {
      writeFile: async (path, content, encoding) => {
        if (!failed && path === join(root, 'src', 'product.js')) {
          failed = true; throw new Error('simulated write failure');
        }
        return writeFile(path, content, encoding);
      },
    }), /simulated write failure/u);
    assert.deepEqual(await Promise.all(paths.map((path) => readFile(join(root, path), 'utf8'))), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('version bump validates the primary SBOM package before writing', async () => {
  const root = await fixture({ name: 'old', packages: [] });
  let writes = 0;
  try {
    await assert.rejects(bumpVersion(root, { date: '20261231', iteration: 2 }, {
      writeFile: async () => { writes += 1; },
    }), /SBOM must describe exactly one NotNativeAgent package/u);
    assert.equal(writes, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('version bump validates Gregorian dates without local-time or two-digit-year coercion', async () => {
  const root = await fixture();
  const previousTimezone = process.env.TZ;
  try {
    // Pacific/Apia skipped 2011-12-30; it remains a valid Gregorian date for a version stamp.
    process.env.TZ = 'Pacific/Apia';
    // A date may be earlier than the current version but must be a real date; the monotonic
    // rule applies to the resulting stamp only (see the dedicated backwards-stamp test).
    for (const date of ['00960229', '20000229', '20111230']) {
      const result = await bumpVersion(root, { date, iteration: 1, allowLowerVersion: true });
      assert.equal(result.version, `${date}-1`);
    }
    // The year 0000 does not exist in the proleptic Gregorian calendar.
    for (const date of ['00000101', '01000229', '19000229', '20230431', '20231301']) {
      await assert.rejects(bumpVersion(root, { date, iteration: 1 }), /--date must be a real YYYYMMDD date/u, date);
    }
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
    await rm(root, { recursive: true, force: true });
  }
});

test('version bump stamps the described product even when dependencies precede it', async () => {
  const root = await fixture({
    SPDXID: 'SPDXRef-DOCUMENT', name: 'old',
    packages: [
      { name: 'dependency', SPDXID: 'SPDXRef-Package-Dependency', versionInfo: '4.2.0' },
      { name: 'not-native-agent', SPDXID: 'SPDXRef-Package-NNA', versionInfo: '20260101-1' },
    ],
    relationships: [{ spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: 'SPDXRef-Package-NNA' }],
  });
  try {
    await bumpVersion(root, { date: '20261231', iteration: 2 });
    const sbom = JSON.parse(await readFile(join(root, 'SBOM.spdx.json'), 'utf8'));
    assert.equal(sbom.packages[0].versionInfo, '4.2.0');
    assert.equal(sbom.packages[1].versionInfo, '20261231-2');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('version bump rejects ambiguous or mismatched SBOM descriptions before any write', async () => {
  const product = { name: 'not-native-agent', SPDXID: 'SPDXRef-Package-NNA', versionInfo: '20260101-1' };
  const dependency = { name: 'dependency', SPDXID: 'SPDXRef-Package-Dependency', versionInfo: '4.2.0' };
  const describesProduct = { spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: product.SPDXID };
  const base = { SPDXID: 'SPDXRef-DOCUMENT', packages: [product], relationships: [describesProduct] };
  const malformed = [
    { ...base, SPDXID: undefined, relationships: [{ ...describesProduct, spdxElementId: undefined }] },
    { ...base, relationships: [describesProduct, { ...describesProduct }] },
    { ...base, packages: [product, { ...dependency, SPDXID: product.SPDXID }] },
    { ...base, packages: [{ ...product, SPDXID: base.SPDXID }], relationships: [{ ...describesProduct, relatedSpdxElement: base.SPDXID }] },
    { ...base, packages: [product, dependency], relationships: [{ ...describesProduct, relatedSpdxElement: dependency.SPDXID }] },
    { ...base, packages: [{ ...product, name: 'wrong-product' }] },
  ];
  for (const sbom of malformed) {
    const root = await fixture(sbom);
    let writes = 0;
    try {
      await assert.rejects(bumpVersion(root, { date: '20261231', iteration: 2 }, {
        writeFile: async () => { writes += 1; },
      }), /SBOM must describe exactly one NotNativeAgent package/u);
      assert.equal(writes, 0);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('version bump restores a destination whose write truncates before failing', async () => {
  const root = await fixture();
  const paths = ['VERSION', 'package.json', join('src', 'product.js'), 'SBOM.spdx.json'];
  const before = await Promise.all(paths.map((path) => readFile(join(root, path), 'utf8')));
  let failed = false;
  let partialRead = false;
  try {
    await assert.rejects(bumpVersion(root, { date: '20261231', iteration: 2 }, {
      writeFile: async (path, content, encoding) => {
        // The failing write truncates the file to a partial value rather than leaving it intact.
        if (!failed && path === join(root, 'src', 'product.js')) {
          failed = true;
          throw new Error('simulated partial write');
        }
        return writeFile(path, content, encoding);
      },
      readFile: async (path, encoding) => {
        // A read of the truncated destination reports the partial content exactly once.
        if (failed && path === join(root, 'src', 'product.js') && !partialRead) {
          partialRead = true;
          return 'partial';
        }
        return readFile(path, encoding);
      },
    }), (error) => {
      // The rollback report names the artifact whose restoration was refused. The write
      // failure remains the cause whenever the report itself exists.
      if (error instanceof AggregateError) assert.equal(error.cause?.message, 'simulated partial write');
      return true;
    });
    assert.deepEqual(await Promise.all(paths.map((path) => readFile(join(root, path), 'utf8'))), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('version bump CLI parser rejects options without values', () => {
  assert.throws(() => argumentsFrom(['--date']), /missing value for --date/u);
  assert.throws(() => argumentsFrom(['--iteration', '--date', '20261231']), /missing value for --iteration/u);
  assert.throws(() => argumentsFrom(['--iteration', 'abc']), /positive integer/u);
  assert.throws(() => argumentsFrom(['--iteration', '0']), /positive integer/u);
  assert.throws(() => argumentsFrom(['--date', '20261231', '--date', '20270101']), /duplicate option/u);
});

test('version bump rejects malformed metadata with its filename before any write', async () => {
  const root = await fixture();
  try {
    for (const name of ['package.json', 'SBOM.spdx.json']) {
      const path = join(root, name); const original = await readFile(path, 'utf8');
      for (const contents of ['null', '[]', '42', '{broken']) {
        await writeFile(path, contents); let writes = 0;
        await assert.rejects(bumpVersion(root, { date: '20261231' }, {
          writeFile: async () => { writes += 1; },
        }), (error) => error.message.includes(name));
        assert.equal(writes, 0);
      }
      await writeFile(path, original);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('version rollback report names only artifacts whose restoration failed', async () => {
  const values = new Map([['one', 'old'], ['two', 'old'], ['three', 'old']]);
  const entries = ['one', 'two', 'three'].map((path) => ({ path, before: 'old', after: 'new' }));
  await assert.rejects(writeSynchronized(entries, async (path, content) => {
    if ((path === 'three' && content === 'new') || (path === 'one' && content === 'old')) throw new Error(path);
    values.set(path, content);
  }, { read: async (path) => values.get(path) }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /one/u);
    assert.doesNotMatch(error.message, /two/u);
    return true;
  });
});

test('overlapping version bumps cannot publish the same stamp', async () => {
  const root = await fixture();
  let release;
  let entered;
  const held = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  try {
    const first = bumpVersion(root, { date: '20261231', iteration: 2 }, {
      writeFile: async (path, content, encoding) => {
        if (path === join(root, 'VERSION')) { entered(); await held; }
        return writeFile(path, content, encoding);
      },
    });
    await started;
    await assert.rejects(bumpVersion(root, { date: '20261231', iteration: 2 }), /already active/u);
    release();
    await first;
    assert.equal(await readFile(join(root, 'VERSION'), 'utf8'), '20261231-2\n');
    await assert.rejects(readFile(join(root, '.nna-version-bump.lock'), 'utf8'), { code: 'ENOENT' });
  } finally { release?.(); await rm(root, { recursive: true, force: true }); }
});

test('version publication refuses drift and preserves an external edit', async () => {
  const values = new Map([['one', 'old-one'], ['two', 'old-two']]);
  await assert.rejects(writeSynchronized([
    { path: 'one', before: 'old-one', after: 'new-one' },
    { path: 'two', before: 'old-two', after: 'new-two' },
  ], async (path, value) => {
    values.set(path, value);
    if (path === 'one' && value === 'new-one') values.set('two', 'external-edit');
  }, { read: async (path) => values.get(path) }), /version source changed during publication/u);
  assert.equal(values.get('one'), 'old-one');
  assert.equal(values.get('two'), 'external-edit');
});

test('version rollback does not overwrite a third-party edit to a published file', async () => {
  const values = new Map([['one', 'old-one'], ['two', 'old-two']]);
  await assert.rejects(writeSynchronized([
    { path: 'one', before: 'old-one', after: 'new-one' },
    { path: 'two', before: 'old-two', after: 'new-two' },
  ], async (path, value) => {
    values.set(path, value);
    if (path === 'two' && value === 'new-two') {
      values.set('one', 'external-edit');
      throw new Error('simulated later write failure');
    }
  }, { read: async (path) => values.get(path) }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /one/u);
    return true;
  });
  assert.equal(values.get('one'), 'external-edit');
  assert.equal(values.get('two'), 'old-two');
});

test('atomic version publication preserves existing POSIX file modes', { skip: process.platform === 'win32' }, async () => {
  const root = await fixture();
  const path = join(root, 'src', 'product.js');
  try {
    await chmod(path, 0o755);
    await bumpVersion(root, { date: '20261231', iteration: 2 });
    assert.equal((await stat(path)).mode & 0o777, 0o755);
    assert.equal(await readFile(path, 'utf8'), "export const VERSION = '20261231-2';\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('production atomic writer rolls back published files and releases its lock after a later failure', async () => {
  const root = await fixture();
  const paths = ['VERSION', 'package.json', join('src', 'product.js'), 'SBOM.spdx.json'];
  const before = await Promise.all(paths.map((path) => readFile(join(root, path), 'utf8')));
  let productReads = 0;
  try {
    await assert.rejects(bumpVersion(root, { date: '20261231', iteration: 2 }, {
      readFile: async (path, encoding) => {
        if (path === join(root, 'src', 'product.js') && ++productReads === 2) {
          throw new Error('simulated publication check failure');
        }
        return readFile(path, encoding);
      },
    }), /simulated publication check failure/u);
    assert.deepEqual(await Promise.all(paths.map((path) => readFile(join(root, path), 'utf8'))), before);
    for (const directory of [root, join(root, 'src')]) {
      assert.deepEqual((await readdir(directory)).filter((name) => name.includes('.nna-bump-')), []);
    }
    await assert.rejects(readFile(join(root, '.nna-version-bump.lock'), 'utf8'), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an explicit version stamp cannot move the version backwards', async () => {
  const root = await fixture();
  const before = await readFile(join(root, 'VERSION'), 'utf8');
  try {
    await assert.rejects(bumpVersion(root, { date: '20251231', iteration: 1 }), /precedes the current version date/u);
    await assert.rejects(bumpVersion(root, { date: '20260101', iteration: 1 }), /must exceed the current iteration 1/u);
    assert.equal(await readFile(join(root, 'VERSION'), 'utf8'), before);
    // A deliberate earlier stamp opts out explicitly.
    assert.equal((await bumpVersion(root, { date: '20251231', iteration: 3, allowLowerVersion: true })).version, '20251231-3');
    // A later date starts its iteration count at one.
    assert.throws(() => argumentsFrom(['--iteration', '0']), /--iteration must be a positive integer/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a lock whose owner is gone is reclaimed and preserved, while an unreadable lock is not', async () => {
  const root = await fixture();
  const path = join(root, '.nna-version-bump.lock');
  const staleIdentity = (live) => ({ live: () => live });
  try {
    await writeFile(path, '999999\n', 'utf8');
    const result = await bumpVersion(root, { date: '20261231', iteration: 2 }, { processIdentity: staleIdentity(false) });
    assert.equal(result.version, '20261231-2');
    const evidence = (await readdir(root)).filter((name) => name.startsWith('.nna-version-bump.lock.stale.'));
    assert.equal(evidence.length, 1, 'the abandoned lock is preserved as evidence');
    assert.equal((await readFile(join(root, evidence[0]), 'utf8')).trim(), '999999');

    await writeFile(path, '1\n', 'utf8');
    await assert.rejects(bumpVersion(root, { date: '20261231', iteration: 3 }, { processIdentity: staleIdentity(true) }),
      /already active/u);

    await writeFile(path, 'not-a-pid\n', 'utf8');
    await assert.rejects(bumpVersion(root, { date: '20261231', iteration: 3 }, { processIdentity: staleIdentity(false) }),
      /already active/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an injected writer still verifies publication and refuses to overwrite an earlier artifact', async () => {
  const values = new Map([['one', 'old-one'], ['two', 'old-two']]);
  // The write itself truncates `one` and then fails, the classic partial-publication case.
  await assert.rejects(writeSynchronized([
    { path: 'one', before: 'old-one', after: 'new-one' },
    { path: 'two', before: 'old-two', after: 'new-two' },
  ], async (path, value) => {
    values.set(path, value);
    if (path === 'two') { values.set('one', 'third-party-edit'); throw new Error('simulated later write failure'); }
  }, { read: async (path) => values.get(path) }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /one/u);
    return true;
  });
  assert.equal(values.get('one'), 'third-party-edit');
  assert.equal(values.get('two'), 'old-two');
});

test('an earlier artifact modified after its own write is detected and left alone', async () => {
  const values = new Map([['one', 'old-one'], ['two', 'old-two']]);
  // `one` publishes cleanly, a third party edits it, and only then does `two` fail.
  await assert.rejects(writeSynchronized([
    { path: 'one', before: 'old-one', after: 'new-one' },
    { path: 'two', before: 'old-two', after: 'new-two' },
  ], async (path, value) => {
    if (path === 'two') throw new Error('simulated later write failure');
    values.set(path, value);
    if (path === 'one') values.set('one', 'third-party-edit');
  }, { read: async (path) => values.get(path) }), /one/u);
  assert.equal(values.get('one'), 'third-party-edit', 'the concurrent edit survives rollback');
});

test('a bump root that is not a directory is refused before any write', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'nna-bump-root-')), 'not-a-directory');
  try {
    await writeFile(file, '', 'utf8');
    await assert.rejects(bumpVersion(file), /is not a directory/u);
  } finally { await rm(file, { force: true }); }
});
