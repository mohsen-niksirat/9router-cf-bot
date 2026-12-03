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

function getMessageCharLength(msg) {
  if (!msg) return 0;
  const { content } = msg;
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (part && typeof part.text === 'string') {
        total += part.text.length;
      } else if (part) {
        total += 200;
      }
    }
    return total;
  }
  return 0;
}

/**
 * Trim conversation history to fit within a character budget while preserving
 * system prompts and keeping the most recent complete user/assistant turns.
 */
export function trimHistoryToBudget(history, maxChars = 24000) {
  if (!Array.isArray(history) || history.length === 0) return [];
  const budget = Number(maxChars);
  if (!Number.isFinite(budget) || budget <= 0) return [];

  const systemMessages = [];
  const convoMessages = [];
  for (const msg of history) {
    if (!msg) continue;
    if (msg.role === 'system') {
      systemMessages.push(msg);
    } else {
      convoMessages.push(msg);
    }
  }

  let usedChars = 0;
  for (const sys of systemMessages) {
    usedChars += getMessageCharLength(sys);
  }
  const remainingBudget = Math.max(0, budget - usedChars);

  // Group non-system messages into complete turns so we never split a user+assistant pair.
  const turns = [];
  for (let i = 0; i < convoMessages.length; i++) {
    const curr = convoMessages[i];
    const next = convoMessages[i + 1];
    if (curr.role === 'user' && next && next.role === 'assistant') {
      turns.push([curr, next]);
      i++;
    } else {
      turns.push([curr]);
    }
  }

  const keptTurns = [];
  let convoChars = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    let turnChars = 0;
    for (const m of turn) {
      turnChars += getMessageCharLength(m);
    }
    if (convoChars + turnChars > remainingBudget) {
      break;
    }
    keptTurns.push(turn);
    convoChars += turnChars;
  }

  keptTurns.reverse();
  const result = [...systemMessages];
  for (const turn of keptTurns) {
    result.push(...turn);
  }
  return result;
}

export async function sendChat({
  db,
  encSecret,
  user,
  userText = '',
  onStream = null,
  onManusUpdate = null,
  onTaskCreated = null,
  shouldAbort = null,
  maxTokens = 4096,
  checkOnly = false,
  existingTaskId = null,
  maxPollMs = undefined,
}) {
  const rawHistory = await db.getHistory(user.id);
  const history = trimHistoryToBudget(rawHistory);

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

  const historyText = imgMatches.length > 0
    ? (cleanText ? `${cleanText} [🖼️ ${imgMatches.length} تصویر]` : `[🖼️ ${imgMatches.length} تصویر پیوست شد]`)
    : userText;

  // Save user message BEFORE streaming so the bot always remembers what the user asked
  // even if Cloudflare Workers terminates a long-running stream.
  if (!checkOnly) {
    await db.appendHistory(user.id, 'user', historyText);
    if (typeof db.autoTitleSession === 'function') {
      await db.autoTitleSession(user.id, cleanText || userText).catch(() => {});
    }
  }

  const handleTaskCreated = async (taskId) => {
    if (taskId) {
      await db.setSessionTaskId(user.id, taskId).catch(() => {});
    }
    if (typeof onTaskCreated === 'function') {
      await Promise.resolve(onTaskCreated(taskId)).catch(() => {});
    }
  };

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
    maxStreamMs: 20000,
    ...(maxPollMs != null ? { maxPollMs } : {}),
    existingTaskId: existingTaskId || user.currentTaskId || null,
    checkOnly,
    onTaskCreated: handleTaskCreated,
    pinnedKeyId,
    onStream,
    onManusUpdate,
    shouldAbort,
  });

  if (!result.manusStillRunning) {
    await db.appendHistory(
      user.id,
      'assistant',
      result.text || '',
      result.provider,
      result.model,
      result.usage?.totalTokens || 0
    );
  }

  if (result.taskId && result.provider === 'manus') {
    await db.setSessionTaskId(user.id, result.taskId).catch(() => {});
  }

  return result;
}
