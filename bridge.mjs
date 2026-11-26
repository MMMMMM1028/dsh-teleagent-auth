import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import archiveFS from './archive-fs.mjs';
import { teleagentDataRoot, resolveTeleagentArchive } from './platform.mjs';
const execFileAsync = promisify(execFile);
const MODELS = ['chat-pro', 'chat-flagship', 'chat-flash'];

export function decodeCredential(encryptedToken, password) {
  const blob = Buffer.from(encryptedToken, 'base64');
  if (blob.subarray(0, 3).toString() !== 'v10') throw new Error('Unsupported TeleAgent credential encryption');
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const cipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 32));
  const plain = Buffer.concat([cipher.update(blob.subarray(3)), cipher.final()]).toString();
  return extractJwt(plain);
}

export async function readAsarFile(archive, name) {
  const file = await archiveFS.open(archive, 'r');
  try {
    const prefix = Buffer.alloc(16); await file.read(prefix, 0, 16, 0);
    const size = prefix.readUInt32LE(12);
    if (size > 32 * 1024 * 1024) throw new Error('ASAR header too large');
    const header = Buffer.alloc(size); await file.read(header, 0, size, 16);
    let entry = JSON.parse(header.toString());
    for (const part of name.split('/')) entry = entry.files?.[part];
    if (!entry || entry.unpacked || entry.link) throw new Error('Required TeleAgent archive entry is unavailable');
    const count = Number(entry.size);
    if (!Number.isSafeInteger(count) || count > 16 * 1024 * 1024) throw new Error('ASAR entry too large');
    const result = Buffer.alloc(count);
    await file.read(result, 0, count, 8 + prefix.readUInt32LE(4) + Number(entry.offset));
    return result.toString();
  } finally { await file.close(); }
}

/** List the entry names of one directory inside an asar archive.
 * @param {string} archive Absolute archive path.
 * @param {string} name Archive-relative directory path.
 * @returns {Promise<string[]>} Entry names; empty when the directory is absent.
 */
export async function readAsarDirectory(archive, name) {
  const file = await archiveFS.open(archive, 'r');
  try {
    const prefix = Buffer.alloc(16); await file.read(prefix, 0, 16, 0);
    const size = prefix.readUInt32LE(12);
    if (size > 32 * 1024 * 1024) throw new Error('ASAR header too large');
    const header = Buffer.alloc(size); await file.read(header, 0, size, 16);
    let entry = JSON.parse(header.toString());
    for (const part of name.split('/')) entry = entry.files?.[part];
    if (!entry?.files) return [];
    return Object.keys(entry.files);
  } finally { await file.close(); }
}

export function textPrompt(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new Error('messages must be a nonempty array');
  return messages.map(message => {
    if (!['system', 'developer', 'user', 'assistant'].includes(message.role) || message.tool_calls) throw new Error('Only text conversation roles are supported');
    let text = message.content;
    if (Array.isArray(text)) {
      if (text.some(part => part.type !== 'text' || typeof part.text !== 'string')) throw new Error('Images and other non-text inputs are unsupported');
      text = text.map(part => part.text).join('\n');
    }
    if (typeof text !== 'string') throw new Error('Message content must be text');
    return `[${message.role}]\n${text}`;
  }).join('\n\n') + '\n\n[assistant]\nAnswer the conversation above. Do not call tools.';
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function encryptAuth(auth, sessionKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(sessionKey).digest(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(auth)), cipher.final()]);
  return JSON.stringify({ version: 'v1', iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') });
}
function signature(key, method, target) {
  const timestamp = String(Date.now()), nonce = crypto.randomBytes(12).toString('hex');
  return { 'Content-Type': 'application/json', 'X-SA-Sign-Version': 'local-v1', 'X-SA-Timestamp': timestamp, 'X-SA-Nonce': nonce,
    'X-SA-Signature': crypto.createHmac('sha256', key).update(['local-v1', method, target, timestamp, nonce].join('\n')).digest('base64url') };
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function json(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); }

export function credentialInfo(token) {
  try {
    const parts = String(token).split('.');
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (parts.length !== 3 || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) throw new Error();
    const id = String(claims.accountId || claims.userId || claims.sub || '');
    return { label: id ? `${id.slice(0, 3)}…${id.slice(-4)}` : 'TeleAgent', expiresAt: claims.exp * 1000 };
  } catch { throw new Error('TeleAgent login expired or invalid; sign in again in TeleAgent'); }
}

// Invoked only by an explicit Connect action. Password is never persisted or returned.
export async function readLocalCredential({ home = os.homedir(), env = process.env } = {}) {
  const root = teleagentDataRoot({ home, env });
  const owner = JSON.parse(await fs.readFile(path.join(root, 'current-owner.json'), 'utf8'));
  if (!/^v1_[a-zA-Z0-9_-]+$/.test(owner.ownerDir)) throw new Error('Unexpected TeleAgent account directory');
  const meta = JSON.parse(await fs.readFile(path.join(root, 'app-auth/device-meta.json'), 'utf8'));
  if (typeof meta.deviceId !== 'string' || typeof meta.installId !== 'string') throw new Error('TeleAgent device metadata unavailable');
  const stored = JSON.parse(await fs.readFile(path.join(root, 'users', owner.ownerDir, 'app-auth/token.json'), 'utf8'));
  if (stored?.scheme !== 'safe_storage' || typeof stored.encryptedToken !== 'string') throw new Error('Unsupported TeleAgent credential storage scheme');
  const token = await decodeSafeStorage(stored.encryptedToken, { root, env });
  credentialInfo(token);
  return { token, deviceId: meta.deviceId, installId: meta.installId };
}

/** Decrypt a TeleAgent safeStorage blob for the current platform.
 * macOS keeps the OSCrypt password in Keychain; Windows keeps a DPAPI-wrapped
 * AES-256-GCM key in Local State.
 * @param {string} encryptedToken Base64 safeStorage payload.
 * @param {{root: string, env?: NodeJS.ProcessEnv}} context TeleAgent data root.
 * @returns {Promise<string>} The login JWT.
 */
async function decodeSafeStorage(encryptedToken, { root, env = process.env }) {
  if (process.platform === 'darwin') {
    let password;
    try {
      const { stdout } = await execFileAsync('/usr/bin/security', ['find-generic-password', '-s', 'TeleAgent Safe Storage', '-w'], { timeout: 60000 });
      password = stdout.trim();
    } catch { throw new Error('macOS Keychain did not authorize TeleAgent credential access. Automatic import is unverified; no bridge was started.'); }
    return decodeCredential(encryptedToken, password);
  }
  if (process.platform === 'win32') return decodeWindowsCredential(encryptedToken, { root, env });
  throw new Error(`TeleAgent credential import is not supported on ${process.platform}`);
}

/** Decrypt a Windows safeStorage blob (AES-256-GCM, DPAPI-wrapped key).
 * @param {string} encryptedToken Base64 safeStorage payload.
 * @param {{root: string, env?: NodeJS.ProcessEnv}} context TeleAgent data root.
 * @returns {Promise<string>} The login JWT.
 */
async function decodeWindowsCredential(encryptedToken, { root }) {
  const key = await readWindowsStorageKey(root);
  return decodeWindowsV10(encryptedToken, key);
}

/** Read and unwrap the DPAPI-protected OSCrypt key from TeleAgent's Local State.
 * @param {string} root TeleAgent data root.
 * @returns {Promise<Buffer>} 32-byte AES key used by AES-256-GCM.
 */
async function readWindowsStorageKey(root) {
  let state;
  try {
    state = JSON.parse(await fs.readFile(path.join(root, 'Local State'), 'utf8'));
  } catch { throw new Error('TeleAgent storage key was not found; sign in to TeleAgent first'); }
  const encoded = state?.os_crypt?.encrypted_key;
  if (typeof encoded !== 'string' || !encoded) throw new Error('TeleAgent storage key is unavailable');
  const wrapped = Buffer.from(encoded, 'base64');
  if (wrapped.subarray(0, 5).toString() !== 'DPAPI') throw new Error('Unsupported TeleAgent storage key wrapping');
  return unprotectWithDpapi(wrapped.subarray(5));
}

/** Unwrap DPAPI-protected bytes through PowerShell's ProtectedData.
 * The payload crosses the process boundary as base64 on standard input so no
 * secret appears in a command line or an environment variable.
 * @param {Buffer} data DPAPI blob.
 * @returns {Promise<Buffer>} Unprotected bytes.
 */
async function unprotectWithDpapi(data) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    '$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($p))',
  ].join('; ');
  let stdout;
  try {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 60000,
    });
    child.stdin.end(data.toString('base64'));
    stdout = await new Promise((resolve, reject) => {
      let out = '', err = '';
      child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { out += chunk; });
      child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { err += chunk; });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`DPAPI unprotect failed (${code})${err ? ': ' + err.slice(0, 200) : ''}`)));
    });
  } catch (error) {
    if (error?.message?.startsWith('DPAPI unprotect failed')) throw error;
    throw new Error('DPAPI unprotect failed; Windows credential access was not authorized');
  }
  const key = Buffer.from(stdout.trim(), 'base64');
  if (key.length !== 32) throw new Error('Unexpected TeleAgent storage key length');
  return key;
}

/** Decrypt a Chromium v10 AES-256-GCM blob with an explicit key.
 * @param {string} encryptedToken Base64 payload.
 * @param {Buffer} key 32-byte key.
 * @returns {string} The login JWT.
 */
export function decodeWindowsV10(encryptedToken, key) {
  const blob = Buffer.from(encryptedToken, 'base64');
  if (blob.subarray(0, 3).toString() !== 'v10') throw new Error('Unsupported TeleAgent credential encryption');
  if (blob.length < 3 + 12 + 16) throw new Error('TeleAgent credential blob is truncated');
  const nonce = blob.subarray(3, 15);
  const tag = blob.subarray(blob.length - 16);
  const ciphertext = blob.subarray(15, blob.length - 16);
  let plain;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString();
  } catch { throw new Error('TeleAgent credential could not be decrypted; the stored login may be stale'); }
  return extractJwt(plain);
}

/** Extract and validate the JWT embedded in decrypted credential text.
 * @param {string} plain Decrypted payload.
 * @returns {string} The validated login JWT.
 */
function extractJwt(plain) {
  const start = plain.indexOf('eyJ');
  if (start < 0) throw new Error('TeleAgent credential contains no JWT');
  const token = plain.slice(start);
  const parts = token.split('.');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  if (parts.length !== 3 || !header.alg || !Number.isFinite(claims.exp)) throw new Error('Malformed TeleAgent JWT');
  if (claims.exp * 1000 <= Date.now()) throw new Error('TeleAgent login expired; sign in again in TeleAgent');
  return token;
}

// authProvider is Host-only saved-grant access; tokenProvider remains for explicit integration tests.
export async function startBridge({ dataDir, log = () => {}, authProvider, tokenProvider, home = os.homedir(), env = process.env } = {}) {
  if (process.platform !== 'darwin') throw new Error('The isolated-runtime bridge supports macOS only; the cloud-direct route does not use it');
  if (!dataDir) throw new Error('An isolated dataDir is required');
  let root = path.resolve(dataDir);
  const originalRoot = teleagentDataRoot({ home, env });
  function checkIsolation(candidate) {
    if (candidate === home || candidate === path.parse(candidate).root || candidate === originalRoot || candidate.startsWith(originalRoot + path.sep) || originalRoot.startsWith(candidate + path.sep)) throw new Error('dataDir must be isolated from the original TeleAgent account directory');
  }
  checkIsolation(root);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  root = await fs.realpath(root); checkIsolation(root); await fs.chmod(root, 0o700);
  const auth = authProvider ? await authProvider() : tokenProvider
    ? { token: await tokenProvider(), ...JSON.parse(await fs.readFile(path.join(originalRoot, 'app-auth/device-meta.json'), 'utf8')) }
    : await readLocalCredential({ home, env });
  const { token, deviceId, installId } = auth;
  credentialInfo(token);
  if (typeof deviceId !== 'string' || typeof installId !== 'string') throw new Error('TeleAgent device metadata unavailable');
  const archive = await resolveTeleagentArchive({ env });
  const pkg = JSON.parse(await readAsarFile(archive, 'package.json'));
  const chunk = (await readAsarDirectory(archive, 'dist-electron')).find(name => /^main-runtime-[^/]*\.js$/.test(name));
  if (!chunk) throw new Error('Unsupported TeleAgent application version; bridge extraction needs updating');
  const bootstrap = await readAsarFile(archive, `dist-electron/${chunk}`);
  const applicationKey = bootstrap.match(/NewApi:[\s\S]{0,400}?apiKey:\s*"([^"]+)"/)?.[1];
  if (!applicationKey) throw new Error('Unsupported TeleAgent application version; bridge extraction needs updating');
  const runtimePort = await freePort(), sessionKey = crypto.randomBytes(32).toString('base64url');
  const config = { provider: { NewApi: { id: 'new-api', name: '预置模型', options: {
    baseURL: 'https://agent.teleai.com.cn/superCowork/sapi/api/v1', apiKey: applicationKey, headers: { 'X-Route-Target': 'ops-gateway' }, useSuperAgentAuth: true },
    models: Object.fromEntries(MODELS.map(id => [id, { id, name: id, limit: { context: 400000, output: 65536 }, tool_call: true }])) } },
    enabled_providers: ['NewApi'], model: 'NewApi/chat-pro', autoupdate: false, lsp: false, formatter: false, mcp: {}, permission: { '*': 'deny' } };
  const runtimeEnv = { HOME: home, PATH: process.env.PATH || '/usr/bin:/bin', TMPDIR: os.tmpdir(), SERVER_PORT: String(runtimePort),
    XDG_DATA_HOME: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'config'), XDG_CACHE_HOME: path.join(root, 'cache'),
    SUPER_AGENT_APP_DATA_DIR: path.join(root, 'data'), SUPER_AGENT_APP_CONFIG_DIR: path.join(root, 'config'),
    SUPER_AGENT_LOCAL_SESSION_KEY: sessionKey, SUPER_AGENT_AUTH_STATE: encryptAuth({ token, deviceId, installId }, sessionKey), SUPER_AGENT_APP_VERSION: pkg.version,
    OPENCODE_CLIENT: 'desktop', OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' };
  const payload = Buffer.from(JSON.stringify(runtimeEnv)), prefix = Buffer.alloc(4); prefix.writeUInt32BE(payload.length);
  const child = spawn(path.join(originalRoot, 'runtimes/super-agent-code/bin/TeleAgent'), [], {
    cwd: root, env: { HOME: home, PATH: runtimeEnv.PATH, TMPDIR: runtimeEnv.TMPDIR }, stdio: ['pipe', 'ignore', 'ignore'] });
  let exited = false, spawnError;
  child.on('error', error => { spawnError = error; }); child.on('exit', () => { exited = true; });
  child.stdin.on('error', () => {}); child.stdin.end(Buffer.concat([prefix, payload]));
  async function call(method, target, body, timeout = 180000) {
    if (exited || spawnError) throw new Error('TeleAgent isolated runtime stopped');
    const response = await fetch(`http://127.0.0.1:${runtimePort}${target}`, { method, headers: signature(sessionKey, method, target),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeout) });
    const data = await response.json();
    if (!response.ok) throw new Error(`TeleAgent runtime returned HTTP ${response.status}`);
    return data;
  }
  let gateway, closed = false;
  async function close() {
    if (closed) return; closed = true;
    if (gateway) { gateway.closeAllConnections(); await new Promise(resolve => gateway.close(resolve)); }
    if (!exited) { child.kill('SIGTERM'); for (let i = 0; i < 60 && !exited; i++) await delay(100); if (!exited) child.kill('SIGKILL'); }
  }
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      if (spawnError) throw new Error('Unable to start installed TeleAgent runtime');
      if (exited) throw new Error('Installed TeleAgent runtime exited during startup');
      try { await call('GET', '/global/health', undefined, 1000); ready = true; break; } catch { await delay(200); }
    }
    if (!ready) throw new Error('TeleAgent runtime readiness deadline exceeded');
    const apiKey = crypto.randomBytes(32).toString('base64url');
    let busy = false;
    gateway = http.createServer(async (req, res) => {
      if (req.headers.origin || req.headers.authorization !== `Bearer ${apiKey}`) return json(res, 401, { error: { message: 'Unauthorized' } });
      if (exited || spawnError) return json(res, 503, { error: { message: 'TeleAgent isolated runtime stopped; reconnect in settings' } });
      try { credentialInfo(token); } catch { return json(res, 401, { error: { message: 'TeleAgent login expired; reconnect in settings' } }); }
      if (req.method === 'GET' && req.url === '/v1/models') return json(res, 200, { object: 'list', data: MODELS.map(id => ({ id, object: 'model', owned_by: 'teleagent' })) });
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(res, 404, { error: { message: 'Not found' } });
      if (busy) return json(res, 429, { error: { message: 'Prototype supports one request at a time' } });
      busy = true; let session;
      try {
        let bytes = 0; const chunks = [];
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 1024 * 1024) throw new Error('Request exceeds 1 MiB'); chunks.push(chunk); }
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (!MODELS.includes(body.model)) throw new Error('Unsupported model');
        if (body.tools?.length || body.functions?.length || body.tool_choice || body.response_format) throw new Error('This prototype supports plain text only, not tools or structured outputs');
        const prompt = textPrompt(body.messages);
        const created = await call('POST', '/session', { title: 'DSH text bridge' }, 5000);
        session = created.id || created.data?.id;
        if (!session) throw new Error('Runtime returned no session id');
        const reply = await call('POST', `/session/${session}/message`, { model: { providerID: 'NewApi', modelID: body.model }, parts: [{ type: 'text', text: prompt }] });
        let result = reply.data || reply;
        if (!result.parts) {
          const messages = await call('GET', `/session/${session}/message`, undefined, 5000);
          const items = Array.isArray(messages) ? messages : messages.data;
          result = items?.filter(item => item.info?.role === 'assistant').at(-1);
        }
        if (result?.info?.error) throw new Error('TeleAgent model reported an error');
        const text = result?.parts?.filter(part => part.type === 'text').map(part => part.text).join('');
        if (!text) throw new Error('Runtime returned no assistant text');
        const id = `chatcmpl-${crypto.randomUUID()}`, createdAt = Math.floor(Date.now() / 1000);
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: createdAt, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
          res.end(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: createdAt, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
        } else json(res, 200, { id, object: 'chat.completion', created: createdAt, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
      } catch (error) { if (!res.headersSent) json(res, 502, { error: { message: error instanceof SyntaxError ? 'Invalid JSON request' : error.message } }); else res.end(); }
      finally { if (session) await call('DELETE', `/session/${session}`, undefined, 5000).catch(() => {}); busy = false; }
    });
    await new Promise((resolve, reject) => { gateway.once('error', reject); gateway.listen(0, '127.0.0.1', resolve); });
    log('TeleAgent isolated text bridge ready');
    return { url: `http://127.0.0.1:${gateway.address().port}/v1`, apiKey, close, isAlive: () => !closed && !exited && !spawnError };
  } catch (error) { await close(); throw error; }
}
