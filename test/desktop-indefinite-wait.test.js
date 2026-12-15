// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { InteractivePermissionBroker } from '../src/permission-broker.js';

function permissionRequest() {
  return {
    id: 'tool_request_1',
    toolName: 'fs_list',
    args: { path: '.' },
    resolved: { readOnly: true },
    authorityId: 'authority_1',
    authorityVersion: 1,
    authorityRestrictionVersion: 0,
    policyVersion: 1,
    workspaceRoot: '/workspace',
    expiresAt: Date.now() + 60_000,
  };
}

const definition = {
  name: 'fs_list',
  purpose: 'List workspace files',
  scope: 'workspace',
  sideEffect: 'read_only',
  operatorConfirmation: 'standard',
};

test('a permission broker with no deadline waits indefinitely and reports a null expiry', async () => {
  const prompts = [];
  const broker = new InteractivePermissionBroker({
    timeoutMs: null,
    output: async (record) => { prompts.push(record); },
  });
  const controller = new AbortController();
  const pending = broker.request(
    permissionRequest(),
    { reasonCode: 'prompt_posture_operator_decision', guidance: 'Approve listing.' },
    { definition, signal: controller.signal, authority: { restrictionVersion: 0 } },
    controller.signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].expires_at, null);
  assert.equal(broker.snapshot().length, 1);
  assert.equal(broker.snapshot()[0].expiresAt, null);
  const decided = broker.decide({
    permission_token: prompts[0].permission_token,
    tool_request_id: 'tool_request_1',
    choice: 'allow_once',
  }, 'operator');
  assert.equal(decided.accepted, true);
  assert.equal(decided.outcome, 'approve');
  const decision = await pending;
  assert.equal(decision.outcome, 'approve');
  assert.equal(broker.snapshot().length, 0);
});

test('the default permission broker keeps its bounded operator timeout behavior', async () => {
  const broker = new InteractivePermissionBroker({ timeoutMs: 15, output: async () => undefined });
  const controller = new AbortController();
  const decision = await broker.request(
    permissionRequest(),
    { reasonCode: 'review_required', guidance: 'Approve.' },
    { definition, signal: controller.signal, authority: { restrictionVersion: 0 } },
    controller.signal,
  );
  assert.equal(decision.outcome, 'deny_with_guidance');
  assert.equal(decision.reasonCode, 'operator_timeout');
});
