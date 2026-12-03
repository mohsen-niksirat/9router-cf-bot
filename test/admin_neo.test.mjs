import test from 'node:test';
import assert from 'node:assert/strict';

import { DbClient } from '../src/lib/db.js';
import {
  adminPanelKeyboard,
  checkSponsorMembership,
  sponsorGateKeyboard,
} from '../src/lib/admin.js';
import { getUserLang, setUserLang, t } from '../src/lib/i18n.js';

function createMockD1() {
  const kv = new Map();
  return {
    prepare(sql) {
      let bound = [];
      return {
        bind(...args) {
          bound = args;
          return this;
        },
        async first() {
          if (/SELECT\s+value\s+FROM\s+config/i.test(sql)) {
            const key = bound[0];
            return kv.has(key) ? { value: kv.get(key) } : null;
          }
          return null;
        },
        async run() {
          if (/INSERT\s+INTO\s+config/i.test(sql)) {
            kv.set(bound[0], bound[1]);
          } else if (/DELETE\s+FROM\s+config/i.test(sql)) {
            kv.delete(bound[0]);
          }
          return { success: true };
        },
        async all() {
          return { results: [] };
        },
      };
    },
  };
}

test('DbClient isUserBanned / setUserBanned toggles ban status', async () => {
  const db = new DbClient(createMockD1(), 'test-secret');

  assert.equal(await db.isUserBanned('12345'), false);

  const afterBan = await db.setUserBanned('12345', true);
  assert.ok(Array.isArray(afterBan));
  assert.ok(afterBan.includes('12345'));
  assert.equal(await db.isUserBanned('12345'), true);

  const afterUnban = await db.setUserBanned('12345', false);
  assert.ok(!afterUnban.includes('12345'));
  assert.equal(await db.isUserBanned('12345'), false);
});

test('DbClient getSponsorChannels / setSponsorChannels normalizes and persists', async () => {
  const db = new DbClient(createMockD1(), 'test-secret');

  assert.deepEqual(await db.getSponsorChannels(), []);

  const saved = await db.setSponsorChannels([
    { id: '@mychannel', title: 'My Channel', url: 'https://t.me/mychannel' },
    { id: '@second', title: 'Second' },
  ]);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].id, '@mychannel');
  assert.equal(saved[0].url, 'https://t.me/mychannel');

  const loaded = await db.getSponsorChannels();
  assert.equal(loaded.length, 2);
  assert.equal(loaded[1].id, '@second');
});

test('checkSponsorMembership allows members and reports missing channels', async () => {
  const db = new DbClient(createMockD1(), 'test-secret');
  await db.setSponsorChannels([
    { id: '@chan_a', title: 'Chan A', url: 'https://t.me/chan_a' },
    { id: '@chan_b', title: 'Chan B', url: 'https://t.me/chan_b' },
  ]);

  const tgAllMember = {
    async getChatMember() {
      return { status: 'member' };
    },
  };
  const okRes = await checkSponsorMembership(tgAllMember, db, '999');
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.missing, []);

  const tgPartial = {
    async getChatMember(chatIdOrParams) {
      const chatId = typeof chatIdOrParams === 'object' ? chatIdOrParams.chat_id : chatIdOrParams;
      if (chatId === '@chan_a') return { status: 'member' };
      return { status: 'left' };
    },
  };
  const missRes = await checkSponsorMembership(tgPartial, db, '999');
  assert.equal(missRes.ok, false);
  assert.equal(missRes.missing.length, 1);
  assert.equal(missRes.missing[0].id, '@chan_b');

  const gateKb = sponsorGateKeyboard(missRes.missing);
  assert.ok(Array.isArray(gateKb.inline_keyboard));
  const flat = gateKb.inline_keyboard.flat();
  assert.ok(flat.some((b) => b.callback_data === 'sponsor:recheck'));
});

test('i18n t() returns Persian and English strings and persists user lang', async () => {
  const db = new DbClient(createMockD1(), 'test-secret');

  assert.equal(await getUserLang(db, '42'), 'fa');
  await setUserLang(db, '42', 'en');
  assert.equal(await getUserLang(db, '42'), 'en');

  const faBanned = t('fa', 'banned');
  const enBanned = t('en', 'banned');
  assert.ok(typeof faBanned === 'string' && faBanned.length > 0);
  assert.ok(typeof enBanned === 'string' && enBanned.length > 0);
  assert.notEqual(faBanned, enBanned);

  assert.ok(t('fa', 'sponsor_gate').length > 0);
  assert.ok(t('en', 'sponsor_gate').length > 0);
});

test('adminPanelKeyboard has valid buttons with callback_data <= 64 bytes', () => {
  const kb = adminPanelKeyboard();
  assert.ok(kb && Array.isArray(kb.inline_keyboard));
  const buttons = kb.inline_keyboard.flat();
  assert.ok(buttons.length >= 4);
  for (const btn of buttons) {
    assert.ok(typeof btn.text === 'string' && btn.text.length > 0);
    if (btn.callback_data) {
      const byteLen = Buffer.byteLength(btn.callback_data, 'utf8');
      assert.ok(byteLen <= 64, `callback_data too long (${byteLen} bytes): ${btn.callback_data}`);
    }
  }
});
