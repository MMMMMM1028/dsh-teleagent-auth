import { createController, migrateOwnedBridge } from './controller.mjs';
import { createCloudClient } from './cloud-client.mjs';
import { createTeleAgentAdapter, PROVIDER, CONTEXT_LENGTH_TIERS, resolveContextLength } from './adapter.mjs';
import { createGrantRecord } from './credential-record.mjs';
import { createPasteVision } from './paste-vision.mjs';
import { readModelCatalogSafe } from './model-catalog.mjs';
import { openTeleagentApp } from './platform.mjs';
import { createRequire } from 'node:module';

export const name = 'teleagent-auth';
export const inject = ['connection', 'credentials', 'webServer', 'settings', 'llm'];
const CHANNEL = '/dsh-teleagent-auth';

export function contextSettings(ctx, config = {}) {
  return {
    // `auto` means no explicit tier: each model then uses its own catalog
    // context (chat-* 400K, frontier models their pushed value). An explicit
    // saved tier keeps winning over the catalog for every model.
    read() { return { contextLength: CONTEXT_LENGTH_TIERS.includes(config.contextLength) ? config.contextLength : 'auto' }; },
    async save(payload) {
      const value = payload?.contextLength;
      const valid = value === 'auto' || CONTEXT_LENGTH_TIERS.includes(value);
      if (!payload || !valid || Object.keys(payload).some(key => key !== 'contextLength')) {
        throw new Error('Invalid context length');
      }
      const entry = ctx.fiber?.entry;
      const editor = ctx.get?.('configEditor');
      if (entry === undefined || editor === undefined) throw new Error('Configuration cannot be saved in this profile');
      await editor.edit(entry, current => {
        const next = { ...current };
        if (value === 'auto') delete next.contextLength; else next.contextLength = value;
        return next;
      });
      return { contextLength: value };
    },
  };
}

export function makeRpcHandler(ctx, controller, open = () => openTeleagentApp(), settings) {
  return async (req, res) => {
    const rejection = typeof ctx.connection?.requestRejection === 'function' ? ctx.connection.requestRejection(req) : 403;
    if (rejection !== undefined) { res.writeHead(rejection).end('unauthorized'); return; }
    const endpoint = new URL(req.url || '/', 'http://dsh.internal').pathname.slice(CHANNEL.length + 1);
    if (req.method !== 'POST' || !['status', 'connect', 'disconnect', 'test', 'open', 'context', 'save-context'].includes(endpoint)) { res.writeHead(404).end(); return; }
    let rpcId = 'invalid-request';
    const send = result => res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify({ type: 'server-response', rpcId, result }));
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) throw new Error('请求过大。');
        chunks.push(Buffer.from(chunk));
      }
      const message = JSON.parse(Buffer.concat(chunks).toString());
      if (typeof message.rpcId !== 'string' || message.rpcId.length > 128 || message.type !== 'client-request' || message.method !== endpoint) throw new Error('无效请求。');
      rpcId = message.rpcId;
      let value;
      if (endpoint === 'context') value = settings.read();
      if (endpoint === 'save-context') value = await settings.save(message.payload);
      if (endpoint === 'status') value = controller.status();
      if (endpoint === 'connect') {
        // Return promptly; status polling observes credential-store permission and metadata checks.
        void controller.connect().catch(() => {});
        value = controller.status();
      }
      if (endpoint === 'disconnect') value = await controller.disconnect();
      if (endpoint === 'test') value = await controller.test();
      if (endpoint === 'open') { await open(); value = { ok: true }; }
      send({ ok: true, value });
    } catch {
      send({ ok: false, error: { code: 'gateway/handler', message: ['context', 'save-context'].includes(endpoint) ? '上下文配置未完成。请选择有效档位，并确认当前配置层允许保存；请刷新后重试。' : '操作未完成。请刷新状态，检查 TeleAgent 登录、系统凭据授权、网络或模型额度。' } });
    }
  };
}

export function agentTool(controller) {
  return {
    name: 'teleagent_account',
    description: '查看 TeleAgent 插件连接状态、测试已连接账号或断开。不能登录、导入账号或批准系统凭据访问；连接必须由用户在设置面板点击。',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'test', 'disconnect'] } }, required: ['action'], additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    timeoutMs: 205000,
    isConcurrencySafe: args => args?.action === 'status',
    async execute(args, exec) {
      if (exec?.signal?.aborted) throw exec.signal.reason;
      if (args?.action === 'status') return controller.status();
      if (args?.action === 'test') return controller.test(exec?.signal);
      if (args?.action === 'disconnect') return controller.disconnect();
      throw new Error('Unsupported action; account authorization is user-only');
    },
  };
}

export function apply(ctx, config = {}) {
  const requestAttributionHeaders = () => ({ 'user-agent': 'deepseek-harness/teleagent-direct (+https://github.com/deepseek-ai/deepseek-harness)' });
  // The Host process does not inherit the user's shell environment, so a
  // non-standard TeleAgent install cannot rely on TELEAGENT_APP_DIR; the
  // plugin config `appDir` (profile patch config) is folded into the resolver
  // env here and wins over both the process env and standard locations.
  const appDir = typeof config.appDir === 'string' ? config.appDir.trim() : '';
  const resolverEnv = appDir ? { ...process.env, TELEAGENT_APP_DIR: appDir } : process.env;
  // Live model catalog: TA pushes its model list to
  // <dataRoot>/users/<owner>/model-catalog.json; serving models from there
  // keeps new TA models (frontier previews etc.) available without a plugin
  // release. Safe wrapper falls back to the frozen three-model snapshot when
  // the cache is unreadable (signed out / fresh install).
  const liveModels = async () => (await readModelCatalogSafe({ env: resolverEnv })).models;
  const listModels = () => controller.status().state === 'connected' ? liveModels() : Promise.resolve([]);
  const allowedModels = () => controller.status().state === 'connected' ? liveModels().then(ms => ms.map(m => m.id)) : ['chat-pro', 'chat-flagship', 'chat-flash'];
  const controller = createController(ctx, config, {
    resolverEnv: () => resolverEnv,
    createClient: options => createCloudClient({ ...options, env: resolverEnv, headers: requestAttributionHeaders() }),
    toCredentialRecord: payload => createGrantRecord(payload.type, payload.token, payload.deviceId, payload.installId),
    onChange: () => { ctx.emit('llm/models-updated', PROVIDER); },
    diagnostics: ({ stage, name, code }) => ctx.logger.warn('teleagent-auth connect failed at %s (%s/%s)', stage, name || 'Error', code || 'none'),
    diagnosticDetail: ({ stage, cause }) => {
      const raw = typeof cause?.message === 'string' ? cause.message : '';
      const safe = cause?.name === 'CloudError'
        ? `${raw} (status ${cause.status ?? 'none'})`
        : (raw.startsWith('credentials-local:') ? raw : 'details withheld');
      const frames = String(cause?.stack || '').split('\n').slice(1, 5).map(line => line.replace(/\([^)]*\)/g, '(…)')).join(' | ');
      ctx.logger.warn('teleagent-auth diagnostic %s: %s; frames=%s', stage, safe, frames || 'none');
    },
  });
  const adapter = createTeleAgentAdapter({
    controller,
    contextLength: config.contextLength,
    listModels,
    createClient: options => createCloudClient({ ...options, env: resolverEnv, allowedModels }),
    attributionHeaders: requestAttributionHeaders,
    onWarning: error => ctx.logger.warn('teleagent-direct request failed: %s', error?.code || error?.name || 'UNKNOWN'),
  });
  ctx.effect(() => ctx.llm.registerAdapter([PROVIDER], adapter), 'teleagent-auth: direct cloud adapter');
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: CHANNEL, handler: makeRpcHandler(ctx, controller, undefined, contextSettings(ctx, config)) }), 'teleagent-auth: authenticated RPC');
  ctx.effect(() => () => controller.close(), 'teleagent-auth: credential lifecycle');
  ctx.inject(['tools'], child => { child.effect(() => child.tools.register(agentTool(controller)), 'teleagent-auth: agent operations'); });
  // Paste vision for this plugin's own route only: images become modlens
  // evidence text at pre-step. Off by default; requires @liustack/modlens.
  if (config.pasteVision) {
    try {
      const require = createRequire(import.meta.url);
      const cliPath = require.resolve('@liustack/modlens/dist/main.js');
      createPasteVision(ctx, { providerId: PROVIDER, cliPath }).install();
      ctx.logger.info('teleagent-auth: paste vision enabled for %s via modlens', PROVIDER);
    } catch (error) {
      ctx.logger.warn('teleagent-auth: paste vision unavailable: %s', String(error?.message ?? error).slice(0, 160));
    }
  }
  // A saved grant is consent from an earlier explicit Connect. Activation never reads the OS credential store.
  void controller.restore().then(status => {
    if (status.state !== 'connected') return;
    // Migrate only the exact loopback route/key previously owned by this plugin.
    return migrateOwnedBridge(ctx).catch(error => ctx.logger.warn('teleagent-auth legacy route cleanup failed: %s', error?.name || 'ERROR'));
  }).catch(() => {});
}
