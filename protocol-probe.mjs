import { pathToFileURL } from 'node:url';
import { readLocalCredential } from './bridge.mjs';
import { createCloudClient } from './cloud-client.mjs';

const timeout = ms => AbortSignal.timeout(ms);
const summarizeUsage = usage => Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens'].flatMap(key => Number.isSafeInteger(usage?.[key]) ? [[key, usage[key]]] : []));

async function streamProbe(client) {
  const started = Date.now(); let firstAt, chunks = 0, finish = null, usage = {};
  for await (const chunk of client.stream({ model: 'chat-flash', messages: [{ role: 'user', content: '请只回复：收到' }], maxTokens: 1024, signal: timeout(120000) })) {
    chunks++; firstAt ??= Date.now(); usage = { ...usage, ...summarizeUsage(chunk.usage) };
    for (const choice of chunk.choices ?? []) if (choice.finish_reason) finish = choice.finish_reason;
  }
  return { succeeded: chunks > 0 && !!finish, chunks, firstChunkMs: firstAt ? firstAt - started : null, finish, usage };
}

async function multiTurnProbe(client) {
  const result = await client.complete({ model: 'chat-flash', maxTokens: 1024, signal: timeout(120000), messages: [
    { role: 'user', content: '记住暗号是蓝鲸。只回复：记住了' },
    { role: 'assistant', content: '记住了' },
    { role: 'user', content: '暗号是什么？只回复暗号。' },
  ] });
  const message = result.choices?.[0]?.message;
  return { succeeded: message?.role === 'assistant' && typeof message.content === 'string' && message.content.includes('蓝鲸'), finish: result.choices?.[0]?.finish_reason ?? null, usage: summarizeUsage(result.usage) };
}

async function toolProbe(client) {
  const tools = [{ type: 'function', function: { name: 'echo_probe', description: 'Return a supplied value without side effects', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } } }];
  const first = await client.complete({ model: 'chat-flash', maxTokens: 1024, tools, toolChoice: { type: 'function', function: { name: 'echo_probe' } }, signal: timeout(120000), messages: [{ role: 'user', content: '调用 echo_probe，value 必须是 ok；不要直接回答。' }] });
  const assistant = first.choices?.[0]?.message, call = assistant?.tool_calls?.[0];
  if (assistant?.role !== 'assistant' || call?.function?.name !== 'echo_probe' || !call.id) return { succeeded: false, stage: 'tool-call' };
  let args; try { args = JSON.parse(call.function.arguments); } catch { return { succeeded: false, stage: 'tool-arguments' }; }
  if (args?.value !== 'ok') return { succeeded: false, stage: 'tool-arguments' };
  const second = await client.complete({ model: 'chat-flash', maxTokens: 1024, tools, signal: timeout(120000), messages: [
    { role: 'user', content: '调用 echo_probe，value 必须是 ok；不要直接回答。' }, assistant,
    { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ value: 'ok' }) },
  ] });
  const message = second.choices?.[0]?.message;
  return { succeeded: message?.role === 'assistant' && typeof message.content === 'string' && message.content.length > 0, finish: second.choices?.[0]?.finish_reason ?? null, usage: summarizeUsage(second.usage) };
}

export async function runProtocolProbe({ authProvider = readLocalCredential } = {}) {
  const client = createCloudClient({ authProvider });
  const stream = await streamProbe(client);
  const multiTurn = await multiTurnProbe(client);
  const tool = await toolProbe(client);
  return { probe: 'ta-cloud-transport', model: 'chat-flash', requests: 4, succeeded: stream.succeeded && multiTurn.succeeded && tool.succeeded, stream, multiTurn, tool };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--run') console.log(JSON.stringify({ probe: 'ta-cloud-transport', requested: false, note: 'Use --run for the authorized bounded own-account probe.' }));
  else try { const result = await runProtocolProbe(); console.log(JSON.stringify(result)); if (!result.succeeded) process.exitCode = 1; }
  catch (error) {
    const keychain = /Keychain/.test(error?.message);
    console.error(JSON.stringify({ probe: 'ta-cloud-transport', succeeded: false, stage: keychain ? 'keychain-authorization' : 'request-or-protocol', ...(error?.code !== undefined ? { code: error.code } : {}), ...(error?.status !== undefined ? { status: error.status } : {}), ...(keychain ? { action: 'Run from a user-controlled terminal and approve TeleAgent Safe Storage access; never paste credentials.' } : {}) }));
    process.exitCode = 1;
  }
}
