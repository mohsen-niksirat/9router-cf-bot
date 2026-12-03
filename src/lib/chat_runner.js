/**
 * Live streaming chat turn runner for Cloudflare Workers.
 * Runs inside ctx.waitUntil() with NO 28-second wall-clock limit!
 */

import { sendChat } from './chat.js';
import { markdownToTelegramHtml } from './markdown_html.js';
import {
  escHtml,
  sanitizeTelegramHtml,
  splitTextChunks,
  chatActionsKeyboard,
  extractMediaAndCleanText,
} from './keyboards.js';

const EXT_MAP = {
  html: { ext: 'html', name: 'index.html', mime: 'text/html' },
  htm: { ext: 'html', name: 'index.html', mime: 'text/html' },
  js: { ext: 'js', name: 'script.js', mime: 'application/javascript' },
  javascript: { ext: 'js', name: 'script.js', mime: 'application/javascript' },
  ts: { ext: 'ts', name: 'script.ts', mime: 'text/typescript' },
  py: { ext: 'py', name: 'main.py', mime: 'text/x-python' },
  python: { ext: 'py', name: 'main.py', mime: 'text/x-python' },
  css: { ext: 'css', name: 'styles.css', mime: 'text/css' },
  json: { ext: 'json', name: 'data.json', mime: 'application/json' },
  csv: { ext: 'csv', name: 'data.csv', mime: 'text/csv' },
  sql: { ext: 'sql', name: 'query.sql', mime: 'application/sql' },
  md: { ext: 'md', name: 'document.md', mime: 'text/markdown' },
  markdown: { ext: 'md', name: 'document.md', mime: 'text/markdown' },
  xml: { ext: 'xml', name: 'data.xml', mime: 'application/xml' },
  svg: { ext: 'svg', name: 'image.svg', mime: 'image/svg+xml' },
  sh: { ext: 'sh', name: 'script.sh', mime: 'text/x-shellscript' },
  bash: { ext: 'sh', name: 'script.sh', mime: 'text/x-shellscript' },
  yaml: { ext: 'yaml', name: 'config.yaml', mime: 'text/yaml' },
  yml: { ext: 'yml', name: 'config.yml', mime: 'text/yaml' },
  cpp: { ext: 'cpp', name: 'main.cpp', mime: 'text/plain' },
  c: { ext: 'c', name: 'main.c', mime: 'text/plain' },
  java: { ext: 'java', name: 'Main.java', mime: 'text/plain' },
  go: { ext: 'go', name: 'main.go', mime: 'text/plain' },
  rs: { ext: 'rs', name: 'main.rs', mime: 'text/plain' },
  php: { ext: 'php', name: 'index.php', mime: 'text/plain' },
  txt: { ext: 'txt', name: 'output.txt', mime: 'text/plain' },
};

function extractCodeFiles(rawText) {
  const files = [];
  const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let idx = 0;
  for (const m of String(rawText || '').matchAll(regex)) {
    const lang = (m[1] || 'txt').toLowerCase();
    const content = (m[2] || '').trim();
    if (content.length < 180) continue;
    idx++;
    const meta = EXT_MAP[lang] || { ext: lang || 'txt', name: `file_${idx}.${lang || 'txt'}`, mime: 'text/plain' };
    const filename = idx === 1 ? meta.name : `${meta.name.replace(/\.[^.]+$/, '')}_${idx}.${meta.ext}`;
    files.push({ filename, mime: meta.mime, content });
  }
  return files.slice(0, 3);
}

function formatManusToolLabel(toolName) {
  const t = String(toolName || '').toLowerCase();
  if (/browser|web_browse|navigate|click|scroll|screenshot|page/.test(t)) return '🌐 مرورگر';
  if (/shell|terminal|bash|exec|cmd|command|code|python|node/.test(t)) return '💻 ترمینال';
  if (/search|google|query|find/.test(t)) return '🔍 جستجو';
  if (/file|read|write|edit|view|replace|save|create/.test(t)) return '📁 فایل';
  return '⚙️ ابزار';
}

export function formatManusStatusCard(update, elapsedSec = 0) {
  const lines = ['🤖 <b>ایجنت Manus در حال اجرا...</b>'];
  const plan = Array.isArray(update?.manusPlan) ? update.manusPlan : [];
  if (plan.length > 0) {
    lines.push('');
    for (const step of plan.slice(0, 8)) {
      const st = String(step?.status || '').toLowerCase();
      const icon = st === 'completed' || st === 'done'
        ? '✅'
        : st === 'in_progress' || st === 'running' || st === 'active'
          ? '⏳'
          : '⬜';
      lines.push(`${icon} ${escHtml(step.title || '')}`);
    }
  }

  const tools = Array.isArray(update?.manusTools) ? update.manusTools : [];
  const latestTool = tools.length > 0 ? tools[tools.length - 1] : null;
  if (latestTool) {
    const label = formatManusToolLabel(latestTool.tool);
    const brief = latestTool.brief ? `: <i>${escHtml(String(latestTool.brief).slice(0, 120))}</i>` : '';
    lines.push('', `${label}${brief}`);
  } else if (update?.manusStatus) {
    lines.push('', `🎯 وضعیت: <b>${escHtml(update.manusStatus)}</b>`);
  }

  lines.push('', `⏱ <code>${elapsedSec} ثانیه</code>`);
  return lines.join('\n').slice(0, 4000);
}

export const EXPANDABLE_THRESHOLD = 900;

/**
 * Format an AI response chunk for Telegram HTML mode.
 * Wraps long responses (> threshold chars) in Telegram's native `<blockquote expandable>`
 * so they collapse neatly and expand on tap, and optionally prepends a collapsible thinking block.
 */
export function formatTelegramResponseHtml(rawText, { threshold = EXPANDABLE_THRESHOLD, thinking = '', forceExpandable = false } = {}) {
  const src = String(rawText ?? '');
  const alreadyExpandable = /^<blockquote\s+expandable>/i.test(src.trim());
  const formatted = alreadyExpandable ? sanitizeTelegramHtml(src) : markdownToTelegramHtml(src);
  const shouldWrap = forceExpandable || src.length > threshold;

  let body = shouldWrap && !alreadyExpandable
    ? `<blockquote expandable>${formatted}</blockquote>`
    : formatted;

  const cleanThinking = String(thinking || '').trim();
  if (cleanThinking) {
    const thinkingRaw = cleanThinking.slice(0, 1200);
    const thinkingAlreadyExpandable = /^<blockquote\s+expandable>/i.test(thinkingRaw.trim());
    const formattedThinking = thinkingAlreadyExpandable
      ? sanitizeTelegramHtml(thinkingRaw)
      : markdownToTelegramHtml(thinkingRaw);
    const thinkingHtml = thinkingAlreadyExpandable
      ? formattedThinking
      : `<blockquote expandable>💭 <b>تفکر مدل:</b>\n${formattedThinking}</blockquote>`;
    body = `${thinkingHtml}\n\n${body}`;
  }

  return body;
}

export async function runStreamingChatTurn({
  tg,
  db,
  encSecret,
  chat,
  from,
  user,
  promptWithImages = '',
  historyPromptText = null,
  thinkPromptNotice = '',
  isGroup = false,
  targetReplyToId = undefined,
  checkOnly = false,
  existingTaskId = null,
}) {
  const reqId = `${user.id}_${Date.now()}`;
  const setReaction = (emoji) => {
    if (targetReplyToId && typeof tg?.setMessageReaction === 'function') {
      tg.setMessageReaction(chat.id, targetReplyToId, emoji).catch(() => {});
    }
  };
  setReaction('👀');

  const cancelKeyboard = {
    inline_keyboard: [[{ text: '❌ لغو درخواست', callback_data: `chat:cancel:${reqId}` }]],
  };

  const thinkMsg = await tg.sendMessage({
    chat_id: chat.id,
    text: `⏳ <b>در حال پردازش...</b>${thinkPromptNotice}`,
    parse_mode: 'HTML',
    reply_to_message_id: isGroup ? targetReplyToId : undefined,
    allow_sending_without_reply: true,
    reply_markup: cancelKeyboard,
  });

  let finished = false;
  let cancelled = false;
  let isEditing = false;
  let lastEditTime = 0;
  let latestStreamText = '';
  let latestThinkingText = '';
  let latestManusMeta = null;
  let latestManusUpdate = null;
  const isStreamEnabled = user.streamMode !== 0;
  const t0 = Date.now();

  const flushLivePreview = async (force = false) => {
    if (!isStreamEnabled || finished || cancelled || isEditing) return;
    const now = Date.now();
    if (!force && now - lastEditTime < 1500) return;
    lastEditTime = now;
    isEditing = true;

    try {
      if (await db.isChatRequestCancelled(user.id, reqId)) {
        cancelled = true;
        finished = true;
        return;
      }
      if (latestManusUpdate) {
        const elapsed = Math.floor((Date.now() - t0) / 1000);
        await tg.editMessageText({
          chat_id: chat.id,
          message_id: thinkMsg.message_id,
          text: formatManusStatusCard(latestManusUpdate, elapsed),
          parse_mode: 'HTML',
          reply_markup: cancelKeyboard,
        }).catch(() => {});
      } else if (latestManusMeta) {
        const elapsed = Math.floor((Date.now() - t0) / 1000);
        const st = latestManusMeta.agentStatus || 'running';
        await tg.editMessageText({
          chat_id: chat.id,
          message_id: thinkMsg.message_id,
          text: `🤖 <b>ایجنت Manus در حال اجرا...</b>\n🎯 وضعیت: <b>${escHtml(st)}</b>\n⏱ <code>${elapsed} ثانیه</code>`,
          parse_mode: 'HTML',
          reply_markup: cancelKeyboard,
        }).catch(() => {});
      } else if (latestStreamText) {
        const userMention = `<a href="tg://user?id=${from.id}">${escHtml(from.first_name || 'کاربر')}</a>`;
        const groupHeader = isGroup ? `👤 ${userMention} <i>(در حال تایپ...)</i>:\n\n` : '';
        const visible = latestStreamText.length > 3500 ? `…\n${latestStreamText.slice(-3400)}` : latestStreamText;
        await tg.editMessageText({
          chat_id: chat.id,
          message_id: thinkMsg.message_id,
          text: `${groupHeader}${escHtml(visible)} ▌`,
          parse_mode: 'HTML',
          reply_markup: cancelKeyboard,
        }).catch(() => {});
      } else if (latestThinkingText) {
        const elapsed = Math.floor((Date.now() - t0) / 1000);
        await tg.editMessageText({
          chat_id: chat.id,
          message_id: thinkMsg.message_id,
          text: `💭 <b>مدل در حال تفکر است...</b>\n\n<i>${escHtml(latestThinkingText.slice(-260).trim())}</i>\n\n⏱ <code>${elapsed} ثانیه</code>`,
          parse_mode: 'HTML',
          reply_markup: cancelKeyboard,
        }).catch(() => {});
      }
    } finally {
      isEditing = false;
    }
  };

  const onStream = (chunk, fullTextSoFar, meta = null) => {
    if (!isStreamEnabled || finished || cancelled) return;
    if (fullTextSoFar) latestStreamText = fullTextSoFar;
    if (meta?.thinking) latestThinkingText = meta.thinking;
    else if (meta) latestManusMeta = meta;
    flushLivePreview(false);
  };

  const onManusUpdate = (payload) => {
    if (finished || cancelled || !payload) return;
    latestManusUpdate = payload;
    flushLivePreview(false);
  };

  // Periodic ticker for cancellation check & live updates (native setInterval on CF Workers)
  const ticker = setInterval(async () => {
    if (finished || cancelled) return;
    if (await db.isChatRequestCancelled(user.id, reqId)) {
      cancelled = true;
      finished = true;
      return;
    }
    if (isStreamEnabled && (latestStreamText || latestThinkingText || latestManusMeta || latestManusUpdate)) {
      flushLivePreview(true);
    } else {
      const sec = Math.floor((Date.now() - t0) / 1000);
      tg.editMessageText({
        chat_id: chat.id,
        message_id: thinkMsg.message_id,
        text: `⏳ <b>در حال پردازش...</b>${thinkPromptNotice}\n⏱ <code>${sec} ثانیه</code>`,
        parse_mode: 'HTML',
        reply_markup: cancelKeyboard,
      }).catch(() => {});
    }
  }, isStreamEnabled ? 1500 : 4000);

  const deliverFormatted = async (rawDesc, footer, groupHeader, markup, thinking = '') => {
    const rawStr = String(rawDesc ?? '');
    const isLong = rawStr.length > EXPANDABLE_THRESHOLD;
    const chunks = splitTextChunks(rawStr, 3500);
    for (let i = 0; i < chunks.length; i++) {
      const isFirst = i === 0;
      const isLast = i === chunks.length - 1;
      const formattedBody = formatTelegramResponseHtml(chunks[i], {
        forceExpandable: isLong,
        thinking: isFirst ? thinking : '',
      });
      const text = ((isFirst ? groupHeader : '') + formattedBody + (isLast ? footer : '')).slice(0, 4096);
      if (isFirst) {
        await tg.editMessageText({
          chat_id: chat.id,
          message_id: thinkMsg.message_id,
          text,
          parse_mode: 'HTML',
          reply_markup: isLast ? markup : undefined,
        }).catch(() => {});
      } else {
        await tg.sendMessage({
          chat_id: chat.id,
          text,
          parse_mode: 'HTML',
          reply_to_message_id: isGroup ? targetReplyToId : undefined,
          allow_sending_without_reply: true,
          reply_markup: isLast ? markup : undefined,
        }).catch(() => {});
      }
    }
  };

  try {
    const result = await sendChat({
      db,
      encSecret,
      user,
      userText: promptWithImages,
      onStream: isStreamEnabled ? onStream : null,
      onManusUpdate,
      shouldAbort: () => cancelled,
      checkOnly,
      existingTaskId,
    });

    if (cancelled || (await db.isChatRequestCancelled(user.id, reqId))) return;
    finished = true;

    const manusTaskId = result?.manusTaskId || result?.taskId;
    if (manusTaskId && result?.provider === 'manus') {
      await db.setSessionTaskId(user.id, manusTaskId).catch(() => {});
    }

    if (result?.manusStillRunning === true && manusTaskId) {
      const stillRunningMarkup = {
        inline_keyboard: [[{ text: '🔄 بررسی نتیجه Manus', callback_data: 'manus:check' }]],
      };
      await tg.editMessageText({
        chat_id: chat.id,
        message_id: thinkMsg.message_id,
        text: '⏳ ایجنت Manus هنوز در حال تکمیل کار در پس‌زمینه است (ساخت عکس یا پردازش طولانی).\n\n۱۰–۲۰ ثانیه دیگر دکمه زیر را بزنید تا خروجی و فایل‌ها را دریافت کنید:',
        reply_markup: stillRunningMarkup,
      }).catch(() => {});
      return;
    }

    const isPartial = Boolean(result?.partial);
    const partialNote = isPartial
      ? '\n\n⚠️ <i>پاسخ به دلیل توقف استریم در این نقطه متوقف شد. برای ادامه «▶️ ادامه پاسخ» را بزنید.</i>'
      : '';
    const footer = `${partialNote}\n\n<i>—— ${escHtml(result.provider)} / ${escHtml(result.model)}</i>`;
    const userMention = `<a href="tg://user?id=${from.id}">${escHtml(from.first_name || 'کاربر')}</a>`;
    const groupHeader = isGroup ? `👤 ${userMention} <i>(پاسخ هوش مصنوعی)</i>:\n\n` : '';

    let actionsMarkup = isGroup
      ? (isPartial ? { inline_keyboard: [[{ text: '▶️ ادامه پاسخ', callback_data: 'chat:continue' }]] } : undefined)
      : chatActionsKeyboard(true, isPartial);

    const questionOptions = Array.isArray(result?.questionOptions) ? result.questionOptions.filter(Boolean) : [];
    if (questionOptions.length > 0) {
      await db.db
        .prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(`manus_opts:${user.id}`, JSON.stringify(questionOptions.slice(0, 8)))
        .run()
        .catch(() => {});
      const optionRows = questionOptions.slice(0, 8).map((opt, idx) => [
        { text: `💬 ${String(opt).slice(0, 56)}`, callback_data: `manus:opt:${idx}` },
      ]);
      const baseRows = actionsMarkup?.inline_keyboard || [];
      actionsMarkup = { inline_keyboard: [...optionRows, ...baseRows] };
    }

    const { images: extractedImages, cleanText } = extractMediaAndCleanText(result.text);
    const desc = cleanText || '✅ پردازش با موفقیت انجام شد.';
    const thinkingText = result?.thinking || latestThinkingText || '';
    await deliverFormatted(desc, footer, groupHeader, actionsMarkup, thinkingText);
    setReaction('✅');

    // Dual delivery for Manus images: BOTH visual preview (sendPhoto) AND full-res file (sendDocument)
    const sentImageUrls = new Set();
    const manusImages = Array.isArray(result?.images) ? result.images : [];
    for (const img of manusImages) {
      const url = typeof img === 'string' ? img : img?.url;
      if (!url || sentImageUrls.has(url)) continue;
      sentImageUrls.add(url);
      const fname = (typeof img === 'object' && img?.filename) || 'image.png';
      await tg.sendPhoto({
        chat_id: chat.id,
        photo: url,
        filename: fname,
        caption: `🖼️ ${fname}`,
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      }).catch(() => {});
      await tg.sendDocument({
        chat_id: chat.id,
        document: url,
        filename: fname,
        caption: `📎 فایل اصلی: ${fname}`,
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      }).catch(() => {});
    }

    // Any additional markdown/extracted images not already sent
    for (const imgUrl of extractedImages) {
      if (!imgUrl || sentImageUrls.has(imgUrl)) continue;
      sentImageUrls.add(imgUrl);
      await tg.sendPhoto({
        chat_id: chat.id,
        photo: imgUrl,
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      }).catch(() => {});
    }

    // Non-image Manus attachments as downloadable documents
    const manusAttachments = Array.isArray(result?.attachments) ? result.attachments : [];
    for (const att of manusAttachments) {
      if (!att || att.isImage || !att.url || sentImageUrls.has(att.url)) continue;
      const fname = att.filename || 'attachment.bin';
      await tg.sendDocument({
        chat_id: chat.id,
        document: att.url,
        filename: fname,
        caption: `📎 ${fname}`,
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      }).catch(() => {});
    }

    // Automatically attach substantial code blocks (e.g. HTML, Python, JS, JSON, CSV) as real downloadable files
    const codeFiles = extractCodeFiles(result.text);
    const enc = new TextEncoder();
    for (const f of codeFiles) {
      await tg.sendDocument({
        chat_id: chat.id,
        document: { bytes: enc.encode(f.content), filename: f.filename, mime: f.mime },
        caption: `📎 فایل آماده: ${f.filename}`,
        reply_to_message_id: isGroup ? targetReplyToId : undefined,
        allow_sending_without_reply: true,
      }).catch(() => {});
    }
  } catch (err) {
    finished = true;
    if (cancelled || (await db.isChatRequestCancelled(user.id, reqId))) return;
    setReaction('❌');

    const rescued = latestStreamText.replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();
    if (rescued.length > 0) {
      const savedPrompt = historyPromptText || promptWithImages.replace(/\[Image: data:[^\]]+\]/g, '[🖼️ تصویر]').trim();
      await db.appendHistory(user.id, 'user', savedPrompt).catch(() => {});
      await db.appendHistory(user.id, 'assistant', rescued).catch(() => {});
      const userMention = `<a href="tg://user?id=${from.id}">${escHtml(from.first_name || 'کاربر')}</a>`;
      const groupHeader = isGroup ? `👤 ${userMention} <i>(پاسخ هوش مصنوعی)</i>:\n\n` : '';
      const rescueFooter = '\n\n⚠️ <i>جریان پاسخ متوقف شد. برای ادامه «▶️ ادامه پاسخ» را بزنید.</i>';
      const rescueMarkup = isGroup
        ? { inline_keyboard: [[{ text: '▶️ ادامه پاسخ', callback_data: 'chat:continue' }]] }
        : chatActionsKeyboard(true, true);
      await deliverFormatted(rescued, rescueFooter, groupHeader, rescueMarkup);
      return;
    }

    const timedOut = Boolean(err?.isTimeout);
    await tg.editMessageText({
      chat_id: chat.id,
      message_id: thinkMsg.message_id,
      text: timedOut
        ? '🕐 <b>ارائه‌دهنده پاسخ نداد</b>\nاتصال به سرور مدل بیش از حد مجاز بدون پاسخ ماند. دوباره تلاش کن یا از منوی «🔀 کمبوها» مدل دیگری انتخاب کن.'
        : `❌ <b>خطا در پردازش پیام:</b>\n<code>${escHtml(err?.message || 'خطای نامشخص')}</code>\n\n💡 مطمئن شو کلید API فعال و مدل معتبر در کمبو داری.`,
      parse_mode: 'HTML',
      reply_markup: isGroup ? undefined : chatActionsKeyboard(true),
    }).catch(() => {});
  } finally {
    finished = true;
    clearInterval(ticker);
  }
}
