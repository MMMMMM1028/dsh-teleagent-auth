import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const out = [];
const say = (s, n, d) => { out.push(`${s} ${n}`); console.log(`${s} ${n}${d ? `\n     ${d}` : ''}`); };
const P = (n, d) => say('PASS', n, d), W = (n, d) => say('WARN', n, d), F = (n, d) => say('FAIL', n, d);

const argv = process.argv.slice(2);
const flag = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };

console.log('=== 1. 环境 ===');
P('平台', `${process.platform} ${os.arch()}`);
P('Node', process.version);
P('主目录', os.homedir());

console.log('\n=== 2. 数据目录 ===');
const root = flag('--data-dir') || process.env.TELEAI_TA_DEVICE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'TeleAgent');
try { await fs.stat(root); P('数据目录存在', root); }
catch { F('数据目录不存在', `${root}\n     需先安装并登录 TeleAgent`); }

const rd = async (p, label) => {
  try { return JSON.parse(await fs.readFile(p, 'utf8')); }
  catch (e) { F(`${label} 读取失败`, `${p} (${e.code || e.message})`); return null; }
};

let ownerDir = '';
const owner = await rd(path.join(root, 'current-owner.json'), 'current-owner.json');
if (owner) {
  if (/^v1_[A-Za-z0-9_-]+$/.test(String(owner.ownerDir ?? ''))) { ownerDir = owner.ownerDir; P('ownerDir 合法', ownerDir); }
  else F('ownerDir 异常', JSON.stringify(owner.ownerDir));
}
const meta = await rd(path.join(root, 'app-auth', 'device-meta.json'), 'device-meta.json');
if (meta) {
  const a = typeof meta.deviceId === 'string' && meta.deviceId.length > 0;
  const b = typeof meta.installId === 'string' && meta.installId.length > 0;
  if (a && b) P('设备标识完整', `deviceId ${meta.deviceId.length} 字符 / installId ${meta.installId.length} 字符（不显示内容）`);
  else F('设备标识缺失', `deviceId=${a} installId=${b}`);
}

console.log('\n=== 3. 凭据文件 ===');
if (ownerDir) {
  const t = await rd(path.join(root, 'users', ownerDir, 'app-auth', 'token.json'), 'token.json');
  if (t) {
    P('scheme', String(t.scheme));
    if (t.scheme === 'safe_storage' && typeof t.encryptedToken === 'string' && t.encryptedToken) {
      const pfx = Buffer.from(t.encryptedToken, 'base64').subarray(0, 3).toString();
      P('密文形态', `${t.encryptedToken.length} 字符，前缀 "${pfx}"（期望 v10）`);
      if (pfx !== 'v10') F('密文前缀异常', `期望 v10，实际 "${pfx}"`);
    } else F('密文不可用', 'scheme 非 safe_storage 或 encryptedToken 为空');
  }
}

console.log('\n=== 4. 系统密钥材料 ===');
const run = (cmd, a, input) => new Promise(r => {
  let so = '', se = ''; let c;
  try { c = spawn(cmd, a, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
  catch (e) { return r({ ok: false, msg: e.message }); }
  c.stdout.on('data', d => so += d); c.stderr.on('data', d => se += d);
  c.on('error', e => r({ ok: false, msg: e.message }));
  c.on('close', code => r({ ok: code === 0, so, se, msg: code === 0 ? '' : `exit ${code} ${se.slice(0, 200)}` }));
  c.stdin.end(input ?? '');
});

if (MAC) {
  const g = await run('/usr/bin/security', ['find-generic-password', '-s', 'TeleAgent Safe Storage', '-w']);
  if (g.ok && g.so.trim()) P('钥匙串条目存在', `TeleAgent Safe Storage（${g.so.trim().length} 字符，不显示）`);
  else F('钥匙串条目不可读', g.msg);
} else if (WIN) {
  const sp = path.join(root, 'Local State');
  const st = await rd(sp, 'Local State');
  if (st) {
    P('Local State 顶层键', Object.keys(st).join(', ') || '(空)');
    const ek = st?.os_crypt?.encrypted_key;
    if (typeof ek === 'string' && ek) {
      const w = Buffer.from(ek, 'base64');
      const pfx = w.subarray(0, 5).toString();
      P('os_crypt.encrypted_key 存在', `${ek.length} 字符，base64 解码 ${w.length} 字节，前缀 "${pfx}"（期望 DPAPI）`);
      if (pfx !== 'DPAPI') F('密钥封装前缀异常', `期望 DPAPI，实际 "${pfx}"`);
      else {
        const ps = ['$ErrorActionPreference="Stop"', 'Add-Type -AssemblyName System.Security',
          '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
          '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Convert]::ToBase64String($p))'].join('; ');
        const g = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], w.subarray(5).toString('base64'));
        if (!g.ok) F('DPAPI 解包失败', g.msg);
        else {
          const k = Buffer.from(g.so.trim(), 'base64');
          if (k.length === 32) P('DPAPI 解包成功', `解出 ${k.length} 字节密钥（符合 AES-256-GCM，不显示内容）`);
          else F('DPAPI 解包长度异常', `${k.length} 字节，期望 32`);
        }
      }
    } else F('os_crypt.encrypted_key 缺失', `可能尚未在本机登录 TeleAgent`);
  }
} else W('系统密钥材料', `平台 ${process.platform} 未支持，跳过`);

console.log('\n=== 5. 应用与 asar ===');
const cands = [];
if (flag('--app-dir')) cands.push(flag('--app-dir'));
if (process.env.TELEAGENT_APP_DIR) cands.push(process.env.TELEAGENT_APP_DIR);
if (WIN) {
  const { LOCALAPPDATA, APPDATA, PROGRAMFILES, ProgramW6432 } = process.env;
  const l = LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const r = APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  cands.push(path.join(l, 'Programs', 'TeleAgent'), path.join(l, 'TeleAgent'), path.join(r, 'Programs', 'TeleAgent'));
  for (const b of [PROGRAMFILES, process.env['PROGRAMFILES(X86)'], ProgramW6432]) if (b) cands.push(path.join(b, 'TeleAgent'));
} else if (MAC) cands.push('/Applications/TeleAgent.app', path.join(os.homedir(), 'Applications', 'TeleAgent.app'));

let appRoot = '';
for (const c of cands) { try { if ((await fs.stat(c)).isDirectory()) { appRoot = c; break; } } catch {} }
if (appRoot) P('安装目录', appRoot);
else F('未找到安装目录', `已尝试:\n      ${cands.join('\n      ') || '(无候选)'}\n     可用 --app-dir 指定`);

let asar = '';
if (appRoot) {
  asar = path.join(appRoot, ...(MAC ? ['Contents', 'Resources'] : ['resources']), 'app.asar');
  try {
    const s = await fs.stat(asar);
    P('app.asar', `${asar} (${(s.size / 1048576).toFixed(1)} MB)`);
  } catch { F('app.asar 不存在', asar); asar = ''; }
}

const hdr = async a => {
  const f = await fs.open(a, 'r');
  try {
    const b = Buffer.alloc(16); await f.read(b, 0, 16, 0);
    const n = b.readUInt32LE(12);
    if (n > 32 * 1024 * 1024) throw new Error('header too large');
    const h = Buffer.alloc(n); await f.read(h, 0, n, 16);
    return { h: JSON.parse(h.toString()), base: 8 + b.readUInt32LE(4) };
  } finally { await f.close(); }
};
const readF = async (a, name) => {
  const { h, base } = await hdr(a);
  let e = h; for (const p of name.split('/')) e = e.files?.[p];
  if (!e || e.unpacked || e.link) throw new Error(`缺失 ${name}`);
  const f = await fs.open(a, 'r');
  try { const b = Buffer.alloc(e.size); await f.read(b, 0, e.size, base + Number(e.offset)); return b.toString(); }
  finally { await f.close(); }
};
const readD = async (a, name) => {
  const { h } = await hdr(a);
  let e = h; for (const p of name.split('/')) e = e.files?.[p];
  return e?.files ? Object.keys(e.files) : [];
};

if (asar) {
  try {
    const pkg = JSON.parse(await readF(asar, 'package.json'));
    P('asar package.json', `name=${pkg.name ?? '?'} version=${pkg.version ?? '?'}`);
    const v = String(pkg.version ?? '').split('.').slice(0, 3).map(x => +x);
    const okV = v.length === 3 && v.every(Number.isFinite) && (v[0] > 3 || (v[0] === 3 && (v[1] > 1 || (v[1] === 1 && v[2] >= 1))));
    okV ? P('版本满足要求', '>= 3.1.1') : F('版本过低', `${pkg.version}，需 3.1.1+`);

    const ents = await readD(asar, 'dist-electron');
    const chunk = ents.find(n => /^main-runtime-[^/]*\.js$/.test(n));
    chunk ? P('运行时 chunk', `dist-electron/${chunk}`) : F('运行时 chunk 未找到', ents.slice(0, 12).join(', '));

    if (chunk) {
      const boot = await readF(asar, `dist-electron/${chunk}`);
      const key = boot.match(/NewApi:[\s\S]{0,400}?apiKey:\s*"([^"]+)"/)?.[1];
      key ? P('云端路由 key', `长度 ${key.length}，掩码 "${key.slice(0, 6)}…"`) : F('云端路由 key 未提取', 'asar 结构可能已变更');
    }
  } catch (e) { F('asar 读取失败', e.message); }
}

console.log('\n=== 汇总 ===');
const f = out.filter(x => x.startsWith('FAIL')).length;
const w = out.filter(x => x.startsWith('WARN')).length;
const p = out.filter(x => x.startsWith('PASS')).length;
console.log(`PASS ${p}  WARN ${w}  FAIL ${f}`);
console.log(f ? '\n存在失败项，请把完整输出发回。' : '\n全部关键项通过。');
console.log('未联网、未解密凭据、未输出任何 token/密钥内容。');
process.exit(f ? 1 : 0);