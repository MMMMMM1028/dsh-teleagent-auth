import { createHash, createHmac, randomUUID } from 'node:crypto';

// TeleAgent 3.1.1 GatewaySigner. Returned headers are credentials; never log them.
export function cloudHeaders({ token, installId, deviceId = '', method, target, body,
  appVersion, timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID() }) {
  if (typeof token !== 'string' || token.split('.').length !== 3 || !token.split('.')[2]) throw new Error('A login JWT is required');
  if (!installId || !appVersion || typeof method !== 'string' || !Buffer.isBuffer(body)) throw new Error('Missing signing input');
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || /[#\r\n]/.test(target)) throw new Error('Expected a request URI including its query');
  for (const value of [token, installId, deviceId, appVersion, timestamp, nonce]) {
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new Error('Invalid signing field');
  }
  if (!/^\d+$/.test(timestamp) || !nonce) throw new Error('Invalid request freshness fields');
  const domain = 'superagent-auth-v1';
  const hmac = (key, data) => createHmac('sha256', key).update(data).digest('hex');
  const derivedHex = hmac(token.split('.')[2], [domain, token, installId, timestamp, nonce].join('/'));
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const canonical = [domain, method.toUpperCase(), target, timestamp, nonce, appVersion, bodyHash].join('\n');
  return {
    'X-Token': token,
    'X-SuperAgent-Timestamp': timestamp,
    'X-SuperAgent-Nonce': nonce,
    ...(deviceId ? { 'X-SuperAgent-Device-Id': deviceId } : {}),
    'X-SuperAgent-Install-Id': installId,
    'X-SuperAgent-Sign-Version': 'v1',
    'X-SuperAgent-Signature': hmac(derivedHex, canonical),
    'X-App-Version': appVersion,
  };
}
