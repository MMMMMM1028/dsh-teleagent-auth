import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER, createTeleAgentAdapter, toCloudMessages, toCloudTools, resolveContextLength, CONTEXT_LENGTH_TIERS } from './adapter.mjs';

const controller = { status: () => ({ state: 'connected' }), getCredential: async () => ({ token: 'secret' }) };

function assistant(content) { return { role: 'assistant', content, source: { kind: 'model', provider: PROVIDER, model: 'chat-flash' } }; }

test('maps structured DSH messages and tools without flattening tool history', () => {
  const options = { system: 'sys', messages: [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    assistant([{ type: 'text', text: 'calling' }, { type: 'tool-call', id: 'c1', name: 'echo', arguments: '{"x":1}' }]),
    { role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: '{"ok":true}' }] },
  ] };
  assert.deepEqual(toCloudMessages(options), [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{"x":1}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
  ]);
  assert.deepEqual(toCloudTools([{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }]), [{ type: 'function', function: { name: 'echo', description: 'Echo', parameters: { type: 'object' } } }]);
});

test('refuses retained images and unknown message blocks', () => {
  assert.throws(() => toCloudMessages({ messages: [{ role: 'user', content: [{ type: 'image', attachment: { name: 'a.png' } }] }] }), /does not support image/);
  assert.throws(() => toCloudMessages({ messages: [{ role: 'user', content: [{ type: 'mystery' }] }] }), /Unsupported/);
});

test('catalog is hidden while disconnected and resolves connected model', async () => {
  let connected = false;
  const adapter = createTeleAgentAdapter({ controller: { ...controller, status: () => ({ state: connected ? 'connected' : 'disconnected' }) }, createClient: () => ({}) });
  assert.deepEqual(await adapter.listModels(PROVIDER), []);
  connected = true;
  const catalog = await adapter.listModels(PROVIDER);
  assert.deepEqual(catalog.map(m => m.id), ['chat-pro', 'chat-flagship', 'chat-flash']);
  await assert.rejects(adapter.resolveModel(PROVIDER, 'unknown'), /Unknown/);
});

test('all TA models advertise and send 65536 by default while preserving explicit limits', async () => {
  const requests = [];
  const adapter = createTeleAgentAdapter({ controller, createClient: () => ({
    async *stream(options) {
      requests.push(options);
      yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] };
    },
  }) });
  for (const model of ['chat-pro', 'chat-flagship', 'chat-flash']) {
    const info = await adapter.resolveModel(PROVIDER, model);
    assert.equal(info.defaultMaxTokens, 65536);
    for (const limit of [undefined, null, 2048, 4096]) {
      const options = { provider: PROVIDER, model, messages: [] };
      if (limit !== undefined) options.maxTokens = limit;
      for await (const _ of adapter.stream(options)) { /* consume stream */ }
      assert.equal(requests.at(-1).maxTokens, limit ?? 65536);
    }
  }
});

test('contextWindow follows the configured TA tier and falls back on invalid values', async () => {
  assert.deepEqual([...CONTEXT_LENGTH_TIERS], [200000, 400000, 600000, 800000, 1000000]);
  assert.equal(resolveContextLength(1000000), 1000000);
  assert.equal(resolveContextLength(undefined), 400000);
  assert.equal(resolveContextLength(300000), 400000);
  assert.equal(resolveContextLength('1000000'), 400000);
  for (const [configured, expected] of [[undefined, 400000], [1000000, 1000000], [200000, 200000], [999999, 400000]]) {
    const adapter = createTeleAgentAdapter({ controller, contextLength: configured, createClient: () => ({}) });
    const info = await adapter.resolveModel(PROVIDER, 'chat-flagship');
    assert.equal(info.context.contextWindow, expected, `contextLength=${configured}`);
    assert.equal(info.defaultMaxTokens, 65536, `output stays at catalog value for contextLength=${configured}`);
  }
});

test('streams reasoning, text, tool call, usage and exactly one terminal finish', async () => {
  const chunks = [
    { choices: [{ delta: { reasoning_content: 'think' } }] },
    { choices: [{ delta: { content: 'hi' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'echo', arguments: '{"x":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 1 } } },
  ];
  let seenOptions;
  const adapter = createTeleAgentAdapter({ controller, createClient: () => ({ async *stream(options) { seenOptions = options; yield* chunks; } }) });
  const out = [];
  for await (const chunk of adapter.stream({ provider: PROVIDER, model: 'chat-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], tools: [{ name: 'echo', description: '', parameters: {} }] })) out.push(chunk);
  assert.equal(seenOptions.messages[0].content, 'go');
  assert.deepEqual(out.at(-1).reason, { kind: 'tool-calls' });
  assert.equal(out.filter(x => x.type === 'finish').length, 1);
  assert.deepEqual(out.find(x => x.type === 'usage').usage, { inputTokens: 7, outputTokens: 4, totalTokens: 14, reasoningTokens: 1, cacheReadTokens: 3 });
  assert.equal(out.find(x => x.type === 'block-end' && x.block.type === 'tool-call').block.arguments, '{"x":1}');
});

test('rejects missing finish and unsupported reasoning effort', async () => {
  const adapter = createTeleAgentAdapter({ controller, createClient: () => ({ async *stream() { yield { choices: [{ delta: { content: 'partial' } }] }; } }) });
  await assert.rejects(async () => { for await (const _ of adapter.stream({ provider: PROVIDER, model: 'chat-flash', messages: [] })) {} }, /without a finish/);
  await assert.rejects(async () => { for await (const _ of adapter.stream({ provider: PROVIDER, model: 'chat-flash', messages: [], reasoningEffort: 'high' })) {} }, /does not expose/);
});

test('deduplicates tool names re-sent on every delta but keeps genuine name shards', async () => {
  // chat-flash cloud re-sends the full tool name on each tool_call delta.
  const repeated = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'bash', arguments: '{"c' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'bash', arguments: 'ommand":"ls"}' } }] }, finish_reason: 'tool_calls' }] },
  ];
  const adapterA = createTeleAgentAdapter({ controller, createClient: () => ({ async *stream() { yield* repeated; } }) });
  const outA = [];
  for await (const chunk of adapterA.stream({ provider: PROVIDER, model: 'chat-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], tools: [{ name: 'bash', description: '', parameters: {} }] })) outA.push(chunk);
  assert.equal(outA.find(x => x.type === 'block-end' && x.block.type === 'tool-call').block.name, 'bash');
  const deltasA = outA.filter(x => x.type === 'tool-call-delta' && x.name);
  assert.ok(deltasA.every(d => d.name === 'bash'), 'delta names must stay deduplicated');

  // A standard backend that shards the name across deltas must still assemble correctly.
  const sharded = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ba', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'sh', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] },
  ];
  const adapterB = createTeleAgentAdapter({ controller, createClient: () => ({ async *stream() { yield* sharded; } }) });
  const outB = [];
  for await (const chunk of adapterB.stream({ provider: PROVIDER, model: 'chat-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], tools: [{ name: 'bash', description: '', parameters: {} }] })) outB.push(chunk);
  assert.equal(outB.find(x => x.type === 'block-end' && x.block.type === 'tool-call').block.name, 'bash');
});

test('per-model catalog limits drive contextWindow and defaultMaxTokens', async () => {
  const fakeController = { status: () => ({ state: 'connected' }) };
  const listModels = async () => ([
    { id: 'chat-pro', context: 400000, output: 65536 },
    { id: 'xing4.1-preview', context: 1024000, output: 128000 },
  ]);
  const adapter = createTeleAgentAdapter({ controller: fakeController, createClient: () => ({}), listModels });
  const preset = await adapter.resolveModel(PROVIDER, 'chat-pro');
  assert.equal(preset.context.contextWindow, 400000);
  assert.equal(preset.defaultMaxTokens, 65536);
  const frontier = await adapter.resolveModel(PROVIDER, 'xing4.1-preview');
  assert.equal(frontier.context.contextWindow, 1024000);
  assert.equal(frontier.defaultMaxTokens, 128000);
  const listed = await adapter.listModels(PROVIDER);
  assert.deepEqual(listed.map(m => m.id), ['chat-pro', 'xing4.1-preview']);
});

test('an explicit user-selected tier beats the per-model catalog context', async () => {
  const fakeController = { status: () => ({ state: 'connected' }) };
  const listModels = async () => ([{ id: 'chat-pro', context: 400000, output: 65536 }]);
  const adapter = createTeleAgentAdapter({ controller: fakeController, createClient: () => ({}), listModels, contextLength: 1000000 });
  const info = await adapter.resolveModel(PROVIDER, 'chat-pro');
  assert.equal(info.context.contextWindow, 1000000);
  assert.equal(info.defaultMaxTokens, 65536);
});
