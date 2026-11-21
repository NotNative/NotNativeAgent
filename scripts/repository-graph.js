// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const graphPath = join(root, 'docs', 'architecture', 'repository-graph.json');
const documentPath = join(root, 'docs', 'architecture', 'repository-graph.md');
const MAX_SOURCE_FILES = 2_000;
const MAX_DOCUMENT_EDGES = 24;
// Why: a directory with this name inside src/ holds third-party code, not product structure;
// walking it would fold vendored modules into the component tables and the source digest.
const SKIPPED_DIRECTORIES = new Set(['.git', 'coverage', 'dist', 'node_modules']);

const COMPONENTS = Object.freeze([
  component('agentic-engine', 'Agentic Engine', 'Owns turns, steps, lifecycle, and orchestration.', matches('engine.js', 'engine/')),
  component('governance-engine', 'Governance Engine', 'Owns authority, review, permission, and execution policy.', matches(
    'governance-engine.js', 'governance/', 'authority.js', 'conversation-text-lane.js',
    'execution-policy.js', 'permission-broker.js',
    'preauthorization.js', 'review-evidence.js', 'review-posture.js', 'reviewer.js',
  )),
  component('experience-engine', 'Experience Engine', 'Owns operator interaction and presentation.', matches(
    'experience-engine.js', 'experience/', 'tui.js', 'tui/', 'plain-text.js',
  )),
  component('reliability-engine', 'Reliability Engine', 'Owns progress, context fitness, protocol integrity, and bounded recovery.', matches(
    'reliability-engine.js', 'reliability/', 'context.js',
  )),
  component('gateway', 'Gateway', 'Adapts authenticated remote operator traffic.', matches('gateway-cli.js', 'gateway/')),
  component('persistence', 'Persistence', 'Owns durable journals, locks, state, and atomic storage.', matches(
    'persistence/', 'store.js', 'structured-log.js',
  )),
  component('providers', 'Providers', 'Owns model routing and provider wire adaptation.', matches('provider.js', 'provider/')),
  component('tools', 'Tools', 'Owns built-in tool contracts and execution adapters.', (path) => (
    path.startsWith('tools/') || path === 'tool-registry.js' || path.endsWith('-tool.js')
    || path.endsWith('-tools.js')
  )),
  component('guidance', 'Guidance and extensions', 'Owns guidance, hooks, skills, and extension discovery.', (path) => (
    path.startsWith('guidance/') || path.startsWith('hook-') || path.startsWith('skill-') || path === 'extensions.js'
  )),
  component('integrations', 'Integration surfaces', 'Owns headless, NNO, sub-agent, and service boundaries.', (path) => (
    path === 'headless.js' || path.startsWith('integration-') || path.startsWith('nno-')
    || path === 'secret-broker.js' || path.startsWith('secret-broker-')
    || path.startsWith('session-broker') || path.startsWith('subagent-')
  )),
  component('opencode-surface', 'OpenCode surface', 'Serves the OpenCode wire contract over live session engines.', matches('opencode/')),
  // Invariant: the unconditional accept is deliberate. A new top-level directory must land in
  // the inventory under Product foundation, where its module_count makes it visible, rather
  // than match nothing and disappear from the component tables entirely.
  component('foundation', 'Product foundation', 'Provides shared configuration, contracts, telemetry, and product utilities.', () => true),
]);

const OWNERSHIP_EDGES = Object.freeze([
  ['experience-engine', 'agentic-engine', 'submits operator work'],
  ['gateway', 'agentic-engine', 'submits remote work'],
  ['integrations', 'agentic-engine', 'submits hosted work'],
  ['opencode-surface', 'agentic-engine', 'serves wire operator work'],
  ['agentic-engine', 'governance-engine', 'requests authority decisions'],
  ['agentic-engine', 'reliability-engine', 'requests reliability decisions'],
  ['agentic-engine', 'providers', 'dispatches model requests'],
  ['agentic-engine', 'persistence', 'records durable evidence'],
  ['agentic-engine', 'tools', 'coordinates tool execution'],
  ['tools', 'governance-engine', 'executes reviewed actions'],
  ['providers', 'reliability-engine', 'reports route observations'],
]);

const ENTRYPOINTS = new Set([
  'src/cli.js', 'src/index.js', 'src/elevation-helper.js', 'src/forensic-telemetry-worker.js',
  'src/update-check-worker.js',
]);

export async function buildRepositoryGraph(repositoryRoot = root) {
  const sourceRoot = join(repositoryRoot, 'src');
  const files = await collectJavaScript(sourceRoot);
  const known = new Set(files.map((path) => portable(relative(repositoryRoot, path))));
  const sourceDigest = createHash('sha256');
  const modules = [];
  const externalDependencies = new Set();
  for (const path of files) {
    const modulePath = portable(relative(repositoryRoot, path));
    const source = await readFile(path, 'utf8');
    sourceDigest.update(modulePath).update('\0').update(source.replaceAll('\r\n', '\n')).update('\0');
    const imports = resolveImports(source, modulePath, known, externalDependencies);
    modules.push({
      path: modulePath, component: classifyModule(modulePath), entrypoint: ENTRYPOINTS.has(modulePath), imports,
    });
  }
  const componentEdges = aggregateEdges(modules);
  const components = COMPONENTS.map(({ id, label, ownership }) => ({
    id, label, ownership, module_count: modules.filter((item) => item.component === id).length,
  }));
  return {
    schema_version: 1,
    generated_by: 'scripts/repository-graph.js',
    scope: 'src/**/*.js',
    source_digest: `sha256:${sourceDigest.digest('hex')}`,
    counts: { modules: modules.length, component_edges: componentEdges.length },
    components,
    entrypoints: modules.filter((item) => item.entrypoint).map((item) => item.path),
    external_dependencies: [...externalDependencies].sort(),
    component_edges: componentEdges,
    modules,
  };
}

export function classify(path) {
  return COMPONENTS.find((item) => item.accepts(path)).id;
}

export function renderDocument(graph) {
  const byId = new Map(graph.components.map((item) => [item.id, item]));
  // Why: renderDocument is exported and accepts an arbitrary graph object; an edge naming a
  // component the graph does not declare used to surface as a TypeError inside a template.
  for (const edge of graph.component_edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) {
      throw new Error(`repository graph edge references an unknown component: ${edge.from} -> ${edge.to}`);
    }
  }
  const incoming = new Map(graph.components.map((item) => [item.id, new Set()]));
  const outgoing = new Map(graph.components.map((item) => [item.id, new Set()]));
  for (const edge of graph.component_edges) {
    outgoing.get(edge.from)?.add(edge.to); incoming.get(edge.to)?.add(edge.from);
  }
  const rows = graph.components.map((item) => (
    `| ${item.label} | ${item.module_count} | ${names(outgoing.get(item.id), byId)} | ${names(incoming.get(item.id), byId)} |`
  ));
  const strongest = graph.component_edges.slice(0, MAX_DOCUMENT_EDGES).map((edge) => (
    `| ${byId.get(edge.from).label} | ${byId.get(edge.to).label} | ${edge.import_count} | ${edge.module_count} |`
  ));
  const topology = OWNERSHIP_EDGES.map(([from, to, label]) => `  ${mermaidId(from)} -->|${label}| ${mermaidId(to)}`);
  const nodeDeclarations = graph.components.map((item) => `  ${mermaidId(item.id)}["${item.label}"]`);
  return `# Repository graph\n\n`+
    `This bounded map is generated from NNA's production JavaScript. It is a navigation aid, not `+
    `an authority source: code and accepted architecture decisions remain authoritative. The complete `+
    `module adjacency list lives in [repository-graph.json](repository-graph.json).\n\n`+
    `Rebuild with \`npm run graph:build\`. Use \`npm run graph:check\` for a focused check; the normal `+
    `\`npm run check\` gate also fails when source relationships drift from the generated graph. `+
    `Both artifacts are local-only development material: a checkout without them regenerates them `+
    `instead of reporting drift, so drift is measured against the copy on this machine. `+
    `Generated artifacts contain only repository-relative `+
    `paths, declared component ownership, static local imports, and Node.js module names.\n\n`+
    `## Ownership topology\n\n`+
    `This diagram captures the intended engine boundaries. The tables below are measured from imports.\n\n`+
    `\`\`\`mermaid\ngraph LR\n${nodeDeclarations.join('\n')}\n${topology.join('\n')}\n\`\`\`\n\n`+
    `## Component inventory\n\n`+
    `| Component | Modules | Imports from | Imported by |\n|---|---:|---|---|\n${rows.join('\n')}\n\n`+
    `## Strongest observed component dependencies\n\n`+
    `Counts represent static local imports. Same-component imports are included because they reveal `+
    `the internal cohesion of each subsystem.\n\n`+
    `| Importer | Imported component | Imports | Importing modules |\n|---|---|---:|---:|\n${strongest.join('\n')}\n\n`+
    `## Process entry points\n\n${graph.entrypoints.map((path) => `- \`${path}\``).join('\n')}\n\n`+
    `Source fingerprint: \`${graph.source_digest}\`.\n`;
}

async function main() {
  const graph = await buildRepositoryGraph(root);
  const json = `${JSON.stringify(graph, null, 2)}\n`;
  const document = renderDocument(graph);
  if (process.argv.includes('--check')) {
    const [savedJson, savedDocument] = await Promise.all([existing(graphPath), existing(documentPath)]);
    // Why: the generated text is LF; an editor or checkout that rewrote the local copy as
    // CRLF holds identical content, and comparing raw text reported that as drift forever.
    const currentJson = savedJson?.replaceAll('\r\n', '\n') ?? null;
    const currentDocument = savedDocument?.replaceAll('\r\n', '\n') ?? null;
    const freshness = graphFreshness(currentJson, currentDocument, json, document);
    if (freshness === 'bootstrap') {
      // The graph artifacts are local-only (untracked): generate them when a fresh
      // checkout has neither; a partial pair is never silently replaced.
      await mkdir(dirname(graphPath), { recursive: true });
      await writeAtomic(graphPath, json);
      await writeAtomic(documentPath, document);
      process.stdout.write(`repository graph generated for ${graph.counts.modules} modules\n`);
      return;
    }
    const mismatches = [];
    if (currentJson !== json) mismatches.push(portable(relative(root, graphPath)));
    if (currentDocument !== document) mismatches.push(portable(relative(root, documentPath)));
    if (mismatches.length > 0) throw new Error(`repository graph is stale: ${mismatches.join(', ')}; run npm run graph:build`);
    process.stdout.write(`repository graph is current for ${graph.counts.modules} modules\n`);
    return;
  }
  await mkdir(dirname(graphPath), { recursive: true });
  await writeAtomic(graphPath, json);
  await writeAtomic(documentPath, document);
  process.stdout.write(`repository graph written for ${graph.counts.modules} modules\n`);
}

export function graphFreshness(currentJson, currentDocument, expectedJson, expectedDocument) {
  if (currentJson === null && currentDocument === null) return 'bootstrap';
  const sameText = (left, right) => (left ?? '').replaceAll('\r\n', '\n') === (right ?? '').replaceAll('\r\n', '\n');
  return sameText(currentJson, expectedJson) && sameText(currentDocument, expectedDocument) ? 'current' : 'stale';
}

async function collectJavaScript(directory) {
  const pending = [directory];
  const result = [];
  while (pending.length > 0) {
    const current = pending.pop();
    const entries = await readdir(current, { withFileTypes: true });
    // Why: readdir returns filesystem order, so without a fixed order which file trips the
    // limit differs per machine even though the final list is sorted below.
    entries.sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
        continue;
      }
      // Why: for a Dirent a symlink is neither a directory nor a file, so without this the
      // walk silently dropped symlinked sources — the graph under-reported modules and edges
      // while source_digest stayed consistent with the incomplete scan and graph:check could
      // not tell. This mirrors the rule scripts/quality-source-files.js already enforces.
      if (entry.isSymbolicLink()) throw new Error(`source entry is a symlink: ${path}`);
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      result.push(path);
      if (result.length > MAX_SOURCE_FILES) throw new Error(`source file count exceeds ${MAX_SOURCE_FILES}`);
    }
  }
  // Why: this order feeds source_digest; localeCompare depends on the ICU build, and a
  // full-ICU versus small-icu machine would then disagree about the digest of identical code.
  return result.sort((left, right) => compareText(portable(left), portable(right)));
}

// Why: static import/export declarations and literal dynamic imports only. Concatenated or
// template-literal specifiers and require() are not modelled — this tree is first-party ESM,
// and a specifier that resolves to nothing is dropped below rather than invented as an edge.
function resolveImports(source, modulePath, known, externalDependencies) {
  const specifiers = new Set();
  const code = maskComments(source);
  const declaration = /(?:^|\n)\s*(?:import\s+(?:[^'";]+?\s+from\s+)?|export\s+[^'";]+?\s+from\s+)['"]([^'"]+)['"]/gu;
  const dynamic = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/gu;
  for (const expression of [declaration, dynamic]) {
    for (const match of code.matchAll(expression)) specifiers.add(match[1]);
  }
  const imports = [];
  for (const specifier of [...specifiers].sort()) {
    if (!specifier.startsWith('.')) { externalDependencies.add(specifier); continue; }
    const candidate = posix.normalize(posix.join(posix.dirname(modulePath), specifier));
    const normalized = candidate.endsWith('.js') ? candidate : `${candidate}.js`;
    if (known.has(normalized)) imports.push(normalized);
  }
  return imports.sort();
}

function aggregateEdges(modules) {
  const componentByPath = new Map(modules.map((item) => [item.path, item.component]));
  const edges = new Map();
  for (const module of modules) {
    for (const imported of module.imports) {
      const target = componentByPath.get(imported);
      if (!target) continue;
      const key = `${module.component}\0${target}`;
      const edge = edges.get(key) ?? { from: module.component, to: target, import_count: 0, modules: new Set() };
      edge.import_count += 1; edge.modules.add(module.path); edges.set(key, edge);
    }
  }
  return [...edges.values()].map((edge) => ({
    from: edge.from, to: edge.to, import_count: edge.import_count, module_count: edge.modules.size,
  })).sort((left, right) => (
    right.import_count - left.import_count || compareText(left.from, right.from) || compareText(left.to, right.to)
  ));
}

function component(id, label, ownership, accepts) { return Object.freeze({ id, label, ownership, accepts }); }
function matches(...values) { return (path) => values.some((value) => path === value || path.startsWith(value)); }
function portable(path) { return path.split(sep).join('/'); }
function mermaidId(value) { return value.replaceAll('-', '_'); }
function names(values, byId) {
  const labels = [...(values ?? [])].map((id) => byId.get(id)?.label ?? id).sort();
  return labels.length > 0 ? labels.join(', ') : '—';
}
async function existing(path) { return readFile(path, 'utf8').catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error)); }

// Why: the import regexes match text, not syntax, so a commented-out or documented import
// became a real edge baked into both artifacts and the source digest. Comments and regex
// literals are masked; strings and templates are kept because real specifiers live in them.
// Accepted limits: literal import text inside template prose still counts as an edge, and
// template-literal or concatenated specifiers are never resolved at all.
function maskComments(source) {
  const REGEX_POSITION_CHARACTERS = '(,=:[!&|?{};+-*%~^<>';
  let out = '';
  let last = null;
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    const next = source[index + 1];
    if (character === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end < 0 ? source.length : end + 2;
      out += source.slice(index, stop).replaceAll(/[^\n]/gu, '');
      index = stop;
      continue;
    }
    if (character === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      index = end < 0 ? source.length : end;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      let scan = index + 1;
      while (scan < source.length && source[scan] !== character) scan += source[scan] === '\\' ? 2 : 1;
      scan += 1;
      out += source.slice(index, scan);
      last = character;
      index = scan;
      continue;
    }
    if (character === '/' && (last === null || REGEX_POSITION_CHARACTERS.includes(last))) {
      let scan = index + 1;
      let inClass = false;
      let closed = false;
      while (scan < source.length && source[scan] !== '\n') {
        const current = source[scan];
        if (current === '\\') { scan += 2; continue; }
        if (current === '[') inClass = true;
        else if (current === ']') inClass = false;
        else if (current === '/' && !inClass) { closed = true; scan += 1; break; }
        scan += 1;
      }
      if (closed) { index = scan; last = '/'; continue; }
    }
    out += character;
    if (!/\s/u.test(character)) last = character;
    index += 1;
  }
  return out;
}

// Invariant: the scan walks only <repositoryRoot>/src, so every portable module path starts
// with 'src/'. The bare slice(4) this replaces truncated silently by the wrong amount if the
// scanned root ever changed, misclassifying modules instead of failing.
function classifyModule(modulePath) {
  if (!modulePath.startsWith('src/')) throw new Error(`module path is outside the scanned src/ tree: ${modulePath}`);
  return classify(modulePath.slice('src/'.length));
}

// Why: digest-relevant and artifact-relevant orders must not depend on the machine's ICU
// data; plain code-point ordering is portable across Node builds.
function compareText(left, right) { return left < right ? -1 : left > right ? 1 : 0; }

// Why: --check compares the JSON and Markdown pair; a write interrupted mid-file left a
// truncated half whose partner still looked current, and nothing reported the pair had torn.
// Writing beside the target and renaming is atomic per file on one volume.
async function writeAtomic(path, contents) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, contents, 'utf8');
  await rename(temporary, path);
}

// Why: argv[1] can name this file through a symlinked or differently-cased root; a textual
// compare then skipped main() and graph:check exited 0 having checked nothing.
export function isMainModule(argvPath, moduleUrl = import.meta.url) {
  if (!argvPath) return false;
  const self = fileURLToPath(moduleUrl);
  try { return realpathSync(resolve(argvPath)) === realpathSync(self); }
  catch { return resolve(argvPath) === self; }
}

if (isMainModule(process.argv[1])) {
  // Why: a rejection that is not an Error, or an Error without a message, printed literally
  // "undefined" while the stack — the only triage material — was dropped.
  await main().catch((error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1; });
}
