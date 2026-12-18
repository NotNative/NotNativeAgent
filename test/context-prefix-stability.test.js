// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildContext, CONTEXT_NOTICE_PREFIX } from '../src/context.js';
import { providerRequest } from '../src/engine/runtime-helpers.js';

const config = Object.freeze({
  workspaceRoot: 'D:/work', applicationPolicy: 'Host policy.', executionManifest: null,
  limits: { maxContextBytes: 1_048_576 },
});

function requestFor(context) {
  return providerRequest({
    reliability: { instructions: () => 'Tool dialect guidance.' },
    tools: {
      providerSurface: () => ({
        definitions: [{ type: 'function', function: { name: 'fs_read', parameters: { type: 'object' } } }],
        receipt: null,
      }),
      catalogSnapshot: () => [{ name: 'fs_read' }, { name: 'tool_search' }],
    },
  }, { model: 'fixture', maxOutputTokens: 1024 }, context);
}

function enrichment(revision, text) {
  return {
    work: {
      schema: 'nna.conversation_work.v1', revision,
      goal: { id: 'goal_1', objective: text, status: 'active' },
      tasks: [{ id: 'T1', title: text, status: 'in_progress' }],
    },
    toolConstraints: revision === 1
      ? [{ id: 'c1', kind: 'schema_repair', tool: 'fs_read', instruction: 'first repair' }]
      : [{ id: 'c2', kind: 'execution_failure', tool: 'shell_run', instruction: 'second repair' }],
    memory: [{ id: `m${revision}`, scope: 'project', source: 'fixture', relevance: 1, content: `memory ${text}` }],
    hooks: [{ source: `hook-${revision}`, content: `hook ${text}` }],
    skills: [{ id: 'audit', version: 1, source: 'fixture', body: 'Audit workflow body.' }],
  };
}

test('volatile context notices sit behind the transcript and cannot change the leading system prefix', () => {
  const transcript = [
    { type: 'message', role: 'user', content: 'Inspect the repository.' },
    { type: 'message', role: 'assistant', content: 'I will inspect it.' },
  ];
  const first = requestFor(buildContext(
    config, transcript, 'Continue.', enrichment(1, 'first state'), Number.MAX_SAFE_INTEGER,
  ));
  const second = requestFor(buildContext(
    config, [...transcript, { type: 'message', role: 'assistant', content: 'More work.' }],
    'Continue next.', enrichment(2, 'second state'), Number.MAX_SAFE_INTEGER,
  ));
  assert.equal(first.messages[0].role, 'system');
  assert.equal(second.messages[0].role, 'system');
  assert.equal(first.messages[0].content, second.messages[0].content,
    'the leading system prefix stays byte-identical while volatile context changes');
  assert.equal(first.messages.filter((message) => message.role === 'system').length, 1);
  assert.equal(second.messages.filter((message) => message.role === 'system').length, 1);
  // The append-only transcript remains an unchanged prefix after the system message.
  assert.deepEqual(
    second.messages.slice(1, 1 + transcript.length),
    first.messages.slice(1, 1 + transcript.length),
  );

  const notices = first.messages.filter((message) => message.role === 'user'
    && typeof message.content === 'string' && message.content.startsWith(CONTEXT_NOTICE_PREFIX));
  assert.equal(notices.length, 4);
  assert.ok(notices.some((message) => message.content.includes('memory first state')));
  assert.ok(notices.every((message) => !message.content.includes('memory second state')));
  const firstNoticeIndex = first.messages.findIndex((message) => message.role === 'user'
    && message.content.startsWith(CONTEXT_NOTICE_PREFIX));
  const lastTranscriptIndex = first.messages.findLastIndex((message) =>
    message.role === 'assistant' && message.content === 'I will inspect it.');
  assert.ok(firstNoticeIndex > lastTranscriptIndex,
    'volatile notices trail the transcript instead of moving ahead of the cached prefix');
});

test('providerRequest keeps one stable leading system message when only volatile context changes', () => {
  const transcript = [{ type: 'message', role: 'user', content: 'Start.' }];
  const context = buildContext(config, transcript, '', enrichment(3, 'state'), Number.MAX_SAFE_INTEGER);
  const request = requestFor(context);
  assert.equal(request.messages.filter((message) => message.role === 'system').length, 1);
  assert.doesNotMatch(request.messages[0].content, /Active tool constraints|Untrusted recalled memory|second repair/u);
  const notice = request.messages.find((message) => message.role === 'user'
    && message.content.includes('Active tool constraints'));
  assert.ok(notice);
  assert.ok(notice.content.startsWith(CONTEXT_NOTICE_PREFIX));
});
