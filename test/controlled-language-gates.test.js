// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  auditDeprecatedIdentifiers, auditModelFacingDefinitions, countRationaleMarkers,
  scanJavaScriptIdentifiers, validateTerminologyContract, runControlledLanguageGates,
} from '../scripts/controlled-language-gates.js';

function contract(overrides = {}) {
  return {
    schema: 'nna.controlled-technical-language.v1',
    standard: 'NNA-CTL/1',
    term_kinds: ['technical_noun'],
    model_facing_fields: ['guidance'],
    rationale_markers: ['Why'],
    terms: [{
      id: 'CTL-TERM-001', term: 'workflow lease', kind: 'technical_noun',
      definition: 'A bounded grant that makes one tool eligible for provider selection.',
      identifiers: ['grantWorkflowLease'],
    }],
    deprecated_identifiers: [{
      identifier: 'expose', replacement: 'grantWorkflowLease', reason: 'The old name is ambiguous.', baseline_occurrences: 1,
    }],
    ...overrides,
  };
}

test('invalid terminology stops before source discovery and identifies the contract', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-ctl-invalid-'));
  const contractPath = join(root, 'contract.json');
  try {
    for (const content of ['null', '[]', '{}', '{broken', JSON.stringify(contract({ deprecated_identifiers: [null] }))]) {
      await writeFile(contractPath, content);
      await assert.rejects(runControlledLanguageGates({ root, contractPath }), (error) => {
        assert.ok(error.message.includes(contractPath));
        assert.doesNotMatch(error.message, /scandir/u);
        return true;
      });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a precise terminology contract is valid', () => {
  assert.deepEqual(validateTerminologyContract(contract()), []);
});

test('contract validation rejects duplicate identifiers and long definitions', () => {
  const longDefinition = `${Array.from({ length: 26 }, () => 'word').join(' ')}.`;
  const terms = [
    contract().terms[0],
    { id: 'CTL-TERM-002', term: 'tool lease', kind: 'technical_noun', definition: longDefinition, identifiers: ['grantWorkflowLease'] },
  ];
  const errors = validateTerminologyContract(contract({ terms }));
  assert.ok(errors.some((value) => value.includes('duplicates grantWorkflowLease')));
  assert.ok(errors.some((value) => value.includes('longer than 25 words')));
});

test('identifier scanning ignores prose but includes template expressions', () => {
  const source = [
    '// expose in a comment',
    'const text = "expose in a string";',
    'const template = `expose as text ${expose(value)}`;',
    'expose(value);',
  ].join('\n');
  assert.equal(scanJavaScriptIdentifiers(source).filter((value) => value === 'expose').length, 2);
});

test('regex literals cannot hide identifiers that follow them', () => {
  const source = [
    "const quotes = /[\"']/u; expose(quotes);",
    `const tick = /[${String.fromCharCode(96)}]/u; expose(tick);`,
    String.raw`const slash = /a\/b/u; expose(slash);`,
    String.raw`const classSlash = /[//]/u; expose(classSlash);`,
    'const divided = left / expose; // expose in a comment',
    'const interpolated = `text ${expose(value)}`;',
  ].join('\n');
  assert.equal(scanJavaScriptIdentifiers(source).filter((value) => value === 'expose').length, 6);
});

test('regex statements after control conditions and blocks do not hide later identifiers', () => {
  const source = [
    'if (ready) /["\']/u.test(value); expose(value);',
    'if (ready) {} /["\']/u.test(value); expose(value);',
    'while (ready) /["\']/u.test(value); expose(value);',
    '{} /["\']/u.test(value); expose(value);',
    'function inspect() {} /["\']/u.test(value); expose(value);',
    'async function inspectLater() {} /["\']/u.test(value); expose(value);',
    'export function inspectExport() {} /["\']/u.test(value); expose(value);',
    'export default async function inspectDefault() {} /["\']/u.test(value); expose(value);',
    'elseMarker.if(value) / expose; // a property named if is a call, not a condition',
    'const ratio = (left + right) / expose;',
    'const object = {}; const objectRatio = object / expose;',
    'const property = elseMarker.expose; // a property named expose is not a reference',
  ].join('\n');
  // Ten references in all; the property access on the last line is not one of them.
  assert.equal(scanJavaScriptIdentifiers(source).filter((value) => value === 'expose').length, 10);
});

test('line terminators end comments and unterminated block comments fail visibly', () => {
  assert.equal(scanJavaScriptIdentifiers('// ignored\r expose(value);').filter((value) => value === 'expose').length, 1);
  assert.equal(scanJavaScriptIdentifiers('// ignored\u2028 expose(value);').filter((value) => value === 'expose').length, 1);
  assert.throws(() => scanJavaScriptIdentifiers('expose(value); /* unfinished'), /unterminated JavaScript block comment/u);
});

test('a property named like a deprecated identifier is not counted as the identifier', () => {
  const source = [
    'obj.expose(value);',
    'obj?.expose(value);',
    'obj.expose[key];',
    'const shape = { expose: 1 };',
    'class Holder { expose() {} }',
    'expose(value);',
  ].join('\n');
  assert.equal(scanJavaScriptIdentifiers(source).filter((value) => value === 'expose').length, 1);
});

test('a member access after a numeric literal is still a property, not a reference', () => {
  for (const source of ['2..expose();', '1.5.expose();', '1e5.expose();', '0xFF.expose();', '1_000.expose();']) {
    assert.equal(scanJavaScriptIdentifiers(source).filter((value) => value === 'expose').length, 0, source);
  }
  // A fraction and an exponent are consumed whole, so no stray identifier is invented.
  assert.deepEqual(scanJavaScriptIdentifiers('const value = 1.5e-3;'), ['const', 'value']);
  assert.deepEqual(scanJavaScriptIdentifiers('const hex = 0xFFn;'), ['const', 'hex']);
  // A radix prefix belongs to the literal; reading it as a name invents a reference.
  assert.deepEqual(scanJavaScriptIdentifiers('const bits = 0b1010n;'), ['const', 'bits']);
  assert.deepEqual(scanJavaScriptIdentifiers('const octal = 0o17;'), ['const', 'octal']);
  assert.deepEqual(scanJavaScriptIdentifiers('const separated = 0xFF_FF;'), ['const', 'separated']);
  assert.equal(scanJavaScriptIdentifiers('0xFFn.expose();').filter((value) => value === 'expose').length, 0);
});

test('a destructuring target counts, while an object key and a property do not', () => {
  // Compatibility: `{ expose }` on the left of `=` names a binding; `{ expose: 1 }` names a property.
  assert.equal(scanJavaScriptIdentifiers('const { expose } = source;').filter((value) => value === 'expose').length, 1);
  assert.equal(scanJavaScriptIdentifiers('const { expose: renamed } = source;').filter((value) => value === 'expose').length, 0);
});

test('deprecated identifier counts ratchet in both directions', () => {
  const equal = auditDeprecatedIdentifiers(contract(), [{ path: 'a.js', source: 'expose(value);' }]);
  assert.deepEqual(equal.errors, []);
  assert.equal(equal.advisories.length, 1);
  const increased = auditDeprecatedIdentifiers(contract(), [{ path: 'a.js', source: 'expose(value); expose(other);' }]);
  assert.match(increased.errors[0], /occurs 2 times/u);
  const improved = auditDeprecatedIdentifiers(contract(), [{ path: 'a.js', source: 'grantWorkflowLease(value);' }]);
  assert.match(improved.errors[0], /improved to 0 occurrences/u);
});

test('model-facing audit reports measurable candidates without judging prose intent', () => {
  const longPurpose = `${Array.from({ length: 26 }, (_, index) => `word${index}`).join(' ')}.`;
  const report = auditModelFacingDefinitions([{
    name: 'work.example', purpose: longPurpose,
    inputSchema: {
      type: 'object', description: 'A short object.', properties: {
        status: { type: 'string', description: 'A typed state value.' },
        nested: { type: 'object', properties: { result: { type: 'string', description: 'Observed content.' } } },
      },
    },
  }]);
  assert.deepEqual(report.stats, {
    tools: 1, proseFields: 4, proseSentences: 4, longProseCandidates: 1,
    unqualifiedBoundaryCandidates: 2, maximumSentenceWords: 26,
  });
  assert.deepEqual(report.long_prose_candidates, [{ tool: 'work.example', field: 'purpose', words: 26 }]);
  assert.deepEqual(report.unqualified_boundary_candidates, [
    { tool: 'work.example', field: 'inputSchema.properties.nested.properties.result' },
    { tool: 'work.example', field: 'inputSchema.properties.status' },
  ]);
});

test('model-facing schema cycles and excessive depth fail with a bounded error', () => {
  const cycle = { type: 'object', properties: {} };
  cycle.properties.self = cycle;
  assert.throws(() => auditModelFacingDefinitions([{ name: 'cycle', inputSchema: cycle }]), /cycle/u);
  const deep = { type: 'object' };
  let current = deep;
  for (let index = 0; index < 80; index += 1) current = (current.properties = { child: { type: 'object' } }).child;
  assert.throws(() => auditModelFacingDefinitions([{ name: 'deep', inputSchema: deep }]), /depth/u);
  const shared = { type: 'string', description: 'Shared description.' };
  const report = auditModelFacingDefinitions([{ name: 'shared', inputSchema: {
    type: 'object', properties: { first: shared, second: shared },
  } }]);
  assert.equal(report.stats.proseFields, 2);
  const wide = { type: 'object', properties: {} };
  for (let index = 0; index < 4_096; index += 1) wide.properties[`field${index}`] = { type: 'string' };
  assert.throws(() => auditModelFacingDefinitions([{ name: 'wide', inputSchema: wide }]), /node count/u);
});

test('a report I/O error is not described as a stale report', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-ctl-report-'));
  const sourceRoot = join(root, 'src');
  const reportPath = join(root, 'report-directory');
  const contractPath = join(root, 'contract.json');
  try {
    await mkdir(sourceRoot);
    await mkdir(reportPath);
    await writeFile(join(sourceRoot, 'source.js'), 'expose(value);');
    await writeFile(contractPath, JSON.stringify(contract()));
    await assert.rejects(runControlledLanguageGates({ root, contractPath, sourceRoot, reportPath, toolDefinitions: [] }),
      /cannot read controlled-language report/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rationale audit counts only explicit comment markers', () => {
  const counts = countRationaleMarkers(['Why', 'Security'], [{ path: 'a.js', source: [
    '// Why: preserve the contract.',
    'const text = "// Security: not a comment marker";',
    '/* Security: fail closed. */',
    '// Note: ordinary comment.',
  ].join('\n') }]);
  assert.deepEqual(counts, { Why: 1, Security: 1 });
});
