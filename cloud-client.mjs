import https from 'node:https';
import { readAsarFile, readAsarDirectory } from './bridge.mjs';
import { cloudHeaders } from './cloud-signing.mjs';
import { osTypeHeader, resolveTeleagentArchive } from './platform.mjs';

const ORIGIN = 'https://agent.teleai.com.cn';
const TARGET = '/superCowork/sapi/api/v1/chat/completions';
const MODELS = new Set(['chat-flash', 'chat-pro', 'chat-flagship']);
// TeleAgent ships a versioned bundle name; the hash changes on every release.
const RUNTIME_CHUNK = /^main-runtime-[^/]*\.js$/;
// Declared minimum; newer 3.x builds are accepted because the probe verifies the
// routing key itself instead of trusting a hard-coded version number.
const MIN_APP_VERSION = [3, 1, 1];

export class CloudError extends Error {
  constructor(message, { code, status } = {}) {
    super(message);
    this.name = 'CloudError';
    if (code !== undefined) this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** Compare a dotted TeleAgent version against the supported minimum.
 * @param {string} version Manifest version.
 * @returns {boolean} True when the version is at or above the minimum 3.x line.
 */
function versionSupported(version) {
  const parts = String(version).split('.').slice(0, 3).map(part => Number.parseInt(part, 10));
  if (parts.length < 3 || parts.some(part => !Number.isFinite(part))) return false;
  for (let index = 0; index < 3; index++) {
    if (parts[index] > MIN_APP_VERSION[index]) return true;
    if (parts[index] < MIN_APP_VERSION[index]) return false;
  }
  return true;
}

/** Locate the bootstrap chunk holding the NewApi routing block.
 * The file name carries a build hash, so it is discovered instead of hard-coded.
 * @param {string} archive Absolute app.asar path.
 * @returns {Promise<string>} Archive-relative path of the runtime chunk.
 * @throws When no matching chunk exists.
 */
async function findRuntimeChunk(archive) {
  const names = await readAsarDirectory(archive, 'dist-electron');
  const chunk = names.find(name => RUNTIME_CHUNK.test(name));
  if (!chunk) throw new Error('TeleAgent runtime chunk not found');
  return `dist-electron/${chunk}`;
}

export async function readCloudMetadata({ archive, env = process.env } = {}) {
  let resolved, pkg, bootstrap;
  try {
    resolved = archive || await resolveTeleagentArchive({ env });
    pkg = JSON.parse(await readAsarFile(resolved, 'package.json'));
    bootstrap = await readAsarFile(resolved, await findRuntimeChunk(resolved));
  } catch (cause) {
    // Archive metadata is public application content, never a credential, so the
    // reason is safe to surface: it tells an outdated or relocated install apart
    // from a broken archive instead of collapsing every case into one message.
    const reason = typeof cause?.message === 'string' ? cause.message.replace(/\s+/g, ' ').slice(0, 200) : '';
    throw new CloudError(reason ? `Installed TeleAgent metadata is unavailable: ${reason}` : 'Installed TeleAgent metadata is unavailable');
  }
  if (!versionSupported(pkg.version)) throw new CloudError(`Installed TeleAgent version ${pkg.version} is unsupported; 3.1.1 or newer is required`);
  const applicationKey = bootstrap.match(/NewApi:[\s\S]{0,400}?apiKey:\s*"([^"]+)"/)?.[1];
  if (!applicationKey || /[\r\n]/.test(applicationKey)) throw new CloudError('Application routing metadata is unavailable');
  return { appVersion: pkg.version, applicationKey };
}

function safeCode(root) {
  const code = root?.code ?? root?.error?.code ?? root?.data?.code ?? root?.data?.error?.code;
  return typeof code === 'number' || /^[A-Za-z0-9_.-]{1,40}$/.test(String(code ?? '')) ? code : undefined;
}

function businessError(root) {
  if (!root || typeof root !== 'object') return false;
  const payload = root.data && typeof root.data === 'object' ? root.data : root;
  return !!(root.error || payload.error || root.success === false || payload.success === false ||
    (root.code !== undefined && ![0, 200, '0', '200'].includes(root.code)) ||
    (payload.code !== undefined && ![0, 200, '0', '200'].includes(payload.code)));
}

function unwrap(root) {
  return root?.data && typeof root.data === 'object' && !Array.isArray(root.data) ? root.data : root;
}

/** Resolve the allowed model set for one request: the injected live catalog
 * first, the frozen snapshot as offline fallback.
 * @param {Set<string>|Function} allowedModels Static set or async () => iterable.
 * @returns {Promise<Set<string>>}
 */
async function effectiveModels(allowedModels) {
  const resolved = typeof allowedModels === 'function' ? await allowedModels() : allowedModels;
  return resolved && typeof resolved[Symbol.iterator] === 'function' && [...resolved].length > 0 ? new Set(resolved) : MODELS;
}

async function bodyFrom(options, stream, models) {
  if (!options || typeof options !== 'object') throw new CloudError('Request options are required');
  if (!models.has(options.model)) throw new CloudError('Unsupported cloud model');
  if (!Array.isArray(options.messages) || options.messages.length === 0) throw new CloudError('Messages are required');
  const out = { model: options.model, messages: options.messages, stream };
  const fields = [['tools', 'tools'], ['toolChoice', 'tool_choice'], ['tool_choice', 'tool_choice'],
    ['maxTokens', 'max_tokens'], ['max_tokens', 'max_tokens'], ['temperature', 'temperature'], ['stop', 'stop']];
  for (const [input, output] of fields) if (options[input] !== undefined && out[output] === undefined) out[output] = options[input];
  return Buffer.from(JSON.stringify(out));
}

async function parseJsonResponse(response) {
  let root;
  try { root = JSON.parse(await response.text()); }
  catch { throw new CloudError(response.ok ? 'Cloud returned invalid JSON' : 'Cloud request failed', { status: response.status }); }
  if (!response.ok || businessError(root)) throw new CloudError(response.ok ? 'Cloud rejected the request' : 'Cloud request failed', { status: response.status, code: safeCode(root) });
  const payload = unwrap(root);
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.choices)) throw new CloudError('Cloud returned an invalid completion', { status: response.status });
  return payload;
}

async function* parseSse(response, signal) {
  if (!response.ok) {
    let root;
    try { root = JSON.parse(await response.text()); } catch {}
    throw new CloudError('Cloud request failed', { status: response.status, code: safeCode(root) });
  }
  if (!response.body?.getReader) throw new CloudError('Cloud returned no event stream', { status: response.status });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', dataLines = [], finished = false, doneMarker = false;
  function processEvent() {
    if (!dataLines.length) return null;
    const data = dataLines.join('\n'); dataLines = [];
    if (data === '[DONE]') { doneMarker = true; return null; }
    let root;
    try { root = JSON.parse(data); } catch { throw new CloudError('Cloud returned an invalid event', { status: response.status }); }
    if (businessError(root)) throw new CloudError('Cloud rejected the request', { status: response.status, code: safeCode(root) });
    const payload = unwrap(root);
    if (!payload || typeof payload !== 'object') throw new CloudError('Cloud returned an invalid event', { status: response.status });
    if (Array.isArray(payload.choices) && payload.choices.some(choice => choice?.finish_reason !== null && choice?.finish_reason !== undefined)) finished = true;
    if (!Array.isArray(payload.choices) && !payload.usage) throw new CloudError('Cloud returned an invalid event', { status: response.status });
    return payload;
  }
  const consumeLine = line => {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '') return processEvent();
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    return null;
  };
  try {
    while (!doneMarker) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const item = consumeLine(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        if (item) yield item;
        if (doneMarker) break;
      }
    }
    if (!doneMarker) {
      buffer += decoder.decode();
      if (buffer) { const item = consumeLine(buffer); if (item) yield item; }
      const item = processEvent(); if (item) yield item;
    }
    if (!finished) throw new CloudError('Cloud stream ended before completion', { status: response.status });
  } finally {
    try { await reader.cancel(); } catch {}
    try { reader.releaseLock(); } catch {}
  }
}

// The DSH Host may install a global undici dispatcher (dsh-http-proxy) that routes
// every `fetch` through a local LLM-signing proxy; that proxy rejects unrelated
// traffic (403 bili_resign_unavailable). node:https bypasses undici entirely and
// matches the verified direct-connection behavior.
export function httpsFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return; }
    const abort = () => req.destroy(new DOMException('Aborted', 'AbortError'));
    const onAbort = () => abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const req = https.request(url, { method, headers }, res => {
      let done = false; let streamError = null; const queue = []; let wake = null;
      const reader = {
        async read() {
          for (;;) {
            if (queue.length) return { value: queue.shift(), done: false };
            if (streamError) { if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError'); throw streamError; }
            if (done) return { value: undefined, done: true };
            await new Promise(resolveWake => { wake = resolveWake; });
          }
        },
        async cancel() { res.destroy(); },
        releaseLock() {},
      };
      res.on('data', chunk => { queue.push(chunk); const w = wake; wake = null; w?.(); });
      res.on('end', () => { done = true; const w = wake; wake = null; w?.(); });
      res.on('error', error => { streamError = error; const w = wake; wake = null; w?.(); });
      res.on('aborted', () => { streamError = streamError ?? new Error('response aborted'); const w = wake; wake = null; w?.(); });
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        async text() { const chunks = []; for (;;) { const { value, done: ended } = await reader.read(); if (ended) break; chunks.push(value); } return Buffer.concat(chunks).toString('utf8'); },
        body: { getReader: () => reader },
      });
    });
    req.on('error', error => { if (signal) signal.removeEventListener('abort', onAbort); if (signal?.aborted) reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); else reject(error); });
    if (body) req.write(body);
    req.end();
  });
}

export function createCloudClient({ authProvider, metadataProvider, fetchImpl = httpsFetch, headers = {}, env = process.env, allowedModels } = {}) {
  const readMetadata = metadataProvider || (options => readCloudMetadata({ ...options, env }));
  if (typeof authProvider !== 'function') throw new TypeError('authProvider is required');
  if (typeof readMetadata !== 'function' || typeof fetchImpl !== 'function') throw new TypeError('Invalid cloud client provider');
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) throw new TypeError('headers must be an object');
  async function request(options, stream) {
    const [auth, metadata] = await Promise.all([authProvider(), readMetadata()]);
    const body = await bodyFrom(options, stream, await effectiveModels(allowedModels));
    const wireHeaders = {
      ...headers,
      'Content-Type': 'application/json', Authorization: `Bearer ${metadata.applicationKey}`,
      'X-Route-Target': 'ops-gateway', 'X-OS-Type': osTypeHeader(),
      ...cloudHeaders({ ...auth, method: 'POST', target: TARGET, body, appVersion: metadata.appVersion }),
    };
    try {
      return await fetchImpl(ORIGIN + TARGET, { method: 'POST', redirect: 'error', headers: wireHeaders, body, signal: options?.signal });
    } catch (error) {
      if (options?.signal?.aborted || error?.name === 'AbortError') throw error;
      throw new CloudError('Cloud network request failed');
    }
  }
  return {
    async complete(options) { return parseJsonResponse(await request(options, false)); },
    async *stream(options) { yield* parseSse(await request(options, true), options?.signal); },
  };
}
