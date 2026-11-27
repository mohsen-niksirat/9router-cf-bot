import test from 'node:test';
import assert from 'node:assert/strict';

import { isAdmin } from '../src/handlers/message.js';
import { getGlobalAdminStats, resolveProviderName } from '../src/lib/db.js';
import {
  EXPANDABLE_THRESHOLD,
  formatTelegramResponseHtml,
} from '../src/lib/chat_runner.js';

// ─── isAdmin Tests ────────────────────────────────────────────────────────────

test('isAdmin matches single ADMIN_USER_ID', () => {
  assert.equal(isAdmin(123456789, { ADMIN_USER_ID: '123456789' }), true);
  assert.equal(isAdmin('123456789', { ADMIN_USER_ID: '123456789' }), true);
  assert.equal(isAdmin(999999, { ADMIN_USER_ID: '123456789' }), false);
});

test('isAdmin matches comma-separated ADMIN_IDS and combined env vars', () => {
  const env = { ADMIN_USER_ID: '111', ADMIN_IDS: '222, 333 , 444' };
  assert.equal(isAdmin(111, env), true);
  assert.equal(isAdmin(222, env), true);
  assert.equal(isAdmin('333', env), true);
  assert.equal(isAdmin(444, env), true);
  assert.equal(isAdmin(555, env), false);
});

test('isAdmin returns false on missing or empty env/userId', () => {
  assert.equal(isAdmin(123, null), false);
  assert.equal(isAdmin(123, {}), false);
  assert.equal(isAdmin(null, { ADMIN_USER_ID: '123' }), false);
  assert.equal(isAdmin('', { ADMIN_IDS: '123,456' }), false);
});

// ─── resolveProviderName & getGlobalAdminStats Tests ──────────────────────────

test('resolveProviderName maps custom slug and builtin slug to friendly names', () => {
  const userProviders = [
    { slug: 'c_1795708986961', name: 'My Custom Proxy' },
  ];
  assert.equal(resolveProviderName('c_1795708986961', userProviders), 'My Custom Proxy');
  assert.equal(resolveProviderName('openai', userProviders), 'OpenAI');
  assert.equal(resolveProviderName('unknown_slug', userProviders), 'unknown_slug');
});

test('getGlobalAdminStats aggregates global D1 metrics and resolves friendly provider names', async () => {
  const mockD1 = {
    prepare(sql) {
      const s = sql.replace(/\s+/g, ' ').trim();
      const stmt = {
        bind() { return stmt; },
        async first() {
          if (s.includes('FROM users')) return { c: 42 };
          if (s.includes('DISTINCT user_id')) return { c: 7 };
          if (s.includes('FROM chat_sessions')) return { c: 120 };
          if (s.includes('FROM chat_history')) return { c: 950 };
          if (s.includes('FROM user_keys')) return { total: 30, active: 25 };
          if (s.includes('FROM combos')) return { c: 15 };
          if (s.includes('FROM teams')) throw new Error('no such table: teams');
          if (s.includes('AS alltime')) return { today: 1500, d7: 12000, d30: 45000, alltime: 99000 };
          return null;
        },
        async all() {
          if (s.includes('GROUP BY provider')) {
            return {
              results: [
                { provider: 'c_1795708986961', total: 60000 },
                { provider: 'openai', total: 39000 },
              ],
            };
          }
          if (s.includes('FROM user_providers')) {
            return {
              results: [{ slug: 'c_1795708986961', name: 'AvalAI Proxy' }],
            };
          }
          return { results: [] };
        },
      };
      return stmt;
    },
  };

  const stats = await getGlobalAdminStats(mockD1);
  assert.equal(stats.totalUsers, 42);
  assert.equal(stats.activeUsersToday, 7);
  assert.equal(stats.activeUsers7d, 7);
  assert.equal(stats.totalSessions, 120);
  assert.equal(stats.totalMessages, 950);
  assert.equal(stats.totalKeys, 30);
  assert.equal(stats.activeKeys, 25);
  assert.equal(stats.totalCombos, 15);
  assert.equal(stats.totalTeams, 0);
  assert.deepEqual(stats.globalTokens, { today: 1500, d7: 12000, d30: 45000, all: 99000 });
  assert.equal(stats.topProviders.length, 2);
  assert.equal(stats.topProviders[0].name, 'AvalAI Proxy');
  assert.equal(stats.topProviders[0].tokens, 60000);
  assert.equal(stats.topProviders[1].name, 'OpenAI');
});

// ─── Expandable Blockquote Tests ──────────────────────────────────────────────

test('formatTelegramResponseHtml keeps short responses (<= 900 chars) unwrapped', () => {
  const shortText = 'سلام! این یک پاسخ کوتاه است.';
  assert.ok(shortText.length <= EXPANDABLE_THRESHOLD);
  const out = formatTelegramResponseHtml(shortText);
  assert.equal(out, shortText);
  assert.ok(!out.includes('<blockquote expandable>'));
});

test('formatTelegramResponseHtml wraps long responses (> 900 chars) in <blockquote expandable>', () => {
  const longText = 'A'.repeat(EXPANDABLE_THRESHOLD + 50);
  const out = formatTelegramResponseHtml(longText);
  assert.ok(out.startsWith('<blockquote expandable>'));
  assert.ok(out.endsWith('</blockquote>'));
  assert.ok(out.includes(longText));
});

test('formatTelegramResponseHtml wraps thinking block in <blockquote expandable> even for short answers', () => {
  const out = formatTelegramResponseHtml('پاسخ نهایی کوتاه', {
    thinking: 'مرحله ۱: بررسی سوال\nمرحله ۲: نتیجه‌گیری',
  });
  assert.ok(out.startsWith('<blockquote expandable>💭 <b>تفکر مدل:</b>'));
  assert.ok(out.includes('</blockquote>\n\nپاسخ نهایی کوتاه'));
});
