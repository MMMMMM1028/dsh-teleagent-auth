import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import archiveFS from './archive-fs.mjs';

const execFileAsync = promisify(execFile);

// Every operating-system assumption this plugin makes is collected here so the
// rest of the plugin stays platform-neutral. Windows support is partial: path,
// archive, launch, and header handling are implemented; credential decryption
// is not (see decodeCredential).

export const IS_MAC = process.platform === 'darwin';
export const IS_WIN = process.platform === 'win32';

/** TeleAgent's own bootstrap resolves its data root like this on every platform:
 *    process.env.TELEAI_TA_DEVICE_DATA_DIR || <home>/.local/share/TeleAgent
 * Mirror it exactly, including the environment override.
 * @param {{home?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {string} Absolute TeleAgent data root.
 */
export function teleagentDataRoot({ home = os.homedir(), env = process.env } = {}) {
  const override = typeof env?.TELEAI_TA_DEVICE_DATA_DIR === 'string' ? env.TELEAI_TA_DEVICE_DATA_DIR.trim() : '';
  return override || path.join(home, '.local', 'share', 'TeleAgent');
}

/** Candidate TeleAgent installation roots, most-specific first.
 * An explicit override wins so a non-standard install can still be used.
 * Resolution order: the plugin config `appDir` (wired in index.mjs to a
 * resolver-level env), the TELEAGENT_APP_DIR environment variable, then the
 * per-platform standard locations.
 * @param {{env?: NodeJS.ProcessEnv}} [options]
 * @returns {string[]} Absolute candidate roots, never empty.
 */
export function teleagentAppCandidates({ env = process.env } = {}) {
  const configured = typeof env?.TELEAGENT_APP_DIR === 'string' ? env.TELEAGENT_APP_DIR.trim() : '';
  const candidates = configured ? [configured] : [];
  if (IS_WIN) {
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const programFiles = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.ProgramW6432].filter(Boolean);
    for (const base of [path.join(local, 'Programs'), local, path.join(roaming, 'Programs'), ...programFiles]) {
      candidates.push(path.join(base, 'TeleAgent'));
    }
  } else if (IS_MAC) {
    candidates.push('/Applications/TeleAgent.app');
    candidates.push(path.join(os.homedir(), 'Applications', 'TeleAgent.app'));
  }
  return candidates;
}

/** Candidate app.asar paths for the current platform.
 * @param {{env?: NodeJS.ProcessEnv}} [options]
 * @returns {string[]} Absolute candidate archive paths, never empty.
 */
export function teleagentArchiveCandidates(options = {}) {
  const suffix = IS_MAC ? ['Contents', 'Resources', 'app.asar'] : ['resources', 'app.asar'];
  return teleagentAppCandidates(options).map(root => path.join(root, ...suffix));
}

/** Resolve the first existing TeleAgent archive.
 * Electron's patched `node:fs` reports an .asar path as a directory, so this
 * check must use the raw archive filesystem; otherwise an installed app looks
 * absent and the whole direct route fails at metadata-read.
 * @param {{env?: NodeJS.ProcessEnv}} [options]
 * @returns {Promise<string>} Absolute path of an existing archive.
 * @throws When no candidate archive exists.
 */
export async function resolveTeleagentArchive(options = {}) {
  const candidates = teleagentArchiveCandidates(options);
  for (const candidate of candidates) {
    try {
      const stat = await archiveFS.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch { /* try the next candidate */ }
  }
  throw new Error('Installed TeleAgent application was not found; install TeleAgent or set TELEAGENT_APP_DIR');
}

/** The platform token TeleAgent sends as X-OS-Type.
 * TeleAgent builds it as: win32 → "Windows", darwin → "macOS", else the raw name.
 * @returns {string} Header value.
 */
export function osTypeHeader() {
  if (IS_WIN) return 'Windows';
  if (IS_MAC) return 'macOS';
  return process.platform || 'unknown';
}

/** Launch the installed TeleAgent application for the current platform.
 * @param {{spawnImpl?: Function}} [options]
 * @returns {Promise<void>} Resolves once the launch command succeeded.
 * @throws When no installation can be located or the launcher fails.
 */
export async function openTeleagentApp(options = {}) {
  const run = options.spawnImpl || execFileAsync;
  const root = await resolveTeleagentAppRoot(options);
  if (IS_MAC) return void await run('/usr/bin/open', ['-a', root], { timeout: 15000 });
  const exe = path.join(root, 'TeleAgent.exe');
  try {
    await fs.access(exe);
  } catch { throw new Error('TeleAgent executable was not found in the installation directory'); }
  // `start` is a cmd builtin; the empty title argument keeps a quoted path from being read as one.
  return void await run('cmd', ['/c', 'start', '""', exe], { timeout: 15000, windowsHide: true });
}

/** Resolve an existing TeleAgent installation root.
 * @param {{env?: NodeJS.ProcessEnv}} [options]
 * @returns {Promise<string>} Absolute installation root.
 * @throws When no candidate root exists.
 */
export async function resolveTeleagentAppRoot(options = {}) {
  for (const candidate of teleagentAppCandidates(options)) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) return candidate;
    } catch { /* try the next candidate */ }
  }
  throw new Error('Installed TeleAgent application was not found; install TeleAgent or set TELEAGENT_APP_DIR');
}