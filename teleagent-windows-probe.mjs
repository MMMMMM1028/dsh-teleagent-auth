// TeleAgent Windows 端到端探针 / Windows end-to-end probe
// 干跑（默认）：本地解密凭据并验证 JWT，零网络。
// --run：额外向 agent.teleai.com.cn 发送恰好 1 个 chat-flash 请求（max_tokens 64）。
// 永不输出 token、密钥、签名头或完整回复；回复只报前 20 字符。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import { spawn } from 'node:child_process';

const WIN = process.platform === 'win32';
const argv = process.argv.slice(2);
const flag = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const RUN = argv.includes('--run');
const ORIGIN = 'https://agent.teleai.com.cn';
const TARGET = '/superCowork/sapi/api/v1/chat/completions';

function fail(stage, message, extra = {}) {
  console.log(JSON.stringify({ probe: 'ta-windows-e2e', run: RUN, succeeded: false, stage, message: String(message).slice(0, 160), ...extra }));
  process.exit(1);
}

/** 与插件 cloud-signing.mjs 等价的签名头（可注入 timestamp/nonce 以便比对测试）。 */
export function signedHeaders({ token, installId, deviceId, appVersion, body, timestamp = String(Math.floor(Date.now() / 1000)), nonce = crypto.randomUUID(), osType = 'Windows' }) {
  const domain = 'superagent-auth-v1';
  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest('hex');
  const derivedHex = hmac(token.split('.')[2], [domain, token, installId, timestamp, nonce].join('/'));
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const canonical = [domain, 'POST', TARGET, timestamp, nonce, appVersion, bodyHash].join('\n');
  return {
    'X-Token': token,
    'X-SuperAgent-Timestamp': timestamp,
    'X-SuperAgent-Nonce': nonce,
    ...(deviceId ? { 'X-SuperAgent-Device-Id': deviceId } : {}),
    'X-SuperAgent-Install-Id': installId,
    'X-SuperAgent-Sign-Version': 'v1',
    'X-SuperAgent-Signature': hmac(derivedHex, canonical),
    'X-App-Version': appVersion,
    _osType: osType,
  };
}

async function main() {
  if (!WIN) fail('platform', `此探针仅用于 Windows；当前平台 ${process.platform}（macOS 请用插件的 protocol-probe.mjs）`);

  const root = flag('--data-dir') || process.env.TELEAI_TA_DEVICE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'TeleAgent');

  // 1. 凭据与元数据
  let owner, stored, meta, state;
  try { owner = JSON.parse(await fs.readFile(path.join(root, 'current-owner.json'), 'utf8')); }
  catch (e) { fail('read-credential', `current-owner.json: ${e.code || e.message}`); }
  if (!/^v1_[A-Za-z0-9_-]+$/.test(String(owner.ownerDir ?? ''))) fail('read-credential', 'ownerDir 格式异常');
  try { stored = JSON.parse(await fs.readFile(path.join(root, 'users', owner.ownerDir, 'app-auth', 'token.json'), 'utf8')); }
  catch (e) { fail('read-credential', `token.json: ${e.code || e.message}`); }
  if (stored?.scheme !== 'safe_storage' || typeof stored.encryptedToken !== 'string' || !stored.encryptedToken) fail('read-credential', 'scheme 非 safe_storage 或密文为空');
  try { meta = JSON.parse(await fs.readFile(path.join(root, 'app-auth', 'device-meta.json'), 'utf8')); }
  catch (e) { fail('read-credential', `device-meta.json: ${e.code || e.message}`); }
  if (typeof meta.deviceId !== 'string' || !meta.deviceId || typeof meta.installId !== 'string' || !meta.installId) fail('read-credential', 'deviceId 或 installId 缺失');
  try { state = JSON.parse(await fs.readFile(path.join(root, 'Local State'), 'utf8')); }
  catch (e) { fail('dpapi-key', `Local State: ${e.code || e.message}`); }

  // 2. DPAPI 解出 32 字节 AES key
  const ek = state?.os_crypt?.encrypted_key;
  if (typeof ek !== 'string' || !ek) fail('dpapi-key', 'os_crypt.encrypted_key 缺失（未登录？）');
  const wrapped = Buffer.from(ek, 'base64');
  if (wrapped.subarray(0, 5).toString() !== 'DPAPI') fail('dpapi-key', 'encrypted_key 前缀不是 DPAPI');
  const ps = ['$ErrorActionPreference="Stop"', 'Add-Type -AssemblyName System.Security',
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($p))'].join('; ');
  const dpapi = await new Promise(r => {
    let so = '', se = ''; let c;
    try { c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) { return r({ ok: false, msg: e.message }); }
    c.stdout.on('data', d => so += d); c.stderr.on('data', d => se += d);
    c.on('error', e => r({ ok: false, msg: e.message }));
    c.on('close', code => r({ ok: code === 0, so, msg: code === 0 ? '' : `exit ${code} ${se.slice(0, 200)}` }));
    c.stdin.end(wrapped.subarray(5).toString('base64'));
  });
  if (!dpapi.ok) fail('dpapi-key', `DPAPI 解包失败：${dpapi.msg}`);
  const key = Buffer.from(dpapi.so.trim(), 'base64');
  if (key.length !== 32) fail('dpapi-key', `解出 ${key.length} 字节，期望 32`);

  // 3. AES-256-GCM 解密并验证 JWT
  const blob = Buffer.from(stored.encryptedToken, 'base64');
  if (blob.subarray(0, 3).toString() !== 'v10') fail('decrypt', '密文前缀不是 v10');
  if (blob.length < 3 + 12 + 16) fail('decrypt', '密文过短');
  let plain;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(3, 15));
    d.setAuthTag(blob.subarray(blob.length - 16));
    plain = Buffer.concat([d.update(blob.subarray(15, blob.length - 16)), d.final()]).toString();
  } catch { fail('decrypt', 'AES-256-GCM 解密失败（密钥不匹配或密文已变更）'); }
  const start = plain.indexOf('eyJ');
  if (start < 0) fail('jwt', '解密结果中不含 JWT');
  const token = plain.slice(start);
  const parts = token.split('.');
  if (parts.length !== 3) fail('jwt', 'JWT 不是三段');
  let header, claims;
  try { header = JSON.parse(Buffer.from(parts[0], 'base64url')); claims = JSON.parse(Buffer.from(parts[1], 'base64url')); }
  catch { fail('jwt', 'JWT 段解析失败'); }
  if (!header.alg || !Number.isFinite(claims.exp)) fail('jwt', 'JWT 结构异常（alg/exp 缺失）');
  const daysLeft = (claims.exp * 1000 - Date.now()) / 86400000;
  if (daysLeft <= 0) fail('jwt', '登录已过期，请在 TeleAgent 重新登录后再跑');

  // 4. asar 路由 key
  const cands = [];
  if (flag('--app-dir')) cands.push(flag('--app-dir'));
  if (process.env.TELEAGENT_APP_DIR) cands.push(process.env.TELEAGENT_APP_DIR);
  const l = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const r = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  cands.push(path.join(l, 'Programs', 'TeleAgent'), path.join(l, 'TeleAgent'), path.join(r, 'Programs', 'TeleAgent'));
  for (const b of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.ProgramW6432]) if (b) cands.push(path.join(b, 'TeleAgent'));
  let appRoot = '';
  for (const c of cands) { try { if ((await fs.stat(c)).isDirectory()) { appRoot = c; break; } } catch {} }
  if (!appRoot) fail('app-metadata', `未找到安装目录，可用 --app-dir 指定（已尝试 ${cands.length} 个候选）`);
  const asar = path.join(appRoot, 'resources', 'app.asar');
  const hdr = async () => {
    const f = await fs.open(asar, 'r');
    try {
      const b = Buffer.alloc(16); await f.read(b, 0, 16, 0);
      const n = b.readUInt32LE(12);
      if (n > 32 * 1024 * 1024) throw new Error('header too large');
      const h = Buffer.alloc(n); await f.read(h, 0, n, 16);
      return { h: JSON.parse(h.toString()), base: 8 + b.readUInt32LE(4) };
    } finally { await f.close(); }
  };
  const readF = async name => {
    const { h, base } = await hdr();
    let e = h; for (const p of name.split('/')) e = e.files?.[p];
    if (!e || e.unpacked || e.link) throw new Error(`缺失 ${name}`);
    const f = await fs.open(asar, 'r');
    try { const b = Buffer.alloc(e.size); await f.read(b, 0, e.size, base + Number(e.offset)); return b.toString(); }
    finally { await f.close(); }
  };
  let pkg, appVersion, applicationKey;
  try {
    pkg = JSON.parse(await readF('package.json'));
    appVersion = String(pkg.version ?? '');
    const ents = (await (async () => { const { h } = await hdr(); let e = h; for (const p of 'dist-electron'.split('/')) e = e.files?.[p]; return e?.files ? Object.keys(e.files) : []; })());
    const chunk = ents.find(n => /^main-runtime-[^/]*\.js$/.test(n));
    if (!chunk) throw new Error('运行时 chunk 未找到');
    applicationKey = (await readF(`dist-electron/${chunk}`)).match(/NewApi:[\s\S]{0,400}?apiKey:\s*"([^"]+)"/)?.[1];
    if (!applicationKey) throw new Error('路由 key 未提取');
  } catch (e) { fail('app-metadata', e.message); }
  if (appVersion.split('.').slice(0, 3).map(Number).some(n => !Number.isFinite(n)) || appVersion.split('.')[0] < 3) fail('app-metadata', `TeleAgent 版本异常：${appVersion}`);

  // 5. 干跑结束：解密链路全通过
  if (!RUN) {
    console.log(JSON.stringify({ probe: 'ta-windows-e2e', run: false, succeeded: true, stage: 'dry-run',
      keyBytes: key.length, tokenDaysLeft: +daysLeft.toFixed(1), appVersion, routingKeyMasked: `${applicationKey.slice(0, 6)}…`,
      note: '解密链路全部通过；加 --run 将发送恰好 1 个 chat-flash 请求（max_tokens 64）' }));
    process.exit(0);
  }

  // 6. 真实请求（恰好 1 个）
  const body = Buffer.from(JSON.stringify({ model: 'chat-flash', messages: [{ role: 'user', content: '请只回复：收到' }], stream: false, max_tokens: 64 }));
  const sh = signedHeaders({ token, installId: meta.installId, deviceId: meta.deviceId, appVersion, body });
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${applicationKey}`,
    'X-Route-Target': 'ops-gateway',
    'X-OS-Type': sh._osType,
    'X-Token': sh['X-Token'],
    'X-SuperAgent-Timestamp': sh['X-SuperAgent-Timestamp'],
    'X-SuperAgent-Nonce': sh['X-SuperAgent-Nonce'],
    'X-SuperAgent-Device-Id': sh['X-SuperAgent-Device-Id'],
    'X-SuperAgent-Install-Id': sh['X-SuperAgent-Install-Id'],
    'X-SuperAgent-Sign-Version': sh['X-SuperAgent-Sign-Version'],
    'X-SuperAgent-Signature': sh['X-SuperAgent-Signature'],
    'X-App-Version': sh['X-App-Version'],
  };
  const started = Date.now();
  const { status, text, requestMs } = await new Promise((resolve, reject) => {
    const req = https.request(ORIGIN + TARGET, { method: 'POST', headers, timeout: 60000 }, res => {
      const chunks = []; let bytes = 0;
      res.on('data', d => { bytes += d.length; if (bytes > 262144) req.destroy(new Error('response too large')); chunks.push(d); });
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString(), requestMs: Date.now() - started }));
    });
    req.on('timeout', () => req.destroy(new Error('请求超时（60s）')));
    req.on('error', reject);
    req.end(body);
  }).catch(e => fail('request', e.message));

  let rootJson;
  try { rootJson = JSON.parse(text); }
  catch { fail('reply', `HTTP ${status}，响应不是 JSON（前 80 字符：${text.slice(0, 80)}）`, { httpStatus: status }); }
  const payload = rootJson?.data && typeof rootJson.data === 'object' && !Array.isArray(rootJson.data) ? rootJson.data : rootJson;
  const code = rootJson?.code ?? rootJson?.error?.code ?? payload?.code ?? payload?.error?.code ?? null;
  const bizFail = !!(rootJson?.error || payload?.error || rootJson?.success === false || payload?.success === false
    || (rootJson?.code !== undefined && ![0, 200, '0', '200'].includes(rootJson.code))
    || (payload?.code !== undefined && ![0, 200, '0', '200'].includes(payload.code)));
  if (status !== 200 || bizFail) {
    const serverMessage = rootJson?.error?.message ?? payload?.error?.message ?? rootJson?.message ?? null;
    fail('reply', `HTTP ${status}，云端拒绝${serverMessage ? `：${String(serverMessage).slice(0, 120)}` : ''}`, { httpStatus: status, code });
  }
  const choice = payload?.choices?.[0];
  const content = choice?.message?.content;
  const usage = payload?.usage ?? rootJson?.usage ?? {};
  const succeeded = choice?.message?.role === 'assistant' && typeof content === 'string' && content.length > 0;
  console.log(JSON.stringify({ probe: 'ta-windows-e2e', run: true, succeeded, httpStatus: status,
    finish: choice?.finish_reason ?? null, replyPrefix: typeof content === 'string' ? content.slice(0, 20) : null,
    usageTokens: { prompt: usage.prompt_tokens ?? null, completion: usage.completion_tokens ?? null, total: usage.total_tokens ?? null },
    requestMs, tokenDaysLeft: +daysLeft.toFixed(1), appVersion }));
  process.exit(succeeded ? 0 : 1);
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (invokedDirectly) await main();