// Paste vision for the teleagent-direct route only: rewrite image blocks into
// modlens CLI evidence text at agent/pre-step, so TA (a text-only provider)
// receives transcribed text instead of image blocks it cannot read. Other
// providers are never touched. The modlens engine itself stays unchanged.

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function contentHasImage(blocks) {
  return Array.isArray(blocks)
    && blocks.some(b => b?.type === 'image' || (b?.type === 'tool-result' && contentHasImage(b.content)));
}

function run(command, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ stdout, stderr, code }));
  });
}

export function createPasteVision(ctx, { providerId, cliPath, timeoutMs = 120000 } = {}) {
  if (typeof providerId !== 'string' || !providerId) throw new TypeError('providerId is required');
  if (typeof cliPath !== 'string' || !cliPath) throw new TypeError('cliPath is required');
  const cache = new Map();
  async function evidenceFor(block, signal) {
    const key = block.attachment?.id ?? JSON.stringify([block.attachment?.name, block.attachment?.bytes]);
    const hit = cache.get(key);
    if (hit) return hit;
    const pending = (async () => {
      const attachments = ctx.get('attachments');
      const stored = await attachments?.read(block.attachment, { signal });
      if (!stored?.data) throw new Error('attachment store returned nothing');
      const ext = /\.(png|jpe?g|webp|gif)$/i.exec(stored.name ?? '')?.[0] ?? '.png';
      const dir = await mkdtemp(join(tmpdir(), 'ta-paste-'));
      try {
        const file = join(dir, `paste${ext}`);
        await writeFile(file, Buffer.from(stored.data), { mode: 0o600 });
        const parsed = await run(process.execPath, [cliPath, '-i', file, '--timeout', String(timeoutMs)], signal);
        if (parsed.code !== 0 || !parsed.stdout.trim()) throw new Error(`modlens engine exit ${parsed.code}`);
        const result = JSON.parse(parsed.stdout);
        const lines = [result.summary ?? ''];
        const regions = [...(result.layout?.regions ?? [])].filter(r => r.text?.trim()).sort((a, b) => a.reading_order - b.reading_order);
        if (regions.length > 0) {
          lines.push('Layout outline:');
          for (const region of regions.slice(0, 12)) lines.push(`- [${region.kind ?? 'region'}] ${region.text.slice(0, 120)}`);
        }
        if (result.ocr?.full_text) lines.push('Transcription:', result.ocr.full_text);
        return `[Pasted image, read by the modlens vision bridge]\n${lines.filter(Boolean).join('\n')}`;
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    })().catch(error => {
      cache.delete(key);
      return `[A pasted image could not be read: ${String(error?.message ?? error).slice(0, 120)}]`;
    });
    cache.set(key, pending);
    return pending;
  }
  return {
    install() {
      ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next();
        if (decision.kind !== 'enter') return decision;
        if (payload?.modelSelection?.provider !== providerId) return decision;
        if (!decision.messages.some(message => contentHasImage(message.content))) return decision;
        const messages = [];
        for (const message of decision.messages) {
          if (!contentHasImage(message.content)) { messages.push(message); continue; }
          const content = [];
          for (const block of message.content) {
            if (block?.type === 'image') content.push({ type: 'text', text: await evidenceFor(block, payload.signal) });
            else if (block?.type === 'tool-result' && contentHasImage(block.content)) {
              const inner = [];
              for (const part of block.content) {
                if (part?.type === 'image') inner.push({ type: 'text', text: await evidenceFor(part, payload.signal) });
                else inner.push(part);
              }
              content.push({ ...block, content: inner });
            } else content.push(block);
          }
          messages.push({ ...message, content });
        }
        return { kind: 'enter', messages };
      }, `teleagent-auth: paste vision for ${providerId}`);
    },
  };
}
