/**
 * Telegram Inline Mode Handler (@botname <query>)
 *
 * Allows users to query AI directly from any Telegram chat.
 * Enforces an 8-second timeout so Telegram's 10-second inline_query limit
 * is never exceeded, falling back cleanly if the user has no active key or
 * the provider is slow.
 */

import { routeChat } from '../lib/ai_router.js';
import { markdownToTelegramHtml } from '../lib/markdown_html.js';

const INLINE_TIMEOUT_MS = 8000;
const INLINE_SYSTEM_PROMPT =
  'تو یک دستیار هوشمند در حالت Inline تلگرام هستی. ' +
  'پاسخی بسیار کوتاه، دقیق، مفید و مستقیم (حداکثر ۳ تا ۶ خط) به زبان کاربر بده.';

function escHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildFallbackArticle(query, reasonText = '') {
  const safeQuery = escHtml(query);
  const hint = reasonText
    ? `\n\n<i>${escHtml(reasonText)}</i>`
    : '';
  return {
    type: 'article',
    id: 'inline_fallback_send',
    title: '📨 ارسال سوال به ربات',
    description: reasonText || `ارسال «${query.slice(0, 80)}» در چت`,
    input_message_content: {
      message_text: `❓ <b>سوال:</b>\n${safeQuery}${hint}`,
      parse_mode: 'HTML',
    },
  };
}

async function getQuickAiAnswer(query, user, env, db) {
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
  const encSecret = env?.ENC_SECRET || env?.BOT_TOKEN || '';

  let aborted = false;
  let timer = null;

  try {
    const aiPromise = routeChat({
      db,
      encSecret,
      userId: user.id,
      messages: [
        { role: 'system', content: INLINE_SYSTEM_PROMPT },
        { role: 'user', content: query },
      ],
      providerSlugs,
      routingPolicy,
      modelOverrides,
      providerRows,
      maxTokens: 600,
      pinnedKeyId,
      shouldAbort: () => aborted,
    });

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        aborted = true;
        const err = new Error('inline_timeout');
        err.isTimeout = true;
        reject(err);
      }, INLINE_TIMEOUT_MS);
    });

    return await Promise.race([aiPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function handleInlineQuery(inlineQuery, env, db, tg) {
  if (!inlineQuery?.id) return;

  const query = String(inlineQuery.query || '').trim();

  if (query.length < 2) {
    await tg.answerInlineQuery(
      inlineQuery.id,
      [
        {
          type: 'article',
          id: 'inline_usage_hint',
          title: '🤖 پرسش سریع از هوش مصنوعی',
          description: 'سوال خود را بعد از نام ربات بنویسید...',
          input_message_content: {
            message_text:
              '🤖 <b>راهنمای حالت Inline</b>\nسوال خود را بعد از نام ربات بنویسید تا پاسخ سریع هوش مصنوعی را مستقیماً در همین چت ارسال کنید.',
            parse_mode: 'HTML',
          },
        },
      ],
      { cache_time: 10, is_personal: true }
    );
    return;
  }

  try {
    if (!inlineQuery.from) {
      await tg.answerInlineQuery(
        inlineQuery.id,
        [buildFallbackArticle(query)],
        { cache_time: 5, is_personal: true }
      );
      return;
    }

    const { user } = await db.getOrCreateUser(inlineQuery.from);
    const result = await getQuickAiAnswer(query, user, env, db);
    const rawAnswer = String(result?.text || '').trim();

    if (!rawAnswer) {
      await tg.answerInlineQuery(
        inlineQuery.id,
        [buildFallbackArticle(query, 'پاسخی از مدل دریافت نشد.')],
        { cache_time: 5, is_personal: true }
      );
      return;
    }

    const formattedAnswer = markdownToTelegramHtml(rawAnswer.slice(0, 3400));
    const header = `❓ <b>${escHtml(query.slice(0, 200))}</b>\n\n`;
    const footer = result.model ? `\n\n<i>🤖 ${escHtml(result.model)}</i>` : '';
    const messageText = `${header}${formattedAnswer}${footer}`.slice(0, 4096);

    const preview = rawAnswer.replace(/\s+/g, ' ').slice(0, 120);

    await tg.answerInlineQuery(
      inlineQuery.id,
      [
        {
          type: 'article',
          id: `inline_ai_${Date.now()}`,
          title: `✨ پاسخ هوشمند (${result.model || 'AI'})`,
          description: preview,
          input_message_content: {
            message_text: messageText,
            parse_mode: 'HTML',
          },
        },
        buildFallbackArticle(query),
      ],
      { cache_time: 5, is_personal: true }
    );
  } catch (err) {
    const isTimeout = Boolean(err?.isTimeout);
    const reason = isTimeout
      ? 'زمان پاسخ‌گویی به پایان رسید؛ سوال را مستقیماً به ربات بفرستید.'
      : 'کلید API فعالی یافت نشد یا خطایی رخ داد؛ سوال را در چت ربات بپرسید.';
    await tg
      .answerInlineQuery(
        inlineQuery.id,
        [buildFallbackArticle(query, reason)],
        { cache_time: 5, is_personal: true }
      )
      .catch(() => {});
  }
}
