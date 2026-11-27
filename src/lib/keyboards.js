/**
 * Telegram inline & reply keyboard builders + HTML sanitizer + chunk splitter.
 * All callback_data strings are guaranteed <= 64 bytes.
 */

import { ROUTING_POLICIES } from './providers.js';

export function buildMiniAppUrl(baseUrl, tgId) {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  return clean ? `${clean}/?uid=${tgId || 0}` : '';
}

export function escHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const TG_ALLOWED_TAG =
  /^<\/?(?:b|i|u|s|code|pre|blockquote|tg-spoiler)>$|^<a href="[^"<]{1,500}">$|^<\/a>$/;

/**
 * Sanitize HTML for Telegram parse_mode='HTML':
 * - Escapes unsupported tags and stray ampersands
 * - Auto-closes any unclosed tags and escapes unmatched closing tags
 */
export function sanitizeTelegramHtml(str) {
  let s = String(str ?? '').replace(/&(?!(?:amp|lt|gt|quot|#39);)/g, '&amp;');
  const openStack = [];
  s = s.replace(/<[^>]*>?/g, (frag) => {
    if (!TG_ALLOWED_TAG.test(frag)) {
      return frag.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    if (frag.startsWith('</')) {
      const tagName = frag.slice(2, -1);
      const idx = openStack.lastIndexOf(tagName);
      if (idx === -1) return frag.replace(/</g, '&lt;').replace(/>/g, '&gt;');
      let closing = '';
      while (openStack.length - 1 > idx) closing += `</${openStack.pop()}>`;
      openStack.pop();
      return closing + frag;
    }
    const nameMatch = frag.match(/^<([a-z-]+)/);
    if (nameMatch) openStack.push(nameMatch[1]);
    return frag;
  });
  while (openStack.length > 0) s += `</${openStack.pop()}>`;
  return s;
}

export function splitTextChunks(text, maxLen = 3650) {
  const src = String(text ?? '');
  if (src.length <= maxLen) return [src];
  const chunks = [];
  let rest = src;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n\n', maxLen);
    if (cut < maxLen * 0.4) cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.4) cut = rest.lastIndexOf(' ', maxLen);
    if (cut < maxLen * 0.2) cut = maxLen;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function extractMediaAndCleanText(rawText) {
  if (!rawText || typeof rawText !== 'string') return { images: [], cleanText: '' };
  const images = [];
  const foundUrls = new Set();
  const fileHostHints = ['manuscdn.com', 'files.manus', 'manus.im', 'amazonaws.com', 's3.', 'googleusercontent.com'];

  const mdLinkRegex = /!?\[([^\]]*)\]\s*\(\s*<?(https?:\/\/[^\s\)>]+)>?\s*\)/g;
  for (const m of rawText.matchAll(mdLinkRegex)) {
    const label = (m[1] || '').toLowerCase();
    const url = m[2];
    const u = url.toLowerCase();
    const isImage =
      fileHostHints.some((h) => u.includes(h)) ||
      /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(u) ||
      label.includes('تصویر') || label.includes('image') || label.includes('photo');
    if (isImage && !foundUrls.has(url)) {
      foundUrls.add(url);
      images.push(url);
    }
  }

  let cleanText = rawText;
  for (const imgUrl of images) {
    cleanText = cleanText.split(imgUrl).join('');
  }
  cleanText = cleanText.replace(/\n{3,}/g, '\n\n').trim();
  return { images, cleanText };
}

// ─── Main Menus ───────────────────────────────────────────────────────────────

export function mainMenuKeyboard(user, combo, key = null, appBaseUrl = '') {
  let comboLabel = combo ? `🔀 ${combo.name}` : '🔀 بدون کمبو';
  if (user?.activeKeyId && key) {
    comboLabel = `🔑 ${key.label || key.providerSlug}`;
  }
  const sessionBtn = user?.chatSessionActive
    ? { text: '🛑 پایان مکالمه', callback_data: 'a:end_chat' }
    : { text: '💬 شروع چت جدید', callback_data: 'a:new_chat' };
  const streamStatus = user?.streamMode === 0 ? '⚡ استریم: ⚪ خاموش' : '⚡ استریم: 🟢 روشن';
  const miniAppUrl = buildMiniAppUrl(appBaseUrl, user?.tgId || 0);

  const rows = [];
  if (miniAppUrl) {
    rows.push([{ text: '📱 مینی‌اپ چت', web_app: { url: miniAppUrl } }]);
  }
  rows.push(
    [sessionBtn, { text: comboLabel, callback_data: 'a:combos' }],
    [
      { text: '📜 آرشیو گفتگوها', callback_data: 'a:sessions' },
      { text: '📋 پرامپت‌ها', callback_data: 'a:prompts' },
    ],
    [
      { text: '🔑 کلیدها', callback_data: 'a:keys' },
      { text: '🌐 ارائه‌دهنده‌ها', callback_data: 'a:providers' },
    ],
    [
      { text: streamStatus, callback_data: 'a:toggle_stream' },
      { text: '📊 آمار توکن‌ها', callback_data: 'a:stats' },
    ],
    [{ text: '❓ راهنما', callback_data: 'a:help' }]
  );
  return { inline_keyboard: rows };
}

export function mainReplyKeyboard(tgId, isSessionActive = false, streamMode = 1, appBaseUrl = '') {
  const streamLabel = streamMode === 0 ? '⚡ استریم: ⚪ خاموش' : '⚡ استریم: 🟢 روشن';
  const rows = isSessionActive
    ? [
        ['🛑 پایان مکالمه', '🔄 چت جدید'],
        ['🔀 کمبوهای من', '🌐 ارائه‌دهنده‌ها'],
        ['📜 آرشیو گفتگوها', '📋 پرامپت‌های من'],
        ['🔑 مدیریت کلیدها', '📊 آمار توکن‌ها'],
        [streamLabel, '❓ راهنما'],
      ]
    : [
        ['💬 شروع چت جدید', '🔀 کمبوهای من'],
        ['📜 آرشیو گفتگوها', '📋 پرامپت‌های من'],
        ['🔑 مدیریت کلیدها', '🌐 ارائه‌دهنده‌ها'],
        [streamLabel, '📊 آمار توکن‌ها'],
        ['❓ راهنما'],
      ];

  const miniAppUrl = buildMiniAppUrl(appBaseUrl, tgId);
  if (miniAppUrl) {
    rows.push([{ text: '📱 باز کردن مینی‌اپ چت (Mini App)', web_app: { url: miniAppUrl } }]);
  }
  return { keyboard: rows, resize_keyboard: true, one_time_keyboard: true, is_persistent: false };
}

export function newChatPickerKeyboard(combos, keys, providers, activeComboId = null, activeKeyId = null) {
  const rows = [];
  if (activeKeyId) {
    const k = (keys || []).find((i) => i.id === activeKeyId);
    const p = k ? (providers || []).find((pr) => pr.slug === k.providerSlug) : null;
    if (k) rows.push([{ text: `⚡ ادامه با کلید فعال: ${k.label || p?.name || k.providerSlug}`, callback_data: `chat:pick:k:${activeKeyId}` }]);
  } else if (activeComboId) {
    const c = (combos || []).find((i) => i.id === activeComboId);
    if (c) rows.push([{ text: `⚡ ادامه با کمبوی فعال: ${c.name}`, callback_data: `chat:pick:c:${activeComboId}` }]);
  }

  if (combos?.length) {
    rows.push([{ text: '─── 🔀 کمبوهای من ───', callback_data: 'noop' }]);
    for (const c of combos) {
      rows.push([{ text: `${!activeKeyId && c.id === activeComboId ? '✅ ' : ''}🔀 ${c.name}`, callback_data: `chat:pick:c:${c.id}` }]);
    }
  }
  if (keys?.length) {
    rows.push([{ text: '─── 🔑 کلیدهای ارائه‌دهنده‌ها ───', callback_data: 'noop' }]);
    for (const k of keys) {
      const p = (providers || []).find((pr) => pr.slug === k.providerSlug);
      const provName = p ? p.name : k.providerSlug;
      const label = k.label ? `${k.label} (${provName})` : provName;
      rows.push([{ text: `${k.id === activeKeyId ? '✅ ' : ''}🔑 ${label}`, callback_data: `chat:pick:k:${k.id}` }]);
    }
  }
  rows.push(
    [{ text: '➕ کمبو جدید', callback_data: 'c:create' }, { text: '➕ کلید جدید', callback_data: 'k:add_pick_prov' }],
    [{ text: '🔙 بازگشت به منو', callback_data: 'a:menu' }]
  );
  return { inline_keyboard: rows };
}

export function backKeyboard(cb = 'a:menu') {
  return { inline_keyboard: [[{ text: '🔙 بازگشت', callback_data: cb }]] };
}

export function promptsKeyboard(prompts) {
  const rows = [[{ text: '➕ افزودن پرامپت جدید', callback_data: 'prm:new' }]];
  for (const p of prompts) {
    rows.push([{ text: `📝 ${p.title}`, callback_data: `prm:view:${p.id}` }, { text: '🗑️ حذف', callback_data: `prm:del:${p.id}` }]);
  }
  rows.push([{ text: '🔙 بازگشت به منو', callback_data: 'a:menu' }]);
  return { inline_keyboard: rows };
}

export function promptDetailKeyboard(promptId) {
  return {
    inline_keyboard: [
      [{ text: '🗑️ حذف این پرامپت', callback_data: `prm:del:${promptId}` }],
      [{ text: '🔙 بازگشت به پرامپت‌ها', callback_data: 'a:prompts' }],
    ],
  };
}

export function keysKeyboard(keys, providers) {
  const rows = [];
  const byProvider = {};
  for (const k of keys) {
    if (!byProvider[k.providerSlug]) byProvider[k.providerSlug] = [];
    byProvider[k.providerSlug].push(k);
  }
  for (const [slug, list] of Object.entries(byProvider)) {
    const prov = providers.find((p) => p.slug === slug);
    rows.push([{ text: `─── ${prov ? prov.name : slug} ───`, callback_data: 'noop' }]);
    for (const k of list) {
      const icon = k.status === 'active' ? '✅' : k.status === 'cooldown' ? '⏳' : '❌';
      rows.push([{ text: `${icon} ${k.label || k.providerSlug}`, callback_data: `k:view:${k.id}` }]);
    }
  }
  rows.push([{ text: '➕ افزودن کلید جدید', callback_data: 'k:add_pick_prov' }], [{ text: '🔙 منوی اصلی', callback_data: 'a:menu' }]);
  return { inline_keyboard: rows };
}

export function keyDetailKeyboard(key, allKeys) {
  const sorted = allKeys.filter((k) => k.providerSlug === key.providerSlug).sort((a, b) => a.sortOrder - b.sortOrder);
  const idx = sorted.findIndex((k) => k.id === key.id);
  const rows = [];
  if (key.status !== 'active') {
    rows.push([{ text: '🔄 فعال‌سازی مجدد', callback_data: `k:reset:${key.id}` }]);
  }
  const nav = [];
  if (idx > 0) nav.push({ text: '⬆️ بالاتر', callback_data: `k:up:${key.id}` });
  if (idx < sorted.length - 1) nav.push({ text: '⬇️ پایین‌تر', callback_data: `k:dn:${key.id}` });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '🗑️ حذف این کلید', callback_data: `k:del:${key.id}` }], [{ text: '🔙 بازگشت به کلیدها', callback_data: 'a:keys' }]);
  return { inline_keyboard: rows };
}

export function providerPickerForKey(providers) {
  const rows = providers.map((p) => [{ text: p.name, callback_data: `k:add:${p.slug}`.slice(0, 64) }]);
  rows.push([{ text: '🔙 بازگشت', callback_data: 'a:keys' }]);
  return { inline_keyboard: rows };
}

export function providersKeyboard(providers) {
  const rows = providers.map((p) => [{ text: `${p.isBuiltin ? '🏷️' : '🔧'} ${p.name}`, callback_data: `p:view:${p.id}` }]);
  rows.push([{ text: '➕ افزودن ارائه‌دهنده سفارشی', callback_data: 'p:add' }], [{ text: '🔙 منوی اصلی', callback_data: 'a:menu' }]);
  return { inline_keyboard: rows };
}

export function providerDetailKeyboard(prov) {
  const rows = [];
  let models = [];
  try { models = JSON.parse(prov.models || '[]'); } catch {}
  let currentRow = [];
  models.forEach((m, idx) => {
    const label = `${m === prov.defaultModel ? '✅ ' : ''}${m}`;
    if (label.length > 18 && currentRow.length > 0) { rows.push(currentRow); currentRow = []; }
    currentRow.push({ text: label, callback_data: `p:sdm:${prov.id}:${idx}` });
    if (currentRow.length >= 2 || label.length > 18) { rows.push(currentRow); currentRow = []; }
  });
  if (currentRow.length) rows.push(currentRow);
  rows.push([{ text: '➕ افزودن مدل جدید', callback_data: `p:addm:${prov.id}` }, { text: '🗑️ حذف مدل', callback_data: `p:delmp:${prov.id}` }]);
  if (!prov.isBuiltin) rows.push([{ text: '🗑️ حذف این ارائه‌دهنده', callback_data: `p:del:${prov.id}` }]);
  rows.push([{ text: '🔙 بازگشت به ارائه‌دهنده‌ها', callback_data: 'a:providers' }]);
  return { inline_keyboard: rows };
}

export function providerDeleteModelKeyboard(prov) {
  let models = [];
  try { models = JSON.parse(prov.models || '[]'); } catch {}
  const rows = models.map((m, idx) => [{ text: `❌ حذف ${m}`, callback_data: `p:rmm:${prov.id}:${idx}` }]);
  rows.push([{ text: '🔙 بازگشت', callback_data: `p:view:${prov.id}` }]);
  return { inline_keyboard: rows };
}

export function combosKeyboard(list, activeComboId) {
  const rows = list.map((c) => [{ text: `${c.id === activeComboId ? '✅ ' : ''}🔀 ${c.name}`, callback_data: `c:view:${c.id}` }]);
  rows.push([{ text: '➕ ایجاد کمبو جدید', callback_data: 'c:create' }], [{ text: '🔙 منوی اصلی', callback_data: 'a:menu' }]);
  return { inline_keyboard: rows };
}

export function comboDetailKeyboard(combo, isActive) {
  return {
    inline_keyboard: [
      [isActive ? { text: '❎ غیرفعال کردن', callback_data: 'c:deselect' } : { text: '✅ فعال کردن این کمبو', callback_data: `c:select:${combo.id}` }],
      [{ text: '✏️ ویرایش ارائه‌دهنده‌ها', callback_data: `c:editprov:${combo.id}` }],
      [{ text: '🔄 تغییر سیاست مسیریابی', callback_data: `c:policy:${combo.id}` }],
      [{ text: '🗑️ حذف این کمبو', callback_data: `c:del:${combo.id}` }],
      [{ text: '🔙 بازگشت به کمبوها', callback_data: 'a:combos' }],
    ],
  };
}

export function routingPolicyKeyboard(comboId) {
  const rows = Object.entries(ROUTING_POLICIES).map(([k, v]) => [{ text: v.name, callback_data: `c:setpol:${comboId}:${k}`.slice(0, 64) }]);
  rows.push([{ text: '🔙 بازگشت', callback_data: `c:view:${comboId}` }]);
  return { inline_keyboard: rows };
}

export function comboProviderPickerKeyboard(providers, selected, comboId) {
  const rows = providers.map((p) => [{ text: `${selected.includes(p.slug) ? '✅ ' : ''}${p.name}`, callback_data: `c:togprov:${comboId}:${p.slug}`.slice(0, 64) }]);
  rows.push([{ text: '💾 ذخیره تغییرات', callback_data: `c:saveprov:${comboId}` }], [{ text: '🔙 بازگشت', callback_data: `c:view:${comboId}` }]);
  return { inline_keyboard: rows };
}

export function wizardComboProviderPickerKeyboard(providers, selected) {
  const rows = providers.map((p) => [{ text: `${selected.includes(p.slug) ? '✅ ' : ''}${p.name}`, callback_data: `wiz:togprov:${p.slug}`.slice(0, 64) }]);
  rows.push([{ text: '💾 ذخیره و ساخت کمبو', callback_data: 'wiz:saveprov' }], [{ text: '🔙 لغو', callback_data: 'wiz:cancel' }]);
  return { inline_keyboard: rows };
}

export function chatActionsKeyboard(isSessionActive = true, showContinue = false) {
  const rows = [
    [
      { text: '🔄 بازتولید', callback_data: 'chat:regen' },
      { text: '📝 خلاصه', callback_data: 'chat:summarize' },
      { text: '🌐 ترجمه', callback_data: 'chat:translate' },
    ],
    [
      { text: '▶️ ادامه', callback_data: 'chat:continue' },
      { text: '🔀 مدل بعدی', callback_data: 'chat:alt' },
    ],
  ];
  return { inline_keyboard: rows };
}

export function quickModelPickerKeyboard(provider, activeModel = null) {
  const rows = [];
  if (!provider) {
    rows.push([{ text: '🔙 منوی اصلی', callback_data: 'a:menu' }]);
    return { inline_keyboard: rows };
  }
  let models = [];
  if (Array.isArray(provider.models)) {
    models = provider.models;
  } else {
    try { models = JSON.parse(provider.models || '[]'); } catch {}
  }
  const current = activeModel || provider.defaultModel || '';
  let currentRow = [];
  models.forEach((m, idx) => {
    const label = `${m === current ? '✅ ' : ''}${m}`;
    if (label.length > 20 && currentRow.length > 0) {
      rows.push(currentRow);
      currentRow = [];
    }
    currentRow.push({
      text: label,
      callback_data: `model:quick:${provider.id}:${idx}`.slice(0, 64),
    });
    if (currentRow.length >= 2 || label.length > 20) {
      rows.push(currentRow);
      currentRow = [];
    }
  });
  if (currentRow.length) rows.push(currentRow);
  rows.push([{ text: '🔙 منوی اصلی', callback_data: 'a:menu' }]);
  return { inline_keyboard: rows };
}

export function sessionsKeyboard(list) {
  const rows = [];
  if (!list?.length) {
    rows.push([{ text: '💬 شروع چت جدید', callback_data: 'a:new_chat' }], [{ text: '🔙 منوی اصلی', callback_data: 'a:menu' }]);
    return { inline_keyboard: rows };
  }
  for (const s of list) {
    const title = s.title.length > 28 ? `${s.title.slice(0, 26)}…` : s.title;
    rows.push([{ text: `📜 ${title}${s.taskId ? ' ⚡[Manus]' : ''} (${s.messageCount || 0})`, callback_data: `ses:v:${s.id}` }]);
  }
  rows.push([{ text: '💬 شروع چت جدید', callback_data: 'a:new_chat' }, { text: '🔙 منوی اصلی', callback_data: 'a:menu' }]);
  return { inline_keyboard: rows };
}

export function sessionDetailKeyboard(sessionId) {
  return {
    inline_keyboard: [
      [{ text: '🔄 ادامه و فعال‌سازی این گفتگو', callback_data: `ses:res:${sessionId}` }],
      [{ text: '🗑️ حذف گفتگو', callback_data: `ses:del:${sessionId}` }, { text: '🔙 لیست گفتگوها', callback_data: 'a:sessions' }],
    ],
  };
}

export function adminPanelKeyboard(page = 0, totalPages = 1) {
  const rows = [];
  const nav = [];
  if (page > 0) nav.push({ text: '◀️ صفحه قبل', callback_data: `adm:users:${page - 1}` });
  if (page < totalPages - 1) nav.push({ text: 'صفحه بعد ▶️', callback_data: `adm:users:${page + 1}` });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '🔄 به‌روزرسانی آمار', callback_data: `adm:users:${page}` }, { text: '🔙 منوی اصلی', callback_data: 'a:menu' }]);
  return { inline_keyboard: rows };
}

export function personasKeyboard(personas = [], activePersonaId = 'default') {
  const rows = [];
  let row = [];
  for (const p of personas) {
    const label = `${p.id === activePersonaId ? '✅ ' : ''}${p.name || p.label || p.id}`;
    row.push({ text: label, callback_data: `persona:set:${p.id}`.slice(0, 64) });
    if (row.length >= 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push(
    [{ text: '🔄 بازنشانی به پیش‌فرض', callback_data: 'persona:reset' }],
    [{ text: '🔙 منوی اصلی', callback_data: 'a:menu' }]
  );
  return { inline_keyboard: rows };
}
