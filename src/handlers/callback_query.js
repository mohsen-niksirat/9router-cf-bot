/**
 * Telegram callback_query handler for 9Router CF Bot.
 */

import { decryptKey, maskKey } from '../lib/crypto.js';
import { getGlobalAdminStats } from '../lib/db.js';
import { ROUTING_POLICIES } from '../lib/providers.js';
import { runStreamingChatTurn } from '../lib/chat_runner.js';
import { PERSONAS } from '../lib/tools.js';
import {
  adminPanelKeyboard as neoAdminPanelKeyboard,
  checkSponsorMembership,
  sponsorGateKeyboard,
} from '../lib/admin.js';
import { getUserLang, setUserLang, t } from '../lib/i18n.js';
import { isAdmin } from './message.js';
import {
  escHtml,
  mainMenuKeyboard,
  mainReplyKeyboard,
  keysKeyboard,
  keyDetailKeyboard,
  providerPickerForKey,
  providersKeyboard,
  providerDetailKeyboard,
  providerDeleteModelKeyboard,
  combosKeyboard,
  comboDetailKeyboard,
  routingPolicyKeyboard,
  comboProviderPickerKeyboard,
  wizardComboProviderPickerKeyboard,
  chatActionsKeyboard,
  backKeyboard,
  promptsKeyboard,
  promptDetailKeyboard,
  newChatPickerKeyboard,
  sessionsKeyboard,
  sessionDetailKeyboard,
  adminPanelKeyboard,
  personasKeyboard,
  quickModelPickerKeyboard,
} from '../lib/keyboards.js';

export async function handleCallbackQuery(query, { tg, db, encSecret, appBaseUrl, env = null }) {
  try {
    await processCallback(query, { tg, db, encSecret, appBaseUrl, env });
  } finally {
    if (query?.id) {
      await tg.answerCallbackQuery({ callback_query_id: query.id }).catch(() => {});
    }
  }
}

async function processCallback(query, { tg, db, encSecret, appBaseUrl, env = null }) {
  if (!query?.data || !query.message?.chat) return;
  const data = query.data;
  const from = query.from;
  const message = query.message;
  const chatId = message.chat.id;
  const messageId = message.message_id;

  const { user } = await db.getOrCreateUser(from);

  const edit = async (text, reply_markup, parse_mode = 'HTML') => {
    await tg.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: text.slice(0, 4096),
      parse_mode,
      reply_markup,
    }).catch(() => {});
  };

  if (data === 'noop') return;

  if (data === 'sponsor:recheck') {
    const check = await checkSponsorMembership(tg, db, from.id).catch(() => ({ ok: true, missing: [] }));
    const lang = await getUserLang(db, from.id).catch(() => 'fa');
    if (check.ok) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '✅ عضویت تایید شد!' }).catch(() => {});
      await edit('✅ <b>عضویت شما تایید شد!</b>\nاکنون می‌توانید از تمام امکانات ربات استفاده کنید.', backKeyboard('a:menu'));
    } else {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ هنوز در همه کانال‌ها عضو نشده‌اید.', show_alert: true }).catch(() => {});
      await edit(t(lang, 'sponsor_gate'), sponsorGateKeyboard(check.missing));
    }
    return;
  }

  if (data === 'lang:fa' || data === 'lang:en') {
    const nextLang = data === 'lang:en' ? 'en' : 'fa';
    await setUserLang(db, from.id, nextLang);
    await tg.answerCallbackQuery({ callback_query_id: query.id, text: nextLang === 'en' ? 'English 🇺🇸' : 'فارسی 🇮🇷' }).catch(() => {});
    await edit(t(nextLang, 'lang_switched'), {
      inline_keyboard: [
        [
          { text: `${nextLang === 'fa' ? '✅ ' : ''}فارسی 🇮🇷`, callback_data: 'lang:fa' },
          { text: `${nextLang === 'en' ? '✅ ' : ''}English 🇺🇸`, callback_data: 'lang:en' },
        ],
        [{ text: '🔙 بازگشت', callback_data: 'a:menu' }],
      ],
    });
    return;
  }

  if (
    data === 'admin:stats' ||
    data === 'admin:sponsors' ||
    data === 'admin:banned' ||
    data === 'admin:broadcast' ||
    data === 'admin:broadcast_help' ||
    data === 'admin:users' ||
    data === 'admin:user_help'
  ) {
    const hasEnvAdmins = Boolean(env?.ADMIN_USER_ID || env?.ADMIN_IDS);
    const callerIsAdmin = hasEnvAdmins
      ? isAdmin(from.id, env)
      : await db.isBotAdmin(from.id).catch(() => false);
    if (!callerIsAdmin) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⛔ دسترسی غیرمجاز.', show_alert: true }).catch(() => {});
      return;
    }

    if (data === 'admin:stats') {
      const g = await getGlobalAdminStats(db);
      const topProvLines = g.topProviders.length
        ? g.topProviders.slice(0, 5).map((p) => `• <b>${escHtml(p.name)}</b>: <code>${p.tokens.toLocaleString()}</code>`).join('\n')
        : '—';
      await edit(
        `📊 <b>آمار کلی ربات (ادمین)</b>\n\n` +
          `👥 کاربران: <b>${g.totalUsers.toLocaleString()}</b> (امروز: <code>${g.activeUsersToday.toLocaleString()}</code> | ۷ روز: <code>${g.activeUsers7d.toLocaleString()}</code>)\n` +
          `💬 جلسات: <b>${g.totalSessions.toLocaleString()}</b> | پیام‌ها: <b>${g.totalMessages.toLocaleString()}</b>\n` +
          `🔑 کلیدها: <b>${g.totalKeys.toLocaleString()}</b> (فعال: <code>${g.activeKeys.toLocaleString()}</code>)\n` +
          `🔥 توکن کل: <code>${g.globalTokens.all.toLocaleString()}</code> (امروز: <code>${g.globalTokens.today.toLocaleString()}</code>)\n\n` +
          `<b>برترین ارائه‌دهنده‌ها:</b>\n${topProvLines}`,
        neoAdminPanelKeyboard()
      );
      return;
    }

    if (data === 'admin:sponsors') {
      const channels = await db.getSponsorChannels();
      const lines = channels.length
        ? channels.map((c, i) => `${i + 1}. <code>${escHtml(c.id)}</code> — ${escHtml(c.url || '')}`).join('\n')
        : '— هیچ کانال اسپانسری ثبت نشده است.';
      await edit(
        `📣 <b>کانال‌های عضویت اجباری (${channels.length})</b>\n\n${lines}\n\n` +
          `دستورات:\n• <code>/sponsor add @channel [url]</code>\n• <code>/sponsor remove @channel</code>`,
        neoAdminPanelKeyboard()
      );
      return;
    }

    if (data === 'admin:banned') {
      const banned = await db.getConfigJson('banned_users', []);
      const list = Array.isArray(banned) ? banned : [];
      const lines = list.length ? list.map((id, i) => `${i + 1}. <code>${escHtml(id)}</code>`).join('\n') : '— کاربری مسدود نیست.';
      await edit(
        `🚫 <b>کاربران مسدودشده (${list.length})</b>\n\n${lines}\n\n` +
          `دستورات:\n• <code>/ban &lt;tgId&gt;</code>\n• <code>/unban &lt;tgId&gt;</code>`,
        neoAdminPanelKeyboard()
      );
      return;
    }

    if (data === 'admin:broadcast' || data === 'admin:broadcast_help') {
      await edit(
        `📢 <b>راهنمای ارسال همگانی و پیام مستقیم</b>\n\n` +
          `• ارسال به همه کاربران:\n<code>/broadcast متن پیام شما</code>\n\n` +
          `• ارسال پیام مستقیم به یک کاربر:\n<code>/dm &lt;tgId&gt; متن پیام</code>`,
        neoAdminPanelKeyboard()
      );
      return;
    }

    if (data === 'admin:users' || data === 'admin:user_help') {
      await edit(
        `👥 <b>راهنمای مدیریت کاربران</b>\n\n` +
          `• مشاهده پروفایل و آمار کاربر:\n<code>/user &lt;tgId&gt;</code>\n` +
          `• مسدود کردن کاربر:\n<code>/ban &lt;tgId&gt;</code>\n` +
          `• رفع مسدودیت:\n<code>/unban &lt;tgId&gt;</code>`,
        neoAdminPanelKeyboard()
      );
      return;
    }
  }

  if (data === 'manus:check') {
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
    if (!user.currentTaskId) {
      await tg.answerCallbackQuery({
        callback_query_id: query.id,
        text: 'تسک فعالی پیدا نشد.',
        show_alert: true,
      }).catch(() => {});
      return;
    }
    await tg.answerCallbackQuery({
      callback_query_id: query.id,
      text: '🔄 در حال بررسی وضعیت Manus...',
    }).catch(() => {});
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat: message.chat,
      from,
      user,
      promptWithImages: '',
      thinkPromptNotice: '\n<i>(بررسی وضعیت تسک Manus 🔄)</i>',
      isGroup,
      targetReplyToId: isGroup ? messageId : undefined,
      checkOnly: true,
      existingTaskId: user.currentTaskId,
    });
    return;
  }

  if (data.startsWith('manus:opt:')) {
    const idx = parseInt(data.replace('manus:opt:', ''), 10);
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
    const row = await db.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .bind(`manus_opts:${user.id}`)
      .first()
      .catch(() => null);
    let opts = [];
    try { opts = JSON.parse(row?.value || '[]'); } catch {}
    const chosen = opts[idx];
    if (!chosen) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ گزینه منقضی شده است.', show_alert: true }).catch(() => {});
      return;
    }
    await tg.answerCallbackQuery({ callback_query_id: query.id, text: `💬 ارسال پاسخ: ${chosen.slice(0, 40)}` }).catch(() => {});
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat: message.chat,
      from,
      user,
      promptWithImages: chosen,
      historyPromptText: chosen,
      thinkPromptNotice: `\n<i>(پاسخ انتخاب‌شده: ${escHtml(chosen.slice(0, 80))})</i>`,
      isGroup,
      targetReplyToId: isGroup ? messageId : undefined,
    });
    return;
  }

  if (data === 'chat:continue') {
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
    await tg.answerCallbackQuery({ callback_query_id: query.id, text: '▶️ در حال ادامه پاسخ...' }).catch(() => {});
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat: message.chat,
      from,
      user,
      promptWithImages: 'لطفاً ادامه پاسخ قبلی را دقیقاً از همان جایی که متوقف شد و بدون تکرار مطالب قبلی ادامه بده.',
      historyPromptText: 'ادامه بده',
      isGroup,
      targetReplyToId: isGroup ? messageId : undefined,
    });
    return;
  }

  if (data === 'chat:regen') {
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
    const history = await db.getHistory(user.id);
    const lastUserMsg = [...history].reverse().find((h) => h.role === 'user' && h.content);
    if (!lastUserMsg) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ پیامی برای تولید مجدد یافت نشد.', show_alert: true }).catch(() => {});
      return;
    }
    await tg.answerCallbackQuery({ callback_query_id: query.id, text: '🔄 در حال تولید مجدد پاسخ...' }).catch(() => {});
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat: message.chat,
      from,
      user,
      promptWithImages: lastUserMsg.content,
      historyPromptText: lastUserMsg.content,
      thinkPromptNotice: '\n<i>(تولید مجدد پاسخ 🔄)</i>',
      isGroup,
      targetReplyToId: isGroup ? messageId : undefined,
    });
    return;
  }

  if (data === 'chat:summarize') {
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
    const history = await db.getHistory(user.id);
    const lastAsstMsg = [...history].reverse().find((h) => h.role === 'assistant' && h.content);
    if (!lastAsstMsg) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ پاسخی برای خلاصه‌سازی یافت نشد.', show_alert: true }).catch(() => {});
      return;
    }
    await tg.answerCallbackQuery({ callback_query_id: query.id, text: '📝 در حال خلاصه‌سازی پاسخ...' }).catch(() => {});
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat: message.chat,
      from,
      user,
      promptWithImages: `لطفاً متن زیر را به صورت خلاصه، دقیق و در قالب بولت‌پوینت‌های فارسی خلاصه کن:\n\n${lastAsstMsg.content}`,
      historyPromptText: 'خلاصه پاسخ قبلی',
      thinkPromptNotice: '\n<i>(خلاصه‌سازی پاسخ 📝)</i>',
      isGroup,
      targetReplyToId: isGroup ? messageId : undefined,
    });
    return;
  }

  if (data === 'chat:translate') {
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
    const history = await db.getHistory(user.id);
    const lastAsstMsg = [...history].reverse().find((h) => h.role === 'assistant' && h.content);
    if (!lastAsstMsg) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ پاسخی برای ترجمه یافت نشد.', show_alert: true }).catch(() => {});
      return;
    }
    await tg.answerCallbackQuery({ callback_query_id: query.id, text: '🌐 در حال ترجمه به فارسی...' }).catch(() => {});
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat: message.chat,
      from,
      user,
      promptWithImages: `لطفاً متن زیر را به فارسی روان، طبیعی و دقیق ترجمه کن:\n\n${lastAsstMsg.content}`,
      historyPromptText: 'ترجمه فارسی پاسخ قبلی',
      thinkPromptNotice: '\n<i>(ترجمه به فارسی 🌐)</i>',
      isGroup,
      targetReplyToId: isGroup ? messageId : undefined,
    });
    return;
  }

  if (data.startsWith('model:quick:')) {
    const [, , provIdStr, idxStr] = data.split(':');
    const prov = await db.getProviderById(parseInt(provIdStr, 10), user.id);
    if (!prov) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ ارائه‌دهنده یافت نشد.', show_alert: true }).catch(() => {});
      return;
    }
    let models = [];
    if (Array.isArray(prov.models)) {
      models = prov.models;
    } else {
      try { models = JSON.parse(prov.models || '[]'); } catch {}
    }
    const chosen = models[parseInt(idxStr, 10)];
    if (!chosen) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ مدل موردنظر یافت نشد.', show_alert: true }).catch(() => {});
      return;
    }
    await db.updateProviderDefaultModel(prov.id, user.id, chosen);
    prov.defaultModel = chosen;
    await tg.answerCallbackQuery({ callback_query_id: query.id, text: `✅ مدل فعال: ${chosen}` }).catch(() => {});
    await edit(`✅ مدل فعال به <code>${escHtml(chosen)}</code> تغییر یافت.`, quickModelPickerKeyboard(prov, chosen));
    return;
  }

  if (data === 'chat:alt') {
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
    const combo = await db.getActiveCombo(user);
    if (!combo || !combo.providerSlugs || combo.providerSlugs.length <= 1) {
      await tg.answerCallbackQuery({
        callback_query_id: query.id,
        text: '⚠️ برای تغییر به مدل بعدی، کمبوی فعال شما باید بیش از ۱ ارائه‌دهنده داشته باشد.',
        show_alert: true,
      }).catch(() => {});
      return;
    }
    const history = await db.getHistory(user.id);
    const lastUserMsg = [...history].reverse().find((h) => h.role === 'user' && h.content);
    if (!lastUserMsg) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ پیامی برای ارسال مجدد یافت نشد.', show_alert: true }).catch(() => {});
      return;
    }
    const rotated = [...combo.providerSlugs.slice(1), combo.providerSlugs[0]];
    await db.updateCombo(combo.id, user.id, { providerSlugs: rotated });
    const nextProv = rotated[0];
    await tg.answerCallbackQuery({ callback_query_id: query.id, text: `🔀 ارسال مجدد با ${nextProv}...` }).catch(() => {});
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat: message.chat,
      from,
      user: { ...user, activeKeyId: null },
      promptWithImages: lastUserMsg.content,
      historyPromptText: lastUserMsg.content,
      thinkPromptNotice: `\n<i>(مدل بعدی: ${escHtml(nextProv)} 🔀)</i>`,
      isGroup,
      targetReplyToId: isGroup ? messageId : undefined,
    });
    return;
  }

  if (data.startsWith('chat:cancel:')) {
    const reqId = data.replace('chat:cancel:', '');
    const ownerId = parseInt(reqId.split('_')[0], 10);
    if (user.id !== ownerId) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⛔ این درخواست متعلق به شما نیست!', show_alert: true }).catch(() => {});
      return;
    }
    await db.cancelChatRequest(user.id, reqId);
    await edit('❌ <b>درخواست لغو شد.</b>', chatActionsKeyboard(true));
    return;
  }

  if (data === 'a:toggle_stream') {
    const next = await db.toggleUserStreamMode(user.id);
    const updatedUser = await db.getUser(from.id);
    const combo = await db.getActiveCombo(updatedUser);
    const activeKey = updatedUser.activeKeyId ? await db.getKeyById(updatedUser.activeKeyId, updatedUser.id) : null;
    const activeLabel = activeKey
      ? `🔑 کلید فعال: <b>${escHtml(activeKey.label || activeKey.providerSlug)}</b>`
      : `کمبوی فعال: <b>${combo ? escHtml(combo.name) : 'انتخاب نشده'}</b>`;
    await edit(
      `🤖 <b>منوی اصلی 9Router CF Bot</b>\n\n${activeLabel}\n⚡ استریم: <b>${next === 1 ? '🟢 روشن' : '⚪ خاموش'}</b>`,
      mainMenuKeyboard(updatedUser, combo, activeKey, appBaseUrl)
    );
    return;
  }

  if (data === 'a:menu') {
    await db.clearWizard(from.id);
    const combo = await db.getActiveCombo(user);
    const activeKey = user.activeKeyId ? await db.getKeyById(user.activeKeyId, user.id) : null;
    const activeLabel = activeKey
      ? `🔑 کلید فعال: <b>${escHtml(activeKey.label || activeKey.providerSlug)}</b>`
      : `کمبوی فعال: <b>${combo ? escHtml(combo.name) : 'انتخاب نشده'}</b>`;
    await edit(`🤖 <b>منوی اصلی 9Router CF Bot</b>\n\n${activeLabel}`, mainMenuKeyboard(user, combo, activeKey, appBaseUrl));
    return;
  }

  if (data === 'a:help') {
    await edit(
      '❓ <b>راهنمای 9Router CF Bot</b>\n\n' +
        '۱. کلید API اضافه کن (<code>/keys</code>)\n' +
        '۲. کمبو بساز (<code>/combos</code>) یا مستقیم کلید انتخاب کن\n' +
        '۳. با <code>/new</code> گفتگو را شروع کن و متن، <b>ویس</b>، <b>تصویر</b>، <b>لینک</b>، <b>فایل کد</b> یا <b>PDF</b> بفرست!\n\n' +
        '⚡ <b>دستورات هوشمند:</b>\n' +
        '• <code>/img &lt;توضیح&gt;</code> — ساخت تصویر با هوش مصنوعی\n' +
        '• <code>/web &lt;سوال&gt;</code> — جستجوی زنده وب + پاسخ\n' +
        '• <code>/team &lt;هدف&gt;</code> — اجرای تیم ۳ ایجنتی روی پروژه\n' +
        '• <code>/arena &lt;سوال&gt;</code> — مقایسه همزمان ۲ مدل\n' +
        '• <code>/persona</code> — تغییر شخصیت و لحن دستیار',
      backKeyboard('a:menu')
    );
    return;
  }

  if (data.startsWith('persona:set:')) {
    const personaId = data.replace('persona:set:', '').trim();
    const chosen = PERSONAS.find((p) => p.id === personaId);
    if (!chosen) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ شخصیت یافت نشد.', show_alert: true }).catch(() => {});
      return;
    }
    await db.db
      .prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(`persona:${user.id}`, personaId)
      .run();
    await edit(
      `🎭 <b>شخصیت دستیار تغییر کرد!</b>\n\nشخصیت فعال: <b>${escHtml(chosen.name || chosen.label || chosen.id)}</b>`,
      personasKeyboard(PERSONAS, personaId)
    );
    return;
  }

  if (data === 'persona:reset') {
    await db.db.prepare('DELETE FROM config WHERE key = ?').bind(`persona:${user.id}`).run();
    await edit(
      '🎭 <b>شخصیت دستیار به حالت پیش‌فرض بازنشانی شد.</b>',
      personasKeyboard(PERSONAS, 'default')
    );
    return;
  }

  if (data === 'a:new_chat') {
    const [comboList, allKeys, providers] = await Promise.all([
      db.getCombos(user.id),
      db.getKeys(user.id),
      db.getUserProviders(user.id),
    ]);
    await edit(
      '💬 <b>شروع گفتگوی جدید</b>\n\nکمبو یا کلید موردنظر را انتخاب کنید:',
      newChatPickerKeyboard(comboList, allKeys, providers, user.activeComboId, user.activeKeyId)
    );
    return;
  }

  if (data.startsWith('chat:pick:c:')) {
    const comboId = parseInt(data.replace('chat:pick:c:', ''), 10);
    const combo = await db.getComboById(comboId, user.id);
    if (!combo) return;
    await db.startChatSession(user.id, { comboId });
    await edit(
      `💬 <b>گفتگوی جدید آغاز شد!</b>\n🔀 کمبو: <b>${escHtml(combo.name)}</b>\n🌐 ارائه‌دهنده‌ها: <code>${escHtml(combo.providerSlugs.join(' → '))}</code>`,
      chatActionsKeyboard(true)
    );
    await tg.sendMessage({
      chat_id: chatId,
      text: '👇 نوار وضعیت گفتگو (چت فعال):',
      reply_markup: mainReplyKeyboard(from.id, true, user.streamMode, appBaseUrl),
    }).catch(() => {});
    return;
  }

  if (data.startsWith('chat:pick:k:')) {
    const keyId = parseInt(data.replace('chat:pick:k:', ''), 10);
    const key = await db.getKeyById(keyId, user.id);
    if (!key) return;
    const prov = await db.getProviderBySlug(user.id, key.providerSlug);
    await db.startChatSession(user.id, { keyId });
    await edit(
      `💬 <b>گفتگوی جدید آغاز شد!</b>\n🔑 کلید: <b>${escHtml(key.label || key.providerSlug)}</b>\n🎯 مدل پیش‌فرض: <code>${escHtml(prov?.defaultModel || 'تعیین‌نشده')}</code>`,
      chatActionsKeyboard(true)
    );
    await tg.sendMessage({
      chat_id: chatId,
      text: '👇 نوار وضعیت گفتگو (چت فعال):',
      reply_markup: mainReplyKeyboard(from.id, true, user.streamMode, appBaseUrl),
    }).catch(() => {});
    return;
  }

  if (data === 'a:end_chat') {
    await db.endChatSession(user.id);
    const updatedUser = (await db.getUser(from.id)) || { ...user, chatSessionActive: 0 };
    const combo = await db.getActiveCombo(updatedUser);
    const activeKey = updatedUser.activeKeyId ? await db.getKeyById(updatedUser.activeKeyId, updatedUser.id) : null;
    await edit('🛑 <b>گفتگو به پایان رسید.</b>', mainMenuKeyboard(updatedUser, combo, activeKey, appBaseUrl));
    await tg.sendMessage({
      chat_id: chatId,
      text: '👇 منوی اصلی:',
      reply_markup: mainReplyKeyboard(from.id, false, updatedUser.streamMode, appBaseUrl),
    }).catch(() => {});
    return;
  }

  // ─── Prompts ──────────────────────────────────────────────────────────────
  if (data === 'a:prompts') {
    const prompts = await db.getSavedPrompts(user.id);
    await edit(`📋 <b>پرامپت‌های ذخیره‌شده (${prompts.length})</b>`, promptsKeyboard(prompts));
    return;
  }
  if (data === 'prm:new') {
    await db.setWizard(from.id, 'prompt:title');
    await edit('📝 عنوان پرامپت جدید را ارسال کنید:', backKeyboard('a:prompts'));
    return;
  }
  if (data.startsWith('prm:view:')) {
    const id = parseInt(data.replace('prm:view:', ''), 10);
    const p = await db.getSavedPromptById(id, user.id);
    if (!p) { await edit('❌ پرامپت یافت نشد.', backKeyboard('a:prompts')); return; }
    await edit(`📝 <b>${escHtml(p.title)}</b>\n\n<code>${escHtml(p.prompt)}</code>`, promptDetailKeyboard(id));
    return;
  }
  if (data.startsWith('prm:del:')) {
    const id = parseInt(data.replace('prm:del:', ''), 10);
    await db.deleteSavedPrompt(id, user.id);
    const prompts = await db.getSavedPrompts(user.id);
    await edit('🗑️ پرامپت حذف شد.', promptsKeyboard(prompts));
    return;
  }

  // ─── Sessions ─────────────────────────────────────────────────────────────
  if (data === 'a:sessions') {
    const list = await db.getChatSessions(user.id, 10);
    await edit(`📜 <b>آرشیو گفتگوها (${list.length})</b>`, sessionsKeyboard(list));
    return;
  }
  if (data.startsWith('ses:v:')) {
    const sId = parseInt(data.replace('ses:v:', ''), 10);
    const s = await db.getChatSessionById(sId, user.id);
    if (!s) { await edit('❌ گفتگو یافت نشد.', backKeyboard('a:sessions')); return; }
    await edit(
      `📜 <b>${escHtml(s.title)}</b>\n🤖 <code>${escHtml(s.provider || '—')} / ${escHtml(s.model || '—')}</code>\n💬 پیام‌ها: <b>${s.messageCount || 0}</b>`,
      sessionDetailKeyboard(sId)
    );
    return;
  }
  if (data.startsWith('ses:res:')) {
    const sId = parseInt(data.replace('ses:res:', ''), 10);
    const s = await db.restoreChatSession(sId, user.id);
    if (!s) { await edit('❌ گفتگو یافت نشد.', backKeyboard('a:sessions')); return; }
    await edit(`✅ گفتگوی «<b>${escHtml(s.title)}</b>» فعال شد.`, chatActionsKeyboard(true));
    await tg.sendMessage({ chat_id: chatId, text: '👇 نوار گفتگو (چت فعال):', reply_markup: mainReplyKeyboard(from.id, true, user.streamMode, appBaseUrl) }).catch(() => {});
    return;
  }
  if (data.startsWith('ses:del:')) {
    const sId = parseInt(data.replace('ses:del:', ''), 10);
    await db.deleteChatSession(sId, user.id);
    const list = await db.getChatSessions(user.id, 10);
    await edit('🗑️ گفتگو حذف شد.', sessionsKeyboard(list));
    return;
  }

  // ─── Stats & Admin ────────────────────────────────────────────────────────
  if (data === 'a:stats') {
    const stats = await db.getUsageStats(user.id);
    const lines = Object.entries(stats.byProvider).map(([p, t]) => `• <b>${escHtml(p)}</b>: <code>${t.toLocaleString()}</code>`).join('\n') || '—';
    await edit(`📊 <b>آمار توکن‌ها</b>\nامروز: <code>${stats.today.toLocaleString()}</code>\n۷ روز: <code>${stats.week.toLocaleString()}</code>\n۳۰ روز: <code>${stats.month.toLocaleString()}</code>\nکل: <code>${stats.allTime.toLocaleString()}</code>\n\n${lines}`, backKeyboard('a:menu'));
    return;
  }
  if (data.startsWith('adm:users:')) {
    if (!(await db.isBotAdmin(from.id))) return;
    const page = parseInt(data.replace('adm:users:', ''), 10) || 0;
    const [stats, userPage] = await Promise.all([db.getBotAdminStats(), db.getUsersPage(page, 10)]);
    const usersText = userPage.users.map((u, i) => `${page * 10 + i + 1}. <b>${escHtml(u.name || 'بدون نام')}</b> (<code>${u.tgId}</code>)`).join('\n') || '—';
    await edit(`👑 <b>پنل مدیریت</b>\n👥 کل: <b>${stats.totalUsers}</b> | فعال امروز: <b>${stats.todayActive}</b>\n\n${usersText}`, adminPanelKeyboard(userPage.page, userPage.totalPages));
    return;
  }

  // ─── Keys ─────────────────────────────────────────────────────────────────
  if (data === 'a:keys') {
    const [allKeys, providers] = await Promise.all([db.getKeys(user.id), db.getUserProviders(user.id)]);
    await edit(`🔑 <b>مدیریت کلیدها (${allKeys.length})</b>`, keysKeyboard(allKeys, providers));
    return;
  }
  if (data.startsWith('k:view:')) {
    const keyId = parseInt(data.replace('k:view:', ''), 10);
    const allKeys = await db.getKeys(user.id);
    const k = allKeys.find((x) => x.id === keyId);
    if (!k) { await edit('❌ کلید یافت نشد.', backKeyboard('a:keys')); return; }
    const plain = await decryptKey(k.apiKeyEnc, encSecret);
    await edit(
      `🔑 <b>${escHtml(k.label)}</b>\nارائه‌دهنده: <b>${escHtml(k.providerSlug)}</b>\nوضعیت: <b>${k.status}</b>\nکلید: <code>${escHtml(maskKey(plain))}</code>\nتوکن: <code>${k.totalTokens.toLocaleString()}</code>`,
      keyDetailKeyboard(k, allKeys)
    );
    return;
  }
  if (data.startsWith('k:up:') || data.startsWith('k:dn:')) {
    const dir = data.startsWith('k:up:') ? 'up' : 'down';
    const keyId = parseInt(data.replace(/^k:(up|dn):/, ''), 10);
    await db.moveKeyPriority(keyId, dir, user.id);
    const [allKeys, providers] = await Promise.all([db.getKeys(user.id), db.getUserProviders(user.id)]);
    await edit('✅ اولویت کلید تغییر کرد.', keysKeyboard(allKeys, providers));
    return;
  }
  if (data.startsWith('k:del:')) {
    const keyId = parseInt(data.replace('k:del:', ''), 10);
    await db.deleteKey(keyId, user.id);
    const [allKeys, providers] = await Promise.all([db.getKeys(user.id), db.getUserProviders(user.id)]);
    await edit('🗑️ کلید حذف شد.', keysKeyboard(allKeys, providers));
    return;
  }
  if (data.startsWith('k:reset:')) {
    const keyId = parseInt(data.replace('k:reset:', ''), 10);
    await db.reactivateKey(keyId, user.id);
    const [allKeys, providers] = await Promise.all([db.getKeys(user.id), db.getUserProviders(user.id)]);
    await edit('✅ کلید مجدداً فعال شد.', keysKeyboard(allKeys, providers));
    return;
  }
  if (data === 'k:add_pick_prov') {
    const providers = await db.getUserProviders(user.id);
    await edit('🔑 ارائه‌دهنده را انتخاب کنید:', providerPickerForKey(providers));
    return;
  }
  if (data.startsWith('k:add:')) {
    const slug = data.replace('k:add:', '');
    const prov = await db.getProviderBySlug(user.id, slug);
    if (!prov) { await edit('❌ ارائه‌دهنده یافت نشد.', backKeyboard('a:keys')); return; }
    await db.setWizard(from.id, `key:add:${slug}`, { label: `${prov.name} Key` });
    await edit(`🔑 کلید API مربوط به <b>${escHtml(prov.name)}</b> را ارسال کنید:`, backKeyboard('k:add_pick_prov'));
    return;
  }

  // ─── Providers ────────────────────────────────────────────────────────────
  if (data === 'a:providers') {
    const providers = await db.getUserProviders(user.id);
    await edit(`🌐 <b>ارائه‌دهنده‌ها (${providers.length})</b>`, providersKeyboard(providers));
    return;
  }
  if (data.startsWith('p:view:')) {
    const provId = parseInt(data.replace('p:view:', ''), 10);
    const prov = await db.getProviderById(provId, user.id);
    if (!prov) { await edit('❌ یافت نشد.', backKeyboard('a:providers')); return; }
    await edit(`🌐 <b>${escHtml(prov.name)}</b>\n🔗 <code>${escHtml(prov.baseUrl)}</code>\n🎯 پیش‌فرض: <code>${escHtml(prov.defaultModel)}</code>`, providerDetailKeyboard(prov));
    return;
  }
  if (data.startsWith('p:sdm:')) {
    const [, , provIdStr, idxStr] = data.split(':');
    const prov = await db.getProviderById(parseInt(provIdStr, 10), user.id);
    if (!prov) return;
    let models = [];
    try { models = JSON.parse(prov.models || '[]'); } catch {}
    const chosen = models[parseInt(idxStr, 10)];
    if (!chosen) return;
    await db.updateProviderDefaultModel(prov.id, user.id, chosen);
    prov.defaultModel = chosen;
    await edit(`🌐 <b>${escHtml(prov.name)}</b>\n🎯 مدل پیش‌فرض: <code>${escHtml(chosen)}</code> ✅`, providerDetailKeyboard(prov));
    return;
  }
  if (data.startsWith('p:addm:')) {
    const provId = parseInt(data.replace('p:addm:', ''), 10);
    await db.setWizard(from.id, `prov:models_add:${provId}`);
    await edit('➕ نام مدل‌های جدید را در هر سطر یا با ویرگول بفرستید:', backKeyboard(`p:view:${provId}`));
    return;
  }
  if (data.startsWith('p:delmp:')) {
    const provId = parseInt(data.replace('p:delmp:', ''), 10);
    const prov = await db.getProviderById(provId, user.id);
    if (!prov) return;
    await edit(`🗑️ مدل موردنظر جهت حذف از <b>${escHtml(prov.name)}</b>:`, providerDeleteModelKeyboard(prov));
    return;
  }
  if (data.startsWith('p:rmm:')) {
    const [, , provIdStr, idxStr] = data.split(':');
    const prov = await db.getProviderById(parseInt(provIdStr, 10), user.id);
    if (!prov) return;
    let models = [];
    try { models = JSON.parse(prov.models || '[]'); } catch {}
    if (models.length <= 1) return;
    const removed = models.splice(parseInt(idxStr, 10), 1)[0];
    const newDef = prov.defaultModel === removed ? models[0] : prov.defaultModel;
    await db.updateProviderModels(prov.id, user.id, models, newDef);
    prov.models = JSON.stringify(models);
    prov.defaultModel = newDef;
    await edit(`🗑️ مدل <code>${escHtml(removed)}</code> حذف شد.`, providerDetailKeyboard(prov));
    return;
  }
  if (data === 'p:add') {
    await db.setWizard(from.id, 'prov:name');
    await edit('🌐 <b>افزودن ارائه‌دهنده سفارشی</b>\nنام ارائه‌دهنده را بنویسید:', backKeyboard('a:providers'));
    return;
  }
  if (data.startsWith('prov:skip_models:')) {
    const provId = parseInt(data.replace('prov:skip_models:', ''), 10);
    await db.clearWizard(from.id);
    const prov = await db.getProviderById(provId, user.id);
    await edit('✅ ارائه‌دهنده آماده شد!', prov ? providerDetailKeyboard(prov) : backKeyboard('a:providers'));
    return;
  }
  if (data.startsWith('p:del:')) {
    const provId = parseInt(data.replace('p:del:', ''), 10);
    const ok = await db.deleteCustomProvider(provId, user.id);
    const providers = await db.getUserProviders(user.id);
    await edit(ok ? '🗑️ ارائه‌دهنده حذف شد.' : '❌ ارائه‌دهنده پیش‌فرض قابل حذف نیست.', providersKeyboard(providers));
    return;
  }

  // ─── Combos ───────────────────────────────────────────────────────────────
  if (data === 'a:combos') {
    const comboList = await db.getCombos(user.id);
    const active = comboList.find((c) => c.id === user.activeComboId);
    await edit(`🔀 <b>کمبوهای من (${comboList.length})</b>\nفعال: <b>${active ? escHtml(active.name) : 'ندارم'}</b>`, combosKeyboard(comboList, user.activeComboId));
    return;
  }
  if (data.startsWith('c:view:')) {
    const id = parseInt(data.replace('c:view:', ''), 10);
    const combo = await db.getComboById(id, user.id);
    if (!combo) { await edit('❌ کمبو یافت نشد.', backKeyboard('a:combos')); return; }
    const pol = ROUTING_POLICIES[combo.routingPolicy] || { name: combo.routingPolicy };
    await edit(`🔀 <b>${escHtml(combo.name)}</b>\n🌐 <code>${escHtml(combo.providerSlugs.join(' → '))}</code>\n🔄 سیاست: <b>${pol.name}</b>`, comboDetailKeyboard(combo, user.activeComboId === id));
    return;
  }
  if (data.startsWith('c:select:')) {
    const id = parseInt(data.replace('c:select:', ''), 10);
    const combo = await db.getComboById(id, user.id);
    if (!combo) return;
    await db.updateUser(from.id, { activeComboId: id, activeKeyId: null });
    const list = await db.getCombos(user.id);
    await edit(`✅ کمبوی <b>${escHtml(combo.name)}</b> فعال شد!`, combosKeyboard(list, id));
    return;
  }
  if (data === 'c:deselect') {
    await db.updateUser(from.id, { activeComboId: null });
    const list = await db.getCombos(user.id);
    await edit('❎ کمبو غیرفعال شد.', combosKeyboard(list, null));
    return;
  }
  if (data.startsWith('c:del:')) {
    const id = parseInt(data.replace('c:del:', ''), 10);
    await db.deleteCombo(id, user.id);
    if (user.activeComboId === id) await db.updateUser(from.id, { activeComboId: null });
    const list = await db.getCombos(user.id);
    await edit('🗑️ کمبو حذف شد.', combosKeyboard(list, user.activeComboId === id ? null : user.activeComboId));
    return;
  }
  if (data.startsWith('c:editprov:')) {
    const id = parseInt(data.replace('c:editprov:', ''), 10);
    const [combo, providers] = await Promise.all([db.getComboById(id, user.id), db.getUserProviders(user.id)]);
    if (!combo) return;
    await edit(`✏️ ویرایش ارائه‌دهنده‌های <b>${escHtml(combo.name)}</b>:`, comboProviderPickerKeyboard(providers, combo.providerSlugs, id));
    return;
  }
  if (data.startsWith('c:togprov:')) {
    const [idStr, ...rest] = data.replace('c:togprov:', '').split(':');
    const id = parseInt(idStr, 10);
    const slug = rest.join(':');
    const combo = await db.getComboById(id, user.id);
    if (!combo) return;
    const slugs = combo.providerSlugs.includes(slug)
      ? combo.providerSlugs.filter((s) => s !== slug)
      : [...combo.providerSlugs, slug];
    await db.updateCombo(id, user.id, { providerSlugs: slugs });
    const providers = await db.getUserProviders(user.id);
    await tg.editMessageReplyMarkup({ chat_id: chatId, message_id: messageId, reply_markup: comboProviderPickerKeyboard(providers, slugs, id) }).catch(() => {});
    return;
  }
  if (data.startsWith('c:saveprov:')) {
    const id = parseInt(data.replace('c:saveprov:', ''), 10);
    const combo = await db.getComboById(id, user.id);
    if (!combo) { await edit('❌ کمبو یافت نشد.', backKeyboard('a:combos')); return; }
    await edit('✅ ذخیره شد.', comboDetailKeyboard(combo, user.activeComboId === id));
    return;
  }
  if (data.startsWith('c:policy:')) {
    const id = parseInt(data.replace('c:policy:', ''), 10);
    await edit('🔄 سیاست مسیریابی را انتخاب کنید:', routingPolicyKeyboard(id));
    return;
  }
  if (data.startsWith('c:setpol:')) {
    const rest = data.replace('c:setpol:', '');
    const colon = rest.indexOf(':');
    const id = parseInt(rest.slice(0, colon), 10);
    const pol = rest.slice(colon + 1);
    await db.updateCombo(id, user.id, { routingPolicy: pol });
    const combo = await db.getComboById(id, user.id);
    if (!combo) return;
    await edit(`✅ سیاست روی <b>${ROUTING_POLICIES[pol]?.name || pol}</b> تنظیم شد.`, comboDetailKeyboard(combo, user.activeComboId === id));
    return;
  }
  if (data === 'c:create') {
    await db.setWizard(from.id, 'combo:name', { providerSlugs: [] });
    await edit('➕ نام کمبوی جدید را ارسال کنید:', backKeyboard('a:combos'));
    return;
  }
  if (data.startsWith('wiz:combo:pol:')) {
    const policy = data.replace('wiz:combo:pol:', '');
    const ctx = db.parseWizardData(user);
    const providers = await db.getUserProviders(user.id);
    await db.setWizard(from.id, 'combo:pickprov', { ...ctx, policy, providerSlugs: ctx.providerSlugs || [] });
    await edit('ارائه‌دهنده‌های کمبو را انتخاب کنید:', wizardComboProviderPickerKeyboard(providers, ctx.providerSlugs || []));
    return;
  }
  if (data.startsWith('wiz:togprov:')) {
    const slug = data.replace('wiz:togprov:', '');
    const ctx = db.parseWizardData(user);
    const prev = ctx.providerSlugs || [];
    const slugs = prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug];
    await db.setWizard(from.id, 'combo:pickprov', { ...ctx, providerSlugs: slugs });
    const providers = await db.getUserProviders(user.id);
    await tg.editMessageReplyMarkup({ chat_id: chatId, message_id: messageId, reply_markup: wizardComboProviderPickerKeyboard(providers, slugs) }).catch(() => {});
    return;
  }
  if (data === 'wiz:saveprov') {
    const ctx = db.parseWizardData(user);
    const slugs = ctx.providerSlugs || [];
    if (!slugs.length) {
      await tg.answerCallbackQuery({ callback_query_id: query.id, text: '⚠️ حداقل یک ارائه‌دهنده انتخاب کنید!', show_alert: true }).catch(() => {});
      return;
    }
    const combo = await db.createCombo(user.id, { name: ctx.name || 'کمبوی جدید', providerSlugs: slugs, routingPolicy: ctx.policy || 'fallback' });
    await db.clearWizard(from.id);
    if (!user.activeComboId) await db.updateUser(from.id, { activeComboId: combo.id, activeKeyId: null });
    const [list, updated] = await Promise.all([db.getCombos(user.id), db.getUser(from.id)]);
    await edit(`🎉 کمبوی «<b>${escHtml(combo.name)}</b>» ساخته شد!`, combosKeyboard(list, updated.activeComboId));
    return;
  }
  if (data === 'wiz:cancel') {
    await db.clearWizard(from.id);
    const list = await db.getCombos(user.id);
    await edit('❌ لغو شد.', combosKeyboard(list, user.activeComboId));
  }
}
