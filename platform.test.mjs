import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  teleagentDataRoot, teleagentAppCandidates, teleagentArchiveCandidates,
  osTypeHeader, IS_MAC, IS_WIN,
} from './platform.mjs';
import { decodeWindowsV10 } from './bridge.mjs';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDk5MjAwMDB9.synthetic-secret';

/** Build a v10 AES-256-GCM blob the way Chromium does on Windows. */
function encryptV10(plain, key) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.from('v10'), nonce, ciphertext, cipher.getAuthTag()]).toString('base64');
}

test('data root follows the TeleAgent bootstrap rule', () => {
  assert.equal(teleagentDataRoot({ home: '/home/ada', env: {} }), '/home/ada/.local/share/TeleAgent');
  assert.equal(teleagentDataRoot({ home: '/home/ada', env: { TELEAI_TA_DEVICE_DATA_DIR: '/custom' } }), '/custom');
  assert.equal(teleagentDataRoot({ home: '/home/ada', env: { TELEAI_TA_DEVICE_DATA_DIR: '   ' } }), '/home/ada/.local/share/TeleAgent');
  assert.equal(teleagentDataRoot({ home: '/home/ada', env: { TELEAI_TA_DEVICE_DATA_DIR: '' } }), '/home/ada/.local/share/TeleAgent');
});

test('an explicit installation override is tried first', () => {
  const candidates = teleagentAppCandidates({ env: { TELEAGENT_APP_DIR: '/opt/TeleAgent' } });
  assert.equal(candidates[0], '/opt/TeleAgent');
  assert.ok(candidates.length > 1);
});

test('archive candidates append the per-platform archive suffix', () => {
  const [candidate] = teleagentArchiveCandidates({ env: { TELEAGENT_APP_DIR: '/opt/TeleAgent' } });
  const expected = IS_MAC ? '/opt/TeleAgent/Contents/Resources/app.asar' : '/opt/TeleAgent/resources/app.asar';
  assert.equal(candidate, expected);
});

test('OS type header matches TeleAgent srt() mapping', () => {
  const header = osTypeHeader();
  if (IS_MAC) assert.equal(header, 'macOS');
  else if (IS_WIN) assert.equal(header, 'Windows');
  else assert.equal(header, process.platform);
});

test('Windows v10 decryption recovers the JWT', () => {
  const key = crypto.randomBytes(32);
  const blob = encryptV10(`tenant-prefix:${JWT}`, key);
  assert.equal(decodeWindowsV10(blob, key), JWT);
});

test('Windows v10 decryption rejects a wrong key', () => {
  const blob = encryptV10(`tenant-prefix:${JWT}`, crypto.randomBytes(32));
  assert.throws(() => decodeWindowsV10(blob, crypto.randomBytes(32)), /could not be decrypted/);
});

test('Windows v10 rejects non-v10 prefixes and truncated blobs', () => {
  const key = crypto.randomBytes(32);
  assert.throws(() => decodeWindowsV10(Buffer.from('v20bad').toString('base64'), key), /Unsupported/);
  assert.throws(() => decodeWindowsV10(Buffer.concat([Buffer.from('v10'), Buffer.alloc(4)]).toString('base64'), key), /truncated/);
});

test('Windows v10 rejects an expired JWT', () => {
  const key = crypto.randomBytes(32);
  const expired = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE2MDAwMDAwMDB9.synthetic';
  assert.throws(() => decodeWindowsV10(encryptV10(expired, key), key), /expired/);
});