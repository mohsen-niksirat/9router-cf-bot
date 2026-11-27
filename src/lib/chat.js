/**
 * Chat orchestrator: loads history, prepares multimodal payload, routes to AI, saves history.
 */

import { routeChat } from './ai_router.js';

const SYSTEM_PROMPT =
  'تو یک دستیار هوشمند هستی. پاسخ‌هایت را به صورت واضح، مفید و دوستانه بده. ' +
  'اگر کاربر فارسی نوشت، فارسی جواب بده. اگر انگلیسی نوشت، انگلیسی جواب بده. ' +
  'نکته مهم: این ربات به‌صورت خودکار بلوک‌های کد را به فایل واقعی تلگرام تبدیل و ارسال می‌کند. ' +
  'هر زمان کاربر درخواست فایل کرد (مثل فایل HTML، پایتون، JS، JSON، CSV یا متن)، هرگز نگو نمی‌توانم فایل بفرستم؛ ' +
  'بلکه کل محتوای کامل فایل را در یک بلوک کد استاندارد (مثلاً ```html ... ```) بنویس تا ربات فایل را برای کاربر ارسال کند.';

export async function sendChat({ db, encSecret, user, userText, onStream = null, onManusUpdate = null, shouldAbort = null, maxTokens = 4096 }) {
  const history = await db.getHistory(user.id);

  const imgRegex = /\[Image: (data:[^\]]+)\]/g;
  const imgMatches = Array.from(userText.matchAll(imgRegex));
  const cleanText = userText.replace(/\[Image: data:[^\]]+\]/g, '').trim();

  let userContent = userText;
  if (imgMatches.length > 0) {
    const parts = [
      {
        type: 'text',
        text: cleanText || (imgMatches.length > 1
          ? `این ${imgMatches.length} تصویر پیوست‌شده را با دقت و به تفصیل بررسی و تحلیل کن.`
          : 'این تصویر را با دقت و به تفصیل بررسی و تحلیل کن.'),
      },
    ];
    for (const m of imgMatches) {
      parts.push({ type: 'image_url', image_url: { url: m[1] } });
    }
    userContent = parts;
  }

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history.map((h) => ({ role: h.role, content: h.content })),
    { role: 'user', content: userContent },
  ];

  let providerSlugs = ['gemini'];
  let routingPolicy = 'fallback';
  let modelOverrides = {};
  let pinnedKeyId = null;

  if (user.activeKeyId) {
    const keyRow = await db.getKeyById(user.activeKeyId, user.id);
    if (keyRow) {
      providerSlugs = [keyRow.providerSlug];
      pinnedKeyId = keyRow.id;
    }
  } else {
    const combo = await db.getActiveCombo(user);
    if (combo && combo.providerSlugs.length > 0) {
      providerSlugs = combo.providerSlugs;
      routingPolicy = combo.routingPolicy || 'fallback';
      modelOverrides = combo.modelOverrides || {};
    }
  }

  const allProviders = await db.getUserProviders(user.id);
  const providerRows = allProviders.filter((p) => providerSlugs.includes(p.slug));

  const result = await routeChat({
    db,
    encSecret,
    userId: user.id,
    messages,
    providerSlugs,
    routingPolicy,
    modelOverrides,
    providerRows,
    maxTokens,
    existingTaskId: user.currentTaskId || null,
    pinnedKeyId,
    onStream,
    onManusUpdate,
    shouldAbort,
  });

  const historyText = imgMatches.length > 0
    ? (cleanText ? `${cleanText} [🖼️ ${imgMatches.length} تصویر]` : `[🖼️ ${imgMatches.length} تصویر پیوست شد]`)
    : userText;

  await db.appendHistory(user.id, 'user', historyText);
  await db.appendHistory(
    user.id,
    'assistant',
    result.text || '',
    result.provider,
    result.model,
    result.usage?.totalTokens || 0
  );

  if (result.taskId && result.provider === 'manus') {
    await db.setSessionTaskId(user.id, result.taskId).catch(() => {});
  }

  return result;
}
