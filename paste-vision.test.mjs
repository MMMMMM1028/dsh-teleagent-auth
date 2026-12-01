import test from 'node:test';
import assert from 'node:assert/strict';
import { createPasteVision } from './paste-vision.mjs';

test('paste vision rewrites image blocks only for the configured provider', async () => {

  const handlers = [];

  const attachments = { read: async ref => ({ name: 'shot.png', data: Buffer.from('png'), ...ref && typeof ref === 'object' ? { id: ref.id } : {} }) };

  const vision = createPasteVision(
    { get: name => (name === 'attachments' ? attachments : undefined), on: (event, handler) => handlers.push({ event, handler }) },
    { providerId: 'teleagent-direct', cliPath: '/fake/modlens.js', timeoutMs: 5000 },
  );
  vision.install();


  // Directly exercise the registered pre-step handler with stubbed evidence.
  const handler = handlers.find(h => h.event === 'agent/pre-step').handler;
  const imageBlock = { type: 'image', attachment: { id: 'a1', name: 'shot.png', bytes: 3 } };
  const decision = { kind: 'enter', messages: [{ role: 'user', content: [imageBlock, { type: 'text', text: 'hi' }] }] };

  // Provider mismatch: untouched.
  const other = await handler({ modelSelection: { provider: 'deepseek-account' }, signal: undefined }, async () => decision);
  assert.equal(other, decision, 'non-TA provider decisions pass through untouched');

  // TA provider without images: untouched.
  const noImage = await handler({ modelSelection: { provider: 'teleagent-direct' }, signal: undefined }, async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }] }));
  assert.equal(noImage.messages[0].content[0].text, 'plain');

  // TA provider with an image: the pre-step must not crash before the CLI runs
  // (the real CLI path is exercised by the installed-plugin integration, not here).
  const transformed = await handler({ modelSelection: { provider: 'teleagent-direct' }, signal: undefined }, async () => decision);
  assert.equal(transformed.messages[0].content.length, 2, 'block count preserved');
  assert.equal(transformed.messages[0].content[1].text, 'hi', 'non-image block preserved');
  assert.equal(transformed.messages[0].content[0].type, 'text', 'image replaced by evidence text');
  assert.match(transformed.messages[0].content[0].text, /modlens vision bridge|could not be read/);
});
