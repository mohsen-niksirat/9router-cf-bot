import test from 'node:test';
import assert from 'node:assert/strict';

import { encryptKey, decryptKey, maskKey, verifyTelegramInitData } from '../src/lib/crypto.js';
import { sanitizeTelegramHtml, splitTextChunks, mainReplyKeyboard, chatActionsKeyboard } from '../src/lib/keyboards.js';
import { parseOpenAISSE } from '../src/lib/ai_router.js';

function makeSSEStream(chunks, hangAfter = false) {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      if (i < chunks.length) {
        const item = chunks[i++];
        if (item.delay) await new Promise((r) => setTimeout(r, item.delay));
        controller.enqueue(enc.encode(item.data));
        return;
      }
      if (hangAfter) await new Promise(() => {});
      else controller.close();
    },
  });
}

test('AES-256-GCM encryptKey / decryptKey round-trip and random IV', async () => {
  const secret = 'super-secret-32-byte-test-key-123456';
  const c1 = await encryptKey('sk-test-1234567890abcdef', secret);
  const c2 = await encryptKey('sk-test-1234567890abcdef', secret);
  assert.ok(c1.startsWith('gcm:'));
  assert.notEqual(c1, c2, 'Different random IVs should yield different ciphertexts');
  assert.equal(await decryptKey(c1, secret), 'sk-test-1234567890abcdef');
  assert.equal(await decryptKey(c1, 'wrong-secret'), '');
  assert.equal(maskKey('sk-test-1234567890abcdef'), 'sk-tes••••cdef');
});

test('verifyTelegramInitData validates HMAC-SHA256 signature', async () => {
  const botToken = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11';
  const enc = new TextEncoder();
  const authDate = Math.floor(Date.now() / 1000);
  const userStr = JSON.stringify({ id: 999, first_name: 'Mohsen' });
  const dataCheckString = `auth_date=${authDate}\nuser=${userStr}`;

  const webAppKey = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secretBytes = await crypto.subtle.sign('HMAC', webAppKey, enc.encode(botToken));
  const secretKey = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', secretKey, enc.encode(dataCheckString));
  const hash = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');

  const initData = new URLSearchParams({ auth_date: String(authDate), user: userStr, hash }).toString();
  const parsed = await verifyTelegramInitData(initData, botToken);
  assert.equal(parsed?.id, 999);
  assert.equal(await verifyTelegramInitData(initData, 'wrong-token'), null);
});

test('sanitizeTelegramHtml auto-closes tags & splitTextChunks respects limit', () => {
  assert.equal(sanitizeTelegramHtml('<b>hello <code>world'), '<b>hello <code>world</code></b>');
  assert.equal(sanitizeTelegramHtml('x </b> 2 < 3 & <br>'), 'x &lt;/b&gt; 2 &lt; 3 &amp; &lt;br&gt;');
  const chunks = splitTextChunks('Paragraph.\n\n'.repeat(400), 3650);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 3650));
});

test('mainReplyKeyboard includes all options & callback_data <= 64 bytes', () => {
  const active = mainReplyKeyboard(123, true, 1, 'https://example.workers.dev').keyboard.flat().map((x) => (typeof x === 'string' ? x : x.text));
  assert.ok(active.includes('🌐 ارائه‌دهنده‌ها'));
  assert.ok(active.includes('⚡ استریم: 🟢 روشن'));
  assert.ok(active.includes('❓ راهنما'));

  const kb = chatActionsKeyboard(true, true);
  for (const btn of kb.inline_keyboard.flat()) {
    assert.ok(Buffer.byteLength(btn.callback_data, 'utf8') <= 64);
  }
});

test('parseOpenAISSE finishes immediately on [DONE] even if socket hangs', async () => {
  const res = new Response(
    makeSSEStream([
      { data: 'data: {"choices":[{"delta":{"reasoning_content":"فکر..."}}]}\n\n' },
      { data: 'data: {"choices":[{"delta":{"content":"سلام "}}]}\n\n' },
      { data: 'data: {"choices":[{"delta":{"content":"کلودفلر"}}]}\n\n' },
      { data: 'data: [DONE]\n\n' },
    ], true),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
  const thoughts = [];
  const t0 = Date.now();
  const out = await parseOpenAISSE(res, (d, acc, meta) => {
    if (meta?.thinking) thoughts.push(meta.thinking);
  }, { idleTimeoutMs: 2000 });
  assert.equal(out.text, 'سلام کلودفلر');
  assert.equal(thoughts[0], 'فکر...');
  assert.ok(Date.now() - t0 < 500);
});

test('parseOpenAISSE preserves partial text if stream idles out mid-response', async () => {
  const res = new Response(
    makeSSEStream([
      { data: 'data: {"choices":[{"delta":{"content":"متن جزئی ذخیره شد"}}]}\n\n' },
    ], true),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
  const out = await parseOpenAISSE(res, () => {}, { idleTimeoutMs: 120 });
  assert.equal(out.partial, true);
  assert.equal(out.text, 'متن جزئی ذخیره شد');
});
