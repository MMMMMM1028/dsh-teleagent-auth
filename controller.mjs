import { readLocalCredential, credentialInfo } from './bridge.mjs';
import { createCloudClient, readCloudMetadata } from './cloud-client.mjs';
import { readModelCatalogSafe } from './model-catalog.mjs';

export const KEY_REF = 'DSH_TELEAGENT_BRIDGE_API_KEY';
export const GRANT_KEY = 'teleagent-auth/account';
const ROUTE = 'teleagent';
const FALLBACK_MODELS = ['chat-pro', 'chat-flagship', 'chat-flash'];
// The status model list comes from TA's server-pushed model-catalog.json when
// readable; the frozen snapshot is only the signed-out/fresh-install fallback.
const CAPABILITIES = Object.freeze({ text: true, streaming: true, tools: true, images: false, structuredOutput: false });

function safeError(error) {
  if (error?.name === 'AbortError') return '操作已取消。';
  if (error?.message?.startsWith('macOS Keychain')) return '钥匙串未允许访问。请解锁 macOS 钥匙串，允许读取 TeleAgent Safe Storage 后重试；不会使用历史密码兜底。';
  if (/DPAPI|storage key/i.test(error?.message || '')) return '无法读取 TeleAgent 本机凭据。请确认已在该电脑登录 TeleAgent 后重试。';
  if (/expired or invalid|login expired/i.test(error?.message || '')) return 'TeleAgent 登录已过期或无效，请在 TeleAgent 重新登录后重新导入。';
  if (/was not found; install/i.test(error?.message || '')) return '未找到已安装的 TeleAgent，请先安装或更新 TeleAgent 后重试。';
  if (/metadata|version|compatible/i.test(error?.message || '')) return '当前 TeleAgent 云端接口不兼容，请更新 TeleAgent 或插件后重试。';
  return '操作未完成。请确认账号仍有效及网络可用。上游错误细节已隐藏以保护凭据。';
}

function normalizeRecord(record) {
  if (record?.kind !== 'grant' || record.payload?.type !== 'teleagent') return null;
  const { token, deviceId, installId } = record.payload;
  return { token, deviceId, installId };
}

export async function migrateOwnedBridge(ctx, ns = 'llm-pi-ai') {
  const document = ctx.settings?.describe?.().find(row => row.ns === ns);
  if (document?.value?.providers?.[ROUTE]?.apiKeyEnv !== KEY_REF) return false;
  await ctx.settings.mutate(ns, [{ op: 'unset', path: ['providers', ROUTE] }], document.revision);
  await ctx.credentials.unset(KEY_REF);
  return true;
}

// Connect remains a user-only operation. Agent tools may expose only status/test/disconnect.
export function createController(ctx, config = {}, deps = {}) {
  const read = deps.readLocalCredential || readLocalCredential;
  const readMetadata = deps.readCloudMetadata || readCloudMetadata;
  // The plugin config `appDir` (non-standard TeleAgent install location) is
  // folded into the resolver env by index.mjs; the credential and metadata
  // paths below must see the same override the archive resolver does.
  const resolverEnv = () => (typeof deps.resolverEnv === 'function' ? deps.resolverEnv() : process.env);
  // Catalog reads are injectable for tests; production reads TA's pushed cache.
  const makeClient = deps.createClient || (options => createCloudClient(options));
  const onChange = deps.onChange || (() => {});
  const diagnostics = deps.diagnostics || (() => {});
  const diagnosticDetail = deps.diagnosticDetail || (() => {});
  const toCredentialRecord = deps.toCredentialRecord || (payload => ({ kind: 'grant', payload }));
  let credential = null;
  let account = null;
  // Live model ids from TA's pushed catalog; refreshed on every successful connect.
  let modelIds = [...FALLBACK_MODELS];
  let client = null;
  let state = 'disconnected';
  let error = null;
  let generation = 0;
  let disposed = false;
  const inflight = new Set();

  function notify() { try { onChange(status()); } catch {} }
  function invalidate() {
    generation++;
    for (const controller of inflight) controller.abort();
    inflight.clear();
  }
  function status() {
    if (state === 'connected' && account?.expiresAt <= Date.now()) {
      invalidate(); credential = null; client = null; state = 'error'; error = 'TeleAgent 登录已过期，请重新导入。';
    }
    return {
      state, account: account ? { ...account } : null, models: state === 'connected' ? [...modelIds] : [], error,
      mode: 'direct', provider: 'teleagent-direct', capabilities: { ...CAPABILITIES },
    };
  }
  function getCredential() {
    if (disposed || state !== 'connected' || !credential) throw new Error('TeleAgent account is not connected');
    credentialInfo(credential.token);
    return { ...credential };
  }
  function beginOperation(externalSignal) {
    const controller = new AbortController();
    inflight.add(controller);
    let signal = controller.signal;
    if (externalSignal) {
      if (typeof AbortSignal.any === 'function') signal = AbortSignal.any([signal, externalSignal]);
      else {
        if (externalSignal.aborted) controller.abort(externalSignal.reason);
        else externalSignal.addEventListener('abort', () => controller.abort(externalSignal.reason), { once: true });
      }
    }
    return { signal, release: () => inflight.delete(controller) };
  }
  async function accept(candidate, persist, expectedGeneration, setStage = () => {}) {
    setStage('credential-validate');
    const info = credentialInfo(candidate.token);
    const operation = beginOperation();
    try {
      setStage('metadata-read');
      const metadata = await readMetadata({ auth: candidate, signal: operation.signal, env: resolverEnv() });
      if (expectedGeneration !== generation || disposed) return status();
      if (metadata?.compatible === false) throw new Error('Cloud metadata incompatible');
      if (persist) {
        if (expectedGeneration !== generation || disposed) return status();
        setStage('credential-persist');
        // Values crossing Cordis service generations may carry a non-plain prototype.
        // Rebuild the grant as a JSON image accepted by credentials-local.
        const payload = JSON.parse(JSON.stringify({ type: 'teleagent', token: candidate.token, deviceId: candidate.deviceId, installId: candidate.installId }));
        await ctx.credentials.modifyRecord(GRANT_KEY, async () => toCredentialRecord(payload));
        if (expectedGeneration !== generation || disposed) {
          // A disconnect/close may have raced while storage was awaiting. Remove only
          // the grant this explicit connect could have written; close must not retain it.
          await ctx.credentials.deleteRecord(GRANT_KEY).catch(() => {});
          return status();
        }
      }
      if (expectedGeneration !== generation || disposed) return status();
      credential = { token: candidate.token, deviceId: candidate.deviceId, installId: candidate.installId };
      account = info;
      client = makeClient({ authProvider: getCredential, allowedModels: () => [...modelIds] });
      try { modelIds = (await (deps.readModelCatalogSafe || readModelCatalogSafe)({ env: resolverEnv() })).models.map(m => m.id); }
      catch { modelIds = [...FALLBACK_MODELS]; }
      state = 'connected'; error = null; notify();
      return status();
    } finally { operation.release(); }
  }
  async function runImport(loader, persist) {
    if (disposed) return status();
    invalidate();
    const current = generation;
    let stage = 'credential-read';
    credential = null; account = null; client = null; state = 'connecting'; error = null; notify();
    try {
      const candidate = await loader();
      if (current !== generation || disposed) return status();
      stage = 'metadata-read';
      return await accept(candidate, persist, current, value => { stage = value; });
    } catch (cause) {
      if (current !== generation || disposed) return status();
      diagnostics({ stage, name: cause?.name, code: cause?.code });
      diagnosticDetail({ stage, cause });
      credential = null; account = null; client = null; state = 'error'; error = safeError(cause); notify();
      return status();
    }
  }
  async function connect() { return runImport(() => read({ env: resolverEnv() }), true); }
  async function restore() {
    if (disposed) return status();
    const record = await ctx.credentials.readRecord(GRANT_KEY);
    const saved = normalizeRecord(record);
    if (!saved) return status();
    return runImport(() => saved, false);
  }
  async function disconnect() {
    invalidate(); credential = null; account = null; client = null; state = 'disconnected'; error = null;
    await ctx.credentials.deleteRecord(GRANT_KEY); notify();
    return status();
  }
  async function test(signal) {
    if (status().state !== 'connected' || !client) throw new Error('请先连接 TeleAgent。');
    const current = generation;
    const operation = beginOperation(signal);
    try {
      const result = await client.complete({ model: 'chat-flash', messages: [{ role: 'user', content: '请只回复：收到' }], maxTokens: 1024, signal: operation.signal });
      if (current !== generation || disposed) throw new DOMException('Operation aborted', 'AbortError');
      const text = result?.text ?? result?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text) throw new Error('Test returned no text');
      return { text };
    } catch (cause) {
      diagnostics({ stage: 'test', name: cause?.name, code: cause?.code });
      diagnosticDetail({ stage: 'test', cause });
      throw cause;
    } finally { operation.release(); }
  }
  async function close() {
    if (disposed) return;
    disposed = true; invalidate(); credential = null; account = null; client = null; state = 'disconnected'; error = null;
  }
  return { status, connect, restore, disconnect, test, close, getCredential };
}
