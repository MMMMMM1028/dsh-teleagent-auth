import test from 'node:test';
import assert from 'node:assert/strict';
import { createController, migrateOwnedBridge, KEY_REF, GRANT_KEY } from './controller.mjs';

const credential = (seconds = 3600) => ({
  token: `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: 'account-private-123456', exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url')}.signature`,
  deviceId: 'private-device', installId: 'private-install',
});
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const fixtureCatalog = ['chat-pro', 'chat-flagship', 'chat-flash'];

function fixture(options = {}) {
  const records = new Map(), secrets = new Map(), changes = [], calls = [];
  let reads = 0;
  const settingsValue = { defaultModel: 'other/keep', providers: structuredClone(options.providers || { other: { apiKeyEnv: 'OTHER' } }) };
  let revision = 1;
  const ctx = {
    settings: {
      describe: () => [{ ns: 'llm-pi-ai', revision, value: structuredClone(settingsValue) }],
      async mutate(ns, ops, expected) { assert.equal(ns, 'llm-pi-ai'); assert.equal(expected, revision); for (const op of ops) delete settingsValue.providers.teleagent; revision++; },
    },
    credentials: {
      async unset(key) { secrets.delete(key); },
      async modifyRecord(key, fn) {
        const value = await fn(records.get(key));
        if (options.modifyDeferred) await options.modifyDeferred.promise;
        records.set(key, value);
      },
      async readRecord(key) { return records.get(key); },
      async deleteRecord(key) { records.delete(key); },
    },
  };
  const auth = options.auth || credential();
  const controller = createController(ctx, {}, {
    diagnostics(value) { calls.push({ type: 'diagnostic', value }); },
    async readLocalCredential() { reads++; if (options.readError) throw options.readError; if (options.readDeferred) return options.readDeferred.promise; return auth; },
    // Deterministic catalog for tests: never reads the developer's real cache.
    readModelCatalogSafe: options.modelCatalog || (async () => ({ source: 'catalog', version: null, models: ['chat-pro', 'chat-flagship', 'chat-flash'].map(id => ({ id })) })),
    async readCloudMetadata({ auth: value, signal }) { calls.push({ type: 'metadata', value, signal }); if (options.metadataDeferred) return options.metadataDeferred.promise; return options.metadata ?? { compatible: true }; },
    createClient({ authProvider }) { return { async complete(request) { calls.push({ type: 'complete', request, auth: authProvider() }); if (options.completeDeferred) return options.completeDeferred.promise; return options.completeResult || { text: '收到' }; } }; },
    onChange(value) { changes.push(value); },
  });
  return { controller, ctx, records, secrets, settingsValue, auth, calls, changes, reads: () => reads };
}

function assertSafe(value, auth) {
  const text = JSON.stringify(value);
  for (const secret of [auth.token, auth.deviceId, auth.installId, 'account-private-123456', 'PRIVATE_TOKEN', 'password=']) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

test('initial direct status is safe and construction does not import', () => {
  const f = fixture();
  assert.deepEqual(f.controller.status(), { state: 'disconnected', account: null, models: [], error: null, mode: 'direct', provider: 'teleagent-direct', capabilities: { text: true, streaming: true, tools: true, images: false, structuredOutput: false } });
  assert.equal(f.reads(), 0); assertSafe(f.controller.status(), f.auth);
});

test('explicit connect imports, checks metadata, stores legacy-compatible grant, and does no inference', async () => {
  const f = fixture(); const status = await f.controller.connect();
  assert.equal(status.state, 'connected'); assert.deepEqual(status.models, fixtureCatalog); assert.equal(f.reads(), 1);
  assert.deepEqual(f.records.get(GRANT_KEY), { kind: 'grant', payload: { type: 'teleagent', ...f.auth } });
  assert.equal(f.calls.filter(x => x.type === 'metadata').length, 1); assert.equal(f.calls.some(x => x.type === 'complete'), false); assertSafe(status, f.auth);
  assert.deepEqual(f.controller.getCredential(), f.auth);
});

test('restore reads legacy type teleagent grant without Keychain import', async () => {
  const f = fixture({ readError: new Error('must not read Keychain') });
  f.records.set(GRANT_KEY, { kind: 'grant', payload: { type: 'teleagent', ...f.auth } });
  assert.equal((await f.controller.restore()).state, 'connected'); assert.equal(f.reads(), 0);
});

test('restore ignores unowned records', async () => {
  const f = fixture(); f.records.set(GRANT_KEY, { kind: 'grant', payload: { type: 'other', ...f.auth } });
  assert.equal((await f.controller.restore()).state, 'disconnected'); assert.equal(f.calls.length, 0);
});

test('expired credentials never connect and raw errors/secrets are hidden', async () => {
  const expired = credential(-10); const f = fixture({ auth: expired });
  const status = await f.controller.connect(); assert.equal(status.state, 'error'); assert.match(status.error, /过期/); assertSafe(status, expired);
  assert.equal(f.records.has(GRANT_KEY), false); assert.throws(() => f.controller.getCredential());
});

test('metadata incompatibility blocks grant without inference', async () => {
  const f = fixture({ metadata: { compatible: false, secret: 'PRIVATE_TOKEN' } }); const status = await f.controller.connect();
  assert.equal(status.state, 'error'); assert.match(status.error, /不兼容/); assert.equal(f.records.has(GRANT_KEY), false); assertSafe(status, f.auth);
});

test('diagnostic reports only safe stage and error classification', async () => {
  const raw = new Error(`secret ${credential().token}`); raw.code = 'E_SAFE_CLASS';
  const f = fixture({ readError: raw }); const status = await f.controller.connect();
  const diagnostic = f.calls.find(x => x.type === 'diagnostic').value;
  assert.deepEqual(diagnostic, { stage: 'credential-read', name: 'Error', code: 'E_SAFE_CLASS' });
  assertSafe(status, f.auth); assert.ok(!JSON.stringify(diagnostic).includes('secret'));
});

test('test uses fixed chat-flash prompt, maxTokens 1024 and caller signal', async () => {
  const f = fixture(); await f.controller.connect(); const abort = new AbortController();
  assert.deepEqual(await f.controller.test(abort.signal), { text: '收到' });
  const request = f.calls.find(x => x.type === 'complete').request;
  assert.equal(request.model, 'chat-flash'); assert.equal(request.maxTokens, 1024); assert.match(request.messages[0].content, /只回复：收到/); assert.ok(request.signal instanceof AbortSignal);
  assertSafe(f.controller.status(), f.auth);
});

test('caller cancellation reaches cloud request', async () => {
  const pending = deferred(); const f = fixture({ completeDeferred: pending }); await f.controller.connect();
  const abort = new AbortController(); const promise = f.controller.test(abort.signal); abort.abort();
  assert.equal(f.calls.find(x => x.type === 'complete').request.signal.aborted, true); pending.reject(new DOMException('aborted', 'AbortError'));
  await assert.rejects(promise, /aborted/i);
});

test('disconnect aborts inflight test, deletes grant, and invalidates credential immediately', async () => {
  const pending = deferred(); const f = fixture({ completeDeferred: pending }); await f.controller.connect(); const request = f.controller.test();
  await f.controller.disconnect(); assert.equal(f.calls.find(x => x.type === 'complete').request.signal.aborted, true); assert.throws(() => f.controller.getCredential()); assert.equal(f.records.has(GRANT_KEY), false);
  pending.resolve({ text: 'late' }); await assert.rejects(request, /abort/i); assert.equal(f.controller.status().state, 'disconnected');
});

test('late connect cannot resurrect after disconnect', async () => {
  const read = deferred(); const f = fixture({ readDeferred: read }); const connecting = f.controller.connect(); await f.controller.disconnect(); read.resolve(f.auth);
  await connecting; assert.equal(f.controller.status().state, 'disconnected'); assert.equal(f.records.has(GRANT_KEY), false);
});

test('disconnect during deferred grant write compensates late persistence', async () => {
  const write = deferred(); const f = fixture({ modifyDeferred: write }); const connecting = f.controller.connect();
  await new Promise(resolve => setImmediate(resolve)); await f.controller.disconnect(); write.resolve(); await connecting;
  assert.equal(f.controller.status().state, 'disconnected'); assert.equal(f.records.has(GRANT_KEY), false); assert.throws(() => f.controller.getCredential());
});

test('close during deferred new grant write removes the late grant', async () => {
  const write = deferred(); const f = fixture({ modifyDeferred: write }); const connecting = f.controller.connect();
  await new Promise(resolve => setImmediate(resolve)); await f.controller.close(); write.resolve(); await connecting;
  assert.equal(f.controller.status().state, 'disconnected'); assert.equal(f.records.has(GRANT_KEY), false); assert.throws(() => f.controller.getCredential());
});

test('late metadata cannot resurrect after close and close retains existing grant', async () => {
  const metadata = deferred(); const f = fixture({ metadataDeferred: metadata }); f.records.set(GRANT_KEY, { kind: 'grant', payload: { type: 'teleagent', ...f.auth } });
  const restoring = f.controller.restore(); await Promise.resolve(); await f.controller.close(); metadata.resolve({ compatible: true }); await restoring;
  assert.equal(f.controller.status().state, 'disconnected'); assert.equal(f.records.has(GRANT_KEY), true); assert.throws(() => f.controller.getCredential());
});

test('status expiry invalidates connected credential without exposing it', async () => {
  const auth = credential(1); const f = fixture({ auth }); await f.controller.connect(); await new Promise(resolve => setTimeout(resolve, 1100));
  const status = f.controller.status(); assert.equal(status.state, 'error'); assert.match(status.error, /过期/); assert.throws(() => f.controller.getCredential()); assertSafe(status, auth);
});

test('migrateOwnedBridge removes only owned legacy route and KEY_REF', async () => {
  const f = fixture({ providers: { other: { apiKeyEnv: 'OTHER' }, teleagent: { apiKeyEnv: KEY_REF, baseURL: 'http://127.0.0.1:1/v1' } } });
  f.secrets.set(KEY_REF, 'legacy-secret'); assert.equal(await migrateOwnedBridge(f.ctx), true);
  assert.equal(f.settingsValue.providers.teleagent, undefined); assert.deepEqual(f.settingsValue.providers.other, { apiKeyEnv: 'OTHER' }); assert.equal(f.settingsValue.defaultModel, 'other/keep'); assert.equal(f.secrets.has(KEY_REF), false);
});

test('migration leaves foreign route and KEY_REF untouched', async () => {
  const foreign = { apiKeyEnv: 'FOREIGN', baseURL: 'https://example.invalid/v1' }; const f = fixture({ providers: { teleagent: foreign } }); f.secrets.set(KEY_REF, 'legacy-secret');
  assert.equal(await migrateOwnedBridge(f.ctx), false); assert.deepEqual(f.settingsValue.providers.teleagent, foreign); assert.equal(f.secrets.get(KEY_REF), 'legacy-secret');
});

test('connect serves models from the pushed catalog, including new frontier models', async () => {
  const f = fixture({ modelCatalog: async () => ({ source: 'catalog', version: 'v-test', models: [
    { id: 'chat-pro' }, { id: 'chat-flagship' }, { id: 'chat-flash' }, { id: 'xing4.1-preview' },
  ] }) });
  const status = await f.controller.connect();
  assert.equal(status.state, 'connected');
  assert.deepEqual(status.models, ['chat-pro', 'chat-flagship', 'chat-flash', 'xing4.1-preview']);
});

test('connect falls back to the frozen list when the catalog is unreadable', async () => {
  const f = fixture({ modelCatalog: async () => { throw new Error('cache missing'); } });
  const status = await f.controller.connect();
  assert.equal(status.state, 'connected');
  assert.deepEqual(status.models, ['chat-pro', 'chat-flagship', 'chat-flash']);
});
