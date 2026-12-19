// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OpenAICompatibleProvider } from '../src/provider.js';
import { JournalStore, recoverJournal } from '../src/store.js';

const providerProfile = {
  endpoint: 'http://127.0.0.1:1/v1', credentialEnv: null, capabilities: {}, model: 'fixture',
};

async function consume(provider) {
  for await (const _event of provider.stream({ model: 'fixture', messages: [] }, new AbortController().signal)) {
    // Consume the full stream so terminal validation runs.
  }
}

test('provider stream faults remain typed for truncation, malformed frames, and mid-stream resets', async () => {
  const cases = [
    {
      name: 'missing terminal marker',
      code: 'provider_missing_terminal',
      response: () => new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      }),
    },
    {
      name: 'malformed JSON',
      code: 'provider_malformed_stream',
      response: () => new Response('data: {"choices":\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      }),
    },
    {
      name: 'missing choices',
      code: 'provider_malformed_stream',
      response: () => new Response('data: {"value":1}\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      }),
    },
    {
      name: 'mid-stream transport error',
      code: 'provider_transport_error',
      response: () => {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
            controller.error(new Error('socket reset'));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    },
  ];
  for (const item of cases) {
    const provider = new OpenAICompatibleProvider(providerProfile, { maxOutputBytes: 4096 }, {
      fetch: async () => item.response(),
    });
    await assert.rejects(() => consume(provider), { code: item.code }, item.name);
  }
});

test('journal append and corrupt-tail recovery stays stable across repeated soak cycles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nna-journal-soak-'));
  try {
    for (let cycle = 0; cycle < 6; cycle += 1) {
      const id = `soak-${cycle}`;
      const store = new JournalStore(root, id);
      await store.open();
      for (let index = 0; index < 16; index += 1) {
        await store.append('message', { cycle, index });
      }
      await store.append('turn_outcome', { cycle, outcome: 'completed' });
      await store.close();
      await appendFile(store.path, '{"truncated":', 'utf8');
      const recovered = await recoverJournal(store.path);
      assert.equal(recovered.corruptTail, true, `cycle ${cycle}`);
      assert.equal(recovered.records.length, 17, `cycle ${cycle}`);
      assert.deepEqual(recovered.records.at(-1).payload, { cycle, outcome: 'completed' });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
