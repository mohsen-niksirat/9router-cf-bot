/**
 * Telegram-native Multi-Agent Team Orchestrator.
 * Runs a 3-phase sequential pipeline (Technical Manager -> Developer -> Reviewer)
 * using routeChat from ./ai_router.js, with live Telegram progress updates
 * and automatic document delivery for substantial code outputs.
 */

import { routeChat } from './ai_router.js';
import { DbClient } from './db.js';
import { escHtml, sanitizeTelegramHtml, splitTextChunks } from './keyboards.js';

const PHASES = [
  {
    key: 'manager',
    icon: '👑',
    title: 'مدیر فنی',
    desc: 'تحلیل هدف و طراحی برنامه برای طراح و برنامه‌نویس',
  },
  {
    key: 'developer',
    icon: '💻',
    title: 'متخصص اجرا / برنامه‌نویس',
    desc: 'پیاده‌سازی کامل راه‌حل بر اساس برنامه مدیر فنی',
  },
  {
    key: 'reviewer',
    icon: '🔍',
    title: 'بازبین و جمع‌بندی',
    desc: 'بازبینی، رفع اشکال و آماده‌سازی خروجی نهایی',
  },
];

const CODE_LANG_META = {
  html: { ext: 'html', mime: 'text/html; charset=utf-8' },
  htm: { ext: 'html', mime: 'text/html; charset=utf-8' },
  py: { ext: 'py', mime: 'text/x-python; charset=utf-8' },
  python: { ext: 'py', mime: 'text/x-python; charset=utf-8' },
  js: { ext: 'js', mime: 'application/javascript; charset=utf-8' },
  javascript: { ext: 'js', mime: 'application/javascript; charset=utf-8' },
  mjs: { ext: 'js', mime: 'application/javascript; charset=utf-8' },
};

const SUBSTANTIAL_CODE_MIN_CHARS = 80;

/**
 * Render the live Telegram progress message for the 3-phase team run.
 * @param {string} goal
 * @param {number} activeIndex - 0, 1, 2 while running; 3 when all done
 * @param {object} [opts]
 * @param {number} [opts.failedIndex]
 * @param {string} [opts.errorText]
 * @param {string[]} [opts.modelsUsed]
 */
export function buildProgressText(goal, activeIndex, opts = {}) {
  const { failedIndex = -1, errorText = '', modelsUsed = [] } = opts;
  const shortGoal = String(goal || '').trim().slice(0, 160);
  const header =
    failedIndex >= 0
      ? '❌ <b>اجرای تیم ایجنت‌ها با خطا متوقف شد</b>'
      : activeIndex >= PHASES.length
        ? '✅ <b>تیم ایجنت‌ها کار را با موفقیت به پایان رساند!</b>'
        : '🤖 <b>تیم ایجنت‌ها شروع به کار کرد...</b>';

  const lines = [header, `🎯 <i>${escHtml(shortGoal)}</i>`, ''];

  PHASES.forEach((p, idx) => {
    let badge = '▫️';
    if (failedIndex === idx) badge = '❌';
    else if (idx < activeIndex) badge = '✓';
    else if (idx === activeIndex && failedIndex < 0) badge = '⏳';

    const modelNote = modelsUsed[idx] ? ` <code>(${escHtml(modelsUsed[idx])})</code>` : '';
    lines.push(`${badge} <b>فاز ${idx + 1} (${p.icon} ${p.title}):</b> ${p.desc}${modelNote}`);
  });

  if (failedIndex >= 0 && errorText) {
    lines.push('', `⚠️ <code>${escHtml(String(errorText).slice(0, 300))}</code>`);
  }

  return lines.join('\n');
}

/**
 * Resolve routing configuration for a user:
 * 1) Pinned key (user.activeKeyId)
 * 2) Active combo (user.activeComboId)
 * 3) Fallback to first active provider key
 */
export async function resolveTeamRouting(db, user) {
  const providerRows = (await db.getUserProviders(user.id)) || [];

  if (user?.activeKeyId) {
    const pinnedKey = await db.getKeyById(user.activeKeyId, user.id);
    if (pinnedKey && pinnedKey.status !== 'dead') {
      return {
        providerSlugs: [pinnedKey.providerSlug],
        routingPolicy: 'fallback',
        modelOverrides: {},
        pinnedKeyId: pinnedKey.id,
        providerRows,
      };
    }
  }

  const combo = user?.activeComboId ? await db.getActiveCombo(user) : null;
  if (combo && Array.isArray(combo.providerSlugs) && combo.providerSlugs.length > 0) {
    return {
      providerSlugs: combo.providerSlugs,
      routingPolicy: combo.routingPolicy || 'fallback',
      modelOverrides: combo.modelOverrides || {},
      pinnedKeyId: null,
      providerRows,
    };
  }

  const keys = (await db.getKeys(user.id)) || [];
  const activeKeys = keys.filter((k) => k.status !== 'dead');
  const slugs = [];
  for (const k of activeKeys) {
    if (k.providerSlug && !slugs.includes(k.providerSlug)) {
      slugs.push(k.providerSlug);
    }
  }

  if (slugs.length > 0) {
    return {
      providerSlugs: slugs,
      routingPolicy: 'fallback',
      modelOverrides: {},
      pinnedKeyId: null,
      providerRows,
    };
  }

  return null;
}

/**
 * Extract the largest substantial ```html / ```py / ```js code block from final output.
 * Returns null if no substantial code block is found.
 */
export function extractDeliverableCodeBlock(text) {
  const src = String(text || '');
  const regex = /```(html|htm|py|python|js|javascript|mjs)[ \t]*\r?\n([\s\S]*?)```/gi;
  let best = null;

  for (const match of src.matchAll(regex)) {
    const rawLang = (match[1] || '').toLowerCase();
    const code = (match[2] || '').trim();
    const meta = CODE_LANG_META[rawLang];
    if (!meta || code.length < SUBSTANTIAL_CODE_MIN_CHARS) continue;
    if (!best || code.length > best.code.length) {
      best = {
        lang: rawLang,
        ext: meta.ext,
        mime: meta.mime,
        filename: `team_deliverable.${meta.ext}`,
        code,
      };
    }
  }

  return best;
}

/**
 * Run the 3-phase Telegram-native Multi-Agent Team Orchestrator.
 *
 * @param {object} params
 * @param {object} params.tg - TelegramApi instance
 * @param {object} params.db - DbClient instance
 * @param {string} params.encSecret - Encryption secret for decrypting API keys
 * @param {object} params.chat - Telegram chat object ({ id })
 * @param {object} params.from - Telegram sender object
 * @param {object} params.user - DB user row
 * @param {string} params.goal - User's goal / prompt for the agent team
 * @returns {Promise<void>}
 */
export async function runTelegramTeam({ tg, db, encSecret, chat, from, user, goal }) {
  const chatId = chat?.id ?? from?.id;
  const cleanGoal = String(goal || '').trim();

  if (!cleanGoal) {
    await tg.sendMessage({
      chat_id: chatId,
      text: sanitizeTelegramHtml('⚠️ لطفاً هدف یا تسک تیم ایجنت‌ها را بنویسید.'),
      parse_mode: 'HTML',
    });
    return;
  }

  const routing = await resolveTeamRouting(db, user);
  if (!routing) {
    await tg.sendMessage({
      chat_id: chatId,
      text: sanitizeTelegramHtml(
        '❌ هیچ کلید API فعالی برای اجرای تیم ایجنت‌ها پیدا نشد.\nلطفاً ابتدا از بخش «🔑 کلیدها» یک کلید اضافه کنید.'
      ),
      parse_mode: 'HTML',
    });
    return;
  }

  const modelsUsed = [];
  const statusMsg = await tg.sendMessage({
    chat_id: chatId,
    text: sanitizeTelegramHtml(buildProgressText(cleanGoal, 0)),
    parse_mode: 'HTML',
  });

  const updateProgress = async (activeIndex, extra = {}) => {
    if (!statusMsg?.message_id) return;
    await tg
      .editMessageText({
        chat_id: chatId,
        message_id: statusMsg.message_id,
        text: sanitizeTelegramHtml(buildProgressText(cleanGoal, activeIndex, { ...extra, modelsUsed })),
        parse_mode: 'HTML',
      })
      .catch(() => {});
  };

  let currentPhase = 0;
  try {
    // Phase 1: Technical Manager
    const managerRes = await routeChat({
      db,
      encSecret,
      userId: user.id,
      messages: [
        {
          role: 'system',
          content:
            'You are the Technical Manager (مدیر فنی) of an elite software & design team. ' +
            'Break the user goal into a clear, structured, actionable execution plan for the Designer and Developer. ' +
            'Cover architecture, UI/UX requirements, key features, edge cases, and acceptance criteria. ' +
            'Respond in the same language as the user goal.',
        },
        {
          role: 'user',
          content: `هدف کاربر:\n${cleanGoal}`,
        },
      ],
      providerSlugs: routing.providerSlugs,
      routingPolicy: routing.routingPolicy,
      modelOverrides: routing.modelOverrides,
      providerRows: routing.providerRows,
      pinnedKeyId: routing.pinnedKeyId,
      maxTokens: 4096,
    });
    modelsUsed[0] = managerRes.model;

    // Phase 2: Implementation Specialist / Developer
    currentPhase = 1;
    await updateProgress(1);

    const devRes = await routeChat({
      db,
      encSecret,
      userId: user.id,
      messages: [
        {
          role: 'system',
          content:
            'You are the Senior Implementation Specialist & Developer (متخصص اجرا / برنامه‌نویس). ' +
            'Implement the complete, production-ready solution based on the Technical Manager plan and the user goal. ' +
            'When code is requested, provide full, clean, runnable code inside a properly tagged fenced code block (```html, ```js, or ```py). ' +
            'Respond in the same language as the user goal.',
        },
        {
          role: 'user',
          content: `هدف کاربر:\n${cleanGoal}\n\nبرنامه مدیر فنی:\n${managerRes.text}`,
        },
      ],
      providerSlugs: routing.providerSlugs,
      routingPolicy: routing.routingPolicy,
      modelOverrides: routing.modelOverrides,
      providerRows: routing.providerRows,
      pinnedKeyId: routing.pinnedKeyId,
      maxTokens: 4096,
    });
    modelsUsed[1] = devRes.model;

    // Phase 3: Reviewer & Finalizer
    currentPhase = 2;
    await updateProgress(2);

    const reviewRes = await routeChat({
      db,
      encSecret,
      userId: user.id,
      messages: [
        {
          role: 'system',
          content:
            'You are the QA Reviewer & Finalizer (بازبین و جمع‌بندی). ' +
            'Carefully review the implementation against the user goal and the Technical Manager plan. ' +
            'Fix any bugs, edge cases, or missing requirements, and produce the final, clean, complete deliverable for the user. ' +
            'Keep any runnable code in a properly tagged fenced code block (```html, ```js, or ```py). ' +
            'Respond in the same language as the user goal.',
        },
        {
          role: 'user',
          content:
            `هدف کاربر:\n${cleanGoal}\n\n` +
            `برنامه مدیر فنی:\n${managerRes.text}\n\n` +
            `پیاده‌سازی متخصص اجرا:\n${devRes.text}`,
        },
      ],
      providerSlugs: routing.providerSlugs,
      routingPolicy: routing.routingPolicy,
      modelOverrides: routing.modelOverrides,
      providerRows: routing.providerRows,
      pinnedKeyId: routing.pinnedKeyId,
      maxTokens: 4096,
    });
    modelsUsed[2] = reviewRes.model;

    // Mark all 3 phases done
    await updateProgress(3);

    // Send final deliverable in clean chunks
    const finalText = String(reviewRes.text || '').trim();
    const chunks = splitTextChunks(finalText, 3650);
    for (const chunk of chunks) {
      await tg.sendMessage({
        chat_id: chatId,
        text: sanitizeTelegramHtml(chunk),
        parse_mode: 'HTML',
      });
    }

    // Auto-send downloadable document if final output contains a substantial html/py/js block,
    // or if no code block was extracted and the final report exceeds 3500 chars (.md report).
    const deliverable = extractDeliverableCodeBlock(finalText);
    if (deliverable && typeof tg.sendDocument === 'function') {
      const bytes = new TextEncoder().encode(deliverable.code);
      await tg
        .sendDocument({
          chat_id: chatId,
          document: {
            bytes,
            filename: deliverable.filename,
            mime: deliverable.mime,
          },
          caption: `📎 فایل خروجی تیم ایجنت‌ها (${deliverable.filename})`,
        })
        .catch(() => {});
    } else if (!deliverable && finalText.length > 3500 && typeof tg.sendDocument === 'function') {
      const bytes = new TextEncoder().encode(finalText);
      await tg
        .sendDocument({
          chat_id: chatId,
          document: {
            bytes,
            filename: 'team-report.md',
            mime: 'text/markdown; charset=utf-8',
          },
          caption: '📄 گزارش کامل تیم ایجنت‌ها (team-report.md)',
        })
        .catch(() => {});
    }
  } catch (err) {
    await updateProgress(currentPhase, {
      failedIndex: currentPhase,
      errorText: err?.message || 'خطای ناشناخته',
    });
  }
}

function getProviderModelList(providerRows, slug) {
  const prov = (providerRows || []).find((p) => p.slug === slug);
  let parsed = [];
  try {
    parsed = JSON.parse(prov?.models || '[]');
  } catch {}
  const fallback =
    slug === 'gemini' ? 'gemini-2.5-flash' : slug === 'anthropic' ? 'claude-sonnet-4-20250514' : 'gpt-4o-mini';
  return [prov?.defaultModel, ...(Array.isArray(parsed) ? parsed : []), fallback].filter(
    (m, i, arr) => m && arr.indexOf(m) === i
  );
}

/**
 * Pick 2 distinct (provider, model) pairs for side-by-side Arena comparison.
 * - Uses 2 distinct active providers if available.
 * - Falls back to 2 different models from the same provider if only 1 provider key exists.
 * - Returns [] if the user has 0 active keys.
 */
export async function pickArenaPairs(db, userId) {
  const [providerRows, keys] = await Promise.all([
    db.getUserProviders(userId),
    db.getKeys(userId),
  ]);
  const activeKeys = (keys || []).filter((k) => k.status !== 'dead');
  if (activeKeys.length === 0) {
    return { pairs: [], providerRows: providerRows || [] };
  }

  const uniqueSlugs = [];
  for (const k of activeKeys) {
    if (k.providerSlug && !uniqueSlugs.includes(k.providerSlug)) {
      uniqueSlugs.push(k.providerSlug);
    }
  }

  if (uniqueSlugs.length >= 2) {
    const m1 = getProviderModelList(providerRows, uniqueSlugs[0])[0];
    const m2 = getProviderModelList(providerRows, uniqueSlugs[1])[0];
    return {
      pairs: [
        { provider: uniqueSlugs[0], model: m1 },
        { provider: uniqueSlugs[1], model: m2 },
      ],
      providerRows: providerRows || [],
    };
  }

  const slug = uniqueSlugs[0];
  const models = getProviderModelList(providerRows, slug);
  return {
    pairs: [
      { provider: slug, model: models[0] },
      { provider: slug, model: models[1] || models[0] },
    ],
    providerRows: providerRows || [],
  };
}

/**
 * Run 2 models in parallel and present a side-by-side Arena comparison in Telegram.
 *
 * @param {object} params
 * @param {object} [params.env] - Cloudflare Worker env (with DB, ENCRYPTION_SECRET)
 * @param {object} [params.bot] - TelegramApi instance (alias: tg)
 * @param {object} [params.tg] - TelegramApi instance
 * @param {object} [params.db] - DbClient instance (optional if env.DB is provided)
 * @param {string} [params.encSecret] - Encryption secret (optional if env.ENCRYPTION_SECRET is provided)
 * @param {number|string} params.chatId - Telegram chat ID
 * @param {number} params.userId - DB user ID
 * @param {string} params.prompt - User prompt to compare
 * @returns {Promise<void>}
 */
export async function runTelegramArena({ env, bot, tg: tgArg, db: dbArg, encSecret: encArg, chatId, userId, prompt }) {
  const tg = tgArg || bot;
  const encSecret = encArg ?? env?.ENCRYPTION_SECRET ?? env?.ENC_SECRET ?? '';
  const db = dbArg || (env?.DB ? new DbClient(env.DB, encSecret) : null);
  const cleanPrompt = String(prompt || '').trim();

  if (!cleanPrompt) {
    await tg.sendMessage({
      chat_id: chatId,
      text: sanitizeTelegramHtml('⚠️ لطفاً سوال یا پرامپت خود را بعد از دستور /arena بنویسید.'),
      parse_mode: 'HTML',
    });
    return;
  }

  const { pairs, providerRows } = await pickArenaPairs(db, userId);
  if (pairs.length < 2) {
    await tg.sendMessage({
      chat_id: chatId,
      text: sanitizeTelegramHtml(
        '❌ هیچ کلید API فعالی پیدا نشد.\nلطفاً ابتدا از طریق دستور /keys حداقل یک کلید اضافه کنید.'
      ),
      parse_mode: 'HTML',
    });
    return;
  }

  const statusMsg = await tg.sendMessage({
    chat_id: chatId,
    text: sanitizeTelegramHtml(
      `🥊 در حال مقایسه همزمان ۲ مدل...\n• <code>${escHtml(pairs[0].provider)}/${escHtml(pairs[0].model)}</code>\n• <code>${escHtml(pairs[1].provider)}/${escHtml(pairs[1].model)}</code>`
    ),
    parse_mode: 'HTML',
  });

  const runCompetitor = async (pair) => {
    const start = Date.now();
    const res = await routeChat({
      db,
      encSecret,
      userId,
      messages: [{ role: 'user', content: cleanPrompt }],
      providerSlugs: [pair.provider],
      routingPolicy: 'fallback',
      modelOverrides: { [pair.provider]: pair.model },
      providerRows,
      maxTokens: 2048,
    });
    return {
      provider: res.provider || pair.provider,
      model: res.model || pair.model,
      text: String(res.text || '').trim(),
      latencyMs: Date.now() - start,
    };
  };

  const results = await Promise.allSettled([runCompetitor(pairs[0]), runCompetitor(pairs[1])]);

  const formatSlot = (idx, pair, settled) => {
    const faIdx = idx === 1 ? '۱' : idx === 2 ? '۲' : String(idx);
    if (settled.status === 'fulfilled') {
      const r = settled.value;
      const secs = (r.latencyMs / 1000).toFixed(1);
      return `🥊 <b>مدل ${faIdx}: ${escHtml(r.provider)}/${escHtml(r.model)} (${secs}s)</b>\n${escHtml(r.text)}`;
    }
    const errMsg = settled.reason?.message || 'خطای ناشناخته';
    return `🥊 <b>مدل ${faIdx}: ${escHtml(pair.provider)}/${escHtml(pair.model)} (خطا)</b>\n❌ <code>${escHtml(String(errMsg).slice(0, 250))}</code>`;
  };

  const comparison = [
    formatSlot(1, pairs[0], results[0]),
    '────────────────────',
    formatSlot(2, pairs[1], results[1]),
  ].join('\n\n');

  if (comparison.length <= 3800 && statusMsg?.message_id) {
    try {
      await tg.editMessageText({
        chat_id: chatId,
        message_id: statusMsg.message_id,
        text: sanitizeTelegramHtml(comparison),
        parse_mode: 'HTML',
      });
      return;
    } catch {}
  }

  if (statusMsg?.message_id) {
    await tg
      .editMessageText({
        chat_id: chatId,
        message_id: statusMsg.message_id,
        text: sanitizeTelegramHtml('✅ <b>مقایسه همزمان ۲ مدل آماده شد:</b>'),
        parse_mode: 'HTML',
      })
      .catch(() => {});
  }

  const chunks = splitTextChunks(comparison, 3800);
  for (const chunk of chunks) {
    await tg.sendMessage({
      chat_id: chatId,
      text: sanitizeTelegramHtml(chunk),
      parse_mode: 'HTML',
    });
  }
}
