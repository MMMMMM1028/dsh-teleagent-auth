import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { makeRpcHandler, agentTool, contextSettings } from './index.mjs';

async function fixture(t, options = {}) {
  const calls = [];
  let state = { state: 'disconnected', account: null, models: [], error: null };
  const controller = {
    status() { calls.push('status'); return state; },
    async connect() { calls.push('connect'); state = { ...state, state: 'connecting' }; },
    async disconnect() { calls.push('disconnect'); state = { state: 'disconnected', account: null, models: [], error: null }; return state; },
    async test(signal) { calls.push(['test', signal]); if (options.testError) throw options.testError; return { text: '收到' }; },
  };
  const ctx = options.missingConnection ? {} : { connection: { requestRejection: req => {
    calls.push(['auth', req.url]);
    return options.rejection;
  } } };
  const handler = makeRpcHandler(ctx, controller, async () => { calls.push('open'); if (options.openError) throw options.openError; }, options.settings);
  const server = http.createServer(handler); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/dsh-teleagent-auth`;
  async function rpc(endpoint, message = { type: 'client-request', rpcId: 'request-1', method: endpoint, payload: null }, method = 'POST') {
    const response = await fetch(`${base}/${endpoint}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: typeof message === 'string' ? message : JSON.stringify(message) }) });
    const text = await response.text(); let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, headers: response.headers, body };
  }
  return { rpc, calls, controller };
}

test('context settings persist only the selected tier through configEditor', async () => {
  let saved = { pasteVision: true, appDir: '/custom/TA', other: 7 };
  const settings = contextSettings({ fiber: { entry: 'entry-id' }, get(name) {
    assert.equal(name, 'configEditor');
    return { async edit(entry, change) { assert.equal(entry, 'entry-id'); saved = change(saved); } };
  } }, { contextLength: 600000 });
  assert.deepEqual(settings.read(), { contextLength: 600000 });
  // No explicit tier reads as auto: each model then uses its own catalog context.
  assert.deepEqual(contextSettings({}).read(), { contextLength: 'auto' });
  for (const contextLength of [200000, 400000, 600000, 800000, 1000000]) {
    assert.deepEqual(await settings.save({ contextLength }), { contextLength });
    assert.deepEqual(saved, { pasteVision: true, appDir: '/custom/TA', other: 7, contextLength });
  }
  // Saving auto removes the override and returns to per-model catalog values.
  assert.deepEqual(await settings.save({ contextLength: 'auto' }), { contextLength: 'auto' });
  assert.deepEqual(saved, { pasteVision: true, appDir: '/custom/TA', other: 7 });
  for (const payload of [null, {}, { contextLength: '1000000' }, { contextLength: 3 }, { contextLength: 'auto', appDir: 'bad' }, { contextLength: 400000, appDir: 'bad' }]) {
    await assert.rejects(settings.save(payload), /Invalid context length/);
  }
  await assert.rejects(contextSettings({}).save({ contextLength: 400000 }), /cannot be saved/);
  await assert.rejects(contextSettings({ fiber: { entry: 'id' }, get: () => ({ edit: async () => { throw new Error('overridden'); } }) }).save({ contextLength: 400000 }), /overridden/);
});

test('context RPC authenticates reads and explicit saves and masks save errors', async t => {
  let writes = 0;
  const settings = { read: () => ({ contextLength: 800000 }), save: async payload => { writes++; assert.deepEqual(payload, { contextLength: 1000000 }); return payload; } };
  const f = await fixture(t, { settings });
  assert.deepEqual((await f.rpc('context')).body.result.value, { contextLength: 800000 });
  const message = { type: 'client-request', rpcId: 'save', method: 'save-context', payload: { contextLength: 1000000 } };
  assert.deepEqual((await f.rpc('save-context', message)).body.result.value, { contextLength: 1000000 });
  const denied = await fixture(t, { settings, rejection: 403 });
  assert.equal((await denied.rpc('save-context', message)).status, 403);
  assert.equal(writes, 1);
  const broken = await fixture(t, { settings: { save: async () => { throw new Error('SECRET'); } } });
  const failed = (await broken.rpc('save-context', message)).body.result;
  assert.equal(failed.ok, false);
  assert.doesNotMatch(JSON.stringify(failed), /SECRET/);
});

test('RPC status uses authenticated Codex-style envelope and no-store response', async t => {
  const f = await fixture(t); const response = await f.rpc('status');
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(response.body, { type: 'server-response', rpcId: 'request-1', result: { ok: true, value: { state: 'disconnected', account: null, models: [], error: null } } });
  assert.deepEqual(f.calls, [['auth', '/dsh-teleagent-auth/status'], 'status']);
});

test('RPC connection authentication rejects before controller access', async t => {
  for (const rejection of [401, 403]) {
    const f = await fixture(t, { rejection }); const response = await f.rpc('connect');
    assert.equal(response.status, rejection); assert.ok(!f.calls.includes('connect'));
  }
  const missing = await fixture(t, { missingConnection: true }); assert.equal((await missing.rpc('status')).status, 403); assert.deepEqual(missing.calls, []);
});

test('RPC rejects invalid JSON, oversized and mismatched envelopes without side effects', async t => {
  const f = await fixture(t);
  const bad = ['{', 'null', { type: 'wrong', rpcId: 'id', method: 'connect' }, { type: 'client-request', rpcId: 7, method: 'connect' }, { type: 'client-request', rpcId: 'x'.repeat(129), method: 'connect' }, { type: 'client-request', rpcId: 'id', method: 'open' }, ' '.repeat(8200)];
  for (const body of bad) {
    const response = await f.rpc('connect', body); assert.equal(response.status, 200); assert.equal(response.body.type, 'server-response'); assert.equal(response.body.result.ok, false);
  }
  assert.ok(!f.calls.includes('connect')); assert.ok(!f.calls.includes('open'));
});

test('RPC accepts only allowlisted POST endpoints', async t => {
  const f = await fixture(t);
  assert.equal((await f.rpc('status', undefined, 'GET')).status, 404);
  assert.equal((await f.rpc('import-token')).status, 404);
  assert.ok(!f.calls.includes('status'));
});

test('RPC connect returns promptly and open/test/disconnect dispatch only explicit actions', async t => {
  const f = await fixture(t);
  assert.equal((await f.rpc('connect')).body.result.value.state, 'connecting');
  assert.deepEqual((await f.rpc('test')).body.result.value, { text: '收到' });
  assert.deepEqual((await f.rpc('open')).body.result.value, { ok: true });
  assert.equal((await f.rpc('disconnect')).body.result.value.state, 'disconnected');
  assert.equal(f.calls.filter(row => row === 'connect').length, 1); assert.equal(f.calls.filter(row => row === 'open').length, 1);
});

test('RPC hides token-bearing upstream and process errors', async t => {
  const f = await fixture(t, { testError: new Error('Bearer SECRET_TOKEN password=PRIVATE'), openError: new Error('stderr=PRIVATE_PATH') });
  for (const endpoint of ['test', 'open']) {
    const response = await f.rpc(endpoint); assert.equal(response.body.result.ok, false); assert.equal(response.body.result.error.code, 'gateway/handler');
    assert.doesNotMatch(JSON.stringify(response.body), /SECRET_TOKEN|password|PRIVATE|stderr/);
  }
});

test('agent tool cannot connect/open/import even if called outside its parameter schema', async () => {
  let accessed = false;
  const tool = agentTool({ connect() { accessed = true; }, open() { accessed = true; } });
  assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'test', 'disconnect']);
  for (const action of ['connect', 'open', 'login', 'import-token', undefined]) await assert.rejects(tool.execute({ action }, {}), /user-only/);
  assert.equal(accessed, false); assert.equal(tool.isConcurrencySafe({ action: 'status' }), true); assert.equal(tool.isConcurrencySafe({ action: 'test' }), false);
});

test('agent tool forwards cancellation signal to text test and refuses pre-aborted execution', async () => {
  const controller = new AbortController(); let seen;
  const tool = agentTool({ test(signal) { seen = signal; return { text: '收到' }; } });
  assert.deepEqual(await tool.execute({ action: 'test' }, { signal: controller.signal }), { text: '收到' }); assert.equal(seen, controller.signal);
  const reason = new Error('cancelled by caller'); controller.abort(reason);
  await assert.rejects(tool.execute({ action: 'test' }, { signal: controller.signal }), error => error === reason);
});

test('agent tool shares status/disconnect controller and renders only JSON result', async () => {
  const calls = [];
  const value = { state: 'disconnected', account: null, models: [], error: null };
  const tool = agentTool({ status() { calls.push('status'); return value; }, disconnect() { calls.push('disconnect'); return value; } });
  assert.equal(await tool.execute({ action: 'status' }, {}), value); assert.equal(await tool.execute({ action: 'disconnect' }, {}), value);
  assert.deepEqual(calls, ['status', 'disconnect']); assert.deepEqual(tool.output.render({}, value), [{ type: 'text', text: JSON.stringify(value) }]);
});
