// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScratch, disposeScratch } from './scratch.js';
import { parseCli } from '../src/cli-options.js';
import { ensureUserDataPaths, userDataPaths } from '../src/product.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('nna ui parses loopback port and no-open options without changing other modes', () => {
  const options = parseCli(['ui', '--port', '4321', '--no-open']);
  assert.equal(options.mode, 'ui');
  assert.equal(options.servePort, 4321);
  assert.deepEqual(options.prompt, ['--no-open']);
  assert.equal(parseCli([]).mode, 'tui');
  assert.throws(() => parseCli(['ui', '--port', '0']), { code: 'invalid_option' });
});

test('nna ui starts the browser surface, prints a launch URL, and serves the authenticated shell', async (t) => {
  const scratch = await createScratch('nna-desktop-cli-');
  t.after(() => disposeScratch(scratch));
  const home = join(scratch, '.nna');
  await ensureUserDataPaths(userDataPaths({ environment: { NNA_HOME: home } }));
  const child = spawn(process.execPath, [join(root, 'src', 'cli.js'), 'ui', '--no-open'], {
    cwd: root,
    env: { ...process.env, NNA_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { errors += chunk.toString('utf8'); });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const deadline = Date.now() + 12_000;
  let url = null;
  while (Date.now() < deadline) {
    const match = /NNA Desktop: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/u.exec(output);
    if (match) {
      url = match[1];
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(url, `launch URL was not printed. stdout=${output} stderr=${errors}`);
  const parsed = new URL(url);
  const base = parsed.origin;
  const exchange = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: parsed.searchParams.get('token') }),
  });
  assert.equal(exchange.status, 200);
  const auth = await exchange.json();
  assert.equal(auth.info.name, 'NNA Desktop');
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /NNA Desktop/u);
  child.kill();
});
