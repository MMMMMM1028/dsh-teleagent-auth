export const PROVIDER = 'teleagent-direct';
export const MODEL_IDS = Object.freeze(['chat-pro', 'chat-flagship', 'chat-flash']);
// Dynamic catalog hook: when the caller (index.mjs) supplies listModels, the
// adapter serves TA's server-pushed model-catalog.json instead of the frozen
// MODEL_IDS/MODEL_INFO snapshot. resolveModel accepts anything the live
// catalog lists, so new TA models (e.g. frontier previews) work without a
// plugin release; MODEL_* remains the offline fallback.
// Match the installed TA catalog's output budget; explicit caller limits still win.
const DEFAULT_MAX_TOKENS = 65536;
// TA 客户端「上下文长度」的五个档位（main-cgNTJRhd.js: Pde=[2e5,4e5,6e5,8e5,1e6]），
// 默认 400K 与 TA 出厂档（bG=4e5）一致。此值只喂给 DSH 的压缩调度（contextWindow），
// 不进云端请求体；云端实际接受量以服务端为准（实测 845K 亦被接受）。
export const CONTEXT_LENGTH_TIERS = Object.freeze([200000, 400000, 600000, 800000, 1000000]);
const DEFAULT_CONTEXT_LENGTH = 400000;

/** 校验插件 config 的 contextLength：必须是 TA 五档之一，非法值回退默认档。
 * 与 TA 客户端 iy()（includes 判定）同一语义：不在档位表内就不是合法值。 */
export function resolveContextLength(value) {
  return CONTEXT_LENGTH_TIERS.includes(value) ? value : DEFAULT_CONTEXT_LENGTH;
}

const MODEL_INFO = Object.freeze({
  'chat-pro': Object.freeze({
    provider: PROVIDER,
    id: 'chat-pro',
    name: 'TeleAgent 智能',
    description: 'TeleAgent 云端直连（实验）· TA 预置档位，默认',
    inputModalities: Object.freeze(['text']),
  }),
  'chat-flagship': Object.freeze({
    provider: PROVIDER,
    id: 'chat-flagship',
    name: 'TeleAgent 旗舰',
    description: 'TeleAgent 云端直连（实验）· TA 预置档位',
    inputModalities: Object.freeze(['text']),
  }),
  'chat-flash': Object.freeze({
    provider: PROVIDER,
    id: 'chat-flash',
    name: 'TeleAgent 极速',
    description: 'TeleAgent 云端直连（实验）· TA 预置档位',
    inputModalities: Object.freeze(['text']),
  }),
});

function textOf(content, role) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new Error(`Unsupported ${role} message content`);
  let text = '';
  for (const block of content) {
    if (block?.type === 'text') text += block.text;
    else if (block?.type === 'file') text += `[File: ${block.attachment?.name || 'attachment'}]`;
    else if (block?.type === 'image') {
      if (!block.offloaded) throw new Error('TeleAgent direct route does not support image input');
      text += `[Image offloaded: ${block.attachment?.name || 'attachment'}]`;
    } else if (!['tool-addition', 'tool-removal'].includes(block?.type)) {
      throw new Error(`Unsupported ${role} content block`);
    }
  }
  return text;
}

function assistantMessage(message) {
  const toolCalls = [];
  let content = '';
  for (const block of message.content || []) {
    if (block?.type === 'text') content += block.text;
    else if (block?.type === 'reasoning') continue;
    else if (block?.type === 'tool-call') toolCalls.push({
      id: String(block.id),
      type: 'function',
      function: { name: block.name, arguments: block.arguments },
    });
    else throw new Error('Unsupported assistant content block');
  }
  return { role: 'assistant', content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
}

export function toCloudMessages(options) {
  const result = [];
  if (options.system) result.push({ role: 'system', content: options.system });
  for (const message of options.messages || []) {
    if (message.role === 'assistant') result.push(assistantMessage(message));
    else if (message.role === 'tool') result.push({
      role: 'tool',
      tool_call_id: String(message.toolCallId ?? message.source?.callId ?? ''),
      content: textOf(message.content, 'tool'),
    });
    else if (message.role === 'developer') {
      const content = textOf(message.content, 'developer');
      if (content) result.push({ role: 'system', content });
    } else if (message.role === 'system' || message.role === 'user') {
      result.push({ role: message.role, content: textOf(message.content, message.role) });
    } else throw new Error('Unsupported message role');
  }
  return result;
}

export function toCloudTools(tools) {
  if (!tools?.length) return undefined;
  return tools.map(tool => {
    if (tool.deferLoading) throw new Error('TeleAgent direct route does not support deferred tool declarations');
    return { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
  });
}

function usageOf(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = Number.isSafeInteger(raw.prompt_tokens) ? raw.prompt_tokens : undefined;
  const output = Number.isSafeInteger(raw.completion_tokens) ? raw.completion_tokens : undefined;
  if (input === undefined || output === undefined) return undefined;
  const usage = { inputTokens: input, outputTokens: output };
  if (Number.isSafeInteger(raw.total_tokens)) usage.totalTokens = raw.total_tokens;
  const reasoning = raw.completion_tokens_details?.reasoning_tokens;
  if (Number.isSafeInteger(reasoning)) usage.reasoningTokens = reasoning;
  const cached = raw.prompt_tokens_details?.cached_tokens;
  if (Number.isSafeInteger(cached) && cached >= 0 && cached <= input) {
    usage.inputTokens = input - cached;
    usage.cacheReadTokens = cached;
  }
  return usage;
}

function finishReason(value) {
  if (value === 'tool_calls' || value === 'function_call') return { kind: 'tool-calls' };
  if (value === 'length') return { kind: 'max-tokens' };
  return { kind: 'stop' };
}

export function createTeleAgentAdapter({ controller, createClient, contextLength, listModels, attributionHeaders = () => ({}), onWarning = () => {} }) {
  if (!controller || typeof createClient !== 'function') throw new TypeError('controller and createClient are required');
  // 非法/缺省 config 在这里统一回退默认档；调用方无需预校验。
  const contextWindow = resolveContextLength(contextLength);
  // Resolve the model table: caller-injected dynamic catalog first, frozen snapshot as fallback.
  const dynamicModels = typeof listModels === 'function'
    ? async () => (await listModels()).map(m => ({ info: normalizeModelInfo(m), ids: m.id }))
    : null;
  function normalizeModelInfo(model) {
    return {
      provider: PROVIDER,
      id: model.id,
      name: model.name || model.id,
      description: model.description || 'TeleAgent 云端直连（实验）',
      inputModalities: Object.freeze(['text']),
      // Per-model limits from TA's pushed catalog (fallbacks match the
      // frozen snapshot so offline behavior is unchanged).
      catalogOutput: Number.isFinite(model.output) && model.output > 0 ? model.output : DEFAULT_MAX_TOKENS,
      catalogContext: Number.isFinite(model.context) && model.context > 0 ? model.context : DEFAULT_CONTEXT_LENGTH,
    };
  }
  async function modelInfoFor(model) {
    // Live catalog first: TA's own pushed limits are authoritative for every
    // model, including the presets. STATIC MODEL_INFO is only the offline
    // fallback (signed out / cache unreadable) with snapshot limits.
    if (dynamicModels) {
      for (const { info } of await dynamicModels()) if (info.id === model) return info;
    }
    if (MODEL_INFO[model]) return { ...MODEL_INFO[model], catalogOutput: DEFAULT_MAX_TOKENS, catalogContext: DEFAULT_CONTEXT_LENGTH };
    return null;
  }
  return {
    providerInfo(provider) { return { id: provider, name: 'TeleAgent direct' }; },
    providerRetryPolicy() { return undefined; },
    imageRequestPricing() { return undefined; },
    imageRequestTarget(_provider, _model, image) { return { width: image.width, height: image.height, maxBytes: image.bytes }; },
    async prepareCall(provider, model, signal) {
      return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) };
    },
    async listModels(provider) {
      if (controller.status().state !== 'connected') return [];
      if (dynamicModels) {
        const infos = (await dynamicModels()).map(({ info }) => ({ ...info, provider }));
        if (infos.length > 0) return infos;
      }
      return MODEL_IDS.map(id => ({ ...MODEL_INFO[id], provider }));
    },
    async resolveModel(provider, model) {
      const info = await modelInfoFor(model);
      if (!info) throw new Error(`Unknown TeleAgent model: ${model}`);
      if (controller.status().state !== 'connected') throw new Error('TeleAgent account is not connected');
      // A user-selected tier (config contextLength) beats the catalog value:
      // it is an explicit choice and the server accepts more than it declares
      // (845K was accepted against a declared 400K). Without an explicit
      // choice, each model uses its own catalog context.
      // The catalog context is used verbatim: 1024000 (xing4.1) is NOT one of
      // the five user tiers, so tier validation must not touch it — only the
      // user's own config goes through resolveContextLength.
      const modelContext = contextLength !== undefined ? contextWindow : (Math.max(0, Math.trunc(info.catalogContext)) || DEFAULT_CONTEXT_LENGTH);
      return { ...info, provider, context: { contextWindow: modelContext }, defaultMaxTokens: info.catalogOutput };
    },
    stream(options) { return this.generate(options); },
    async *generate(options) {
      if (options.provider !== PROVIDER) throw new Error('Unknown TeleAgent route');
      if (!(await modelInfoFor(options.model))) throw new Error('Unknown TeleAgent route');
      if (options.reasoningEffort !== undefined) throw new Error('TeleAgent direct route does not expose reasoning effort controls');
      const requestHeaders = attributionHeaders();
      if (!requestHeaders || typeof requestHeaders !== 'object') throw new Error('Harness attribution headers unavailable');
      const client = createClient({ authProvider: () => controller.getCredential(), headers: requestHeaders });
      const cloudOptions = {
        model: options.model,
        messages: toCloudMessages(options),
        tools: toCloudTools(options.tools),
        maxTokens: options.maxTokens ?? (await modelInfoFor(options.model))?.catalogOutput ?? DEFAULT_MAX_TOKENS,
        temperature: options.temperature,
        stop: options.stop,
        signal: options.signal,
      };
      let text = '', reasoning = '', textIndex, reasoningIndex;
      const calls = new Map();
      let usage, nativeFinish, sawFinish = false;
      try {
        for await (const chunk of client.stream(cloudOptions)) {
          const choice = chunk?.choices?.[0];
          const delta = choice?.delta || {};
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            if (reasoningIndex === undefined) { reasoningIndex = calls.size; yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }; }
            reasoning += delta.reasoning_content;
            yield { type: 'reasoning-delta', index: reasoningIndex, text: delta.reasoning_content };
          }
          if (typeof delta.content === 'string' && delta.content) {
            if (textIndex === undefined) { textIndex = (reasoningIndex === undefined ? 0 : 1) + calls.size; yield { type: 'block-start', index: textIndex, blockType: 'text' }; }
            text += delta.content;
            yield { type: 'text-delta', index: textIndex, text: delta.content };
          }
          for (const part of delta.tool_calls || []) {
            const slot = Number.isInteger(part.index) ? part.index : calls.size;
            let call = calls.get(slot);
            if (!call) {
              call = { index: (reasoningIndex === undefined ? 0 : 1) + (textIndex === undefined ? 0 : 1) + calls.size, id: String(part.id || `call-${slot}`), name: part.function?.name || '', arguments: '' };
              calls.set(slot, call);
              yield { type: 'block-start', index: call.index, blockType: 'tool-call' };
            }
            if (part.id) call.id = String(part.id);
            if (part.function?.name) {
              // Non-standard cloud backends re-send the full tool name on every delta;
              // only append when the incoming fragment is a genuine continuation shard.
              const incoming = part.function.name;
              if (call.name === '' || incoming.startsWith(call.name)) call.name = incoming;
              else if (call.name.startsWith(incoming)) { /* shorter re-send: keep current */ }
              else call.name += incoming;
            }
            const args = typeof part.function?.arguments === 'string' ? part.function.arguments : '';
            call.arguments += args;
            // Emit the deduplicated name (assembler uses overwrite semantics for delta names).
            yield { type: 'tool-call-delta', index: call.index, id: call.id, ...(part.function?.name ? { name: call.name } : {}), argumentsDelta: args };
          }
          if (chunk.usage) usage = usageOf(chunk.usage) || usage;
          if (choice?.finish_reason) { nativeFinish = choice.finish_reason; sawFinish = true; }
        }
        if (!sawFinish) throw new Error('TeleAgent stream ended without a finish reason');
        if (reasoningIndex !== undefined) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoning } };
        if (textIndex !== undefined) yield { type: 'block-end', index: textIndex, block: { type: 'text', text } };
        for (const call of calls.values()) yield { type: 'block-end', index: call.index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments } };
        if (usage) yield { type: 'usage', usage };
        yield { type: 'finish', reason: finishReason(nativeFinish), replayState: { response: { finishReason: nativeFinish } } };
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason ?? error;
        onWarning(error);
        throw error;
      }
    },
  };
}
