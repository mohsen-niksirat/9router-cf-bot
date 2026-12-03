/**
 * Cloudflare D1 (SQLite) database access layer for 9Router CF Bot.
 * All queries use parameterized prepared statements.
 */

import { encryptKey } from './crypto.js';
import { BUILTIN_PROVIDERS } from './providers.js';

function parseJson(v, fallback = null) {
  if (!v) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
}

function mapUser(r) {
  if (!r) return null;
  return {
    id: r.id,
    tgId: r.tg_id,
    name: r.name || '',
    username: r.username || '',
    activeComboId: r.active_combo_id,
    activeKeyId: r.active_key_id,
    wizardState: r.wizard_state || 'idle',
    wizardData: r.wizard_data || null,
    chatSessionActive: r.chat_session_active || 0,
    currentTaskId: r.current_task_id || null,
    streamMode: typeof r.stream_mode === 'number' ? r.stream_mode : 1,
    createdAt: r.created_at || 0,
  };
}

function mapProvider(r) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    slug: r.slug,
    baseUrl: r.base_url,
    defaultModel: r.default_model,
    models: r.models || '[]',
    isBuiltin: r.is_builtin || 0,
    createdAt: r.created_at || 0,
  };
}

function mapKey(r) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id,
    providerSlug: r.provider_slug,
    apiKeyEnc: r.api_key_enc,
    label: r.label,
    status: r.status || 'active',
    failureCount: r.failure_count || 0,
    cooldownUntil: r.cooldown_until || 0,
    sortOrder: r.sort_order || 0,
    totalTokens: r.total_tokens || 0,
    lastUsedAt: r.last_used_at || 0,
    createdAt: r.created_at || 0,
  };
}

function mapCombo(r) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    providerSlugs: parseJson(r.provider_slugs, []),
    routingPolicy: r.routing_policy || 'fallback',
    modelOverrides: parseJson(r.model_overrides, {}),
    isDefault: r.is_default || 0,
    createdAt: r.created_at || 0,
  };
}

export class DbClient {
  constructor(d1, encSecret) {
    this.db = d1;
    this.encSecret = encSecret;
  }

  // ─── Users ────────────────────────────────────────────────────────────────

  async getOrCreateUser(tgUser) {
    const tgId = Number(tgUser.id);
    const existing = await this.db
      .prepare('SELECT * FROM users WHERE tg_id = ?')
      .bind(tgId)
      .first();

    if (existing) {
      const user = mapUser(existing);
      await this.syncBuiltinProviders(user.id);
      return { user, isNew: false };
    }

    const created = await this.db
      .prepare(
        `INSERT INTO users (tg_id, name, username, wizard_state, stream_mode)
         VALUES (?, ?, ?, 'idle', 1) RETURNING *`
      )
      .bind(tgId, tgUser.first_name || '', tgUser.username || '')
      .first();

    const user = mapUser(created);
    await this.syncBuiltinProviders(user.id);
    return { user, isNew: true };
  }

  async syncBuiltinProviders(userId) {
    const { results } = await this.db
      .prepare('SELECT * FROM user_providers WHERE user_id = ?')
      .bind(userId)
      .all();
    const bySlug = new Map((results || []).map((r) => [r.slug, r]));

    for (const p of BUILTIN_PROVIDERS) {
      const found = bySlug.get(p.slug);
      if (!found) {
        await this.db
          .prepare(
            `INSERT INTO user_providers (user_id, name, slug, base_url, default_model, models, is_builtin)
             VALUES (?, ?, ?, ?, ?, ?, 1)`
          )
          .bind(userId, p.name, p.slug, p.baseUrl, p.defaultModel, JSON.stringify(p.models))
          .run();
      } else {
        const currentModels = parseJson(found.models, []);
        const missing = p.models.filter((m) => !currentModels.includes(m));
        if (missing.length > 0) {
          await this.db
            .prepare('UPDATE user_providers SET models = ? WHERE id = ?')
            .bind(JSON.stringify([...currentModels, ...missing]), found.id)
            .run();
        }
      }
    }
  }

  async getUser(tgId) {
    if (!tgId) return null;
    const row = await this.db.prepare('SELECT * FROM users WHERE tg_id = ?').bind(Number(tgId)).first();
    return mapUser(row);
  }

  async updateUser(tgId, patch) {
    const cols = [];
    const vals = [];
    const map = {
      activeComboId: 'active_combo_id',
      activeKeyId: 'active_key_id',
      wizardState: 'wizard_state',
      wizardData: 'wizard_data',
      chatSessionActive: 'chat_session_active',
      currentTaskId: 'current_task_id',
      streamMode: 'stream_mode',
    };
    for (const [k, col] of Object.entries(map)) {
      if (k in patch) {
        cols.push(`${col} = ?`);
        vals.push(patch[k]);
      }
    }
    if (!cols.length) return this.getUser(tgId);
    vals.push(Number(tgId));
    await this.db.prepare(`UPDATE users SET ${cols.join(', ')} WHERE tg_id = ?`).bind(...vals).run();
    return this.getUser(tgId);
  }

  async setWizard(tgId, state, data = undefined) {
    const patch = { wizardState: state };
    if (data !== undefined) {
      patch.wizardData = data ? JSON.stringify(data) : null;
    }
    await this.updateUser(tgId, patch);
  }

  async clearWizard(tgId) {
    await this.updateUser(tgId, { wizardState: 'idle', wizardData: null });
  }

  parseWizardData(user) {
    return parseJson(user?.wizardData, {});
  }

  async toggleUserStreamMode(userId) {
    const row = await this.db.prepare('SELECT stream_mode FROM users WHERE id = ?').bind(userId).first();
    const current = row && typeof row.stream_mode === 'number' ? row.stream_mode : 1;
    const next = current === 1 ? 0 : 1;
    await this.db.prepare('UPDATE users SET stream_mode = ? WHERE id = ?').bind(next, userId).run();
    return next;
  }

  // ─── Providers ────────────────────────────────────────────────────────────

  async getUserProviders(userId) {
    const { results } = await this.db
      .prepare('SELECT * FROM user_providers WHERE user_id = ? ORDER BY id ASC')
      .bind(userId)
      .all();
    return (results || []).map(mapProvider);
  }

  async getProviderBySlug(userId, slug) {
    const row = await this.db
      .prepare('SELECT * FROM user_providers WHERE user_id = ? AND slug = ?')
      .bind(userId, slug)
      .first();
    return mapProvider(row);
  }

  async getProviderById(id, userId) {
    const row = await this.db
      .prepare('SELECT * FROM user_providers WHERE id = ? AND user_id = ?')
      .bind(id, userId)
      .first();
    return mapProvider(row);
  }

  async addCustomProvider(userId, { name, baseUrl, defaultModel = null, models = [] }) {
    const slug = `c_${Date.now()}`;
    const list = models.length ? models : ['gpt-4o-mini'];
    const def = defaultModel || list[0];
    const row = await this.db
      .prepare(
        `INSERT INTO user_providers (user_id, name, slug, base_url, default_model, models, is_builtin)
         VALUES (?, ?, ?, ?, ?, ?, 0) RETURNING *`
      )
      .bind(userId, name, slug, baseUrl.replace(/\/+$/, ''), def, JSON.stringify(list))
      .first();
    return mapProvider(row);
  }

  async updateProviderModels(id, userId, models, defaultModel = null) {
    const def = defaultModel || (models.length ? models[0] : null);
    await this.db
      .prepare('UPDATE user_providers SET models = ?, default_model = COALESCE(?, default_model) WHERE id = ? AND user_id = ?')
      .bind(JSON.stringify(models), def, id, userId)
      .run();
  }

  async updateProviderDefaultModel(id, userId, defaultModel) {
    await this.db
      .prepare('UPDATE user_providers SET default_model = ? WHERE id = ? AND user_id = ?')
      .bind(defaultModel, id, userId)
      .run();
  }

  async deleteCustomProvider(id, userId) {
    const prov = await this.db
      .prepare('SELECT * FROM user_providers WHERE id = ? AND user_id = ? AND is_builtin = 0')
      .bind(id, userId)
      .first();
    if (!prov) return false;

    await this.db
      .prepare('DELETE FROM user_keys WHERE user_id = ? AND provider_slug = ?')
      .bind(userId, prov.slug)
      .run();

    const { results: userCombos } = await this.db
      .prepare('SELECT id, provider_slugs FROM combos WHERE user_id = ?')
      .bind(userId)
      .all();
    for (const c of userCombos || []) {
      const slugs = parseJson(c.provider_slugs, []).filter((s) => s !== prov.slug);
      await this.db
        .prepare('UPDATE combos SET provider_slugs = ? WHERE id = ?')
        .bind(JSON.stringify(slugs), c.id)
        .run();
    }

    await this.db.prepare('DELETE FROM user_providers WHERE id = ? AND user_id = ?').bind(id, userId).run();
    return true;
  }

  // ─── Keys ─────────────────────────────────────────────────────────────────

  async addKey(userId, { providerSlug, apiKey, label }) {
    const encrypted = await encryptKey(apiKey, this.encSecret);
    const last = await this.db
      .prepare('SELECT MAX(sort_order) AS max_order FROM user_keys WHERE user_id = ? AND provider_slug = ?')
      .bind(userId, providerSlug)
      .first();
    const nextOrder = (last?.max_order || 0) + 1;
    const row = await this.db
      .prepare(
        `INSERT INTO user_keys (user_id, provider_slug, api_key_enc, label, status, sort_order)
         VALUES (?, ?, ?, ?, 'active', ?) RETURNING *`
      )
      .bind(userId, providerSlug, encrypted, label || `${providerSlug.toUpperCase()} Key #${nextOrder}`, nextOrder)
      .first();
    return mapKey(row);
  }

  async getKeys(userId, providerSlug = null) {
    const stmt = providerSlug
      ? this.db
          .prepare('SELECT * FROM user_keys WHERE user_id = ? AND provider_slug = ? ORDER BY sort_order ASC, id ASC')
          .bind(userId, providerSlug)
      : this.db
          .prepare('SELECT * FROM user_keys WHERE user_id = ? ORDER BY sort_order ASC, id ASC')
          .bind(userId);
    const { results } = await stmt.all();
    return (results || []).map(mapKey);
  }

  async getKeyById(id, userId) {
    const row = await this.db
      .prepare('SELECT * FROM user_keys WHERE id = ? AND user_id = ?')
      .bind(id, userId)
      .first();
    return mapKey(row);
  }

  async deleteKey(id, userId) {
    await this.db.prepare('DELETE FROM user_keys WHERE id = ? AND user_id = ?').bind(id, userId).run();
  }

  async reactivateKey(id, userId) {
    await this.db
      .prepare("UPDATE user_keys SET status = 'active', cooldown_until = 0, failure_count = 0 WHERE id = ? AND user_id = ?")
      .bind(id, userId)
      .run();
  }

  async moveKeyPriority(keyId, direction, userId) {
    const target = await this.getKeyById(keyId, userId);
    if (!target) return;
    const sameProv = await this.getKeys(userId, target.providerSlug);
    const idx = sameProv.findIndex((k) => k.id === keyId);
    if (idx === -1) return;
    const swapIdx = direction === 'up' ? idx - 1 : direction === 'down' ? idx + 1 : -1;
    if (swapIdx < 0 || swapIdx >= sameProv.length) return;

    const reordered = [...sameProv];
    [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];
    for (let i = 0; i < reordered.length; i++) {
      await this.db
        .prepare('UPDATE user_keys SET sort_order = ? WHERE id = ?')
        .bind(i + 1, reordered[i].id)
        .run();
    }
  }

  async getNextKey(userId, providerSlug, policy = 'fallback', excludeIds = []) {
    const now = Math.floor(Date.now() / 1000);
    const excludeClause = excludeIds.length
      ? ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})`
      : '';
    const orderBy =
      policy === 'round_robin'
        ? 'last_used_at ASC, id ASC'
        : policy === 'smart_router'
          ? 'failure_count ASC, last_used_at ASC'
          : policy === 'least_used'
            ? 'total_tokens ASC, id ASC'
            : 'sort_order ASC, id ASC';

    let row = await this.db
      .prepare(
        `SELECT * FROM user_keys
         WHERE user_id = ? AND provider_slug = ? AND status = 'active'${excludeClause}
         ORDER BY ${orderBy} LIMIT 1`
      )
      .bind(userId, providerSlug, ...excludeIds)
      .first();

    if (!row) {
      row = await this.db
        .prepare(
          `SELECT * FROM user_keys
           WHERE user_id = ? AND provider_slug = ? AND status = 'cooldown' AND cooldown_until <= ?${excludeClause}
           ORDER BY sort_order ASC, id ASC LIMIT 1`
        )
        .bind(userId, providerSlug, now, ...excludeIds)
        .first();
      if (row) {
        await this.db
          .prepare("UPDATE user_keys SET status = 'active', failure_count = 0 WHERE id = ?")
          .bind(row.id)
          .run();
      }
    }

    if (!row) {
      row = await this.db
        .prepare(
          `SELECT * FROM user_keys
           WHERE user_id = ? AND provider_slug = ? AND status = 'cooldown'${excludeClause}
           ORDER BY cooldown_until ASC, id ASC LIMIT 1`
        )
        .bind(userId, providerSlug, ...excludeIds)
        .first();
      if (row) {
        await this.db
          .prepare("UPDATE user_keys SET status = 'active', failure_count = 0 WHERE id = ?")
          .bind(row.id)
          .run();
      }
    }

    return mapKey(row);
  }

  async markKeyResult(keyId, success, statusCode = 200) {
    const now = Math.floor(Date.now() / 1000);
    if (success) {
      await this.db
        .prepare("UPDATE user_keys SET last_used_at = ?, failure_count = 0, status = 'active' WHERE id = ?")
        .bind(now, keyId)
        .run();
      return;
    }
    if (statusCode === 429) {
      await this.db
        .prepare("UPDATE user_keys SET status = 'cooldown', cooldown_until = ?, last_used_at = ?, failure_count = failure_count + 1 WHERE id = ?")
        .bind(now + 60, now, keyId)
        .run();
      return;
    }
    if (statusCode === 401 || statusCode === 403) {
      await this.db
        .prepare("UPDATE user_keys SET status = 'dead', last_used_at = ?, failure_count = failure_count + 1 WHERE id = ?")
        .bind(now, keyId)
        .run();
      return;
    }
    if (statusCode >= 500) {
      const key = await this.db.prepare('SELECT user_id, provider_slug FROM user_keys WHERE id = ?').bind(keyId).first();
      let hasOther = false;
      if (key) {
        const other = await this.db
          .prepare("SELECT id FROM user_keys WHERE user_id = ? AND provider_slug = ? AND id != ? AND status = 'active' LIMIT 1")
          .bind(key.user_id, key.provider_slug, keyId)
          .first();
        hasOther = Boolean(other);
      }
      await this.db
        .prepare('UPDATE user_keys SET status = ?, cooldown_until = ?, last_used_at = ?, failure_count = failure_count + 1 WHERE id = ?')
        .bind(hasOther ? 'cooldown' : 'active', hasOther ? now + 30 : now + 5, now, keyId)
        .run();
      return;
    }
    await this.db
      .prepare('UPDATE user_keys SET last_used_at = ?, failure_count = failure_count + 1 WHERE id = ?')
      .bind(now, keyId)
      .run();
  }

  // ─── Combos ───────────────────────────────────────────────────────────────

  async getCombos(userId) {
    const { results } = await this.db
      .prepare('SELECT * FROM combos WHERE user_id = ? ORDER BY id ASC')
      .bind(userId)
      .all();
    return (results || []).map(mapCombo);
  }

  async getComboById(id, userId) {
    const row = await this.db
      .prepare('SELECT * FROM combos WHERE id = ? AND user_id = ?')
      .bind(id, userId)
      .first();
    return mapCombo(row);
  }

  async getActiveCombo(user) {
    if (!user?.activeComboId) return null;
    return this.getComboById(user.activeComboId, user.id);
  }

  async createCombo(userId, { name, providerSlugs, routingPolicy = 'fallback', modelOverrides = {} }) {
    const row = await this.db
      .prepare(
        `INSERT INTO combos (user_id, name, provider_slugs, routing_policy, model_overrides)
         VALUES (?, ?, ?, ?, ?) RETURNING *`
      )
      .bind(userId, name, JSON.stringify(providerSlugs), routingPolicy, JSON.stringify(modelOverrides))
      .first();
    return mapCombo(row);
  }

  async updateCombo(id, userId, patch) {
    const cols = [];
    const vals = [];
    if (patch.name !== undefined) { cols.push('name = ?'); vals.push(patch.name); }
    if (patch.providerSlugs !== undefined) {
      cols.push('provider_slugs = ?');
      vals.push(Array.isArray(patch.providerSlugs) ? JSON.stringify(patch.providerSlugs) : patch.providerSlugs);
    }
    if (patch.routingPolicy !== undefined) { cols.push('routing_policy = ?'); vals.push(patch.routingPolicy); }
    if (patch.modelOverrides !== undefined) {
      cols.push('model_overrides = ?');
      vals.push(typeof patch.modelOverrides === 'object' ? JSON.stringify(patch.modelOverrides) : patch.modelOverrides);
    }
    if (!cols.length) return;
    vals.push(id, userId);
    await this.db.prepare(`UPDATE combos SET ${cols.join(', ')} WHERE id = ? AND user_id = ?`).bind(...vals).run();
  }

  async deleteCombo(id, userId) {
    await this.db.prepare('DELETE FROM combos WHERE id = ? AND user_id = ?').bind(id, userId).run();
  }

  // ─── History & Sessions ───────────────────────────────────────────────────

  async appendHistory(userId, role, content, provider = null, model = null, tokens = 0) {
    await this.db
      .prepare('INSERT INTO chat_history (user_id, role, content, provider, model, tokens) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(userId, role, content, provider, model, tokens)
      .run();

    // Keep last 40 rows (20 turns)
    await this.db
      .prepare(
        `DELETE FROM chat_history WHERE user_id = ? AND id NOT IN (
           SELECT id FROM chat_history WHERE user_id = ? ORDER BY id DESC LIMIT 40
         )`
      )
      .bind(userId, userId)
      .run();
  }

  async getHistory(userId) {
    const { results } = await this.db
      .prepare('SELECT role, content, provider, model FROM chat_history WHERE user_id = ? ORDER BY created_at ASC, id ASC')
      .bind(userId)
      .all();
    return (results || []).map((r) => ({ role: r.role, content: r.content, provider: r.provider, model: r.model }));
  }

  async clearHistory(userId) {
    await this.db.prepare('DELETE FROM chat_history WHERE user_id = ?').bind(userId).run();
  }

  async popLastTurn(userId) {
    const { results } = await this.db
      .prepare('SELECT id, role, content FROM chat_history WHERE user_id = ? ORDER BY id DESC LIMIT 2')
      .bind(userId)
      .all();
    const rows = results || [];
    if (rows.length === 0) {
      return { removedCount: 0, lastUserText: null };
    }

    const idsToDelete = [];
    let lastUserText = null;

    if (rows[0].role === 'assistant' && rows[1]?.role === 'user') {
      idsToDelete.push(rows[0].id, rows[1].id);
      lastUserText = rows[1].content || '';
    } else if (rows[0].role === 'user') {
      idsToDelete.push(rows[0].id);
      lastUserText = rows[0].content || '';
    } else {
      idsToDelete.push(rows[0].id);
    }

    if (idsToDelete.length === 2) {
      await this.db
        .prepare('DELETE FROM chat_history WHERE user_id = ? AND id IN (?, ?)')
        .bind(userId, idsToDelete[0], idsToDelete[1])
        .run();
    } else {
      await this.db
        .prepare('DELETE FROM chat_history WHERE user_id = ? AND id = ?')
        .bind(userId, idsToDelete[0])
        .run();
    }

    return { removedCount: idsToDelete.length, lastUserText };
  }

  async autoTitleSession(userId, prompt) {
    const key = `session_title_${userId}`;
    const existing = await this.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .bind(key)
      .first();
    const current = String(existing?.value || '').trim();
    const isDefault =
      !current ||
      current === 'گفتگوی جدید' ||
      current.startsWith('گفتگوی هوش مصنوعی') ||
      current.toLowerCase() === 'new chat';

    if (!isDefault) {
      return current;
    }

    const cleaned = String(prompt || '')
      .replace(/\[Image:[^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) {
      return current || null;
    }

    const title = cleaned.length > 45 ? `${cleaned.slice(0, 44).trimEnd()}…` : cleaned;
    await this.db
      .prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(key, title)
      .run();
    return title;
  }

  async getCurrentSessionExport(userId) {
    const messages = await this.getHistory(userId);
    const key = `session_title_${userId}`;
    const row = await this.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .bind(key)
      .first();
    let title = String(row?.value || '').trim();
    if (!title) {
      const firstUser = messages.find((m) => m.role === 'user');
      if (firstUser?.content) {
        const cleaned = String(firstUser.content)
          .replace(/\[Image:[^\]]*\]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        title = cleaned.length > 45 ? `${cleaned.slice(0, 44).trimEnd()}…` : cleaned;
      }
    }
    if (!title) {
      title = 'گفتگوی هوش مصنوعی';
    }
    return { title, messages };
  }

  async archiveCurrentSession(userId) {
    const userRow = await this.db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
    if (!userRow) return null;
    const { results: rows } = await this.db
      .prepare('SELECT * FROM chat_history WHERE user_id = ? ORDER BY created_at ASC, id ASC')
      .bind(userId)
      .all();
    const list = rows || [];
    if (!list.length && !userRow.current_task_id) return null;

    const titleRow = await this.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .bind(`session_title_${userId}`)
      .first();
    const firstUser = list.find((r) => r.role === 'user');
    let title = String(titleRow?.value || '').trim();
    if (!title && firstUser) {
      title = (firstUser.content || '').replace(/\[Image:.*?\]/g, '').split('\n')[0].trim().slice(0, 45);
    }
    if (!title) {
      title = userRow.current_task_id
        ? `تسک مانوس (${userRow.current_task_id.slice(0, 8)})`
        : `گفتگوی هوش مصنوعی (${new Date().toLocaleDateString('fa-IR')})`;
    }

    const lastAsst = [...list].reverse().find((r) => r.role === 'assistant');
    const now = Math.floor(Date.now() / 1000);
    await this.db
      .prepare(
        `INSERT INTO chat_sessions (user_id, title, provider, model, task_id, combo_id, key_id, message_count, messages_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        userId,
        title,
        lastAsst?.provider || null,
        lastAsst?.model || null,
        userRow.current_task_id || null,
        userRow.active_combo_id || null,
        userRow.active_key_id || null,
        list.length,
        JSON.stringify(list.map((r) => ({ role: r.role, content: r.content, provider: r.provider, model: r.model, tokens: r.tokens || 0 }))),
        now,
        now
      )
      .run();

    // Keep last 25 sessions
    await this.db
      .prepare(
        `DELETE FROM chat_sessions WHERE user_id = ? AND id NOT IN (
           SELECT id FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 25
         )`
      )
      .bind(userId, userId)
      .run();
    return true;
  }

  async getChatSessions(userId, limit = 10) {
    const { results } = await this.db
      .prepare(
        `SELECT id, title, provider, model, task_id AS taskId, message_count AS messageCount,
                updated_at AS updatedAt, created_at AS createdAt
         FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?`
      )
      .bind(userId, limit)
      .all();
    return results || [];
  }

  async getChatSessionById(sessionId, userId) {
    const row = await this.db
      .prepare(
        `SELECT id, title, provider, model, task_id AS taskId, combo_id AS comboId, key_id AS keyId,
                message_count AS messageCount, messages_json AS messagesJson,
                updated_at AS updatedAt, created_at AS createdAt
         FROM chat_sessions WHERE id = ? AND user_id = ?`
      )
      .bind(Number(sessionId), userId)
      .first();
    return row || null;
  }

  async deleteChatSession(sessionId, userId) {
    await this.db.prepare('DELETE FROM chat_sessions WHERE id = ? AND user_id = ?').bind(Number(sessionId), userId).run();
  }

  async restoreChatSession(sessionId, userId) {
    const session = await this.getChatSessionById(sessionId, userId);
    if (!session) return null;
    await this.archiveCurrentSession(userId);
    await this.clearHistory(userId);
    const msgs = parseJson(session.messagesJson, []);
    for (const m of msgs) {
      await this.db
        .prepare('INSERT INTO chat_history (user_id, role, content, provider, model, tokens) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(userId, m.role, m.content, m.provider || null, m.model || null, m.tokens || 0)
        .run();
    }
    if (session.keyId) {
      await this.db
        .prepare('UPDATE users SET chat_session_active = 1, current_task_id = ?, active_key_id = ?, active_combo_id = NULL WHERE id = ?')
        .bind(session.taskId || null, session.keyId, userId)
        .run();
    } else if (session.comboId) {
      await this.db
        .prepare('UPDATE users SET chat_session_active = 1, current_task_id = ?, active_combo_id = ?, active_key_id = NULL WHERE id = ?')
        .bind(session.taskId || null, session.comboId, userId)
        .run();
    } else {
      await this.db
        .prepare('UPDATE users SET chat_session_active = 1, current_task_id = ? WHERE id = ?')
        .bind(session.taskId || null, userId)
        .run();
    }
    if (session.title) {
      await this.db
        .prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(`session_title_${userId}`, session.title)
        .run();
    } else {
      await this.db.prepare('DELETE FROM config WHERE key = ?').bind(`session_title_${userId}`).run();
    }
    return session;
  }

  async startChatSession(userId, { comboId = null, keyId = null } = {}) {
    await this.archiveCurrentSession(userId);
    await this.clearHistory(userId);
    await this.db.prepare('DELETE FROM config WHERE key = ?').bind(`session_title_${userId}`).run();
    if (comboId !== null) {
      await this.db
        .prepare('UPDATE users SET chat_session_active = 1, current_task_id = NULL, active_combo_id = ?, active_key_id = NULL WHERE id = ?')
        .bind(comboId, userId)
        .run();
    } else if (keyId !== null) {
      await this.db
        .prepare('UPDATE users SET chat_session_active = 1, current_task_id = NULL, active_key_id = ?, active_combo_id = NULL WHERE id = ?')
        .bind(keyId, userId)
        .run();
    } else {
      await this.db
        .prepare('UPDATE users SET chat_session_active = 1, current_task_id = NULL WHERE id = ?')
        .bind(userId)
        .run();
    }
  }

  async endChatSession(userId) {
    await this.archiveCurrentSession(userId);
    await this.clearHistory(userId);
    await this.db.prepare('DELETE FROM config WHERE key = ?').bind(`session_title_${userId}`).run();
    await this.db
      .prepare('UPDATE users SET chat_session_active = 0, current_task_id = NULL WHERE id = ?')
      .bind(userId)
      .run();
  }

  async setSessionTaskId(userId, taskId) {
    await this.db.prepare('UPDATE users SET current_task_id = ? WHERE id = ?').bind(taskId, userId).run();
  }

  // ─── Usage Stats ──────────────────────────────────────────────────────────

  async recordUsage({ userId, keyId, provider, model, promptTokens = 0, completionTokens = 0 }) {
    const total = (promptTokens || 0) + (completionTokens || 0);
    await this.db
      .prepare(
        `INSERT INTO token_usage (user_id, key_id, provider, model, prompt_tokens, completion_tokens, total_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(userId, keyId || null, provider, model || null, promptTokens || 0, completionTokens || 0, total)
      .run();
    if (keyId && total > 0) {
      await this.db
        .prepare('UPDATE user_keys SET total_tokens = COALESCE(total_tokens, 0) + ? WHERE id = ?')
        .bind(total, keyId)
        .run();
    }
  }

  async getUsageStats(userId) {
    const now = Math.floor(Date.now() / 1000);
    const dayStart = now - (now % 86400);
    const weekAgo = now - 7 * 86400;
    const monthAgo = now - 30 * 86400;

    const totals = (await this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN created_at >= ? THEN total_tokens END), 0) AS today,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN total_tokens END), 0) AS week,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN total_tokens END), 0) AS month,
           COALESCE(SUM(total_tokens), 0) AS alltime
         FROM token_usage WHERE user_id = ?`
      )
      .bind(dayStart, weekAgo, monthAgo, userId)
      .first()) || {};

    const { results } = await this.db
      .prepare(
        `SELECT COALESCE(provider, 'unknown') AS provider, COALESCE(SUM(total_tokens), 0) AS total
         FROM token_usage WHERE user_id = ? GROUP BY provider`
      )
      .bind(userId)
      .all();

    const byProvider = {};
    for (const r of results || []) {
      const k = String(r.provider).toLowerCase();
      byProvider[k] = (byProvider[k] || 0) + (Number(r.total) || 0);
    }

    return {
      today: Number(totals.today) || 0,
      week: Number(totals.week) || 0,
      month: Number(totals.month) || 0,
      allTime: Number(totals.alltime) || 0,
      byProvider,
    };
  }

  // ─── Saved Prompts ────────────────────────────────────────────────────────

  async addSavedPrompt(userId, { title, prompt }) {
    return this.db
      .prepare('INSERT INTO saved_prompts (user_id, title, prompt) VALUES (?, ?, ?) RETURNING *')
      .bind(userId, title.trim(), prompt.trim())
      .first();
  }

  async getSavedPrompts(userId) {
    const { results } = await this.db
      .prepare('SELECT * FROM saved_prompts WHERE user_id = ? ORDER BY id DESC')
      .bind(userId)
      .all();
    return results || [];
  }

  async getSavedPromptById(id, userId) {
    return this.db
      .prepare('SELECT * FROM saved_prompts WHERE id = ? AND user_id = ?')
      .bind(Number(id), userId)
      .first();
  }

  async deleteSavedPrompt(id, userId) {
    await this.db.prepare('DELETE FROM saved_prompts WHERE id = ? AND user_id = ?').bind(Number(id), userId).run();
  }

  async resolveSavedPrompts(userId, text) {
    if (!text || typeof text !== 'string') return { resolvedText: text, matchedTitle: null };
    const prompts = await this.getSavedPrompts(userId);
    if (!prompts.length) return { resolvedText: text, matchedTitle: null };

    let resolved = text;
    let matchedTitle = null;
    for (const p of prompts) {
      const t = p.title.trim();
      if (!t) continue;
      const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (text.trim().toLowerCase() === t.toLowerCase()) {
        return { resolvedText: p.prompt, matchedTitle: t };
      }
      const promptRegex = new RegExp(`پرامپت\\s*:?\\s*${escaped}`, 'gi');
      if (promptRegex.test(resolved)) {
        resolved = resolved.replace(promptRegex, p.prompt);
        matchedTitle = t;
      }
      const tagRegex = new RegExp(`#${escaped}`, 'gi');
      if (tagRegex.test(resolved)) {
        resolved = resolved.replace(tagRegex, p.prompt);
        matchedTitle = t;
      }
    }
    return { resolvedText: resolved, matchedTitle };
  }

  // ─── Cancellation, Claims & Group Controls ────────────────────────────────

  async cancelChatRequest(userId, reqId) {
    await this.db
      .prepare('INSERT INTO chat_claims (user_id, fingerprint) VALUES (?, ?)')
      .bind(userId, `cancel_${reqId}`)
      .run();
  }

  async isChatRequestCancelled(userId, reqId) {
    const row = await this.db
      .prepare('SELECT id FROM chat_claims WHERE user_id = ? AND fingerprint = ? LIMIT 1')
      .bind(userId, `cancel_${reqId}`)
      .first();
    return Boolean(row);
  }

  async setGroupMuted(chatId, isMuted) {
    const k = `group_muted_${chatId}`;
    await this.db.prepare('DELETE FROM config WHERE key = ?').bind(k).run();
    if (isMuted) {
      await this.db.prepare("INSERT INTO config (key, value) VALUES (?, '1')").bind(k).run();
    }
  }

  async isGroupMuted(chatId) {
    const row = await this.db.prepare('SELECT value FROM config WHERE key = ?').bind(`group_muted_${chatId}`).first();
    return row?.value === '1';
  }

  // ─── Admin ────────────────────────────────────────────────────────────────

  async getAdminTgIds() {
    const row = await this.db.prepare("SELECT value FROM config WHERE key = 'admin_tg_ids'").first();
    if (row?.value) {
      return row.value.split(',').map((s) => s.trim()).filter(Boolean);
    }
    const first = await this.db.prepare('SELECT tg_id FROM users ORDER BY id ASC LIMIT 1').first();
    return first?.tg_id ? [String(first.tg_id)] : [];
  }

  async isBotAdmin(tgId) {
    const admins = await this.getAdminTgIds();
    return admins.length === 0 || admins.includes(String(tgId));
  }

  async addAdminTgId(tgId) {
    const admins = await this.getAdminTgIds();
    const s = String(tgId).trim();
    if (!admins.includes(s)) {
      admins.push(s);
      await this.db
        .prepare("INSERT INTO config (key, value) VALUES ('admin_tg_ids', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(admins.join(','))
        .run();
    }
  }

  async getBotAdminStats() {
    const u = await this.db.prepare('SELECT COUNT(*) AS c FROM users').first();
    const s = await this.db.prepare('SELECT COUNT(*) AS c FROM chat_sessions').first();
    const k = await this.db.prepare('SELECT COUNT(*) AS c FROM user_keys').first();
    const t = await this.db.prepare('SELECT COALESCE(SUM(total_tokens), 0) AS c FROM token_usage').first();
    const now = Math.floor(Date.now() / 1000);
    const dayStart = now - (now % 86400);
    const a = await this.db
      .prepare('SELECT COUNT(DISTINCT user_id) AS c FROM token_usage WHERE created_at >= ?')
      .bind(dayStart)
      .first();
    return {
      totalUsers: u?.c || 0,
      totalSessions: s?.c || 0,
      totalKeys: k?.c || 0,
      totalTokens: t?.c || 0,
      todayActive: a?.c || 0,
    };
  }

  async getGlobalAdminStats() {
    return getGlobalAdminStats(this.db);
  }

  async getUsersPage(page = 0, pageSize = 10) {
    const { results } = await this.db
      .prepare('SELECT id, tg_id AS tgId, name, username, created_at AS createdAt FROM users ORDER BY id DESC LIMIT ? OFFSET ?')
      .bind(pageSize, page * pageSize)
      .all();
    const totalRow = await this.db.prepare('SELECT COUNT(*) AS c FROM users').first();
    const total = totalRow?.c || 0;
    return {
      users: results || [],
      page,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      total,
    };
  }

  // ─── Config JSON, Bans, Sponsors & User Lookup ───────────────────────────

  async getConfigJson(key, fallback = null) {
    const row = await this.db
      .prepare('SELECT value FROM config WHERE key = ?')
      .bind(String(key))
      .first();
    if (!row || row.value == null) return fallback;
    return parseJson(row.value, fallback);
  }

  async setConfigJson(key, value) {
    await this.db
      .prepare('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(String(key), JSON.stringify(value))
      .run();
    return value;
  }

  async isUserBanned(tgId) {
    if (tgId == null) return false;
    const list = await this.getConfigJson('banned_users', []);
    return Array.isArray(list) && list.includes(String(tgId));
  }

  async setUserBanned(tgId, banned) {
    const id = String(tgId).trim();
    const current = await this.getConfigJson('banned_users', []);
    const list = Array.isArray(current) ? current.map(String) : [];
    const next = banned
      ? (list.includes(id) ? list : [...list, id])
      : list.filter((x) => x !== id);
    await this.setConfigJson('banned_users', next);
    return next;
  }

  async getSponsorChannels() {
    const list = await this.getConfigJson('sponsor_channels', []);
    return Array.isArray(list) ? list : [];
  }

  async setSponsorChannels(channels) {
    const list = Array.isArray(channels)
      ? channels
          .filter((ch) => ch && ch.id != null)
          .map((ch) => ({
            id: String(ch.id).trim(),
            title: String(ch.title || ch.id).trim(),
            url: String(ch.url || '').trim(),
          }))
      : [];
    await this.setConfigJson('sponsor_channels', list);
    return list;
  }

  async getAllUserTgIds() {
    const { results } = await this.db
      .prepare('SELECT tg_id FROM users ORDER BY id ASC')
      .all();
    return (results || []).map((r) => String(r.tg_id)).filter(Boolean);
  }

  async getUserByTgId(tgId) {
    if (!tgId) return null;
    const row = await this.db
      .prepare('SELECT * FROM users WHERE tg_id = ?')
      .bind(Number(tgId))
      .first();
    if (!row) return null;
    const user = mapUser(row);
    const [keysRow, sessionsRow, tokensRow, banned] = await Promise.all([
      this.db.prepare('SELECT COUNT(*) AS c FROM user_keys WHERE user_id = ?').bind(user.id).first().catch(() => null),
      this.db.prepare('SELECT COUNT(*) AS c FROM chat_sessions WHERE user_id = ?').bind(user.id).first().catch(() => null),
      this.db.prepare('SELECT COALESCE(SUM(total_tokens), 0) AS c FROM token_usage WHERE user_id = ?').bind(user.id).first().catch(() => null),
      this.isUserBanned(user.tgId).catch(() => false),
    ]);
    return {
      ...user,
      keyCount: Number(keysRow?.c) || 0,
      sessionCount: Number(sessionsRow?.c) || 0,
      totalTokens: Number(tokensRow?.c) || 0,
      banned: Boolean(banned),
    };
  }
}

export function resolveProviderName(slug, userProviders = []) {
  const key = String(slug || '').toLowerCase();
  if (!key) return 'ناشناس';
  for (const p of userProviders || []) {
    if (String(p?.slug || '').toLowerCase() === key && p?.name) {
      return p.name;
    }
  }
  for (const p of BUILTIN_PROVIDERS) {
    if (String(p.slug).toLowerCase() === key) {
      return p.name;
    }
  }
  return String(slug);
}

export async function getGlobalAdminStats(dbOrClient) {
  const d1 = dbOrClient?.db || dbOrClient;
  const now = Math.floor(Date.now() / 1000);
  const dayStart = now - (now % 86400);
  const weekAgo = now - 7 * 86400;
  const monthAgo = now - 30 * 86400;

  const [
    usersRow,
    activeTodayRow,
    active7dRow,
    sessionsRow,
    messagesRow,
    keysRow,
    combosRow,
    teamsRow,
    tokensRow,
    topProvRes,
    allProvRes,
  ] = await Promise.all([
    d1.prepare('SELECT COUNT(*) AS c FROM users').first().catch(() => null),
    d1.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM token_usage WHERE created_at >= ?').bind(dayStart).first().catch(() => null),
    d1.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM token_usage WHERE created_at >= ?').bind(weekAgo).first().catch(() => null),
    d1.prepare('SELECT COUNT(*) AS c FROM chat_sessions').first().catch(() => null),
    d1.prepare('SELECT COUNT(*) AS c FROM chat_history').first().catch(() => null),
    d1.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active FROM user_keys").first().catch(() => null),
    d1.prepare('SELECT COUNT(*) AS c FROM combos').first().catch(() => null),
    d1.prepare('SELECT COUNT(*) AS c FROM teams').first().catch(() => null),
    d1.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN created_at >= ? THEN total_tokens END), 0) AS today,
         COALESCE(SUM(CASE WHEN created_at >= ? THEN total_tokens END), 0) AS d7,
         COALESCE(SUM(CASE WHEN created_at >= ? THEN total_tokens END), 0) AS d30,
         COALESCE(SUM(total_tokens), 0) AS alltime
       FROM token_usage`
    ).bind(dayStart, weekAgo, monthAgo).first().catch(() => null),
    d1.prepare(
      `SELECT COALESCE(provider, 'unknown') AS provider, COALESCE(SUM(total_tokens), 0) AS total
       FROM token_usage GROUP BY provider ORDER BY total DESC LIMIT 10`
    ).all().catch(() => ({ results: [] })),
    d1.prepare('SELECT slug, name FROM user_providers').all().catch(() => ({ results: [] })),
  ]);

  const provRows = allProvRes?.results || [];
  const topProviders = (topProvRes?.results || []).map((r) => ({
    slug: String(r.provider || 'unknown'),
    name: resolveProviderName(r.provider, provRows),
    tokens: Number(r.total) || 0,
  }));

  return {
    totalUsers: Number(usersRow?.c) || 0,
    activeUsersToday: Number(activeTodayRow?.c) || 0,
    activeUsers7d: Number(active7dRow?.c) || 0,
    totalSessions: Number(sessionsRow?.c) || 0,
    totalMessages: Number(messagesRow?.c) || 0,
    totalKeys: Number(keysRow?.total) || 0,
    activeKeys: Number(keysRow?.active) || 0,
    totalCombos: Number(combosRow?.c) || 0,
    totalTeams: Number(teamsRow?.c) || 0,
    globalTokens: {
      today: Number(tokensRow?.today) || 0,
      d7: Number(tokensRow?.d7) || 0,
      d30: Number(tokensRow?.d30) || 0,
      all: Number(tokensRow?.alltime) || 0,
    },
    topProviders,
  };
}
