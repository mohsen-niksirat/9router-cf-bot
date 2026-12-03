/**
 * Lightweight FA/EN i18n helper backed by D1 config table.
 */

const TRANSLATIONS = {
  fa: {
    welcome: '👋 خوش آمدید! برای شروع، یک کلید API اضافه کنید یا از منو استفاده نمایید.',
    banned: '🚫 دسترسی شما به این ربات مسدود شده است.',
    sponsor_gate: '📢 برای استفاده از ربات، ابتدا در کانال‌های زیر عضو شوید و سپس دکمه بررسی مجدد را بزنید:',
    lang_switched: '✅ زبان ربات به فارسی تغییر یافت.',
    code_header: '💻 دستیار کدنویسی:',
  },
  en: {
    welcome: '👋 Welcome! Add an API key or use the menu below to get started.',
    banned: '🚫 Your access to this bot has been restricted.',
    sponsor_gate: '📢 Please join the required channel(s) below to continue, then tap Recheck:',
    lang_switched: '✅ Bot language switched to English.',
    code_header: '💻 Coding Assistant:',
  },
};

export async function getUserLang(db, tgId) {
  if (!db || tgId == null) return 'fa';
  const lang = await db.getConfigJson(`user_lang_${tgId}`, 'fa');
  return lang === 'en' ? 'en' : 'fa';
}

export async function setUserLang(db, tgId, lang) {
  const normalized = String(lang || '').toLowerCase() === 'en' ? 'en' : 'fa';
  await db.setConfigJson(`user_lang_${tgId}`, normalized);
  return normalized;
}

export function t(lang, key) {
  const dict = TRANSLATIONS[lang === 'en' ? 'en' : 'fa'] || TRANSLATIONS.fa;
  return dict[key] ?? TRANSLATIONS.fa[key] ?? String(key);
}
