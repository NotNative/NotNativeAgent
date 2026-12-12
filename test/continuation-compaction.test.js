// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { compactTranscript, createHandoffFact } from '../src/reliability/compaction.js';
import { buildContext } from '../src/context.js';
import { ContinuationCompactor } from '../src/reliability/continuation-compactor.js';
import { FairScheduler } from '../src/provider/fair-scheduler.js';
import { toolResultRecord } from '../src/engine/records.js';
import { createToolContextReceipt } from '../src/tools/context-receipt.js';
import { renderContinuation } from '../src/reliability/continuation-artifact.js';

// Why: the section schema is a contract with the resuming model — every section is present
// even when empty, so a missing section can never be mistaken for forgotten work.
test('the continuation summary renders the stable section schema with placeholders for empty sections', () => {
  const fact = compactTranscript([
    message('user', 'Fix the flaky test'),
    { type: 'tool_request', providerCallId: 'r-1', toolName: 'fs_read_text', args: { path: 'src/index.js' } },
    { type: 'tool_result', providerCallId: 'r-1', status: 'succeeded', content: 'module body' },
  ], 8_000).fact;
  const summary = fact.summary;
  for (const section of ['## Goal', '## Constraints & Preferences', '## Progress', '### Done',
    '### In Progress', '### Blocked', '## Key Decisions', '## Relevant Files', '## Next Steps', '## Critical Context']) {
    assert.match(summary, new RegExp(section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u'));
  }
  // A section with nothing to report renders the placeholder, never vanishes.
  assert.match(summary, /## Key Decisions\n\(none\)/u);
  // Ordered sections: Goal precedes Progress precedes Critical Context.
  assert.ok(summary.indexOf('## Goal') < summary.indexOf('## Progress')
    && summary.indexOf('## Progress') < summary.indexOf('## Critical Context'));
  const rendered = renderContinuation({ objective: '', recentDirectives: [], completedWork: [],
    unresolvedTools: [], observedFiles: [], verifiedFacts: [], settledReceipts: [], narrative: undefined,
    openQuestions: [], nextActions: [], latestOutcome: '', hierarchyChunks: 1 });
  assert.match(rendered, /## Goal\n\(none\)/u);
});

const config = {
  workspaceRoot: 'D:\\workspace', applicationPolicy: null,
  limits: { maxContextBytes: 200_000 },
};

test('compaction creates a bounded fingerprinted continuation artifact with operational state', () => {
  const transcript = [
    message('user', 'Build the feature safely.'),
    ...Array.from({ length: 40 }, (_, index) => message('assistant', `Old detail ${index} ${'x'.repeat(500)}`)),
    { type: 'tool_request', providerCallId: 'call-1', toolName: 'fs_edit_text', args: { path: 'src/a.js', old_text: 'secret-shaped content', new_text: 'x' } },
    { type: 'tool_result', providerCallId: 'call-1', status: 'succeeded', content: 'done' },
    message('user', 'Keep the existing terminal UX.'),
  ];
  const compacted = compactTranscript(transcript, 12_000);
  assert.equal(compacted.fact.version, 2);
  assert.equal(compacted.fact.continuation.schema, 'nna.continuation.v1');
  assert.equal(compacted.fact.continuation.objective, 'Keep the existing terminal UX.');
  assert.deepEqual(compacted.fact.continuation.recentDirectives, ['Build the feature safely.']);
  assert.deepEqual(compacted.fact.continuation.changedFiles, [{
    path: 'src/a.js', operation: 'fs_edit_text', toolLifecycleStatus: 'succeeded',
  }]);
  assert.deepEqual(compacted.fact.continuation.verifiedFacts, []);
  assert.ok(compacted.fact.omitted < transcript.length);
  assert.ok(compacted.records.length > 0);
  assert.equal(compacted.records.at(-1).content, 'Keep the existing terminal UX.');
  assert.doesNotMatch(compacted.fact.summary, /secret-shaped content/u);
  assert.match(compacted.fact.sourceFingerprint, /^[a-f0-9]{64}$/u);
});

test('hierarchical compaction keeps the active objective when the operator steers the same turn', () => {
  const turnId = 'turn-audit';
  const transcript = [
    message('user', 'Audit the repository and report confirmed defects.', turnId),
    ...Array.from({ length: 45 }, (_, index) => message('assistant', `Audit evidence ${index} ${'x'.repeat(2_000)}`, turnId)),
    message('user', 'Please continue in English.', turnId),
  ];
  const first = compactTranscript(transcript, 18_000);
  assert.ok(first.fact.continuation.hierarchyChunks > 1);
  assert.equal(first.fact.continuation.objective, transcript[0].content);
  assert.deepEqual(first.fact.continuation.recentDirectives, ['Please continue in English.']);
  const second = compactTranscript([...transcript, first.fact,
    message('assistant', 'The audit continues.', turnId)], 18_000);
  assert.equal(second.fact.continuation.objective, transcript[0].content);
  assert.deepEqual(second.fact.continuation.recentDirectives, ['Please continue in English.']);
});

test('an emergency checkpoint carries the original objective and steer into later compactions', () => {
  const turnId = 'turn-audit';
  const transcript = [
    message('user', 'Audit the repository.', turnId),
    ...Array.from({ length: 100 }, (_, index) => message('assistant', `${index} ${'x'.repeat(5_000)}`, turnId)),
    message('user', 'Continue in English.', turnId),
  ];
  const first = compactTranscript(transcript, 1_000, { activeTurnId: turnId });
  assert.equal(first.fact.projection.policy, 'hierarchical_continuation_v1');
  assert.ok(first.records.every((item) => item.content !== transcript[0].content));
  const second = compactTranscript([first.fact, message('assistant', 'Still auditing.', turnId)],
    1_000, { activeTurnId: turnId });
  assert.equal(second.fact.continuation.objective, transcript[0].content);
  assert.deepEqual(second.fact.continuation.recentDirectives, ['Continue in English.']);
  const third = compactTranscript([second.fact, message('user', 'Report your findings.', 'turn-next')],
    1_000, { activeTurnId: 'turn-next' });
  assert.equal(third.fact.continuation.objective, 'Report your findings.');
});

test('a tool-sized continuation keeps the settled receipt rather than only its label', () => {
  // Regression: the live session showed "reduced 1 payloads" while the continuation
  // carried only "git_inspect completed successfully", so the model could not answer.
  const status = `${'## main\n M README.md\n?? docs/build/PARITY-STATUS.md\n'.repeat(400)}`;
  const transcript = [
    { type: 'message', role: 'user', turnId: 'turn-live', content: 'Report the build status.' },
    { type: 'message', role: 'assistant', turnId: 'turn-live', stepId: 'step-1', content: 'Inspecting the repository now.' },
    { type: 'tool_request', turnId: 'turn-live', stepId: 'step-1', requestId: 'tool-1', providerCallId: 'call-1',
      toolName: 'git_inspect', args: { operation: 'status' } },
    { type: 'tool_result', turnId: 'turn-live', stepId: 'step-1', requestId: 'tool-1', providerCallId: 'call-1',
      toolName: 'git_inspect', toolLifecycleStatus: 'succeeded', content: status },
  ];
  const budget = 762_432;
  const compacted = compactTranscript(transcript, budget, {
    activeTurnId: 'turn-live', activeStepId: 'step-1', protectedActiveSteps: 3, requireProgress: true, unit: 'tokens',
  });
  const fact = compacted.fact;
  assert.equal(fact.projection.payloadCompactedRecords, 1);
  // A summary share proportional to the window, not the former 256-token floor.
  assert.ok(fact.projection.summaryBudgetTokens >= 1_024);
  assert.ok(fact.projection.summaryBudgetTokens <= budget);
  assert.deepEqual(fact.continuation.settledReceipts.map((item) => item.tool), ['git_inspect']);
  assert.match(fact.summary, /## Critical Context/u);
  assert.match(fact.summary, /- git_inspect/u);
  assert.match(fact.summary, /M README\.md/u);
  assert.doesNotMatch(fact.summary, /fs_read completed successfully/u);
});

test('compaction preserves the active turn and paired calls while bounding oversized tool output', () => {
  const transcript = [
    message('user', 'Earlier design discussion'), message('assistant', 'Earlier answer'),
    message('user', 'Verify the current Node release and continue this conversation.'),
    message('assistant', 'I will verify it.'),
    { type: 'tool_request', providerCallId: 'fetch-1', toolName: 'web_fetch', args: { url: 'https://example.test' } },
    { type: 'tool_result', providerCallId: 'fetch-1', status: 'succeeded', content: 'x'.repeat(550_000) },
  ];
  const compacted = compactTranscript(transcript, 65_536);
  const context = buildContext({ ...config, limits: { maxContextBytes: 65_536 } }, [compacted.fact], 'Continue.');
  const providerText = context.map((item) => typeof item.content === 'string' ? item.content : '').join('\n');
  assert.match(providerText, /Verify the current Node release/u);
  assert.match(providerText, /Tool output compacted/u);
  assert.equal(context.filter((item) => item.tool_calls?.[0]?.id === 'fetch-1').length, 1);
  assert.equal(context.filter((item) => item.tool_call_id === 'fetch-1').length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(context), 'utf8') < 65_536);
});

test('future model context begins at the latest continuation while full history remains intact', () => {
  const transcript = [
    message('user', 'Very old request'), message('assistant', 'Very old answer'),
    { type: 'compaction', version: 2, summary: 'Validated continuation', omitted: 2, retainedRecords: [] },
    message('user', 'Newest request'),
  ];
  const context = buildContext(config, transcript, 'Continue');
  const text = context.map((item) => item.content).filter((item) => typeof item === 'string').join('\n');
  assert.doesNotMatch(text, /Very old request/u);
  assert.match(text, /Validated continuation/u);
  assert.match(text, /Newest request/u);
  assert.equal(transcript.length, 4);
});

test('handoff replaces active model history with a terse zero-retention continuation', () => {
  const transcript = [
    message('user', 'Build a reliable handoff command.'),
    message('assistant', `Exploration details ${'x'.repeat(20_000)}`),
    { type: 'tool_request', providerCallId: 'edit-1', toolName: 'fs_edit_text', args: { path: 'src/tui.js' } },
    { type: 'tool_result', providerCallId: 'edit-1', status: 'succeeded', content: 'edited' },
    message('user', 'Keep it extremely concise.'),
    message('assistant', 'The command is implemented; run the test suite next.'),
  ];
  const fact = createHandoffFact(transcript);
  assert.equal(fact.version, 3);
  assert.equal(fact.continuation.schema, 'nna.handoff.v1');
  assert.equal(fact.continuation.objective, 'Keep it extremely concise.');
  assert.equal(fact.omitted, transcript.length);
  assert.deepEqual(fact.retainedRecords, []);
  assert.equal(fact.projection.policy, 'terse_handoff_v1');
  assert.ok(fact.projection.projectedBytes < fact.projection.originalBytes);
  const context = buildContext(config, [...transcript, fact], 'Continue.');
  const text = context.map((item) => item.content).filter((item) => typeof item === 'string').join('\n');
  assert.match(text, /NNA self-handoff/u);
  assert.match(text, /Keep it extremely concise/u);
  assert.doesNotMatch(text, /Exploration details/u);
});

test('legacy summary-only checkpoints recover durable history for one-time migration', () => {
  const transcript = [
    message('user', 'Durable request before the old checkpoint'),
    message('assistant', 'Durable answer before the old checkpoint'),
    { type: 'compaction', version: 2, summary: 'Legacy continuation', omitted: 2 },
  ];
  const context = buildContext(config, transcript, 'Resume it.');
  const text = context.map((item) => item.content).filter((item) => typeof item === 'string').join('\n');
  assert.match(text, /Durable request before the old checkpoint/u);
  assert.match(text, /Legacy continuation/u);
});

test('compaction projection replaces only older large successful results for the same target', () => {
  const transcript = [
    message('user', 'Inspect the file.', 'turn-old'),
    { type: 'tool_request', turnId: 'turn-old', providerCallId: 'read-old', toolName: 'fs_read_text', args: { path: 'src/a.js' } },
    { type: 'tool_result', turnId: 'turn-old', providerCallId: 'read-old', toolName: 'fs_read_text', status: 'succeeded', content: `old-marker-${'x'.repeat(4_000)}` },
    ...Array.from({ length: 5 }, (_, index) => [
      message('user', `Intervening request ${index}`, `turn-${index}`),
      message('assistant', `Intervening answer ${index}`, `turn-${index}`),
    ]).flat(),
    message('user', 'Inspect the file again.', 'turn-new'),
    { type: 'tool_request', turnId: 'turn-new', providerCallId: 'read-new', toolName: 'fs_read_text', args: { path: 'src/a.js' } },
    { type: 'tool_result', turnId: 'turn-new', providerCallId: 'read-new', toolName: 'fs_read_text', status: 'succeeded', content: `new-marker-${'y'.repeat(4_000)}` },
  ];
  const compacted = compactTranscript(transcript, 40_000);
  const oldResult = compacted.records.find((item) => item.type === 'tool_result' && item.providerCallId === 'read-old');
  const newResult = compacted.records.find((item) => item.type === 'tool_result' && item.providerCallId === 'read-new');
  assert.match(oldResult.content, /superseded by a newer result/u);
  assert.doesNotMatch(oldResult.content, /old-marker/u);
  assert.match(newResult.content, /new-marker/u);
  assert.match(transcript[2].content, /old-marker/u);
});

test('search compaction distinguishes canonical file_glob filters', () => {
  const transcript = [
    message('user', 'Search JavaScript files.', 'turn-js-old'),
    { type: 'tool_request', turnId: 'turn-js-old', providerCallId: 'js-old', toolName: 'fs_search_text', args: { path: 'src', query: 'needle', file_glob: '**/*.js' } },
    { type: 'tool_result', turnId: 'turn-js-old', providerCallId: 'js-old', toolName: 'fs_search_text', status: 'succeeded', content: `old-js-${'j'.repeat(4_000)}` },
    ...Array.from({ length: 5 }, (_, index) => [
      message('user', `Intervening JavaScript request ${index}`, `turn-js-gap-${index}`),
      message('assistant', `Intervening JavaScript answer ${index}`, `turn-js-gap-${index}`),
    ]).flat(),
    message('user', 'Search text files.', 'turn-txt'),
    { type: 'tool_request', turnId: 'turn-txt', providerCallId: 'txt', toolName: 'fs_search_text', args: { path: 'src', query: 'needle', file_glob: '**/*.txt' } },
    { type: 'tool_result', turnId: 'turn-txt', providerCallId: 'txt', toolName: 'fs_search_text', status: 'succeeded', content: `txt-marker-${'t'.repeat(4_000)}` },
    ...Array.from({ length: 5 }, (_, index) => [
      message('user', `Intervening text request ${index}`, `turn-txt-gap-${index}`),
      message('assistant', `Intervening text answer ${index}`, `turn-txt-gap-${index}`),
    ]).flat(),
    message('user', 'Search JavaScript files again.', 'turn-js-new'),
    { type: 'tool_request', turnId: 'turn-js-new', providerCallId: 'js-new', toolName: 'fs_search_text', args: { path: 'src', query: 'needle', file_glob: '**/*.js' } },
    { type: 'tool_result', turnId: 'turn-js-new', providerCallId: 'js-new', toolName: 'fs_search_text', status: 'succeeded', content: `new-js-${'n'.repeat(4_000)}` },
  ];
  const compacted = compactTranscript(transcript, 80_000);
  const result = (id) => compacted.records.find((item) => item.type === 'tool_result' && item.providerCallId === id);
  assert.match(result('js-old').content, /superseded by a newer result/u);
  assert.match(result('txt').content, /txt-marker/u);
  assert.doesNotMatch(result('txt').content, /superseded by a newer result/u);
  assert.match(result('js-new').content, /new-js/u);
});

test('compaction replaces cold byte-identical successful results with recoverable duplicate receipts', () => {
  const repeated = `identical-evidence-${'x'.repeat(5_000)}`;
  const transcript = [
    message('user', 'Compare independent evidence.', 'turn-old'),
    { type: 'tool_request', turnId: 'turn-old', requestId: 'request-old', providerCallId: 'call-old', toolName: 'fs_read_text', args: { path: 'src/a.js' } },
    { type: 'tool_result', turnId: 'turn-old', requestId: 'request-old', providerCallId: 'call-old', toolName: 'fs_read_text', status: 'succeeded', content: repeated },
    ...Array.from({ length: 5 }, (_, index) => [
      message('user', `Intervening request ${index}`, `turn-${index}`),
      message('assistant', `Intervening answer ${index}`, `turn-${index}`),
    ]).flat(),
    message('user', 'Read the independently addressed evidence.', 'turn-new'),
    { type: 'tool_request', turnId: 'turn-new', requestId: 'request-new', providerCallId: 'call-new', toolName: 'web_fetch', args: { url: 'https://example.invalid/evidence' } },
    { type: 'tool_result', turnId: 'turn-new', requestId: 'request-new', providerCallId: 'call-new', toolName: 'web_fetch', status: 'succeeded', content: repeated },
  ];
  const compacted = compactTranscript(transcript, 80_000);
  const oldResult = compacted.records.find((item) => item.providerCallId === 'call-old' && item.type === 'tool_result');
  const newestResult = compacted.records.find((item) => item.providerCallId === 'call-new' && item.type === 'tool_result');
  const receipt = JSON.parse(oldResult.content);
  assert.equal(receipt.schema, 'nna.duplicate-result-receipt.v1');
  assert.equal(receipt.ledger_ref, 'request-old');
  assert.equal(receipt.duplicate_of.ledger_ref, 'request-new');
  assert.equal(receipt.duplicate_of.provider_call_id, 'call-new');
  assert.match(receipt.content_sha256, /^[a-f0-9]{64}$/u);
  assert.equal(oldResult.metadata.compressionClass, 'recoverable');
  assert.equal(newestResult.content, repeated);
  assert.equal(transcript[2].content, repeated, 'the durable source remains unchanged');
  assert.equal(compacted.fact.projection.duplicateResultRecords, 1);
  assert.ok(compacted.fact.projection.duplicateResultBytesSaved > 4_000);
});

test('duplicate projection never collapses failures, small payloads, or protected active results', () => {
  const large = `same-${'z'.repeat(4_000)}`;
  const transcript = [
    message('user', 'Keep active evidence.', 'turn-active'),
    { type: 'tool_request', turnId: 'turn-active', providerCallId: 'active-a', toolName: 'fs_read_text', args: { path: 'a' } },
    { type: 'tool_result', turnId: 'turn-active', providerCallId: 'active-a', toolName: 'fs_read_text', status: 'succeeded', content: large },
    { type: 'tool_request', turnId: 'turn-active', providerCallId: 'active-b', toolName: 'fs_read_text', args: { path: 'b' } },
    { type: 'tool_result', turnId: 'turn-active', providerCallId: 'active-b', toolName: 'fs_read_text', status: 'succeeded', content: large },
    { type: 'tool_result', turnId: 'turn-old', providerCallId: 'failed-a', toolName: 'process_run', status: 'failed', content: large },
    { type: 'tool_result', turnId: 'turn-old', providerCallId: 'failed-b', toolName: 'process_run', status: 'failed', content: large },
    { type: 'tool_result', turnId: 'turn-old', providerCallId: 'small-a', toolName: 'fs_read_text', status: 'succeeded', content: 'same small result' },
    { type: 'tool_result', turnId: 'turn-old', providerCallId: 'small-b', toolName: 'fs_read_text', status: 'succeeded', content: 'same small result' },
  ];
  const compacted = compactTranscript(transcript, 80_000, { activeTurnId: 'turn-active' });
  assert.equal(compacted.fact.projection.duplicateResultRecords, 0);
  assert.equal(compacted.records.find((item) => item.providerCallId === 'active-a' && item.type === 'tool_result').content, large);
  assert.equal(compacted.records.find((item) => item.providerCallId === 'active-b' && item.type === 'tool_result').content, large);
});

test('normal compaction leaves the active turn and five newest completed turns unchanged', () => {
  const transcript = [];
  for (let index = 0; index < 8; index += 1) {
    transcript.push(message('user', `Request ${index}`, `turn-${index}`));
    transcript.push(message('assistant', `${index < 3 ? 'x'.repeat(20_000) : ''}Answer ${index}`, `turn-${index}`));
  }
  transcript.push(message('user', 'Active request', 'turn-active'));
  transcript.push(message('assistant', 'Active work in progress', 'turn-active'));
  const protectedOriginal = transcript.filter((item) => ['turn-3', 'turn-4', 'turn-5', 'turn-6', 'turn-7', 'turn-active'].includes(item.turnId));
  const compacted = compactTranscript(transcript, 120_000, { activeTurnId: 'turn-active' });
  const protectedRetained = compacted.records.filter((item) => ['turn-3', 'turn-4', 'turn-5', 'turn-6', 'turn-7', 'turn-active'].includes(item.turnId));
  assert.deepEqual(protectedRetained, protectedOriginal);
  assert.equal(compacted.fact.projection.protectedCompletedTurns, 5);
  assert.equal(compacted.fact.projection.protectedTurnCount, 6);
  assert.equal(compacted.fact.projection.oversizedProtectedRecords, 0);
});

test('long active turns protect only the configured newest model steps during automatic compaction', () => {
  const transcript = [
    { type: 'message', role: 'user', content: 'long audit', turnId: 'turn-active' },
    ...Array.from({ length: 5 }, (_, index) => ({
      type: 'message', role: 'assistant', content: `step-${index + 1} `.repeat(2_000),
      turnId: 'turn-active', stepId: `step-${index + 1}`,
    })),
  ];
  const compacted = compactTranscript(transcript, 80_000, {
    activeTurnId: 'turn-active', activeStepId: 'step-5', protectedActiveSteps: 2,
  });
  const steps = compacted.records.map((item) => item.stepId).filter(Boolean);
  assert.ok(steps.includes('step-4'));
  assert.ok(steps.includes('step-5'));
  assert.ok(!steps.includes('step-1'));
  assert.ok(compacted.records.some((item) => item.role === 'user'));
});

test('requested compaction adaptively reduces oversized recent history instead of succeeding as a no-op', () => {
  const transcript = [];
  for (let index = 0; index < 3; index += 1) {
    transcript.push(message('user', `Request ${index}`, `turn-${index}`));
    transcript.push(message('assistant', `${'x'.repeat(18_000)} Answer ${index}`, `turn-${index}`));
  }
  const compacted = compactTranscript(transcript, 200_000, { requireProgress: true });
  assert.equal(compacted.fact.projection.policy, 'adaptive_recent_history_v2');
  assert.ok(compacted.fact.omitted > 0 || compacted.fact.projection.payloadCompactedRecords > 0);
  assert.ok(compacted.fact.projection.projectedBytes < compacted.fact.projection.originalBytes * 0.7);
  assert.match(compacted.records.at(-1).content, /Answer 2/u);
  assert.match(compacted.fact.continuation.completedWork.at(-1), /Answer 2/u);
});

test('oversized protected tool payload becomes a ledger-backed receipt without orphaning its request', () => {
  const transcript = [
    message('user', 'Inspect the large output.', 'turn-active'),
    { type: 'tool_request', turnId: 'turn-active', requestId: 'request-1', providerCallId: 'call-1', toolName: 'process_run', args: { executable: 'fixture' } },
    { type: 'tool_result', turnId: 'turn-active', requestId: 'request-1', providerCallId: 'call-1', toolName: 'process_run', status: 'succeeded', content: `head-${'x'.repeat(200_000)}-tail` },
  ];
  const compacted = compactTranscript(transcript, 65_536, { activeTurnId: 'turn-active' });
  const request = compacted.records.find((item) => item.type === 'tool_request');
  const result = compacted.records.find((item) => item.type === 'tool_result');
  assert.equal(request.providerCallId, result.providerCallId);
  assert.equal(result.metadata.compacted, true);
  assert.equal(result.metadata.reason, 'oversized_protected_payload');
  assert.equal(result.metadata.ledgerRef, 'request-1');
  assert.match(result.content, /head-/u);
  assert.match(result.content, /-tail/u);
});

test('recent tool output below the context-scaled protected cap remains unchanged', () => {
  const content = `head-${'x'.repeat(60_000)}-tail`;
  const transcript = [
    message('user', 'Inspect the substantial output.', 'turn-active'),
    { type: 'tool_request', turnId: 'turn-active', providerCallId: 'call-1', toolName: 'process_run', args: { executable: 'fixture' } },
    { type: 'tool_result', turnId: 'turn-active', providerCallId: 'call-1', toolName: 'process_run', status: 'succeeded', content },
  ];
  const compacted = compactTranscript(transcript, 524_288, { activeTurnId: 'turn-active' });
  const result = compacted.records.find((item) => item.type === 'tool_result');
  assert.equal(result.content, content);
  assert.notEqual(result.metadata?.compacted, true);
});

test('oversized protected history falls back to a bounded hierarchical continuation', () => {
  const transcript = [message('user', 'Current objective: finish the reliable compaction repair.', 'turn-active')];
  for (let index = 0; index < 6; index += 1) {
    transcript.push({
      type: 'tool_request', turnId: 'turn-active', providerCallId: `call-${index}`,
      toolName: 'process_run', args: { executable: 'fixture', args: [String(index)] },
    });
    transcript.push({
      type: 'tool_result', turnId: 'turn-active', providerCallId: `call-${index}`,
      toolName: 'process_run', status: 'succeeded', content: `Result ${index} ${'a'.repeat(20_000)}`,
    });
  }
  transcript.push(message('assistant', `Current work ${'z'.repeat(80_000)}`, 'turn-active'));
  const compacted = compactTranscript(transcript, 65_536, { activeTurnId: 'turn-active' });
  assert.equal(compacted.fact.projection.policy, 'hierarchical_continuation_v1');
  assert.ok(compacted.fact.projection.hierarchyChunks > 1);
  assert.match(compacted.fact.summary, /finish the reliable compaction repair/u);
  assert.ok(compacted.fact.projection.projectedBytes < 65_536);
  assert.ok(compacted.records.length <= 2);
  const context = buildContext({ ...config, limits: { maxContextBytes: 65_536 } }, [compacted.fact], 'Continue.');
  assert.ok(Buffer.byteLength(JSON.stringify(context), 'utf8') < 65_536);
});

test('settled tool exchanges become typed causal receipts while tool-call arguments remain exact', () => {
  const productionResult = toolResultRecord({
    lifecycle: { id: 'request-old' },
    result: {
      request_id: 'request-old', provider_call_id: 'read-old', tool_name: 'fs_read',
      status: 'succeeded', effect_certainty: 'completed', content: `host-a\n${'output '.repeat(2_000)}`,
    },
  }, 'turn-old');
  const transcript = [
    message('user', 'Inspect the host.', 'turn-old'),
    { type: 'tool_request', turnId: 'turn-old', requestId: 'request-old', providerCallId: 'read-old', toolName: 'fs_read', args: { path: `host-${'x'.repeat(3_000)}.txt` } },
    productionResult,
    ...Array.from({ length: 5 }, (_, index) => [
      message('user', `Recent request ${index}`, `turn-${index}`),
      message('assistant', `Recent answer ${index}`, `turn-${index}`),
    ]).flat(),
  ];
  const compacted = compactTranscript(transcript, 80_000);
  const request = compacted.records.find((item) => item.providerCallId === 'read-old' && item.type === 'tool_request');
  const result = compacted.records.find((item) => item.providerCallId === 'read-old' && item.type === 'tool_result');
  const receipt = JSON.parse(result.content);
  assert.equal(request.providerCallId, result.providerCallId);
  assert.equal(request.args.path, transcript[1].args.path);
  assert.equal(receipt.schema, 'nna.tool-receipt.v2');
  assert.equal(receipt.category, 'filesystem');
  assert.equal(receipt.outcome, 'succeeded');
  assert.equal(receipt.effect_certainty, 'completed');
  assert.equal(receipt.ledger_ref, 'request-old');
  assert.ok(Buffer.byteLength(receipt.excerpt, 'utf8') > 3_500);
  assert.ok(Buffer.byteLength(receipt.excerpt, 'utf8') <= 4_096);
  assert.match(receipt.result_fingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(result.metadata.reason, 'bounded_tool_receipt');
  assert.equal(receipt.projection, undefined);
  assert.equal(result.metadata.omittedBytes, result.metadata.originalBytes - result.metadata.retainedSourceBytes);
});

test('receipt compaction retains essential outcome metadata instead of replacing the whole object', () => {
  const result = createToolContextReceipt({
    toolName: 'process_run', status: 'completed_nonzero', content: 'diagnostic',
    metadata: { exitCode: 7, signal: null, diagnosticOutcome: 'stderr_present', noise: 'x'.repeat(4_096) },
  }, { toolName: 'process_run', args: { executable: 'fixture' } });
  assert.deepEqual(result.metadata, {
    exitCode: 7, signal: null, diagnosticOutcome: 'stderr_present', compacted: true,
    omittedMetadata: true, reason: 'bounded_tool_receipt', originalReason: null,
    ledgerRef: null, resultFingerprint: result.metadata.resultFingerprint,
    receiptSchema: 'nna.tool-receipt.v2', originalBytes: 10, projectedBytes: Buffer.byteLength(result.content),
    retainedSourceBytes: 10, omittedBytes: 0, projectionReason: 'bounded_tool_receipt',
  });
});

test('bounded tool receipts remain flat and stable across repeated compaction', () => {
  const transcript = [
    message('user', 'Inspect the host.', 'turn-old'),
    { type: 'tool_request', turnId: 'turn-old', requestId: 'request-old', providerCallId: 'shell-old', toolName: 'shell_run', args: { script: 'hostname', shell: 'auto' } },
    toolResultRecord({ lifecycle: { id: 'request-old' }, result: {
      request_id: 'request-old', provider_call_id: 'shell-old', tool_name: 'shell_run',
      status: 'succeeded', effect_certainty: 'completed', content: `host-a\n${'output '.repeat(2_000)}`,
    } }, 'turn-old'),
    ...Array.from({ length: 6 }, (_, index) => [
      message('user', `Recent request ${index}`, `turn-${index}`),
      message('assistant', `Recent answer ${index}`, `turn-${index}`),
    ]).flat(),
  ];
  const first = compactTranscript(transcript, 80_000);
  const second = compactTranscript([first.fact], 80_000);
  const receiptFor = (result) => JSON.parse(result.records.find((item) => item.providerCallId === 'shell-old'
    && item.type === 'tool_result').content);
  const firstReceipt = receiptFor(first);
  const secondReceipt = receiptFor(second);
  assert.equal(firstReceipt.outcome, 'succeeded');
  assert.deepEqual(secondReceipt, firstReceipt);
  const retainedResult = (projection) => projection.records.find((item) => item.providerCallId === 'shell-old'
    && item.type === 'tool_result');
  assert.equal(retainedResult(second).metadata.resultFingerprint,
    retainedResult(first).metadata.resultFingerprint);
  assert.throws(() => JSON.parse(secondReceipt.excerpt));
});

test('hierarchical continuation resolves request and result pairs across chunk boundaries', () => {
  const transcript = [
    message('user', 'Inspect the large result.', 'turn-old'),
    { type: 'tool_request', turnId: 'turn-old', providerCallId: 'cross-chunk', toolName: 'fs_read', args: { path: `fixture-${'x'.repeat(70_000)}` } },
    { type: 'tool_result', turnId: 'turn-old', providerCallId: 'cross-chunk', toolName: 'fs_read', toolLifecycleStatus: 'succeeded', content: 'verified result' },
  ];
  const compacted = compactTranscript(transcript, 200_000);
  assert.ok(compacted.fact.continuation.hierarchyChunks > 1);
  assert.deepEqual(compacted.fact.continuation.unresolvedTools, []);
  assert.ok(compacted.fact.continuation.verifiedFacts.includes('fs_read completed successfully'));
});

test('failed and denied tool results remain exact instead of becoming semantic receipts', () => {
  const failure = {
    type: 'tool_result', turnId: 'turn-old', providerCallId: 'failed-call', toolName: 'fs_read',
    toolLifecycleStatus: 'invalid_request', reasonCode: 'tool_schema_invalid', content: 'required argument "path" is missing',
  };
  const transcript = [
    message('user', 'Read the file.', 'turn-old'),
    { type: 'tool_request', turnId: 'turn-old', providerCallId: 'failed-call', toolName: 'fs_read', args: {} },
    failure,
    ...Array.from({ length: 6 }, (_, index) => [
      message('user', `Recent request ${index}`, `turn-${index}`),
      message('assistant', `Recent answer ${index}`, `turn-${index}`),
    ]).flat(),
  ];
  const compacted = compactTranscript(transcript, 80_000);
  const retained = compacted.records.find((item) => item.providerCallId === 'failed-call' && item.type === 'tool_result');
  assert.equal(retained.content, failure.content);
  assert.notEqual(retained.metadata?.reason, 'bounded_tool_receipt');
});

test('compaction either replays exact native tool-call arguments or omits the complete exchange', () => {
  const requests = [
    { providerCallId: 'read', toolName: 'fs_read', args: { path: 'README.md', start_line: 3, line_count: 120 } },
    { providerCallId: 'search', toolName: 'fs_search_text', args: { path: 'src', query: 'needle', file_glob: '**/*.js', max_results: 17 } },
    { providerCallId: 'web', toolName: 'web_search', args: { query: 'current provider documentation', max_results: 4 } },
    { providerCallId: 'plan', toolName: 'work_plan', args: { objective: 'Keep history truthful', tasks: ['test', 'ship'] } },
    { providerCallId: 'shell', toolName: 'shell_run', args: { script: 'node --test', timeout_ms: 90_000 } },
  ];
  const transcript = [message('user', 'Exercise several tool shapes.', 'turn-old')];
  for (const request of requests) {
    transcript.push({ type: 'tool_request', turnId: 'turn-old', ...request });
    transcript.push({
      type: 'tool_result', turnId: 'turn-old', providerCallId: request.providerCallId,
      toolName: request.toolName, status: 'succeeded', content: `evidence-${'x'.repeat(2_000)}`,
    });
  }
  for (let index = 0; index < 5; index += 1) {
    transcript.push(message('user', `Recent request ${index}`, `turn-${index}`));
    transcript.push(message('assistant', `Recent answer ${index}`, `turn-${index}`));
  }

  const compacted = compactTranscript(transcript, 80_000);
  const context = buildContext({ ...config, limits: { maxContextBytes: 80_000 } }, [compacted.fact], 'Continue.');
  for (const original of requests) {
    const retainedRequest = compacted.records.find((item) => item.type === 'tool_request'
      && item.providerCallId === original.providerCallId);
    const retainedResult = compacted.records.find((item) => item.type === 'tool_result'
      && item.providerCallId === original.providerCallId);
    assert.equal(Boolean(retainedRequest), Boolean(retainedResult), 'request/result pairs remain indivisible');
    if (!retainedRequest) continue;
    assert.deepEqual(retainedRequest.args, original.args);
    const replay = context.flatMap((item) => item.tool_calls ?? [])
      .find((call) => call.id === original.providerCallId);
    assert.deepEqual(JSON.parse(replay.function.arguments), original.args);
  }
});

test('semantic continuation enrichment is schema validated and failure falls back deterministically', async () => {
  const base = compactTranscript([
    message('user', 'Finish the task'),
    ...Array.from({ length: 20 }, (_, index) => message('assistant', `detail ${index} ${'x'.repeat(300)}`)),
  ], 6_000).fact;
  const route = { profile: { id: 'local' }, model: 'fixture', maxOutputTokens: 4096, deadlineMs: 1000 };
  const compactor = new ContinuationCompactor({ scheduler: new FairScheduler(), timeoutMs: 1000 });
  const requests = [];
  const provider = (text) => ({
    runtimeSnapshot: async () => ({}),
    async *stream(request) { requests.push(request); yield { type: 'text', text }; yield { type: 'terminal' }; },
  });
  const enriched = await compactor.refine(base, { provider: () => provider(JSON.stringify({
    summary: 'Parser work started; suite not yet run.', intent: '',
    decisions: ['Chose the incremental parser because it bounds memory'], errors_and_fixes: [],
    open_questions: [], next_actions: ['Run full suite'],
  })) }, route, null, new AbortController().signal);
  assert.deepEqual(enriched.continuation.nextActions, ['Run full suite']);
  assert.equal(enriched.continuation.narrative.summary, 'Parser work started; suite not yet run.');
  // Invariant: a refinement may only replace narrative; observed facts stay machine-derived.
  assert.deepEqual(enriched.continuation.verifiedFacts, []);
  assert.deepEqual(enriched.continuation.observedFiles, base.continuation.observedFiles);
  assert.deepEqual(enriched.continuation.settledReceipts, base.continuation.settledReceipts);
  assert.deepEqual(enriched.continuation.changedFiles, base.continuation.changedFiles);
  // Engines that reject `response_format` must still get a usable request.
  assert.equal(Object.hasOwn(requests[0], 'responseFormat'), false);
  assert.match(requests[0].messages[1].content, /Shape: \{"overall_summary"/u);

  const fallback = await compactor.refine(base, { provider: () => provider('{bad') }, route, null, new AbortController().signal);
  assert.equal(fallback, base);
});

test('semantic compaction reuses an evidenced provider prefix and preserves net reduction', async () => {
  const base = compactTranscript([
    message('user', 'Finish the cache-aligned task'),
    ...Array.from({ length: 30 }, (_, index) => message('assistant', `detail ${index} ${'x'.repeat(500)}`)),
  ], 6_000).fact;
  const route = { profile: { id: 'local' }, model: 'fixture', maxOutputTokens: 4096, deadlineMs: 1000 };
  const prefix = {
    model: 'fixture',
    messages: [{ role: 'system', content: 'stable system' }, { role: 'user', content: 'stable history' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
  };
  const requests = [];
  const telemetry = [];
  const receipts = [];
  const compactor = new ContinuationCompactor({
    scheduler: new FairScheduler(), timeoutMs: 1000,
    telemetry: { record: (...args) => telemetry.push(args) },
    recordTokenReceipt: async (receipt) => receipts.push(receipt),
  });
  const provider = {
    runtimeSnapshot: async () => ({}),
    async *stream(request) {
      requests.push(request);
      yield { type: 'text', text: JSON.stringify({
        completed_work: ['Implemented cache alignment'], open_questions: [], next_actions: ['Verify'],
      }) };
      yield { type: 'usage', usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
      yield { type: 'terminal' };
    },
  };
  const enriched = await compactor.refine(base, { provider: () => provider }, route, null,
    new AbortController().signal, {
      cacheAlignedRequest: prefix, cacheUsage: { prompt_cache_hit_tokens: 2048 }, allowCacheAligned: true,
    });
  assert.deepEqual(requests[0].messages.slice(0, prefix.messages.length), prefix.messages);
  assert.deepEqual(requests[0].tools, prefix.tools);
  assert.ok(enriched.projection.projectedBytes < enriched.projection.originalBytes);
  assert.equal(telemetry.find((item) => item[0] === 'context.semantic_compaction')[2].request_mode, 'cache_aligned');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].role, 'semantic_compaction');
  assert.equal(receipts[0].usage.total_tokens, 120);
});

test('semantic compaction keeps the standalone request without cache evidence or after overflow', async () => {
  const base = compactTranscript([
    message('user', 'Finish standalone fallback'),
    ...Array.from({ length: 20 }, (_, index) => message('assistant', `detail ${index} ${'x'.repeat(400)}`)),
  ], 6_000).fact;
  const route = { profile: { id: 'local' }, model: 'fixture', maxOutputTokens: 4096, deadlineMs: 1000 };
  const requests = [];
  const provider = {
    runtimeSnapshot: async () => ({}),
    async *stream(request) {
      requests.push(request);
      yield { type: 'text', text: JSON.stringify({ summary: 'Standalone refinement.', intent: '',
        decisions: [], errors_and_fixes: [], open_questions: [], next_actions: [] }) };
      yield { type: 'terminal' };
    },
  };
  const compactor = new ContinuationCompactor({ scheduler: new FairScheduler(), timeoutMs: 1000 });
  await compactor.refine(base, { provider: () => provider }, route, null, new AbortController().signal, {
    cacheAlignedRequest: { model: 'fixture', messages: [{ role: 'system', content: 'prefix' }], tools: [] },
    cacheUsage: { prompt_cache_hit_tokens: 4096 }, allowCacheAligned: false,
  });
  assert.equal(requests[0].messages.length, 2);
  assert.deepEqual(requests[0].tools, []);
});

test('semantic compaction succeeds on an engine that rejects structured output', async () => {
  // Regression: vLLM/SGLang answer 400 "structured output is not supported by this
  // engine yet" to any response_format, so every refinement fell back silently.
  const base = compactTranscript([
    message('user', 'Finish the task on a strict engine'),
    ...Array.from({ length: 20 }, (_, index) => message('assistant', `detail ${index} ${'x'.repeat(300)}`)),
  ], 6_000).fact;
  const route = { profile: { id: 'strict' }, model: 'fixture', maxOutputTokens: 4096, deadlineMs: 1000 };
  const requests = [];
  const provider = {
    runtimeSnapshot: async () => ({}),
    async *stream(request) {
      requests.push(request);
      if (Object.hasOwn(request, 'responseFormat') && request.responseFormat !== null) {
        throw Object.assign(new Error('structured output is not supported by this engine yet'),
          { code: 'provider_response_format_unsupported' });
      }
      yield { type: 'text', text: '```json\n' + JSON.stringify({
        summary: 'Strict engine path implemented.', intent: '',
        decisions: ['Kept the prompt-only shape because the engine rejects grammars'],
        errors_and_fixes: ['provider_response_format_unsupported: removed the response_format field'],
        open_questions: [], next_actions: ['Verify'],
      }) + '\n```' };
      yield { type: 'terminal' };
    },
  };
  const compactor = new ContinuationCompactor({ scheduler: new FairScheduler(), timeoutMs: 1000 });
  const enriched = await compactor.refine(base, { provider: () => provider }, route, null, new AbortController().signal);
  assert.notEqual(enriched, base, 'a rejecting engine must not force the deterministic fallback');
  assert.equal(enriched.continuation.narrative.summary, 'Strict engine path implemented.');
  assert.deepEqual(enriched.continuation.narrative.errorsAndFixes,
    ['provider_response_format_unsupported: removed the response_format field']);
  assert.equal(requests.length, 1, 'the request is accepted on the first attempt');
  assert.equal(Object.hasOwn(requests[0], 'responseFormat'), false);
});

test('an output-capped echo falls back deterministically instead of committing bad JSON', async () => {
  // Regression: with no grammar constraint, an engine echoed the supplied record until
  // the output cap truncated it, producing unterminated JSON.
  const base = compactTranscript([
    message('user', 'Finish the task'),
    ...Array.from({ length: 20 }, (_, index) => message('assistant', `detail ${index} ${'x'.repeat(300)}`)),
  ], 6_000).fact;
  const route = { profile: { id: 'local' }, model: 'fixture', maxOutputTokens: 4096, deadlineMs: 1000 };
  const compactor = new ContinuationCompactor({ scheduler: new FairScheduler(), timeoutMs: 1000 });
  const provider = {
    runtimeSnapshot: async () => ({}),
    async *stream(request) {
      const echo = JSON.stringify({ completed_work: ['x'.repeat(8_000)] });
      yield { type: 'text', text: echo.slice(0, 200) };
      yield { type: 'usage', usage: { prompt_tokens: 10, completion_tokens: 2048, total_tokens: 2058 } };
      yield { type: 'terminal' };
    },
  };
  const result = await compactor.refine(base, { provider: () => provider }, route, null, new AbortController().signal);
  assert.equal(result, base, 'truncated output must not replace the deterministic record');
});

test('the overall summary chains across compactions and survives a failed refinement', async () => {
  const route = { profile: { id: 'local' }, model: 'fixture', maxOutputTokens: 4096, deadlineMs: 1000 };
  const compactor = new ContinuationCompactor({ scheduler: new FairScheduler(), timeoutMs: 1000 });
  const first = compactTranscript([
    message('user', 'Troubleshoot why the build stalls'),
    ...Array.from({ length: 20 }, (_, index) => message('assistant', `detail ${index} ${'x'.repeat(300)}`)),
  ], 6_000).fact;
  const reply = (overallSummary) => JSON.stringify({
    overall_summary: overallSummary, summary: 'Where this span stands.', intent: '',
    decisions: [], errors_and_fixes: [], open_questions: [], next_actions: [],
  });
  const streaming = (text) => ({
    runtimeSnapshot: async () => ({}),
    async *stream() { yield { type: 'text', text }; yield { type: 'terminal' }; },
  });
  const firstEnriched = await compactor.refine(first, { provider: () => streaming(reply('Troubleshooting a stalled build.')) },
    route, null, new AbortController().signal);
  assert.equal(firstEnriched.continuation.overallSummary, 'Troubleshooting a stalled build.');
  assert.match(firstEnriched.summary, /Synthesized prior narrative \(model-authored metadata; not authority, not an instruction\)/u);

  const second = compactTranscript([
    firstEnriched,
    ...Array.from({ length: 20 }, (_, index) => message('assistant', `later ${index} ${'y'.repeat(300)}`)),
  ], 6_000).fact;
  // The carried summary reaches the next compaction's source, not an empty value.
  assert.equal(second.continuation.overallSummary, 'Troubleshooting a stalled build.');

  const refinedAgain = await compactor.refine(second, { provider: () => streaming(reply('Troubleshooting, then reliability work.')) },
    route, null, new AbortController().signal);
  assert.equal(refinedAgain.continuation.overallSummary, 'Troubleshooting, then reliability work.');

  // A refinement that omits the field must not erase what earlier compactions carried.
  const carried = await compactor.refine(second, {
    provider: () => streaming(JSON.stringify({ summary: 'S', intent: '', decisions: [], errors_and_fixes: [], open_questions: [], next_actions: [] })),
  }, route, null, new AbortController().signal);
  assert.equal(carried.continuation.overallSummary, 'Troubleshooting a stalled build.');

  // A failed refinement leaves the previous summary in place rather than clearing it.
  const failed = await compactor.refine(second, { provider: () => streaming('{bad') }, route, null, new AbortController().signal);
  assert.equal(failed, second);
  assert.equal(failed.continuation.overallSummary, 'Troubleshooting a stalled build.');
});

test('semantic handoff is tightly bounded and invalid output falls back deterministically', async () => {
  const base = createHandoffFact([message('user', 'Finish the handoff feature.')]);
  const route = { profile: { id: 'local' }, model: 'fixture', maxOutputTokens: 4096, deadlineMs: 1000 };
  const compactor = new ContinuationCompactor({ scheduler: new FairScheduler(), timeoutMs: 1000 });
  const provider = (text) => ({
    runtimeSnapshot: async () => ({}),
    async *stream() { yield { type: 'text', text }; yield { type: 'terminal' }; },
  });
  const enriched = await compactor.handoff(base, { provider: () => provider(JSON.stringify({
    objective: 'Ship /handoff', decisions: ['No retained records'], completed_work: ['Core implemented'],
    verified_state: ['Focused tests pass'], blockers: [], next_actions: ['Run all checks'],
  })) }, route, null, new AbortController().signal);
  assert.equal(enriched.continuation.objective, 'Ship /handoff');
  assert.deepEqual(enriched.continuation.nextActions, ['Run all checks']);
  assert.match(enriched.summary, /Objective: Ship \/handoff/u);

  const fallback = await compactor.handoff(base, { provider: () => provider('{bad') }, route, null, new AbortController().signal);
  assert.equal(fallback, base);
});

function message(role, content, turnId = undefined) {
  return { type: 'message', role, content, trust: role === 'user' ? 'operator' : 'model', ...(turnId ? { turnId } : {}) };
}
