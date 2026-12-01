import test from 'node:test';
import assert from 'node:assert/strict';
import { createCloudClient, CloudError } from './cloud-client.mjs';
import { cloudHeaders } from './cloud-signing.mjs';

const token = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDk5MjAwMDB9.synthetic-secret';
const authProvider = async () => ({ token, installId: 'install-test', deviceId: 'device-test' });
const metadataProvider = async () => ({ appVersion: '3.1.1', applicationKey: 'routing-test-key' });
const response = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

function client(fetchImpl, options = {}) { return createCloudClient({ authProvider, metadataProvider, fetchImpl, ...options }); }

async function collect(iterable) { const out = []; for await (const item of iterable) out.push(item); return out; }

function sse(parts, { onCancel } = {}) {
  const encoder = new TextEncoder(); let i = 0;
  return new Response(new ReadableStream({
    pull(controller) { if (i === parts.length) controller.close(); else { const part = parts[i++]; controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part); } },
    cancel() { onCancel?.(); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('default metadata provider allows normal client construction without reading credentials', () => {
  let authCalls = 0;
  const auth = () => { authCalls++; throw new Error('must stay lazy'); };
  const cloud = createCloudClient({ authProvider: auth });
  assert.equal(typeof cloud.complete, 'function');
  assert.equal(typeof cloud.stream, 'function');
  assert.equal(authCalls, 0);
  assert.throws(() => createCloudClient({ authProvider: auth, metadataProvider: {} }), /Invalid cloud client provider/);
  assert.throws(() => createCloudClient({ authProvider: auth, fetchImpl: null }), /Invalid cloud client provider/);
});

test('complete signs exact sent Buffer and maps supported options', async () => {
  let seen;
  const result = await client(async (url, options) => {
    seen = { url, options };
    return response({ data: { id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call', type: 'function', function: { name: 'echo', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] } });
  }).complete({ model: 'chat-flash', messages: [{ role: 'user', content: 'hello' }], tools: [{ type: 'function', function: { name: 'echo' } }], toolChoice: 'auto', maxTokens: 1024, temperature: 0.2, stop: ['END'] });
  assert.equal(seen.url, 'https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions');
  assert.equal(seen.options.redirect, 'error');
  assert.ok(Buffer.isBuffer(seen.options.body));
  const body = JSON.parse(seen.options.body);
  assert.deepEqual(body, { model: 'chat-flash', messages: [{ role: 'user', content: 'hello' }], stream: false, tools: [{ type: 'function', function: { name: 'echo' } }], tool_choice: 'auto', max_tokens: 1024, temperature: 0.2, stop: ['END'] });
  const signed = cloudHeaders({ token, installId: 'install-test', deviceId: 'device-test', method: 'POST', target: '/superCowork/sapi/api/v1/chat/completions', body: seen.options.body, appVersion: '3.1.1', timestamp: seen.options.headers['X-SuperAgent-Timestamp'], nonce: seen.options.headers['X-SuperAgent-Nonce'] });
  assert.equal(seen.options.headers['X-SuperAgent-Signature'], signed['X-SuperAgent-Signature']);
  assert.equal(result.choices[0].message.role, 'assistant');
  assert.equal(result.choices[0].message.tool_calls[0].function.name, 'echo');
});

test('includes attribution headers but protects auth and signing headers', async () => {
  let seen;
  await client(async (_url, options) => { seen = options.headers; return response({ choices: [] }); }, { headers: {
    'x-deepseek-source': 'dsh-test', Authorization: 'Bearer attacker', 'X-Token': 'attacker',
  } }).complete({ model: 'chat-flash', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(seen['x-deepseek-source'], 'dsh-test');
  assert.equal(seen.Authorization, 'Bearer routing-test-key');
  assert.equal(seen['X-Token'], token);
  assert.throws(() => createCloudClient({ authProvider, metadataProvider, fetchImpl: async () => {}, headers: [] }), /headers must be an object/);
});

test('rejects unknown models before fetch', async () => {
  let called = false;
  await assert.rejects(client(async () => { called = true; }).complete({ model: 'other', messages: [{}] }), /Unsupported cloud model/);
  assert.equal(called, false);
});

test('CloudError exposes safe message, status and code without upstream text', async () => {
  for (const [status, body] of [[503, { error: { code: 40104, message: 'TOP_SECRET' } }], [200, { success: false, code: 'DENIED', message: 'TOP_SECRET' }]]) {
    await assert.rejects(client(async () => response(body, status)).complete({ model: 'chat-pro', messages: [{ role: 'user', content: 'x' }] }), error => {
      assert.ok(error instanceof CloudError); assert.equal(error.status, status); assert.ok(error.code); assert.equal(error.message.includes('TOP_SECRET'), false); return true;
    });
  }
});

test('invalid JSON and transport errors are safely rewritten', async () => {
  await assert.rejects(client(async () => response('private garbage')).complete({ model: 'chat-flash', messages: [{}] }), /invalid JSON/);
  await assert.rejects(client(async () => { throw new Error('private network detail'); }).complete({ model: 'chat-flash', messages: [{}] }), error => error.message === 'Cloud network request failed');
});

test('SSE handles split UTF8, CRLF, multiple data lines, tool calls, usage-only and DONE', async () => {
  let cancelled = false;
  const first = { data: { object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '你' }, finish_reason: null }] } };
  const tool = { object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'echo_probe', arguments: '{"value":"ok"}' } }] }, finish_reason: null }] };
  const finish = { object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
  const usage = { object: 'chat.completion.chunk', choices: [], usage: { total_tokens: 9 } };
  const toolJson = JSON.stringify(tool);
  const all = `data: ${JSON.stringify(first)}\r\n\r\ndata: ${toolJson}\r\n\r\ndata: ${JSON.stringify(finish)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`;
  const bytes = new TextEncoder().encode(all); const split = bytes.indexOf(0xe4) + 1;
  const chunks = await collect(client(async () => sse([bytes.slice(0, split), bytes.slice(split)], { onCancel: () => { cancelled = true; } })).stream({ model: 'chat-flash', messages: [{}] }));
  assert.equal(chunks[0].choices[0].delta.content, '你');
  assert.equal(chunks[1].choices[0].delta.tool_calls[0].function.name, 'echo_probe');
  assert.equal(chunks[2].choices[0].finish_reason, 'tool_calls');
  assert.equal(chunks[3].usage.total_tokens, 9);
});

test('SSE rejects HTTP and HTTP-200 business errors safely', async () => {
  await assert.rejects(collect(client(async () => response({ error: { code: 5001, message: 'SECRET' } }, 500)).stream({ model: 'chat-flash', messages: [{}] })), error => error.status === 500 && error.code === 5001 && !error.message.includes('SECRET'));
  await assert.rejects(collect(client(async () => sse(['data: {"error":{"code":40104,"message":"SECRET"}}\n\n'])).stream({ model: 'chat-flash', messages: [{}] })), error => error.status === 200 && error.code === 40104 && !error.message.includes('SECRET'));
});

test('SSE rejects disconnect or DONE without finish', async () => {
  await assert.rejects(collect(client(async () => sse(['data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n'])).stream({ model: 'chat-flash', messages: [{}] })), /ended before completion/);
  await assert.rejects(collect(client(async () => sse(['data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\ndata: [DONE]\n\n'])).stream({ model: 'chat-flash', messages: [{}] })), /ended before completion/);
});

test('SSE accepts finish without DONE', async () => {
  const chunks = await collect(client(async () => sse(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'])).stream({ model: 'chat-flash', messages: [{}] }));
  assert.equal(chunks[0].choices[0].finish_reason, 'stop');
});

test('abort is propagated and reader is cleaned', async () => {
  const controller = new AbortController(); let cancelled = false;
  const iterable = client(async () => sse(['data: {"choices":[{"delta":{},"finish_reason":null}]}\n\n'], { onCancel: () => { cancelled = true; } })).stream({ model: 'chat-flash', messages: [{}], signal: controller.signal });
  const iterator = iterable[Symbol.asyncIterator](); controller.abort();
  await assert.rejects(iterator.next(), error => error.name === 'AbortError');
  assert.equal(cancelled, true);
});
