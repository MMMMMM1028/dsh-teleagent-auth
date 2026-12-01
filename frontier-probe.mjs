// 有界新模型探针：对 model-catalog.json frontier 组的模型各发 1 个真实请求。
// 与 protocol-probe.mjs --run 同一授权模式：本机账号、固定端点、禁止重定向、
// maxTokens 128、只输出结构化结果，不打印 token/密钥/签名/完整回复。
import { readLocalCredential, credentialInfo } from './bridge.mjs';
import { createCloudClient } from './cloud-client.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// 1. 读 TA 下发目录缓存，取 frontier 组模型
const root = process.env.TELEAI_TA_DEVICE_DATA_DIR?.trim() || path.join(os.homedir(), '.local', 'share', 'TeleAgent');
const owner = JSON.parse(await fs.readFile(path.join(root, 'current-owner.json'), 'utf8'));
const catalog = JSON.parse(await fs.readFile(path.join(root, 'users', owner.ownerDir, 'model-catalog.json'), 'utf8'));
const groups = catalog?.state?.catalog?.groups ?? [];
const frontier = groups.find(g => g.category === 'frontier' || g.key === 'frontier');
const models = frontier?.models ?? [];
if (!models.length) { console.log(JSON.stringify({ probe: 'frontier-models', succeeded: false, stage: 'catalog', message: 'frontier 组为空' })); process.exit(1); }
console.error(`发现 frontier 模型 ${models.length} 个: ${models.map(m => m.modelID).join(', ')}\n`);

// 2. 逐个发 1 个有界请求
const client = createCloudClient({ authProvider: readLocalCredential });
const results = [];
for (const m of models) {
  const started = Date.now();
  try {
    const result = await client.complete({
      model: m.modelID,
      messages: [{ role: 'user', content: '请只回复：收到' }],
      maxTokens: 128,
      signal: AbortSignal.timeout(120000),
    });
    const choice = result.choices?.[0];
    const content = choice?.message?.content;
    results.push({
      model: m.modelID, displayName: m.displayName,
      succeeded: choice?.message?.role === 'assistant' && typeof content === 'string' && content.length > 0,
      finish: choice?.finish_reason ?? null,
      replyPrefix: typeof content === 'string' ? content.slice(0, 30) : null,
      usage: { prompt: result.usage?.prompt_tokens ?? null, completion: result.usage?.completion_tokens ?? null },
      ms: Date.now() - started,
    });
  } catch (error) {
    results.push({
      model: m.modelID, displayName: m.displayName,
      succeeded: false, stage: 'request',
      name: error?.name ?? 'Error',
      code: error?.code ?? null, status: error?.status ?? null,
      message: String(error?.message ?? '').slice(0, 120),
      ms: Date.now() - started,
    });
  }
}
console.log(JSON.stringify({ probe: 'frontier-models', succeeded: results.every(r => r.succeeded), results }, null, 1));
process.exit(results.every(r => r.succeeded) ? 0 : 1);