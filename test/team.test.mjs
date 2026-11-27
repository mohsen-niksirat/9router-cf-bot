import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encryptKey } from '../src/lib/crypto.js';
import {
  runTelegramTeam,
  runTelegramArena,
  extractDeliverableCodeBlock,
  resolveTeamRouting,
} from '../src/lib/telegram_team.js';

const ENC_SECRET = 'test-team-secret-32-chars-minimum';

function createMockTg() {
  const sentMessages = [];
  const editedMessages = [];
  const sentDocuments = [];
  let nextMsgId = 100;

  return {
    sentMessages,
    editedMessages,
    sentDocuments,
    async sendMessage(params) {
      const msg = { message_id: ++nextMsgId, ...params };
      sentMessages.push(msg);
      return msg;
    },
    async editMessageText(params) {
      editedMessages.push(params);
      return { ok: true };
    },
    async sendDocument(params) {
      sentDocuments.push(params);
      return { message_id: ++nextMsgId };
    },
  };
}

async function createMockDb({ activeCombo = null, pinnedKey = null, keys = null } = {}) {
  const encApiKey = await encryptKey('sk-test-1234567890abcdef', ENC_SECRET);
  const defaultKey = {
    id: 1,
    userId: 42,
    providerSlug: 'openai',
    apiKeyEnc: encApiKey,
    label: 'OpenAI Main',
    status: 'active',
  };
  const allKeys = keys ?? [pinnedKey || defaultKey];

  return {
    async getUserProviders() {
      return [
        {
          id: 1,
          userId: 42,
          name: 'OpenAI',
          slug: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          defaultModel: 'gpt-4o-mini',
          models: JSON.stringify(['gpt-4o-mini']),
        },
      ];
    },
    async getKeyById(id) {
      return allKeys.find((k) => k.id === id) || null;
    },
    async getActiveCombo() {
      return activeCombo;
    },
    async getKeys() {
      return allKeys;
    },
    async getNextKey(_userId, slug, _policy, excludeIds = []) {
      return allKeys.find((k) => k.providerSlug === slug && k.status !== 'dead' && !excludeIds.includes(k.id)) || null;
    },
    async markKeyResult() {},
    async recordUsage() {},
  };
}

describe('extractDeliverableCodeBlock', () => {
  it('extracts substantial html, py, and js code blocks', () => {
    const htmlCode = '<!DOCTYPE html>\n<html>\n<head><title>Demo</title></head>\n<body><h1>Hello World from Team</h1></body>\n</html>';
    const res = extractDeliverableCodeBlock(`نتیجه:\n\`\`\`html\n${htmlCode}\n\`\`\``);
    assert.ok(res);
    assert.equal(res.filename, 'team_deliverable.html');
    assert.equal(res.mime, 'text/html; charset=utf-8');
    assert.equal(res.code, htmlCode);

    const pyCode = 'def fib(n):\n    a, b = 0, 1\n    for _ in range(n):\n        a, b = b, a + b\n    return a\n\nprint(fib(10))';
    const pyRes = extractDeliverableCodeBlock(`\`\`\`python\n${pyCode}\n\`\`\``);
    assert.ok(pyRes);
    assert.equal(pyRes.filename, 'team_deliverable.py');

    const jsCode = 'export function greet(name) {\n  const clean = String(name || "world").trim();\n  return `Hello, ${clean}!`;\n}';
    const jsRes = extractDeliverableCodeBlock(`\`\`\`js\n${jsCode}\n\`\`\``);
    assert.ok(jsRes);
    assert.equal(jsRes.filename, 'team_deliverable.js');
  });

  it('ignores tiny code snippets below threshold', () => {
    const res = extractDeliverableCodeBlock('```js\nconsole.log(1);\n```');
    assert.equal(res, null);
  });
});

describe('resolveTeamRouting', () => {
  it('prefers pinned key, then active combo, then first active key', async () => {
    const encApiKey = await encryptKey('sk-test-key', ENC_SECRET);
    const key1 = { id: 7, userId: 42, providerSlug: 'openai', apiKeyEnc: encApiKey, status: 'active' };

    const dbPinned = await createMockDb({ pinnedKey: key1 });
    const r1 = await resolveTeamRouting(dbPinned, { id: 42, activeKeyId: 7, activeComboId: 9 });
    assert.deepEqual(r1.providerSlugs, ['openai']);
    assert.equal(r1.pinnedKeyId, 7);

    const dbCombo = await createMockDb({
      activeCombo: { id: 9, providerSlugs: ['openai'], routingPolicy: 'round_robin', modelOverrides: { openai: 'gpt-4o' } },
    });
    const r2 = await resolveTeamRouting(dbCombo, { id: 42, activeKeyId: null, activeComboId: 9 });
    assert.equal(r2.routingPolicy, 'round_robin');
    assert.equal(r2.modelOverrides.openai, 'gpt-4o');

    const dbFallback = await createMockDb();
    const r3 = await resolveTeamRouting(dbFallback, { id: 42, activeKeyId: null, activeComboId: null });
    assert.deepEqual(r3.providerSlugs, ['openai']);
    assert.equal(r3.pinnedKeyId, null);
  });
});

describe('runTelegramTeam', () => {
  it('runs 3 sequential phases, updates progress live, sends final chunks and document', async () => {
    const tg = createMockTg();
    const db = await createMockDb();
    const calls = [];

    const htmlDeliverable =
      '<!DOCTYPE html>\n<html lang="fa">\n<head><meta charset="utf-8"><title>Landing</title></head>\n<body><main><h1>صفحه فرود مدرن</h1><p>ساخته شده توسط تیم ایجنت‌ها</p></main></body>\n</html>';

    const phaseResponses = [
      '۱. طراحی صفحه فرود ساده و واکنش‌گرا\n۲. پیاده‌سازی HTML تمیز',
      `کد اولیه:\n\`\`\`html\n${htmlDeliverable}\n\`\`\``,
      `جمع‌بندی نهایی و نسخه اصلاح‌شده:\n\`\`\`html\n${htmlDeliverable}\n\`\`\``,
    ];

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      const idx = calls.length - 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: phaseResponses[idx] || 'ok' } }],
          usage: { prompt_tokens: 50, completion_tokens: 80, total_tokens: 130 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    try {
      await runTelegramTeam({
        tg,
        db,
        encSecret: ENC_SECRET,
        chat: { id: 999 },
        from: { id: 999, first_name: 'Mohsen' },
        user: { id: 42, tgId: 999, activeComboId: null, activeKeyId: null },
        goal: 'یک صفحه فرود HTML ساده بساز',
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3 AI calls in sequence
    assert.equal(calls.length, 3);
    assert.match(calls[0].body.messages[0].content, /مدیر فنی/);
    assert.match(calls[1].body.messages[0].content, /متخصص اجرا/);
    assert.match(calls[2].body.messages[0].content, /بازبین و جمع‌بندی/);

    // Initial status message + final deliverable message
    assert.ok(tg.sentMessages.length >= 2);
    assert.match(tg.sentMessages[0].text, /تیم ایجنت‌ها شروع به کار کرد/);
    assert.match(tg.sentMessages[1].text, /جمع‌بندی نهایی/);

    // 3 live progress edits (phase 2 active, phase 3 active, all done)
    assert.equal(tg.editedMessages.length, 3);
    assert.match(tg.editedMessages[0].text, /✓.*مدیر فنی/);
    assert.match(tg.editedMessages[0].text, /⏳.*متخصص اجرا/);
    assert.match(tg.editedMessages[1].text, /⏳.*بازبین و جمع‌بندی/);
    assert.match(tg.editedMessages[2].text, /✓.*بازبین و جمع‌بندی/);

    // Auto-sent downloadable HTML document
    assert.equal(tg.sentDocuments.length, 1);
    assert.equal(tg.sentDocuments[0].chat_id, 999);
    assert.equal(tg.sentDocuments[0].document.filename, 'team_deliverable.html');
    assert.equal(tg.sentDocuments[0].document.mime, 'text/html; charset=utf-8');
    const decoded = new TextDecoder().decode(tg.sentDocuments[0].document.bytes);
    assert.equal(decoded, htmlDeliverable);
  });

  it('reports friendly error when user has no active keys', async () => {
    const tg = createMockTg();
    const db = await createMockDb({ keys: [] });

    await runTelegramTeam({
      tg,
      db,
      encSecret: ENC_SECRET,
      chat: { id: 555 },
      from: { id: 555 },
      user: { id: 42, tgId: 555 },
      goal: 'تست بدون کلید',
    });

    assert.equal(tg.sentMessages.length, 1);
    assert.match(tg.sentMessages[0].text, /هیچ کلید API فعالی/);
    assert.equal(tg.sentDocuments.length, 0);
  });

  it('sends team-report.md when no code block is extracted and report > 3500 chars', async () => {
    const tg = createMockTg();
    const db = await createMockDb();
    const longReport = 'تحلیل جامع معماری سیستم و پیشنهادهای بهینه‌سازی.\n'.repeat(90); // > 3500 chars, no code block

    const origFetch = globalThis.fetch;
    let callIdx = 0;
    globalThis.fetch = async () => {
      callIdx++;
      const content = callIdx === 3 ? longReport : `فاز ${callIdx} تکمیل شد.`;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 20, completion_tokens: 40, total_tokens: 60 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    try {
      await runTelegramTeam({
        tg,
        db,
        encSecret: ENC_SECRET,
        chat: { id: 777 },
        from: { id: 777 },
        user: { id: 42, tgId: 777 },
        goal: 'گزارش معماری بنویس',
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.equal(tg.sentDocuments.length, 1);
    assert.equal(tg.sentDocuments[0].document.filename, 'team-report.md');
    assert.equal(tg.sentDocuments[0].document.mime, 'text/markdown; charset=utf-8');
    const decoded = new TextDecoder().decode(tg.sentDocuments[0].document.bytes);
    assert.equal(decoded, longReport.trim());
  });
});

describe('runTelegramArena', () => {
  it('runs 2 distinct providers in parallel and edits status message with side-by-side comparison', async () => {
    const tg = createMockTg();
    const encApiKey = await encryptKey('sk-test-arena-key', ENC_SECRET);
    const db = {
      async getUserProviders() {
        return [
          { id: 1, slug: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', models: '["gpt-4o-mini"]' },
          { id: 2, slug: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.3-70b', models: '["llama-3.3-70b"]' },
        ];
      },
      async getKeys() {
        return [
          { id: 1, userId: 42, providerSlug: 'openai', apiKeyEnc: encApiKey, status: 'active' },
          { id: 2, userId: 42, providerSlug: 'groq', apiKeyEnc: encApiKey, status: 'active' },
        ];
      },
      async getNextKey(_uid, slug) {
        return { id: slug === 'openai' ? 1 : 2, userId: 42, providerSlug: slug, apiKeyEnc: encApiKey, status: 'active' };
      },
      async markKeyResult() {},
      async recordUsage() {},
    };

    const modelsCalled = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      modelsCalled.push(body.model);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `پاسخ از ${body.model}` } }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    try {
      await runTelegramArena({
        bot: tg,
        db,
        encSecret: ENC_SECRET,
        chatId: 888,
        userId: 42,
        prompt: 'مقایسه پایتون و جاوااسکریپت',
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.equal(modelsCalled.length, 2);
    assert.ok(modelsCalled.includes('gpt-4o-mini'));
    assert.ok(modelsCalled.includes('llama-3.3-70b'));
    assert.match(tg.sentMessages[0].text, /در حال مقایسه همزمان ۲ مدل/);
    assert.equal(tg.editedMessages.length, 1);
    assert.match(tg.editedMessages[0].text, /🥊 <b>مدل ۱: openai\/gpt-4o-mini \(\d+\.\ds\)<\/b>/);
    assert.match(tg.editedMessages[0].text, /🥊 <b>مدل ۲: groq\/llama-3\.3-70b \(\d+\.\ds\)<\/b>/);
    assert.match(tg.editedMessages[0].text, /پاسخ از gpt-4o-mini/);
    assert.match(tg.editedMessages[0].text, /پاسخ از llama-3\.3-70b/);
  });

  it('falls back to 2 different models from the same provider when only 1 provider key exists', async () => {
    const tg = createMockTg();
    const encApiKey = await encryptKey('sk-single-prov', ENC_SECRET);
    const db = {
      async getUserProviders() {
        return [
          { id: 1, slug: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', models: '["gpt-4o-mini","gpt-4o"]' },
        ];
      },
      async getKeys() {
        return [{ id: 1, userId: 42, providerSlug: 'openai', apiKeyEnc: encApiKey, status: 'active' }];
      },
      async getNextKey() {
        return { id: 1, userId: 42, providerSlug: 'openai', apiKeyEnc: encApiKey, status: 'active' };
      },
      async markKeyResult() {},
      async recordUsage() {},
    };

    const modelsCalled = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      modelsCalled.push(body.model);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: `ok:${body.model}` } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    try {
      await runTelegramArena({
        bot: tg,
        db,
        encSecret: ENC_SECRET,
        chatId: 889,
        userId: 42,
        prompt: 'سلام',
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.deepEqual(modelsCalled.sort(), ['gpt-4o', 'gpt-4o-mini']);
    assert.equal(tg.editedMessages.length, 1);
  });

  it('handles 0 keys and partial model errors gracefully', async () => {
    // 0 keys case
    const tgEmpty = createMockTg();
    const dbEmpty = await createMockDb({ keys: [] });
    await runTelegramArena({
      bot: tgEmpty,
      db: dbEmpty,
      encSecret: ENC_SECRET,
      chatId: 890,
      userId: 42,
      prompt: 'تست',
    });
    assert.equal(tgEmpty.sentMessages.length, 1);
    assert.match(tgEmpty.sentMessages[0].text, /\/keys/);

    // Partial error case: model 1 succeeds, model 2 fails with 500
    const tgErr = createMockTg();
    const encApiKey = await encryptKey('sk-err-test', ENC_SECRET);
    const dbErr = {
      async getUserProviders() {
        return [
          { id: 1, slug: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', models: '["gpt-4o-mini"]' },
          { id: 2, slug: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.3-70b', models: '["llama-3.3-70b"]' },
        ];
      },
      async getKeys() {
        return [
          { id: 1, userId: 42, providerSlug: 'openai', apiKeyEnc: encApiKey, status: 'active' },
          { id: 2, userId: 42, providerSlug: 'groq', apiKeyEnc: encApiKey, status: 'active' },
        ];
      },
      async getNextKey(_uid, slug, _pol, exclude = []) {
        const id = slug === 'openai' ? 1 : 2;
        if (exclude.includes(id)) return null;
        return { id, userId: 42, providerSlug: slug, apiKeyEnc: encApiKey, status: 'active' };
      },
      async markKeyResult() {},
      async recordUsage() {},
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === 'llama-3.3-70b') {
        return new Response('Upstream error', { status: 500 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'پاسخ موفق مدل اول' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    try {
      await runTelegramArena({
        bot: tgErr,
        db: dbErr,
        encSecret: ENC_SECRET,
        chatId: 891,
        userId: 42,
        prompt: 'تست خطا',
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.equal(tgErr.editedMessages.length, 1);
    assert.match(tgErr.editedMessages[0].text, /پاسخ موفق مدل اول/);
    assert.match(tgErr.editedMessages[0].text, /❌/);
  });
});
