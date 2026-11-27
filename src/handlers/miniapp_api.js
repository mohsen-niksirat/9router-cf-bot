/**
 * Mini App REST API handler (/api/miniapp).
 * Verifies Telegram WebApp initData via HMAC-SHA256 using BOT_TOKEN.
 */

import { verifyTelegramInitData } from '../lib/crypto.js';
import { sendChat } from '../lib/chat.js';
import { ROUTING_POLICIES } from '../lib/providers.js';

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export async function handleMiniAppApi(request, { db, botToken, encSecret }) {
  let input = {};
  try {
    input = await request.json();
  } catch {
    return jsonRes({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const initData =
    request.headers.get('X-Telegram-Init-Data') ||
    input.initData ||
    '';

  const tgUser = await verifyTelegramInitData(initData, botToken);
  if (!tgUser) {
    return jsonRes({ ok: false, error: 'احراز هویت تلگرام نامعتبر است.' }, 401);
  }

  const { user } = await db.getOrCreateUser(tgUser);
  const action = String(input.action || 'get_data').toLowerCase();

  if (action === 'get_data' || action === 'overview') {
    const [allKeys, providers, comboList, activeCombo, stats] = await Promise.all([
      db.getKeys(user.id),
      db.getUserProviders(user.id),
      db.getCombos(user.id),
      db.getActiveCombo(user),
      db.getUsageStats(user.id),
    ]);
    return jsonRes({
      ok: true,
      user: {
        id: user.id,
        tgId: user.tgId,
        name: user.name,
        username: user.username,
        activeComboId: user.activeComboId,
      },
      keys: allKeys.map((k) => ({
        id: k.id,
        providerSlug: k.providerSlug,
        label: k.label,
        status: k.status,
        sortOrder: k.sortOrder,
        totalTokens: k.totalTokens,
        failureCount: k.failureCount,
      })),
      providers: providers.map((p) => ({
        id: p.id,
        slug: p.slug,
        name: p.name,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        models: (() => { try { return JSON.parse(p.models || '[]'); } catch { return []; } })(),
        isBuiltin: Boolean(p.isBuiltin),
      })),
      combos: comboList.map((c) => ({
        id: c.id,
        name: c.name,
        providerSlugs: c.providerSlugs,
        routingPolicy: c.routingPolicy,
        isActive: c.id === user.activeComboId,
      })),
      activeCombo,
      stats,
      routingPolicies: ROUTING_POLICIES,
    });
  }

  if (action === 'get_history') {
    return jsonRes({ ok: true, history: await db.getHistory(user.id) });
  }

  if (action === 'clear_history') {
    await db.clearHistory(user.id);
    return jsonRes({ ok: true });
  }

  if (action === 'chat_stream') {
    const message = String(input.message || '').trim();
    if (!message) return jsonRes({ ok: false, error: 'پیام نمی‌تواند خالی باشد.' }, 400);
    const combo = await db.getActiveCombo(user);
    const activeKey = user.activeKeyId ? await db.getKeyById(user.activeKeyId, user.id) : null;
    if (!activeKey && (!combo || !combo.providerSlugs.length)) {
      return jsonRes({ ok: false, error: 'هیچ کمبو یا کلیدی فعال نیست.' }, 400);
    }

    const enc = new TextEncoder();
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const writeEvent = (obj) => writer.write(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)).catch(() => {});

    (async () => {
      try {
        const result = await sendChat({
          db,
          encSecret,
          user,
          userText: message,
          onStream: (delta, fullSoFar, meta) => {
            if (meta?.thinking) {
              writeEvent({ type: 'thinking', text: meta.thinking });
            } else if (delta) {
              writeEvent({ type: 'delta', delta, text: fullSoFar });
            }
          },
        });
        await writeEvent({
          type: 'done',
          text: result.text,
          provider: result.provider,
          model: result.model,
          partial: Boolean(result.partial),
        });
      } catch (err) {
        await writeEvent({ type: 'error', error: err.message || 'خطا در پردازش پیام' });
      } finally {
        await writer.close().catch(() => {});
      }
    })();

    return new Response(readable, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
    });
  }

  if (action === 'chat') {
    const message = String(input.message || '').trim();
    if (!message) return jsonRes({ ok: false, error: 'پیام نمی‌تواند خالی باشد.' });
    const combo = await db.getActiveCombo(user);
    const activeKey = user.activeKeyId ? await db.getKeyById(user.activeKeyId, user.id) : null;
    if (!activeKey && (!combo || !combo.providerSlugs.length)) {
      return jsonRes({ ok: false, error: 'هیچ کمبو یا کلیدی فعال نیست.' });
    }
    try {
      const result = await sendChat({ db, encSecret, user, userText: message });
      return jsonRes({ ok: true, text: result.text, provider: result.provider, model: result.model });
    } catch (err) {
      return jsonRes({ ok: false, error: err.message || 'خطا در پردازش پیام' });
    }
  }

  if (action === 'add_key') {
    const providerSlug = String(input.providerSlug || '').trim();
    const apiKey = String(input.apiKey || '').trim();
    const label = String(input.label || '').trim();
    if (!providerSlug || apiKey.length < 8) return jsonRes({ ok: false, error: 'کلید نامعتبر است.' });
    const created = await db.addKey(user.id, { providerSlug, apiKey, label });
    return jsonRes({ ok: true, key: { id: created.id, label: created.label, providerSlug } });
  }

  if (action === 'delete_key') {
    await db.deleteKey(parseInt(input.keyId || input.id, 10), user.id);
    return jsonRes({ ok: true });
  }

  if (action === 'move_key') {
    await db.moveKeyPriority(parseInt(input.keyId, 10), input.direction, user.id);
    return jsonRes({ ok: true });
  }

  if (action === 'create_combo') {
    const name = String(input.name || '').trim();
    const providerSlugs = Array.isArray(input.providerSlugs) ? input.providerSlugs : [];
    if (!name || !providerSlugs.length) return jsonRes({ ok: false, error: 'نام و ارائه‌دهنده الزامی است.' });
    const created = await db.createCombo(user.id, { name, providerSlugs, routingPolicy: input.routingPolicy || 'fallback' });
    if (!user.activeComboId) await db.updateUser(user.tgId, { activeComboId: created.id, activeKeyId: null });
    return jsonRes({ ok: true, combo: created });
  }

  if (action === 'select_combo') {
    const comboId = parseInt(input.comboId || input.id, 10);
    await db.updateUser(user.tgId, { activeComboId: comboId, activeKeyId: null });
    return jsonRes({ ok: true });
  }

  if (action === 'deselect_combo') {
    await db.updateUser(user.tgId, { activeComboId: null });
    return jsonRes({ ok: true });
  }

  if (action === 'delete_combo') {
    const comboId = parseInt(input.comboId || input.id, 10);
    await db.deleteCombo(comboId, user.id);
    if (user.activeComboId === comboId) await db.updateUser(user.tgId, { activeComboId: null });
    return jsonRes({ ok: true });
  }

  if (action === 'add_provider') {
    const name = String(input.name || '').trim();
    const baseUrl = String(input.baseUrl || '').trim();
    const raw = input.models;
    const models = Array.isArray(raw)
      ? raw.map((s) => String(s).trim()).filter(Boolean)
      : String(raw || '').split(/[\r\n,،]+/).map((s) => s.trim()).filter(Boolean);
    const defaultModel = String(input.defaultModel || '').trim() || models[0] || 'gpt-4o-mini';
    if (!name || !baseUrl.startsWith('http')) {
      return jsonRes({ ok: false, error: 'نام و Base URL معتبر (http/https) الزامی هستند.' });
    }
    const created = await db.addCustomProvider(user.id, { name, baseUrl, defaultModel, models });
    return jsonRes({ ok: true, provider: created });
  }

  if (action === 'update_provider_models') {
    const provId = parseInt(input.providerId || input.id, 10);
    const raw = input.models;
    const models = Array.isArray(raw) ? raw.map((s) => String(s).trim()).filter(Boolean) : String(raw || '').split(/[\r\n,،]+/).map((s) => s.trim()).filter(Boolean);
    if (!provId || !models.length) return jsonRes({ ok: false, error: 'مدل نامعتبر است.' });
    await db.updateProviderModels(provId, user.id, models, input.defaultModel || models[0]);
    return jsonRes({ ok: true });
  }

  if (action === 'delete_provider') {
    const ok = await db.deleteCustomProvider(parseInt(input.providerId || input.id, 10), user.id);
    return ok ? jsonRes({ ok: true }) : jsonRes({ ok: false, error: 'ارائه‌دهنده پیش‌فرض قابل حذف نیست.' });
  }

  return jsonRes({ ok: false, error: `عملیات ناشناخته: ${action}` }, 400);
}
