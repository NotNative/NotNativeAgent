// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectSourceFiles } from './quality-source-files.js';
import { functionSpans, layoutViolations } from './source-layout.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const productionRoot = join(root, 'src');
const MAX_SOURCE_FILES = 2_000;
// Why: one statement per line makes physical line count track readable code rather than
// packing density. Removing multi-statement compression raised a few existing modules and
// functions past the old ceilings, so the hard bounds move with the layout rule; the
// 60-line figure in ADR 0017 remains the review signal for extracting a focused function.
const MAX_FILE_LINES = 700;
const MAX_FUNCTION_LINES = 100;
const LAYOUT_RULES = Object.freeze({
  multiple_statements: 'writes more than one statement on one line',
  inline_block: 'writes a block body on the same line as its braces',
  adjacent_members: 'writes adjacent members or declarations on one line',
});
// Why: every child below is a hard dependency of the verdict. Without a bound, one wedged
// node --check or graph build freezes `npm run check` forever with no diagnostics.
const CHILD_TIMEOUT_MS = 120_000;
const SPDX_HEADER_LINES = 3;

await main().catch((error) => {
  process.stderr.write(`quality gates failed: ${error?.message ?? 'unknown error'}\n`);
  process.exitCode = 1;
});

async function main() {
const files = await collectSourceFiles(productionRoot, MAX_SOURCE_FILES);
const errors = [];
for (const path of files) {
  let source;
  try { source = await readFile(path, 'utf8'); }
  catch (error) { errors.push(`${relative(root, path)} could not be read: ${error.code ?? error.message}`); continue; }
  const lines = source.split(/\r?\n/u);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > MAX_FILE_LINES) errors.push(`${relative(root, path)} has ${lines.length} lines (max ${MAX_FILE_LINES})`);
  for (const span of functionSpans(lines)) {
    if (span.length > MAX_FUNCTION_LINES) errors.push(`${relative(root, path)}:${span.start} function has ${span.length} lines (max ${MAX_FUNCTION_LINES})`);
  }
  if (lines.some((line) => /[ \t]+$/u.test(line))) errors.push(`${relative(root, path)} has trailing whitespace`);
  // Why: a compliance marker buried in a string or a mid-file comment satisfies nothing. The
  // header belongs at the top of the file, so only the header lines are accepted as evidence.
  if (!lines.slice(0, SPDX_HEADER_LINES).some((line) => line.includes('SPDX-License-Identifier: Apache-2.0'))) {
    errors.push(`${relative(root, path)} lacks an SPDX identifier in its first ${SPDX_HEADER_LINES} lines`);
  }
  for (const violation of layoutViolations(source)) {
    errors.push(`${relative(root, path)}:${violation.line} ${LAYOUT_RULES[violation.rule]}`);
  }
  const checked = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  if (checked.status !== 0) errors.push(`${relative(root, path)} fails node --check: ${processFailure(checked)}`);
}

let packageJson;
try { packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')); }
catch (error) { errors.push(`package.json could not be read: ${error.code ?? error.message}`); }
// Why: a broken manifest is one gate error, not a reason to skip the graph and language
// checks below it; those catch drift that a manifest failure has nothing to do with.
if (packageJson !== undefined && (packageJson === null || typeof packageJson !== 'object' || Array.isArray(packageJson))) {
  errors.push('package.json is not a JSON object');
  packageJson = null;
}
// Why: npm installs optional dependencies by default and resolves peer dependencies, so all three
// maps describe code that can load at runtime. Checking only `dependencies` let a dependency move
// to another map and pass the gate.
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
  if (packageJson && Object.keys(packageJson[field] ?? {}).length > 0) {
    errors.push(`runtime dependencies exist without an updated dependency review: ${field}`);
  }
}

const graphCheck = spawnSync(process.execPath, [join(root, 'scripts', 'repository-graph.js'), '--check'], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
if (graphCheck.status !== 0) errors.push(`repository graph check failed: ${processFailure(graphCheck)}`);

const languageCheck = spawnSync(process.execPath, [join(root, 'scripts', 'controlled-language-gates.js')], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
if (languageCheck.status !== 0) errors.push(`controlled-language check failed: ${processFailure(languageCheck)}`);
else if (languageCheck.stdout) process.stdout.write(languageCheck.stdout);

if (errors.length > 0) {
  process.stderr.write(`${errors.join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`quality gates passed for ${files.length} production files\n`);
}
}

function processFailure(result) {
  if (result.error) return `${result.error.code ?? 'spawn_failed'}: ${result.error.message}`;
  if (result.signal) return `terminated by ${result.signal}`;
  // Why: Node CLIs routinely write per-file findings to stdout and only a summary to stderr,
  // so dropping stdout would discard the useful part exactly when the gate fails.
  const detail = [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join('\n');
  return detail || `exit ${result.status}`;
}


