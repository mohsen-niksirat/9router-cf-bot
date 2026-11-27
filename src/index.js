/**
 * 9Router CF Bot — Cloudflare Workers Entry Point
 *
 * Routes:
 *   POST /webhook       — Telegram Bot Webhook (verified via X-Telegram-Bot-Api-Secret-Token,
 *                         processed asynchronously via ctx.waitUntil() for unlimited streaming)
 *   POST /api/miniapp   — Authenticated Telegram Mini App API
 *   GET  /health        — Health check
 *   *                   — Static Mini App assets (./public/index.html)
 */

import { TelegramApi } from './lib/telegram.js';
import { DbClient } from './lib/db.js';
import { handleMessage } from './handlers/message.js';
import { handleCallbackQuery } from './handlers/callback_query.js';
import { handleInlineQuery } from './handlers/inline_query.js';
import { handleMiniAppApi } from './handlers/miniapp_api.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const appBaseUrl = env.APP_BASE_URL || url.origin;

    if (url.pathname === '/health') {
      return Response.json({ ok: true, runtime: 'cloudflare-workers', ts: Date.now() });
    }

    if (url.pathname === '/setup-webhook') {
      const secret = url.searchParams.get('secret') || '';
      if (env.WEBHOOK_SECRET && secret !== env.WEBHOOK_SECRET) {
        return Response.json({ ok: false, error: 'Forbidden' }, { status: 403 });
      }
      const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: `${appBaseUrl}/webhook`,
          secret_token: env.WEBHOOK_SECRET || undefined,
          allowed_updates: ['message', 'callback_query', 'inline_query'],
          drop_pending_updates: true,
        }),
      });
      const webhookResult = await res.json();

      const commands = [
        { command: 'start', description: 'شروع و منوی اصلی ربات' },
        { command: 'new', description: 'شروع گفتگوی جدید' },
        { command: 'end', description: 'پایان مکالمه فعلی' },
        { command: 'model', description: 'تغییر سریع مدل فعال' },
        { command: 'retry', description: 'تولید مجدد آخرین پاسخ' },
        { command: 'undo', description: 'حذف آخرین پیام و پاسخ' },
        { command: 'export', description: 'خروجی گرفتن از مکالمه فعلی' },
        { command: 'img', description: 'ساخت تصویر با هوش مصنوعی' },
        { command: 'web', description: 'جستجوی زنده وب و پاسخ هوشمند' },
        { command: 'team', description: 'اجرای تیم چندایجنتی روی پروژه' },
        { command: 'arena', description: 'مقایسه همزمان ۲ مدل روی یک سوال' },
        { command: 'persona', description: 'انتخاب شخصیت و لحن دستیار' },
        { command: 'prompts', description: 'مدیریت پرامپت‌های ذخیره‌شده' },
        { command: 'sessions', description: 'آرشیو گفتگوهای قبلی' },
        { command: 'keys', description: 'مدیریت کلیدهای API' },
        { command: 'combos', description: 'مدیریت کمبوهای مسیریابی' },
        { command: 'providers', description: 'مدیریت ارائه‌دهنده‌ها و مدل‌ها' },
        { command: 'stats', description: 'آمار مصرف توکن‌ها' },
        { command: 'stream', description: 'تغییر وضعیت حالت استریم' },
        { command: 'help', description: 'راهنمای کامل امکانات ربات' },
      ];
      const cmdRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commands }),
      });
      const commandsResult = await cmdRes.json().catch(() => ({ ok: false }));

      return Response.json({ ...webhookResult, commands: commandsResult });
    }

    if (url.pathname === '/webhook' && request.method === 'POST') {
      if (env.WEBHOOK_SECRET) {
        const headerSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
        if (headerSecret !== env.WEBHOOK_SECRET) {
          return new Response('Forbidden', { status: 403 });
        }
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response('Bad Request', { status: 400 });
      }

      const tg = new TelegramApi(env.BOT_TOKEN);
      const db = new DbClient(env.DB, env.ENC_SECRET || env.BOT_TOKEN);
      const deps = { tg, db, encSecret: env.ENC_SECRET || env.BOT_TOKEN, appBaseUrl, env };

      // Return 200 OK to Telegram immediately and run streaming in background!
      ctx.waitUntil(
        (async () => {
          try {
            if (update.message) {
              await handleMessage(update.message, deps);
            } else if (update.callback_query) {
              await handleCallbackQuery(update.callback_query, deps);
            } else if (update.inline_query) {
              await handleInlineQuery(update.inline_query, env, db, tg);
            }
          } catch (err) {
            console.error('[9Router CF] Update processing error:', err);
          }
        })()
      );

      return new Response('OK', { status: 200 });
    }

    if (url.pathname === '/api/miniapp' && request.method === 'POST') {
      const db = new DbClient(env.DB, env.ENC_SECRET || env.BOT_TOKEN);
      return handleMiniAppApi(request, {
        db,
        botToken: env.BOT_TOKEN,
        encSecret: env.ENC_SECRET || env.BOT_TOKEN,
      });
    }

    // Serve Mini App static assets
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('9Router CF Bot is running.', { status: 200 });
  },
};
