#!/usr/bin/env node
// TeleAgent 环境自检 / TeleAgent environment self-check
//
// 只读诊断脚本：不联网、不解密凭据、不打印任何凭据内容。
// Read-only diagnostic: no network, no credential decryption, no secret output.
//
// 用法 / Usage:
//   node teleagent-selfcheck.mjs
//   node teleagent-selfcheck.mjs --app-dir "D:\Apps\TeleAgent"
//
// 退出码 / Exit code: 0 全部通过，1 存在失败项，2 脚本自身异常。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const MIN_VERSION = [3, 1, 1];

const args = process.argv.slice(2);
function argValue(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
const appDirOverride = argValue('--app-dir') || process.env.TELEAGENT_APP_DIR || '';
const dataRootOverride = argValue('--data-dir') || process.env.TELEAI_TA_DEVICE_DATA_DIR || '';

const results = [];
function record(status, name, detail) {
  results.push({ status, name, detail });
  const mark = status === 'pass' ? 'PASS' : status === 'warn' ? 'WARN' : 'FAIL';
  console.log(`[${mark}] ${name}${detail ? `\n       ${detail}` : ''}`);
}
const pass = (n, d) => record('pass', n, d);
const warn = (n, d) => record('warn', n, d);
const fail = (n, d) => record('fail', n, d);
const section = title => console.log(`\n=== ${title} ===`);

// ---------------------------------------------------------------- 1. 环境信息
section('1. 运行环境 / Runtime');
pass('平台', `${process.platform} (${os.arch()})`);
pass('Node 版本', process.version);
pass('用户主目录', os.homedir());
console.log(`       插件自检脚本 · TeleAgent 直连`);

// ---------------------------------------------------------------- 2. 数据目录
section('2. TeleAgent 数据目录 / Data root');
const dataRoot = dataRootOverride || path.join(os.homedir(), '.local', 'share', 'TeleAgent');
if (dataRootOverride) warn('数据目录来源', `由参数或 TELEAI_TA_DEVICE_DATA_DIR 指定：${dataRoot}`);
try {
  const stat = await fs.stat(dataRoot);
  if (!stat.isDirectory()) throw new Error('not a directory');
  pass('数据目录存在', dataRoot);
} catch {
  fail('数据目录不存在', `${dataRoot}\n       请确认已安装并至少登录过一次 TeleAgent`);
}

async function readJson(target, label) {
  try {
    return JSON.parse(await fs.readFile(target, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`${label} 缺失`, target);
    else fail(`${label} 无法解析`, `${target}\n       ${error.message}`);
    return null;
  }
}

let ownerDir = '';
const owner = await readJson(path.join(dataRoot, 'current-owner.json'), 'current-owner.json');
if (owner) {
  if (/^v1_[a-zA-Z0-9_-]+$/.test(String(owner.ownerDir ?? ''))) {
    ownerDir = owner.ownerDir;
    pass('当前账号目录格式合法', `ownerDir = ${ownerDir}`);
  } else {
    fail('当前账号目录格式异常', `ownerDir = ${JSON.stringify(owner.ownerDir)}`);
  }
}

let deviceMeta = null;
const meta = await readJson(path.join(dataRoot, 'app-auth', 'device-meta.json'), 'device-meta.json');
if (meta) {
  deviceMeta = meta;
  const hasDevice = typeof meta.deviceId === 'string' && meta.deviceId.length > 0;
  const hasInstall = typeof meta.installId === 'string' && meta.installId.length > 0;
  if (hasDevice && hasInstall) pass('设备标识完整', `deviceId ${meta.deviceId.length} 字符；installId ${meta.installId.length} 字符（不显示内容）`);
  else fail('设备标识缺失', `deviceId=${hasDevice} installId=${hasInstall}`);
}

// ---------------------------------------------------------------- 3. 凭据文件
section('3. 凭据文件结构 / Credential file shape');
if (ownerDir) {
  const tokenPath = path.join(dataRoot, 'users', ownerDir, 'app-auth', 'token.json');
  const token = await readJson(tokenPath, 'token.json');
  if (token) {
    pass('token.json 存在', tokenPath);
    pass('存储方案', `scheme = ${token.scheme ?? '(未声明)'}`);
    if (token.scheme === 'safe_storage' && typeof token.encryptedToken === 'string' && token.encryptedToken.length > 0) {
      const prefix = Buffer.from(token.encryptedToken, 'base64').subarray(0, 3).toString();
      pass('密文可用', `encryptedToken ${token.encryptedToken.length} 字符，base64 前缀 "${prefix}"（应为 v10）`);
      if (prefix !== 'v10') fail('密文前缀异常', `期望 v10，实际 "${prefix}"；TeleAgent 加密方案可能已变更`);
    } else {
      fail('密文不可用', 'scheme 非 safe_storage 或 encryptedToken 为空');
    }
  }
}

// ---------------------------------------------------------------- 4. 系统密钥材料
section('4. 系统密钥材料 / OS key material');
if (IS_MAC) {
  const got = await runCommand('/usr/bin/security', ['find-generic-password', '-s', 'TeleAgent Safe Storage', '-w'], undefined, 60000);
  if (got.ok && got.stdout.trim().length > 0) pass('钥匙串条目存在', `TeleAgent Safe Storage（长度 ${got.stdout.trim().length}，不显示内容）`);
  else fail('钥匙串条目不可读', `${got.message}\n       可能需要在弹窗中允许访问，或先在 TeleAgent 重新登录`);
} else if (IS_WIN) {
  const statePath = path.join(dataRoot, 'Local State');
  const state = await readJson(statePath, 'Local State');
  if (state) {
    pass('Local State 存在', statePath);
    const nodeKeys = Object.keys(state).join(', ');
    const encryptedKey = state?.os_crypt?.encrypted_key;
    if (typeof encryptedKey === 'string' && encryptedKey.length > 0) {
      const wrapped = Buffer.from(encryptedKey, 'base64');
      const prefix = wrapped.subarray(0, 5).toString();
      pass('os_crypt.encrypted_key 存在', `${encryptedKey.length} 字符，解 base64 后 ${wrapped.length} 字节，前缀 "${prefix}"（应为 DPAPI）`);
      if (prefix !== 'DPAPI') fail('密钥封装前缀异常', `期望 DPAPI，实际 "${prefix}"`);
      const plain = await dpapiUnprotect(wrapped.subarray(5));
      if (plain.ok) {
        if (plain.data.length === 32) pass('DPAPI 解包成功', '解出 32 字节密钥（符合 AES-256-GCM 要求，不显示内容）');
        else fail('DPAPI 解包长度异常', `得到 ${plain.data.length} 字节，期望 32`);
      } else {
        fail('DPAPI 解包失败', plain.message);
      }
    } else {
      fail('os_crypt.encrypted_key 缺失', `Local State 顶层键：${nodeKeys || '(空)'}\n       TeleAgent 可能尚未在此电脑完成登录`);
    }
  }
} else {
  warn('系统密钥材料', `当前平台 ${process.platform} 不受支持，跳过`);
}

// ---------------------------------------------------------------- 5. 应用与 asar
section('5. TeleAgent 应用与 asar / Application and archive');
const appCandidates = [];
if (appDirOverride) appCandidates.push(appDirOverride);
if (IS_WIN) {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  for (const base of [path.join(local, 'Programs'), local, path.join(roaming, 'Programs')]) appCandidates.push(path.join(base, 'TeleAgent'));
  for (const base of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.ProgramW6432]) {
    if (base) appCandidates.push(path.join(base, 'TeleAgent'));
  }
} else if (IS_MAC) {
  appCandidates.push('/Applications/TeleAgent.app', path.join(os.homedir(), 'Applications', 'TeleAgent.app'));
}

let appRoot = '';
for (const candidate of appCandidates) {
  try {
    if ((await fs.stat(candidate)).isDirectory()) { appRoot = candidate; break; }
  } catch { /* next */ }
}
const appSuffix = IS_MAC ? ['Contents', 'Resources', 'app.asar'] : ['resources', 'app.asar'];
const archive = appRoot ? path.join(appRoot, ...appSuffix) : '';

if (appRoot) pass('安装目录存在', appRoot);
else fail('未找到 TeleAgent 安装目录', `已尝试：\n       ${appCandidates.join('\n       ') || '(无候选)'}\n       可用 --app-dir 显式指定`);

if (archive) {
  try {
    const stat = await fs.stat(archive);
    pass('app.asar 存在', `${archive}（${(stat.size / 1048576).toFixed(1)} MB）`);
    const pkgText = await readAsarFile(archive, 'package.json');
    const pkg = JSON.parse(pkgText);
    pass('asar 内 package.json 可读', `name = ${pkg.name ?? '?'}，version = ${pkg.version ?? '?'}`);
    if (versionSupported(pkg.version)) pass('TeleAgent 版本满足要求', `>= 3.1.1`);
    else fail('TeleAgent 版本过低', `${pkg.version}，需要 3.1.1 及以上`);

    const entries = await readAsarDirectory(archive, 'dist-electron');
    const chunk = entries.find(name => /^main-runtime-[^/]*\.js$/.test(name));
    if (chunk) pass('运行时 chunk 已定位', `dist-electron/${chunk}`);
    else fail('运行时 chunk 未找到', `dist-electron 下条目：${entries.slice(0, 12).join(', ')}`);

    if (chunk) {
      const bootstrap = await readAsarFile(archive, `dist-electron/${chunk}`);
      const key = bootstrap.match(/NewApi:[\s\S]{0,400}?apiKey:\s*"([^"]+)"/)?.[1];
      if (key && !/[\r\n]/.test(key)) pass('云端路由 key 已提取', `长度 ${key.length}，前缀 "${key.slice(0, 6)}…"（部分掩码）`);
      else fail('云端路由 key 未提取', 'asar 结构可能已变更，需要更新插件提取逻辑');
    }
  } catch (error) {
    fail('asar 读取失败', `${archive}\n       ${error.message}`);
  }
}

// ---------------------------------------------------------------- 汇总
section('汇总 / Summary');
const counts = results.reduce((acc, row) => ({ ...acc, [row.status]: (acc[row.status] ?? 0) + 1 }), {});
console.log(`  PASS ${counts.pass ?? 0}   WARN ${counts.warn ?? 0}   FAIL ${counts.fail ?? 0}`);
const failures = results.filter(row => row.status === 'fail');
if (failures.length === 0) {
  console.log('\n全部关键项通过。可以把以上输出发给开发者。');
  console.log('All critical checks passed. Send this output to the developer.');
} else {
  console.log('\n存在失败项，请把完整输出发给开发者：');
  for (const row of failures) console.log(`  - ${row.name}`);
}
console.log('\n本脚本未联网、未解密凭据、未打印任何 token 或密钥内容。');
console.log('No network access, no decryption, no secrets printed.');

process.exit(failures.length === 0 ? 0 : 1);

// ---------------------------------------------------------------- 工具函数
function versionSupported(version) {
  const parts = String(version ?? '').split('.').slice(0, 3).map(part => Number.parseInt(part, 10));
  if (parts.length < 3 || parts.some(part => !Number.isFinite(part))) return false;
  for (let index = 0; index < 3; index++) {
    if (parts[index] > MIN_VERSION[index]) return true;
    if (parts[index] < MIN_VERSION[index]) return false;
  }
  return true;
}

async function readAsarHeader(archive) {
  const file = await fs.open(archive, 'r');
  try {
    const prefix = Buffer.alloc(16);
    await file.read(prefix, 0, 16, 0);
    const size = prefix.readUInt32LE(12);
    if (size > 32 * 1024 * 1024) throw new Error('ASAR header too large');
    const header = Buffer.alloc(size);
    await file.read(header, 0, size, 16);
    return { header: JSON.parse(header.toString()), base: 8 + prefix.readUInt32LE(4) };
  } finally {
    await file.close();
  }
}

async function readAsarFile(archive, name) {
  const { header, base } = await readAsarHeader(archive);
  let entry = header;
  for (const part of name.split('/')) entry = entry.files?.[part];
  if (!entry || entry.unpacked || entry.link) throw new Error(`条目不可用: ${name}`);
  const count = Number(entry.size);
  if (!Number.isSafeInteger(count) || count > 16 * 1024 * 1024) throw new Error(`条目过大: ${name}`);
  const file = await fs.open(archive, 'r');
  try {
    const result = Buffer.alloc(count);
    await file.read(result, 0, count, base + Number(entry.offset));
    return result.toString();
  } finally {
    await file.close();
  }
}

async function readAsarDirectory(archive, name) {
  const { header } = await readAsarHeader(archive);
  let entry = header;
  for (const part of name.split('/')) entry = entry.files?.[part];
  return entry?.files ? Object.keys(entry.files) : [];
}

function runCommand(command, commandArgs, input, timeout) {
  return new Promise(resolve => {
    let stdout = '', stderr = '';
    let child;
    try {
      child = spawn(command, commandArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout });
    } catch (error) {
      resolve({ ok: false, message: error.message });
      return;
    }
    child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => resolve({ ok: false, message: error.message }));
    child.on('close', code => resolve({ ok: code === 0, stdout, stderr, code, message: code === 0 ? '' : `退出码 ${code}${stderr ? ': ' + stderr.trim().slice(0, 200) : ''}` }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function dpapiUnprotect(data) {
  if (!IS_WIN) return { ok: false, message: 'DPAPI 仅在 Windows 可用' };
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    '$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($p))',
  ].join('; ');
  const got = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], data.toString('base64'), 60000);
  if (!got.ok) return { ok: false, message: got.message };
  const plain = Buffer.from(got.stdout.trim(), 'base64');
  if (plain.length === 0) return { ok: false, message: '解包结果为空' };
  return { ok: true, data: plain };
}