/**
 * Telegram message handler for 9Router CF Bot.
 * Handles private & group chats, wizards, commands, photos, documents, and AI streaming.
 */

import { decryptKey, uint8ToBase64 } from '../lib/crypto.js';
import { getGlobalAdminStats, resolveProviderName } from '../lib/db.js';
import { runStreamingChatTurn } from '../lib/chat_runner.js';
import { ROUTING_POLICIES } from '../lib/providers.js';
import {
  transcribeVoice,
  fetchUrlText,
  webSearch,
  generateImage,
  extractPdfText,
  PERSONAS,
  getPersonaPrompt,
} from '../lib/tools.js';
import { runTelegramTeam, runTelegramArena } from '../lib/telegram_team.js';
import {
  adminPanelKeyboard as neoAdminPanelKeyboard,
  checkSponsorMembership,
  sponsorGateKeyboard,
} from '../lib/admin.js';
import { getUserLang, t } from '../lib/i18n.js';
import {
  escHtml,
  buildMiniAppUrl,
  mainMenuKeyboard,
  mainReplyKeyboard,
  keysKeyboard,
  combosKeyboard,
  providersKeyboard,
  providerDetailKeyboard,
  backKeyboard,
  promptsKeyboard,
  newChatPickerKeyboard,
  sessionsKeyboard,
  adminPanelKeyboard,
  personasKeyboard,
  quickModelPickerKeyboard,
} from '../lib/keyboards.js';

const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 512 * 1024;
const TEXT_CODE_EXTS = [
  '.txt', '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.py', '.json',
  '.html', '.htm', '.css', '.scss', '.cpp', '.c', '.h', '.cs', '.java',
  '.rs', '.go', '.php', '.sh', '.ps1', '.sql', '.md', '.yaml', '.yml',
  '.toml', '.xml', '.env', '.log', '.csv', '.ini',
];

const NAV_BUTTONS = new Set([
  '🌐 ارائه‌دهنده‌ها',
  '🔑 مدیریت کلیدها',
  '🔀 کمبوهای من',
  '📜 آرشیو گفتگوها',
  '💬 چت با هوش مصنوعی',
  '💬 شروع چت جدید',
  '🛑 پایان مکالمه',
  '🔄 چت جدید',
  '📋 پرامپت‌های من',
  '📊 آمار توکن‌ها',
  '⚡ استریم: 🟢 روشن',
  '⚡ استریم: ⚪ خاموش',
  '⚡ تغییر وضعیت استریم',
  '❓ راهنما',
  '👑 پنل مدیریت',
  '❌ لغو',
  '🔙 بازگشت',
]);

export function isAdmin(userId, env) {
  if (userId === undefined || userId === null || !env) return false;
  const uid = String(userId).trim();
  if (!uid) return false;
  const rawList = [env.ADMIN_USER_ID, env.ADMIN_IDS]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .join(',');
  if (!rawList) return false;
  const ids = rawList.split(',').map((s) => s.trim()).filter(Boolean);
  return ids.includes(uid);
}

async function isGroupAdmin(tg, chatId, userId) {
  try {
    const m = await tg.getChatMember({ chat_id: chatId, user_id: userId });
    return m && ['creator', 'administrator'].includes(m.status);
  } catch {
    return false;
  }
}

async function checkIsAdmin(userId, db, env) {
  const hasEnvAdmins = Boolean(env?.ADMIN_USER_ID || env?.ADMIN_IDS);
  return hasEnvAdmins
    ? isAdmin(userId, env)
    : await db.isBotAdmin(userId).catch(() => false);
}

export async function handleMessage(message, { tg, db, encSecret, appBaseUrl, env = null }) {
  if (!message?.chat || !message.from || message.from.is_bot) return;

  const chat = message.chat;
  const from = message.from;
  const isGroup = chat.type === 'group' || chat.type === 'supergroup';
  const { user, isNew } = await db.getOrCreateUser(from);
  let text = (message.text || message.caption || '').trim();

  const callerIsAdmin = await checkIsAdmin(from.id, db, env);
  if (!callerIsAdmin && (await db.isUserBanned(from.id).catch(() => false))) {
    const lang = await getUserLang(db, from.id).catch(() => 'fa');
    await tg.sendMessage({
      chat_id: chat.id,
      text: t(lang, 'banned'),
      parse_mode: 'HTML',
      reply_to_message_id: isGroup ? message.message_id : undefined,
      allow_sending_without_reply: true,
    });
    return;
  }

  if (!isGroup && (isNew || text.startsWith('/start')) && appBaseUrl) {
    tg.setChatMenuButton({
      chat_id: chat.id,
      menu_button: { type: 'web_app', text: 'مینی‌اپ چت 🤖', web_app: { url: buildMiniAppUrl(appBaseUrl, from.id) } },
    }).catch(() => {});
  }

  let targetReplyToId = message.message_id;

  // ─── Group Chat Handling ──────────────────────────────────────────────────
  if (isGroup) {
    const lower = text.toLowerCase();
    const muted = await db.isGroupMuted(chat.id);

    if (lower === '/bot' || lower.startsWith('/bot ') || lower === 'bot' || lower.startsWith('bot ')) {
      if (!(await isGroupAdmin(tg, chat.id, from.id))) return;
      if (lower.includes('سکوت') || lower.includes('mute')) {
        await db.setGroupMuted(chat.id, true);
        await tg.sendMessage({ chat_id: chat.id, text: '🔇 <b>ربات در گروه در حالت سکوت قرار گرفت.</b>', parse_mode: 'HTML', reply_to_message_id: message.message_id, allow_sending_without_reply: true });
        return;
      }
      if (lower.includes('صحبت') || lower.includes('unmute')) {
        await db.setGroupMuted(chat.id, false);
        await tg.sendMessage({ chat_id: chat.id, text: '🔊 <b>ربات در گروه فعال شد.</b>', parse_mode: 'HTML', reply_to_message_id: message.message_id, allow_sending_without_reply: true });
        return;
      }
      if (lower.includes('test') || lower.includes('تست')) {
        const activeCombo = await db.getActiveCombo(user);
        await tg.sendMessage({ chat_id: chat.id, text: `✅ <b>9Router CF Bot آنلاین است!</b>\n🔀 کمبوی فعال شما: <b>${escHtml(activeCombo?.name || 'تعیین‌نشده')}</b>`, parse_mode: 'HTML', reply_to_message_id: message.message_id, allow_sending_without_reply: true });
        return;
      }
      await tg.sendMessage({
        chat_id: chat.id,
        text: '🛠 <b>مدیریت ربات در گروه:</b>\n🔹 <code>/bot test</code>\n🔹 <code>/bot سکوت</code>\n🔹 <code>/bot صحبت</code>',
        parse_mode: 'HTML',
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
      });
      return;
    }

    if (muted) return;

    const privateCmds = ['/start', '/keys', '/combos', '/providers', '/stats', '/prompts', '/new', '/sessions', '/admin'];
    if (privateCmds.some((c) => text.startsWith(c))) {
      const me = await tg.getMe().catch(() => null);
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ <b>تنظیمات و کلیدها فقط در چت خصوصی (پیوی) قابل مدیریت هستند.</b>',
        parse_mode: 'HTML',
        reply_to_message_id: message.message_id,
        allow_sending_without_reply: true,
        reply_markup: me?.username
          ? { inline_keyboard: [[{ text: '🤖 ورود به پیوی ربات', url: `https://t.me/${me.username}?start=group` }]] }
          : undefined,
      });
      return;
    }

    const me = await tg.getMe().catch(() => null);
    const botUsername = (me?.username || '').toLowerCase();
    const isReplyToBot = Boolean(message.reply_to_message && String(message.reply_to_message.from?.id) === String(me?.id));
    const isMentioned = Boolean(botUsername && lower.includes(`@${botUsername}`));
    const prefixes = ['bot', 'ai', 'ربات', 'روتر'];
    const startsWithPrefix = prefixes.some((p) => lower === p || lower.startsWith(`${p} `) || lower.startsWith(`${p}\n`));

    if (!isReplyToBot && !isMentioned && !startsWithPrefix) return;

    if (botUsername) text = text.replace(new RegExp(`@${botUsername}`, 'gi'), '').trim();
    for (const p of prefixes) {
      if (lower === p || lower.startsWith(`${p} `) || lower.startsWith(`${p}\n`)) {
        text = text.replace(new RegExp(`^${p}(\\s+|\n)?`, 'i'), '').trim();
        break;
      }
    }
  }

  // ─── Wizard FSM ───────────────────────────────────────────────────────────
  const wState = user.wizardState || 'idle';
  const isNavText = text.startsWith('/') || NAV_BUTTONS.has(text);

  if (isNavText && wState !== 'idle') {
    await db.clearWizard(from.id);
  }

  if (wState !== 'idle' && !isNavText) {
    const ctx = db.parseWizardData(user);

    if (wState === 'combo:policy' || wState === 'combo:pickprov') {
      await tg.sendMessage({ chat_id: chat.id, text: '👆 لطفاً با دکمه‌های همین مرحله جلو بروید یا «❌ لغو» بزنید.' });
      return;
    }

    if (wState === 'prov:name') {
      if (!text) { await tg.sendMessage({ chat_id: chat.id, text: '⚠️ نام نمی‌تواند خالی باشد.' }); return; }
      await db.setWizard(from.id, 'prov:url', { name: text });
      await tg.sendMessage({
        chat_id: chat.id,
        text: `🌐 نام: <b>${escHtml(text)}</b>\n\nحالا <b>Base URL</b> ارائه‌دهنده را بفرست:\n<i>مثال: https://api.openai.com/v1</i>`,
        parse_mode: 'HTML',
        reply_markup: backKeyboard('a:providers'),
      });
      return;
    }

    if (wState === 'prov:url') {
      const url = text.trim();
      if (!url.startsWith('http')) {
        await tg.sendMessage({ chat_id: chat.id, text: '⚠️ آدرس باید با http:// یا https:// شروع شود.' });
        return;
      }
      const prov = await db.addCustomProvider(user.id, { name: ctx.name || 'ارائه‌دهنده سفارشی', baseUrl: url, defaultModel: 'gpt-4o-mini', models: ['gpt-4o-mini'] });
      await db.setWizard(from.id, `prov:models:${prov.id}`, { name: ctx.name, baseUrl: url });
      await tg.sendMessage({
        chat_id: chat.id,
        text: `✅ ارائه‌دهنده <b>${escHtml(ctx.name)}</b> ثبت شد!\n\n📝 نام مدل‌ها را در هر سطر یا با ویرگول بفرست:`,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '⚡ استفاده از مدل پیش‌فرض (gpt-4o-mini)', callback_data: `prov:skip_models:${prov.id}` }],
            [{ text: '🔙 بازگشت', callback_data: 'a:providers' }],
          ],
        },
      });
      return;
    }

    if (wState.startsWith('prov:models_add:') || wState.startsWith('prov:models:')) {
      const isAppend = wState.startsWith('prov:models_add:');
      const provId = parseInt(wState.replace(/prov:models(_add)?:/, ''), 10);
      const prov = await db.getProviderById(provId, user.id);
      if (!prov) { await db.clearWizard(from.id); await tg.sendMessage({ chat_id: chat.id, text: '❌ ارائه‌دهنده یافت نشد.' }); return; }

      const inputModels = text.split(/[\r\n,،]+/).map((s) => s.trim()).filter(Boolean);
      if (!inputModels.length) { await tg.sendMessage({ chat_id: chat.id, text: '⚠️ حداقل نام یک مدل را وارد کنید.' }); return; }

      let existing = [];
      try { existing = JSON.parse(prov.models || '[]'); } catch {}
      const finalModels = isAppend ? Array.from(new Set([...existing, ...inputModels])) : inputModels;
      const defaultModel = prov.defaultModel && finalModels.includes(prov.defaultModel) ? prov.defaultModel : finalModels[0];

      await db.updateProviderModels(provId, user.id, finalModels, defaultModel);
      await db.clearWizard(from.id);
      const updated = await db.getProviderById(provId, user.id);
      await tg.sendMessage({
        chat_id: chat.id,
        text: `🎉 <b>مدل‌های «${escHtml(updated.name)}» ذخیره شدند!</b>\n🎯 مدل پیش‌فرض: <code>${escHtml(defaultModel)}</code>`,
        parse_mode: 'HTML',
        reply_markup: providerDetailKeyboard(updated),
      });
      return;
    }

    if (wState.startsWith('key:add:')) {
      const slug = wState.replace('key:add:', '');
      const apiKey = text.trim();
      if (!apiKey || apiKey.length < 8) {
        await tg.sendMessage({ chat_id: chat.id, text: '⚠️ کلید واردشده بسیار کوتاه است.' });
        return;
      }
      await db.addKey(user.id, { providerSlug: slug, apiKey, label: ctx.label });
      await db.clearWizard(from.id);
      const allKeys = await db.getKeys(user.id);
      const providers = await db.getUserProviders(user.id);
      await tg.sendMessage({
        chat_id: chat.id,
        text: '✅ کلید با رمزنگاری <b>AES-256-GCM</b> ذخیره شد!',
        parse_mode: 'HTML',
        reply_markup: keysKeyboard(allKeys, providers),
      });
      return;
    }

    if (wState === 'combo:name') {
      if (!text) { await tg.sendMessage({ chat_id: chat.id, text: '⚠️ نام کمبو نمی‌تواند خالی باشد.' }); return; }
      await db.setWizard(from.id, 'combo:policy', { name: text, providerSlugs: [] });
      const policyButtons = Object.entries(ROUTING_POLICIES).map(([k, v]) => [{ text: v.name, callback_data: `wiz:combo:pol:${k}`.slice(0, 64) }]);
      await tg.sendMessage({
        chat_id: chat.id,
        text: `✅ نام کمبو: <b>${escHtml(text)}</b>\n\nحالا <b>سیاست مسیریابی</b> را انتخاب کنید:`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: policyButtons },
      });
      return;
    }

    if (wState === 'prompt:title') {
      if (!text) { await tg.sendMessage({ chat_id: chat.id, text: '⚠️ عنوان نمی‌تواند خالی باشد.' }); return; }
      await db.setWizard(from.id, 'prompt:text', { title: text.trim() });
      await tg.sendMessage({
        chat_id: chat.id,
        text: `✏️ عنوان: <b>${escHtml(text.trim())}</b>\n\nحالا <b>متن کامل پرامپت</b> را بفرست:`,
        parse_mode: 'HTML',
        reply_markup: backKeyboard('a:prompts'),
      });
      return;
    }

    if (wState === 'prompt:text') {
      if (!text) { await tg.sendMessage({ chat_id: chat.id, text: '⚠️ متن پرامپت نمی‌تواند خالی باشد.' }); return; }
      const title = ctx.title || 'پرامپت سفارشی';
      await db.addSavedPrompt(user.id, { title, prompt: text.trim() });
      await db.clearWizard(from.id);
      const prompts = await db.getSavedPrompts(user.id);
      await tg.sendMessage({
        chat_id: chat.id,
        text: `✅ پرامپت «<b>${escHtml(title)}</b>» ذخیره شد!\nبا <code>پرامپت ${escHtml(title)}</code> یا <code>#${escHtml(title)}</code> در چت فراخوانی‌اش کن.`,
        parse_mode: 'HTML',
        reply_markup: promptsKeyboard(prompts),
      });
      return;
    }
  }

  // ─── Commands & Reply Navigation ──────────────────────────────────────────

  if (text === '/cancel' || text === '❌ لغو') {
    await db.clearWizard(from.id);
    const combo = await db.getActiveCombo(user);
    const activeKey = user.activeKeyId ? await db.getKeyById(user.activeKeyId, user.id) : null;
    await tg.sendMessage({ chat_id: chat.id, text: '❌ عملیات لغو شد.', reply_markup: mainMenuKeyboard(user, combo, activeKey, appBaseUrl) });
    return;
  }

  if (text.startsWith('/start')) {
    await db.clearWizard(from.id);
    const combo = await db.getActiveCombo(user);
    const activeKey = user.activeKeyId ? await db.getKeyById(user.activeKeyId, user.id) : null;
    const statusLine = activeKey
      ? `🔑 کلید فعال: <b>${escHtml(activeKey.label || activeKey.providerSlug)}</b>`
      : combo
        ? `🔀 کمبوی فعال: <b>${escHtml(combo.name)}</b>`
        : '⚠️ هنوز کمبو یا کلیدی انتخاب نکردی.';

    await tg.sendMessage({
      chat_id: chat.id,
      text: `🤖 <b>سلام ${escHtml(from.first_name)}! به 9Router CF Bot خوش آمدی</b>\n⚡ نسخه Cloudflare Workers — <b>استریم بدون محدودیت زمانی</b>\n\n${statusLine}`,
      parse_mode: 'HTML',
      reply_markup: mainMenuKeyboard(user, combo, activeKey, appBaseUrl),
    });
    await tg.sendMessage({
      chat_id: chat.id,
      text: '👇 نوار دسترسی سریع:',
      reply_markup: mainReplyKeyboard(from.id, Boolean(user.chatSessionActive), user.streamMode, appBaseUrl),
    });
    return;
  }

  if (text === '/new' || text === '/chat' || text === '💬 شروع چت جدید' || text === '🔄 چت جدید' || text === '💬 چت با هوش مصنوعی') {
    await db.clearWizard(from.id);
    const [comboList, allKeys, providers, activeCombo] = await Promise.all([
      db.getCombos(user.id),
      db.getKeys(user.id),
      db.getUserProviders(user.id),
      db.getActiveCombo(user),
    ]);
    const activeKey = user.activeKeyId ? await db.getKeyById(user.activeKeyId, user.id) : null;
    const targetInfo = activeKey
      ? `🔑 کلید <b>${escHtml(activeKey.label || activeKey.providerSlug)}</b>`
      : activeCombo
        ? `🔀 کمبوی <b>${escHtml(activeCombo.name)}</b>`
        : 'تعیین‌نشده';

    await tg.sendMessage({
      chat_id: chat.id,
      text: `💬 <b>شروع گفتگوی جدید</b>\n\n🎯 انتخاب فعال فعلی: ${targetInfo}\n\nکمبو یا کلید موردنظر را انتخاب کن:`,
      parse_mode: 'HTML',
      reply_markup: newChatPickerKeyboard(comboList, allKeys, providers, user.activeComboId, user.activeKeyId),
    });
    return;
  }

  if (text === '/end' || text === '/stop' || text === '🛑 پایان مکالمه') {
    await db.clearWizard(from.id);
    await db.endChatSession(user.id);
    const updatedUser = (await db.getUser(from.id)) || { ...user, chatSessionActive: 0 };
    const combo = await db.getActiveCombo(updatedUser);
    const activeKey = updatedUser.activeKeyId ? await db.getKeyById(updatedUser.activeKeyId, updatedUser.id) : null;
    await tg.sendMessage({
      chat_id: chat.id,
      text: '🛑 <b>گفتگو به پایان رسید و در آرشیو ذخیره شد.</b>',
      parse_mode: 'HTML',
      reply_markup: mainMenuKeyboard(updatedUser, combo, activeKey, appBaseUrl),
    });
    await tg.sendMessage({
      chat_id: chat.id,
      text: '👇 نوار منوی اصلی:',
      reply_markup: mainReplyKeyboard(from.id, false, updatedUser.streamMode, appBaseUrl),
    }).catch(() => {});
    return;
  }

  if (text === '/prompts' || text === '📋 پرامپت‌های من') {
    const prompts = await db.getSavedPrompts(user.id);
    await tg.sendMessage({
      chat_id: chat.id,
      text: `📋 <b>پرامپت‌های ذخیره‌شده (${prompts.length})</b>`,
      parse_mode: 'HTML',
      reply_markup: promptsKeyboard(prompts),
    });
    return;
  }

  if (text === '/sessions' || text === '/history' || text === '📜 آرشیو گفتگوها') {
    const list = await db.getChatSessions(user.id, 10);
    await tg.sendMessage({
      chat_id: chat.id,
      text: `📜 <b>آرشیو گفتگوهای شما (${list.length})</b>`,
      parse_mode: 'HTML',
      reply_markup: sessionsKeyboard(list),
    });
    return;
  }

  if (text === '/keys' || text === '🔑 مدیریت کلیدها') {
    const [allKeys, providers] = await Promise.all([db.getKeys(user.id), db.getUserProviders(user.id)]);
    await tg.sendMessage({
      chat_id: chat.id,
      text: `🔑 <b>مدیریت کلیدهای API</b>\nتعداد: <b>${allKeys.length}</b> کلید (رمزنگاری AES-256-GCM)`,
      parse_mode: 'HTML',
      reply_markup: keysKeyboard(allKeys, providers),
    });
    return;
  }

  if (text === '/combos' || text === '🔀 کمبوهای من') {
    const [comboList, combo] = await Promise.all([db.getCombos(user.id), db.getActiveCombo(user)]);
    await tg.sendMessage({
      chat_id: chat.id,
      text: `🔀 <b>کمبوهای من (${comboList.length})</b>\nکمبوی فعال: <b>${combo ? escHtml(combo.name) : 'ندارم'}</b>`,
      parse_mode: 'HTML',
      reply_markup: combosKeyboard(comboList, user.activeComboId),
    });
    return;
  }

  if (text === '/providers' || text === '🌐 ارائه‌دهنده‌ها') {
    const providers = await db.getUserProviders(user.id);
    await tg.sendMessage({
      chat_id: chat.id,
      text: `🌐 <b>ارائه‌دهنده‌های هوش مصنوعی (${providers.length})</b>\n🏷️ پیش‌فرض | 🔧 سفارشی`,
      parse_mode: 'HTML',
      reply_markup: providersKeyboard(providers),
    });
    return;
  }

  if (text === '/stats' || text === '📊 آمار توکن‌ها') {
    const [stats, userProviders] = await Promise.all([
      db.getUsageStats(user.id),
      db.getUserProviders(user.id),
    ]);
    const provLines = Object.entries(stats.byProvider)
      .map(([p, t]) => `• <b>${escHtml(resolveProviderName(p, userProviders))}</b>: <code>${t.toLocaleString()}</code>`)
      .join('\n') || '—';

    let statsText =
      `📊 <b>آمار مصرف توکن‌ها</b>\n\n` +
      `🗓️ امروز: <code>${stats.today.toLocaleString()}</code>\n` +
      `📅 ۷ روز: <code>${stats.week.toLocaleString()}</code>\n` +
      `📆 ۳۰ روز: <code>${stats.month.toLocaleString()}</code>\n` +
      `🌐 کل: <code>${stats.allTime.toLocaleString()}</code>\n\n` +
      `<b>به تفکیک ارائه‌دهنده:</b>\n${provLines}`;

    const hasEnvAdmins = Boolean(env?.ADMIN_USER_ID || env?.ADMIN_IDS);
    const callerIsAdmin = hasEnvAdmins
      ? isAdmin(from.id, env)
      : await db.isBotAdmin(from.id).catch(() => false);

    if (callerIsAdmin) {
      const g = await getGlobalAdminStats(db);
      const topProvLines = g.topProviders.length
        ? g.topProviders
            .slice(0, 5)
            .map((p) => `• <b>${escHtml(p.name)}</b>: <code>${p.tokens.toLocaleString()}</code>`)
            .join('\n')
        : '—';
      statsText +=
        `\n\n━━━━━━━━━━━━━━━━━━━━\n` +
        `👑 <b>آمار کلی ربات (ادمین)</b>\n\n` +
        `👥 کاربران: <b>${g.totalUsers.toLocaleString()}</b> (امروز: <code>${g.activeUsersToday.toLocaleString()}</code> | ۷ روز: <code>${g.activeUsers7d.toLocaleString()}</code>)\n` +
        `💬 جلسات: <b>${g.totalSessions.toLocaleString()}</b> | پیام‌ها: <b>${g.totalMessages.toLocaleString()}</b>\n` +
        `🔑 کلیدها: <b>${g.totalKeys.toLocaleString()}</b> (فعال: <code>${g.activeKeys.toLocaleString()}</code>)\n` +
        `🔀 کمبوها: <b>${g.totalCombos.toLocaleString()}</b> | 🤖 تیم‌ها: <b>${g.totalTeams.toLocaleString()}</b>\n\n` +
        `🔥 <b>توکن کل ربات:</b>\n` +
        `🗓️ امروز: <code>${g.globalTokens.today.toLocaleString()}</code> | 📅 ۷ روز: <code>${g.globalTokens.d7.toLocaleString()}</code>\n` +
        `📆 ۳۰ روز: <code>${g.globalTokens.d30.toLocaleString()}</code> | 🌐 کل: <code>${g.globalTokens.all.toLocaleString()}</code>\n\n` +
        `<b>برترین ارائه‌دهنده‌ها:</b>\n${topProvLines}`;
    }

    await tg.sendMessage({
      chat_id: chat.id,
      text: statsText,
      parse_mode: 'HTML',
      reply_markup: backKeyboard('a:menu'),
    });
    return;
  }

  if (text === '/stream' || text === '⚡ استریم: 🟢 روشن' || text === '⚡ استریم: ⚪ خاموش' || text === '⚡ تغییر وضعیت استریم') {
    const next = await db.toggleUserStreamMode(user.id);
    await tg.sendMessage({
      chat_id: chat.id,
      text: `⚡ <b>حالت استریم: ${next === 1 ? '🟢 روشن شد' : '⚪ خاموش شد'}!</b>`,
      parse_mode: 'HTML',
      reply_markup: isGroup ? undefined : mainReplyKeyboard(from.id, Boolean(user.chatSessionActive), next, appBaseUrl),
    });
    return;
  }

  if (text === '/help' || text === '❓ راهنما') {
    await tg.sendMessage({
      chat_id: chat.id,
      text:
        `❓ <b>راهنمای 9Router CF Bot</b>\n\n` +
        `۱. از «🔑 کلیدها» (<code>/keys</code>) کلید API اضافه کن\n` +
        `۲. از «🌐 ارائه‌دهنده‌ها» (<code>/providers</code>) مدل پیش‌فرض هر سرویس را انتخاب کن\n` +
        `۳. از «🔀 کمبوها» (<code>/combos</code>) ترکیب بساز یا مستقیم با «💬 شروع چت جدید» (<code>/new</code>) کلید/کمبو انتخاب کن\n` +
        `۴. در چت می‌توانی <b>متن، ویس/صدا (Whisper)، تصویر، لینک وب (URL)، فایل کد و فایل PDF</b> بفرستی!\n\n` +
        `⚡ <b>دستورات هوشمند:</b>\n` +
        `• <code>/img &lt;توضیح&gt;</code> — ساخت تصویر با هوش مصنوعی\n` +
        `• <code>/web &lt;سوال&gt;</code> — جستجوی زنده وب و پاسخ مستند\n` +
        `• <code>/team &lt;هدف&gt;</code> — اجرای تیم چندایجنتی روی پروژه\n` +
        `• <code>/arena &lt;سوال&gt;</code> — مقایسه همزمان ۲ مدل روی یک سوال\n` +
        `• <code>/persona</code> — انتخاب شخصیت و لحن دستیار`,
      parse_mode: 'HTML',
      reply_markup: backKeyboard('a:menu'),
    });
    return;
  }

  if (text === '/admin' || text === '/users' || text.startsWith('/admin ') || text === '👑 پنل مدیریت') {
    if (text === '/admin claim') {
      await db.addAdminTgId(from.id);
      await tg.sendMessage({ chat_id: chat.id, text: `✅ شناسه <code>${from.id}</code> به عنوان مدیر ثبت شد.`, parse_mode: 'HTML' });
      return;
    }
    if (!callerIsAdmin) {
      await tg.sendMessage({ chat_id: chat.id, text: '⛔ دسترسی غیرمجاز.' });
      return;
    }
    const stats = await db.getBotAdminStats();
    await tg.sendMessage({
      chat_id: chat.id,
      text:
        `👑 <b>پنل مدیریت 9Router CF Bot</b>\n\n` +
        `👥 کل کاربران: <b>${stats.totalUsers}</b> | فعال امروز: <b>${stats.todayActive}</b>\n` +
        `🔑 کلیدها: <b>${stats.totalKeys}</b> | توکن کل: <b>${stats.totalTokens.toLocaleString()}</b>\n\n` +
        `از دکمه‌های زیر یا دستورات <code>/ban</code>، <code>/unban</code>، <code>/user</code>، <code>/dm</code>، <code>/broadcast</code>، <code>/sponsor</code> استفاده کنید:`,
      parse_mode: 'HTML',
      reply_markup: neoAdminPanelKeyboard(),
    });
    return;
  }

  if (text === '/ban' || text.startsWith('/ban ')) {
    if (!callerIsAdmin) {
      await tg.sendMessage({ chat_id: chat.id, text: '⛔ دسترسی غیرمجاز.' });
      return;
    }
    const targetId = text.replace(/^\/ban\s*/i, '').trim().split(/\s+/)[0];
    if (!targetId) {
      await tg.sendMessage({ chat_id: chat.id, text: '⚠️ فرمت صحیح: <code>/ban &lt;tgId&gt;</code>', parse_mode: 'HTML' });
      return;
    }
    await db.setUserBanned(targetId, true);
    await tg.sendMessage({ chat_id: chat.id, text: `🚫 کاربر <code>${escHtml(targetId)}</code> مسدود شد.`, parse_mode: 'HTML' });
    return;
  }

  if (text === '/unban' || text.startsWith('/unban ')) {
    if (!callerIsAdmin) {
      await tg.sendMessage({ chat_id: chat.id, text: '⛔ دسترسی غیرمجاز.' });
      return;
    }
    const targetId = text.replace(/^\/unban\s*/i, '').trim().split(/\s+/)[0];
    if (!targetId) {
      await tg.sendMessage({ chat_id: chat.id, text: '⚠️ فرمت صحیح: <code>/unban &lt;tgId&gt;</code>', parse_mode: 'HTML' });
      return;
    }
    await db.setUserBanned(targetId, false);
    await tg.sendMessage({ chat_id: chat.id, text: `✅ مسدودیت کاربر <code>${escHtml(targetId)}</code> برداشته شد.`, parse_mode: 'HTML' });
    return;
  }

  if (text === '/user' || text.startsWith('/user ')) {
    if (!callerIsAdmin) {
      await tg.sendMessage({ chat_id: chat.id, text: '⛔ دسترسی غیرمجاز.' });
      return;
    }
    const targetId = text.replace(/^\/user\s*/i, '').trim().split(/\s+/)[0];
    if (!targetId) {
      await tg.sendMessage({ chat_id: chat.id, text: '⚠️ فرمت صحیح: <code>/user &lt;tgId&gt;</code>', parse_mode: 'HTML' });
      return;
    }
    const profile = await db.getUserByTgId(targetId);
    if (!profile) {
      await tg.sendMessage({ chat_id: chat.id, text: `❌ کاربری با شناسه <code>${escHtml(targetId)}</code> یافت نشد.`, parse_mode: 'HTML' });
      return;
    }
    await tg.sendMessage({
      chat_id: chat.id,
      text:
        `👤 <b>پروفایل کاربر</b>\n\n` +
        `🆔 شناسه: <code>${escHtml(profile.tgId)}</code>\n` +
        `📛 نام: <b>${escHtml(profile.name || 'بدون نام')}</b>\n` +
        `🔗 یوزرنیم: ${profile.username ? `@${escHtml(profile.username)}` : '—'}\n` +
        `🔑 کلیدها: <b>${profile.keyCount ?? 0}</b> | 💬 جلسات: <b>${profile.sessionCount ?? 0}</b>\n` +
        `🔥 کل توکن: <code>${(profile.totalTokens ?? 0).toLocaleString()}</code>\n` +
        `🚦 وضعیت: ${profile.banned ? '🚫 مسدود' : '✅ فعال'}`,
      parse_mode: 'HTML',
    });
    return;
  }

  if (text === '/dm' || text.startsWith('/dm ')) {
    if (!callerIsAdmin) {
      await tg.sendMessage({ chat_id: chat.id, text: '⛔ دسترسی غیرمجاز.' });
      return;
    }
    const rest = text.replace(/^\/dm\s*/i, '').trim();
    const match = rest.match(/^(\S+)\s+([\s\S]+)$/);
    if (!match) {
      await tg.sendMessage({ chat_id: chat.id, text: '⚠️ فرمت صحیح: <code>/dm &lt;tgId&gt; &lt;پیام&gt;</code>', parse_mode: 'HTML' });
      return;
    }
    const [, targetId, dmBody] = match;
    try {
      await tg.sendMessage({
        chat_id: targetId,
        text: `📩 <b>پیام از مدیریت:</b>\n\n${escHtml(dmBody)}`,
        parse_mode: 'HTML',
      });
      await tg.sendMessage({ chat_id: chat.id, text: `✅ پیام به <code>${escHtml(targetId)}</code> ارسال شد.`, parse_mode: 'HTML' });
    } catch (err) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: `❌ خطا در ارسال به <code>${escHtml(targetId)}</code>: <code>${escHtml(err?.message || 'unknown')}</code>`,
        parse_mode: 'HTML',
      });
    }
    return;
  }

  if (text === '/broadcast' || text.startsWith('/broadcast ')) {
    if (!callerIsAdmin) {
      await tg.sendMessage({ chat_id: chat.id, text: '⛔ دسترسی غیرمجاز.' });
      return;
    }
    const body = text.replace(/^\/broadcast\s*/i, '').trim();
    if (!body) {
      await tg.sendMessage({ chat_id: chat.id, text: '⚠️ فرمت صحیح: <code>/broadcast &lt;پیام&gt;</code>', parse_mode: 'HTML' });
      return;
    }
    const tgIds = await db.getAllUserTgIds();
    let delivered = 0;
    let failed = 0;
    for (const tid of tgIds) {
      try {
        await tg.sendMessage({
          chat_id: tid,
          text: `📢 <b>اطلاعیه:</b>\n\n${escHtml(body)}`,
          parse_mode: 'HTML',
        });
        delivered++;
      } catch {
        failed++;
      }
    }
    await tg.sendMessage({
      chat_id: chat.id,
      text: `📢 <b>ارسال همگانی پایان یافت.</b>\n✅ موفق: <b>${delivered}</b>\n❌ ناموفق: <b>${failed}</b>`,
      parse_mode: 'HTML',
    });
    return;
  }

  if (text === '/sponsor' || text.startsWith('/sponsor ')) {
    if (!callerIsAdmin) {
      await tg.sendMessage({ chat_id: chat.id, text: '⛔ دسترسی غیرمجاز.' });
      return;
    }
    const args = text.replace(/^\/sponsor\s*/i, '').trim().split(/\s+/).filter(Boolean);
    const sub = (args[0] || 'list').toLowerCase();
    const channels = await db.getSponsorChannels();

    if (sub === 'list') {
      const listText = channels.length
        ? channels.map((c, i) => `${i + 1}. <code>${escHtml(c.id)}</code> — ${escHtml(c.url || '')}`).join('\n')
        : '— هیچ کانال اسپانسری ثبت نشده است.';
      await tg.sendMessage({
        chat_id: chat.id,
        text: `📣 <b>کانال‌های عضویت اجباری (${channels.length})</b>\n\n${listText}`,
        parse_mode: 'HTML',
      });
      return;
    }

    if (sub === 'add' && args[1]) {
      const chId = args[1].trim();
      const url = args[2]?.trim() || (chId.startsWith('@') ? `https://t.me/${chId.slice(1)}` : '');
      const next = channels.filter((c) => c.id !== chId);
      next.push({ id: chId, title: chId, url });
      await db.setSponsorChannels(next);
      await tg.sendMessage({
        chat_id: chat.id,
        text: `✅ کانال <code>${escHtml(chId)}</code> به لیست عضویت اجباری اضافه شد.`,
        parse_mode: 'HTML',
      });
      return;
    }

    if ((sub === 'remove' || sub === 'del') && args[1]) {
      const chId = args[1].trim();
      const next = channels.filter((c) => c.id !== chId);
      await db.setSponsorChannels(next);
      await tg.sendMessage({
        chat_id: chat.id,
        text: `🗑️ کانال <code>${escHtml(chId)}</code> از لیست عضویت اجباری حذف شد.`,
        parse_mode: 'HTML',
      });
      return;
    }

    await tg.sendMessage({
      chat_id: chat.id,
      text:
        `📣 <b>مدیریت کانال‌های اسپانسر:</b>\n` +
        `• <code>/sponsor list</code>\n` +
        `• <code>/sponsor add @channel [url]</code>\n` +
        `• <code>/sponsor remove @channel</code>`,
      parse_mode: 'HTML',
    });
    return;
  }

  if (text === '/lang' || text.startsWith('/lang ')) {
    const currentLang = await getUserLang(db, from.id).catch(() => 'fa');
    await tg.sendMessage({
      chat_id: chat.id,
      text: `🌐 <b>انتخاب زبان / Choose Language</b>\n\nزبان فعلی: <b>${currentLang === 'en' ? 'English 🇺🇸' : 'فارسی 🇮🇷'}</b>`,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: `${currentLang === 'fa' ? '✅ ' : ''}فارسی 🇮🇷`, callback_data: 'lang:fa' },
            { text: `${currentLang === 'en' ? '✅ ' : ''}English 🇺🇸`, callback_data: 'lang:en' },
          ],
        ],
      },
    });
    return;
  }

  if (text === '/code' || text.startsWith('/code ')) {
    const codePrompt = text.replace(/^\/code\s*/i, '').trim();
    if (!codePrompt) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ لطفاً درخواست کدنویسی را بعد از دستور بنویس.\nمثال: <code>/code یک اسکریپت پایتون برای دانلود فایل بساز</code>',
        parse_mode: 'HTML',
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      return;
    }
    const lang = await getUserLang(db, from.id).catch(() => 'fa');
    const wrappedPrompt =
      `You are an expert software engineer. Return clean, complete, production-ready code inside a single fenced code block with the appropriate language tag (e.g. \`\`\`python ... \`\`\`) so it can be attached as a file.\n\nRequest:\n${codePrompt}`;
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat,
      from,
      user,
      promptWithImages: wrappedPrompt,
      historyPromptText: `/code ${codePrompt}`,
      thinkPromptNotice: `\n<i>(${escHtml(t(lang, 'code_header'))})</i>`,
      isGroup,
      targetReplyToId,
    });
    return;
  }

  if (text === '/img' || text.startsWith('/img ')) {
    const imgPrompt = text.replace(/^\/img\s*/i, '').trim();
    if (!imgPrompt) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ لطفاً توضیح تصویر را بعد از دستور بنویس.\nمثال: <code>/img a futuristic neon city in rain</code>',
        parse_mode: 'HTML',
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      return;
    }
    const statusMsg = await tg.sendMessage({
      chat_id: chat.id,
      text: '🎨 <b>در حال ساخت تصویر...</b>',
      parse_mode: 'HTML',
      reply_to_message_id: isGroup ? targetReplyToId : undefined,
      allow_sending_without_reply: true,
    });
    try {
      const allKeys = await db.getKeys(user.id);
      const openaiKeyRow = allKeys.find((k) => k.providerSlug === 'openai' && k.status === 'active');
      const openaiApiKey = openaiKeyRow ? await decryptKey(openaiKeyRow.apiKeyEnc, encSecret).catch(() => null) : null;
      const res = await generateImage({ prompt: imgPrompt, openaiApiKey });
      await tg.sendPhoto({
        chat_id: chat.id,
        photo: res.imageUrl,
        caption: `🎨 ${imgPrompt.slice(0, 900)}\n\n—— ${res.provider} / ${res.model}`,
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      if (statusMsg?.message_id) {
        await tg.deleteMessage({ chat_id: chat.id, message_id: statusMsg.message_id }).catch(() => {});
      }
    } catch (err) {
      if (statusMsg?.message_id) {
        await tg.editMessageText({
          chat_id: chat.id,
          message_id: statusMsg.message_id,
          text: `❌ <b>خطا در ساخت تصویر:</b>\n<code>${escHtml(err?.message || 'خطای نامشخص')}</code>`,
          parse_mode: 'HTML',
        }).catch(() => {});
      }
    }
    return;
  }

  if (text === '/web' || text.startsWith('/web ')) {
    const query = text.replace(/^\/web\s*/i, '').trim();
    if (!query) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ لطفاً عبارت جستجو را بعد از دستور بنویس.\nمثال: <code>/web آخرین اخبار هوش مصنوعی</code>',
        parse_mode: 'HTML',
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      return;
    }
    const activeKey = user.activeKeyId ? await db.getKeyById(user.activeKeyId, user.id) : null;
    const combo = await db.getActiveCombo(user);
    if (!activeKey && (!combo || !combo.providerSlugs.length)) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ <b>هنوز کمبو یا کلیدی انتخاب نشده است!</b>',
        parse_mode: 'HTML',
        reply_markup: mainMenuKeyboard(user, null, null, appBaseUrl),
      });
      return;
    }
    let searchBlock = '';
    try {
      const results = await webSearch(query, 5);
      if (results?.length) {
        searchBlock = results
          .map((r, i) => `${i + 1}. ${r.title}\nURL: ${r.url}\n${r.snippet || ''}`)
          .join('\n\n');
      }
    } catch {}
    const webPrompt = searchBlock
      ? `سوال کاربر: ${query}\n\nنتایج جستجوی وب (لطفاً با استناد به این نتایج پاسخ دقیق و به‌روز بده):\n\n${searchBlock}`
      : query;
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat,
      from,
      user,
      promptWithImages: webPrompt,
      historyPromptText: `/web ${query}`,
      thinkPromptNotice: searchBlock ? '\n<i>(نتایج جستجوی وب ضمیمه شد 🌐)</i>' : '\n<i>(جستجوی وب نتیجه‌ای نداشت، پاسخ مستقیم مدل)</i>',
      isGroup,
      targetReplyToId,
    });
    return;
  }

  if (text === '/team' || text.startsWith('/team ')) {
    const goal = text.replace(/^\/team\s*/i, '').trim();
    if (!goal) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ لطفاً هدف یا پروژه را بعد از دستور بنویس.\nمثال: <code>/team یک لندینگ پیج مدرن برای اپلیکیشن یادداشت‌برداری بساز</code>',
        parse_mode: 'HTML',
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      return;
    }
    await runTelegramTeam({ tg, db, encSecret, chat, from, user, goal });
    return;
  }

  if (text === '/arena' || text.startsWith('/arena ')) {
    const prompt = text.replace(/^\/arena\s*/i, '').trim();
    if (!prompt) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ لطفاً سوال خود را بعد از دستور بنویس تا ۲ مدل همزمان مقایسه شوند.\nمثال: <code>/arena فرق Rust و Go در توسعه بک‌اند چیست؟</code>',
        parse_mode: 'HTML',
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      return;
    }
    await runTelegramArena({
      env,
      bot: tg,
      tg,
      db,
      encSecret,
      chatId: chat.id,
      chat,
      from,
      userId: user.id,
      user,
      prompt,
    });
    return;
  }

  if (text === '/persona' || text.startsWith('/persona ')) {
    const row = await db.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .bind(`persona:${user.id}`)
      .first()
      .catch(() => null);
    const activePersonaId = row?.value || 'default';
    const current = PERSONAS.find((p) => p.id === activePersonaId) || PERSONAS[0];
    await tg.sendMessage({
      chat_id: chat.id,
      text: `🎭 <b>انتخاب شخصیت دستیار (Persona)</b>\n\nشخصیت فعلی: <b>${escHtml(current?.name || current?.label || activePersonaId)}</b>\n\nیکی از شخصیت‌های زیر را انتخاب کن:`,
      parse_mode: 'HTML',
      reply_markup: personasKeyboard(PERSONAS, activePersonaId),
    });
    return;
  }

  if (text === '/undo') {
    const res = await db.popLastTurn(user.id);
    await tg.sendMessage({
      chat_id: chat.id,
      text: res.removedCount > 0 ? '↩️ آخرین نوبت گفتگو حذف شد.' : 'پیامی برای حذف وجود ندارد.',
      reply_to_message_id: isGroup ? targetReplyToId : undefined,
      allow_sending_without_reply: true,
    });
    return;
  }

  if (text === '/retry') {
    const res = await db.popLastTurn(user.id);
    if (!res.lastUserText || !res.lastUserText.trim()) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ پیامی برای تلاش مجدد وجود ندارد.',
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      return;
    }
    await runStreamingChatTurn({
      tg,
      db,
      encSecret,
      chat,
      from,
      user,
      promptWithImages: res.lastUserText,
      historyPromptText: res.lastUserText,
      thinkPromptNotice: '\n<i>(تلاش مجدد 🔄)</i>',
      isGroup,
      targetReplyToId,
    });
    return;
  }

  if (text === '/model') {
    let prov = null;
    if (user.activeKeyId) {
      const activeKey = await db.getKeyById(user.activeKeyId, user.id);
      if (activeKey?.providerSlug) {
        prov = await db.getProviderBySlug(user.id, activeKey.providerSlug);
      }
    }
    if (!prov) {
      const combo = await db.getActiveCombo(user);
      if (combo?.providerSlugs?.length) {
        prov = await db.getProviderBySlug(user.id, combo.providerSlugs[0]);
      }
    }
    if (!prov) {
      const providers = await db.getUserProviders(user.id);
      prov = providers[0] || null;
    }
    if (!prov) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ هیچ ارائه‌دهنده‌ای برای انتخاب مدل یافت نشد.',
        reply_markup: backKeyboard('a:menu'),
      });
      return;
    }
    const activeModel = prov.defaultModel || '';
    await tg.sendMessage({
      chat_id: chat.id,
      text: `🎯 <b>انتخاب سریع مدل</b>\n🌐 ارائه‌دهنده: <b>${escHtml(prov.name)}</b>\n✅ مدل فعال: <code>${escHtml(activeModel || 'تعیین‌نشده')}</code>\n\nمدل موردنظر را انتخاب کن:`,
      parse_mode: 'HTML',
      reply_markup: quickModelPickerKeyboard(prov, activeModel),
    });
    return;
  }

  if (text === '/export') {
    const { title, messages } = await db.getCurrentSessionExport(user.id);
    if (!messages?.length) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ هیچ پیامی در گفتگوی فعلی برای خروجی گرفتن وجود ندارد.',
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      return;
    }
    const lines = [`# ${title}`, ''];
    for (const m of messages) {
      const speaker = m.role === 'user' ? '👤 کاربر' : `🤖 دستیار${m.model ? ` (${m.model})` : ''}`;
      lines.push(`## ${speaker}`, '', m.content || '', '');
    }
    const md = `${lines.join('\n').trim()}\n`;
    await tg.sendDocument({
      chat_id: chat.id,
      document: new Blob([md], { type: 'text/markdown; charset=utf-8' }),
      filename: 'chat-export.md',
      caption: '📄 خروجی گفتگو',
      reply_to_message_id: isGroup ? targetReplyToId : undefined,
      allow_sending_without_reply: true,
    });
    return;
  }

  // ─── AI Chat Gate ─────────────────────────────────────────────────────────
  if (!callerIsAdmin) {
    const sponsorCheck = await checkSponsorMembership(tg, db, from.id).catch(() => ({ ok: true, missing: [] }));
    if (!sponsorCheck.ok) {
      const lang = await getUserLang(db, from.id).catch(() => 'fa');
      await tg.sendMessage({
        chat_id: chat.id,
        text: t(lang, 'sponsor_gate'),
        parse_mode: 'HTML',
        reply_markup: sponsorGateKeyboard(sponsorCheck.missing),
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      return;
    }
  }

  if (message.sticker) {
    await tg.sendMessage({ chat_id: chat.id, text: '⚠️ لطفاً پیام خود را به صورت متن، ویس، تصویر یا فایل کد ارسال کنید.' });
    return;
  }

  if (!isGroup && !user.chatSessionActive) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: '🔒 <b>هیچ گفتگوی فعالی باز نیست.</b>\nبرای شروع روی «💬 شروع چت جدید» بزنید:',
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '💬 شروع چت جدید', callback_data: 'a:new_chat' }]] },
    });
    return;
  }

  const activeKey = user.activeKeyId ? await db.getKeyById(user.activeKeyId, user.id) : null;
  const combo = await db.getActiveCombo(user);
  if (!activeKey && (!combo || !combo.providerSlugs.length)) {
    await tg.sendMessage({
      chat_id: chat.id,
      text: '⚠️ <b>هنوز کمبو یا کلیدی انتخاب نشده است!</b>',
      parse_mode: 'HTML',
      reply_markup: mainMenuKeyboard(user, null, null, appBaseUrl),
    });
    return;
  }

  // ─── Voice / Audio Transcription ──────────────────────────────────────────
  if (message.voice || message.audio) {
    const media = message.voice || message.audio;
    const allKeys = await db.getKeys(user.id);
    const groqKeyRow = allKeys.find((k) => k.providerSlug === 'groq' && k.status === 'active');
    if (!groqKeyRow) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '🎙️ برای تبدیل ویس به متن (Whisper) لطفاً یک کلید رایگان <b>Groq</b> از بخش «🔑 کلیدها» اضافه کن.',
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🔑 افزودن کلید Groq', callback_data: 'k:add:groq' }]] },
      });
      return;
    }
    const bytes = await tg.getFileContent(media.file_id);
    if (!bytes?.length) {
      await tg.sendMessage({ chat_id: chat.id, text: '❌ خطا در دریافت فایل صوتی.' });
      return;
    }
    try {
      const groqApiKey = await decryptKey(groqKeyRow.apiKeyEnc, encSecret);
      const mimeType = media.mime_type || 'audio/ogg';
      const filename = media.file_name || (mimeType.includes('mpeg') ? 'audio.mp3' : 'voice.ogg');
      const transcript = await transcribeVoice({ bytes, filename, mimeType, groqApiKey });
      if (!transcript?.trim()) {
        await tg.sendMessage({ chat_id: chat.id, text: '⚠️ متنی از فایل صوتی تشخیص داده نشد.' });
        return;
      }
      await tg.sendMessage({
        chat_id: chat.id,
        text: `🎙️ <b>متن ویس:</b>\n${escHtml(transcript)}`,
        parse_mode: 'HTML',
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      });
      text = text ? `${text}\n\n${transcript}` : transcript;
    } catch (err) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: `❌ <b>خطا در تبدیل ویس به متن:</b>\n<code>${escHtml(err?.message || 'خطای نامشخص')}</code>`,
        parse_mode: 'HTML',
      });
      return;
    }
  }

  // ─── Prompts, Documents & Photos ──────────────────────────────────────────
  let promptWithImages = text;
  let appliedPromptTitle = null;
  let attachedFileName = null;
  let fetchedUrlTitle = null;

  if (text) {
    const pRes = await db.resolveSavedPrompts(user.id, text);
    promptWithImages = pRes.resolvedText;
    appliedPromptTitle = pRes.matchedTitle;

    const urlMatch = promptWithImages.match(/https?:\/\/[^\s<>]+/i);
    if (urlMatch) {
      try {
        const fetched = await fetchUrlText(urlMatch[0]);
        if (fetched?.text) {
          fetchedUrlTitle = fetched.title || fetched.url;
          promptWithImages = `${promptWithImages}\n\n🔗 محتوای صفحه (${fetchedUrlTitle}):\n${fetched.text}`;
        }
      } catch {}
    }
  }

  const doc = message.document;
  const isImageDoc = doc && (doc.mime_type || '').startsWith('image/');
  const isPdfDoc =
    doc &&
    ((doc.mime_type || '').toLowerCase() === 'application/pdf' ||
      (doc.file_name || '').toLowerCase().endsWith('.pdf'));

  if (doc && isPdfDoc) {
    const rawName = doc.file_name || 'document.pdf';
    if ((doc.file_size || 0) > 10 * 1024 * 1024) {
      await tg.sendMessage({ chat_id: chat.id, text: '⚠️ حجم فایل PDF بیشتر از سقف ۱۰ مگابایت است.' });
      return;
    }
    const bytes = await tg.getFileContent(doc.file_id);
    if (!bytes?.length) {
      await tg.sendMessage({ chat_id: chat.id, text: '❌ خطا در دریافت فایل PDF.' });
      return;
    }
    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const pdfRes = await extractPdfText(arrayBuffer);
    if (!pdfRes?.text || !pdfRes.text.trim()) {
      await tg.sendMessage({
        chat_id: chat.id,
        text: '⚠️ متأسفانه متنی از این فایل PDF استخراج نشد (احتمالاً فایل اسکن‌شده/تصویری یا رمزگذاری‌شده است).',
      });
      return;
    }
    attachedFileName = rawName;
    const basePrompt = promptWithImages || 'این فایل PDF را خلاصه و تحلیل کن';
    const pageInfo = pdfRes.pages ? ` — ${pdfRes.pages} صفحه` : '';
    const truncInfo = pdfRes.truncated ? '، بخشی کوتاه شد' : '';
    promptWithImages = `${basePrompt}\n\n📄 محتوای فایل PDF (${rawName}${pageInfo}${truncInfo}):\n${pdfRes.text}`;
  } else if (doc && !isImageDoc) {
    const rawName = doc.file_name || 'file.txt';
    const ext = (rawName.match(/\.[^.]+$/)?.[0] || '').toLowerCase();
    const mime = (doc.mime_type || '').toLowerCase();
    if (!TEXT_CODE_EXTS.includes(ext) && !mime.startsWith('text/') && mime !== 'application/json') {
      await tg.sendMessage({ chat_id: chat.id, text: `⚠️ فرمت فایل «${escHtml(rawName)}» پشتیبانی نمی‌شود.`, parse_mode: 'HTML' });
      return;
    }
    if ((doc.file_size || 0) > MAX_TEXT_FILE_BYTES) {
      await tg.sendMessage({ chat_id: chat.id, text: '⚠️ حجم فایل بیشتر از ۵۰۰ کیلوبایت است.' });
      return;
    }
    const bytes = await tg.getFileContent(doc.file_id);
    if (!bytes?.length) {
      await tg.sendMessage({ chat_id: chat.id, text: '❌ خطا در دریافت فایل.' });
      return;
    }
    let decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if (decoded.length > 50000) decoded = `${decoded.slice(0, 50000)}\n... (کوتاه شد)`;
    attachedFileName = rawName;
    const basePrompt = promptWithImages || 'لطفاً این فایل را بررسی و تحلیل کن.';
    promptWithImages = `${basePrompt}\n\n📄 محتوای فایل (${rawName}):\n\`\`\`${ext.replace('.', '') || 'text'}\n${decoded}\n\`\`\``;
  }

  const photos = message.photo;
  if (photos || isImageDoc) {
    const fileId = photos ? photos[photos.length - 1].file_id : doc.file_id;
    const bytes = await tg.getFileContent(fileId);
    if (bytes && bytes.length > MAX_IMAGE_BYTES) {
      await tg.sendMessage({ chat_id: chat.id, text: '⚠️ حجم عکس بیشتر از سقف ۶MB است.' });
      return;
    }
    if (bytes) {
      const imgPart = `[Image: data:image/jpeg;base64,${uint8ToBase64(bytes)}]`;
      promptWithImages = promptWithImages ? `${promptWithImages}\n\n${imgPart}` : imgPart;
    }
  }

  if (!promptWithImages) return;

  let activePersonaNotice = '';
  let historyPromptText = null;
  try {
    const pRow = await db.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .bind(`persona:${user.id}`)
      .first();
    const activePersonaId = pRow?.value || 'default';
    if (activePersonaId && activePersonaId !== 'default') {
      const personaPrompt = getPersonaPrompt(activePersonaId);
      const personaObj = PERSONAS.find((p) => p.id === activePersonaId);
      if (personaPrompt) {
        historyPromptText = promptWithImages;
        promptWithImages = `[دستورالعمل شخصیت پاسخ‌گو: ${personaPrompt}]\n\n${promptWithImages}`;
        activePersonaNotice = `\n<i>(شخصیت فعال: ${escHtml(personaObj?.name || personaObj?.label || activePersonaId)})</i>`;
      }
    }
  } catch {}

  let thinkPromptNotice = appliedPromptTitle ? `\n<i>(پرامپت «${escHtml(appliedPromptTitle)}» اعمال شد)</i>` : '';
  if (attachedFileName) thinkPromptNotice += `\n<i>(فایل «${escHtml(attachedFileName)}» ضمیمه شد)</i>`;
  if (fetchedUrlTitle) thinkPromptNotice += `\n<i>(محتوای لینک «${escHtml(fetchedUrlTitle.slice(0, 60))}» استخراج شد 🔗)</i>`;
  if (activePersonaNotice) thinkPromptNotice += activePersonaNotice;

  await runStreamingChatTurn({
    tg,
    db,
    encSecret,
    chat,
    from,
    user,
    promptWithImages,
    historyPromptText,
    thinkPromptNotice,
    isGroup,
    targetReplyToId,
  });
}
