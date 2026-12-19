// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('the package root exposes only the documented public API subpaths', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.main, './src/index.js');
  assert.deepEqual(packageJson.exports, {
    '.': './src/index.js',
    './package.json': './package.json',
  });
  const api = await import('not-native-agent');
  assert.equal(typeof api.SessionEngine, 'function');
  assert.equal(typeof api.resolveManifest, 'function');
  assert.equal(typeof api.ExperienceEngine, 'function');
  assert.equal((await import.meta.resolve('not-native-agent/package.json')).endsWith('/package.json'), true);
  await assert.rejects(import('not-native-agent/src/cli.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});
