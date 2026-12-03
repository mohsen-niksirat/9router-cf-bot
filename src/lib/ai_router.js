/**
 * Multi-Provider AI Router for Cloudflare Workers.
 * - Unlimited wall-clock streaming (uses connect timeout + per-chunk idle timeout)
 * - Supports OpenAI-compatible APIs, Google Gemini, Anthropic Claude, Manus AI v2, Custom providers
 * - Handles reasoning_content / thinking_delta, immediate [DONE] close, JSON fallback
 */

import { decryptKey } from './crypto.js';
import { isManusProvider, runManusTask } from './manus.js';

const DEFAULT_CONNECT_TIMEOUT_MS = 25000;
const FALLBACK_CONNECT_TIMEOUT_MS = 12000;
const DEFAULT_IDLE_CHUNK_TIMEOUT_MS = 45000;

function cleanModelText(raw) {
  return String(raw || '').replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();
}

function extractContentParts(content) {
  if (!content) return { text: '', thinking: '' };
  if (typeof content === 'string') return { text: content, thinking: '' };
  let text = '';
  let thinking = '';
  const items = Array.isArray(content) ? content : [content];
  for (const item of items) {
    if (!item) continue;
    if (typeof item === 'string') text += item;
    else if (item.type === 'thinking' || item.type === 'reasoning') {
      if (typeof item.thinking === 'string') thinking += item.thinking;
      else if (Array.isArray(item.thinking)) {
        for (const sub of item.thinking) thinking += typeof sub === 'string' ? sub : (sub?.text || '');
      } else if (typeof item.text === 'string') thinking += item.text;
    } else if (typeof item.text === 'string') text += item.text;
    else if (typeof item.content === 'string') text += item.content;
  }
  return { text, thinking };
}

function buildUsageResult(text, usage = null, extra = {}) {
  const clean = cleanModelText(text);
  const estCompletion = Math.ceil(clean.length / 4);
  const promptTokens = usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens ?? 100;
  const completionTokens = usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens ?? estCompletion;
  const totalTokens = usage?.total_tokens ?? (promptTokens + completionTokens);
  return { text: clean, promptTokens, completionTokens, totalTokens, ...extra };
}

async function fetchWithConnectTimeout(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      const e = new Error(`connect timeout after ${timeoutMs}ms`);
      e.isTimeout = true;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function readWithIdleTimeout(reader, idleMs) {
  let timer = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error(`stream idle timeout after ${idleMs}ms`);
          e.isTimeout = true;
          reject(e);
        }, idleMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Parse an OpenAI-compatible SSE stream with per-chunk idle timeout (no total wall cap).
 */
export async function parseOpenAISSE(res, onStream, { idleTimeoutMs = DEFAULT_IDLE_CHUNK_TIMEOUT_MS, maxStreamMs = 0, shouldAbort = null } = {}) {
  let accumulated = '';
  let thoughtAccumulated = '';
  let rawAll = '';
  let sawDataLine = false;
  let doneSignal = false;
  let streamErr = null;
  let lastUsage = null;
  const wallDeadline = maxStreamMs > 0 ? Date.now() + maxStreamMs : 0;
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return;
    sawDataLine = true;
    const jsonStr = trimmed.slice(5).trim();
    if (jsonStr === '[DONE]') {
      doneSignal = true;
      return;
    }
    try {
      const parsed = JSON.parse(jsonStr);
      if (parsed?.error) {
        const err = new Error(`Stream error: ${String(parsed.error.message || JSON.stringify(parsed.error)).slice(0, 200)}`);
        err.status = parsed.error.code || 502;
        streamErr = err;
        doneSignal = true;
        return;
      }
      if (parsed?.usage) lastUsage = parsed.usage;
      const deltaObj = parsed?.choices?.[0]?.delta || {};
      const reasoning = deltaObj.reasoning_content || deltaObj.reasoning || '';
      if (typeof reasoning === 'string' && reasoning) {
        thoughtAccumulated += reasoning;
        if (!accumulated && onStream) onStream(null, '', { thinking: thoughtAccumulated });
      }
      if (deltaObj.content) {
        const parts = extractContentParts(deltaObj.content);
        if (parts.thinking) {
          thoughtAccumulated += parts.thinking;
          if (!accumulated && onStream) onStream(null, '', { thinking: thoughtAccumulated });
        }
        if (parts.text) {
          accumulated += parts.text;
          if (onStream) onStream(parts.text, accumulated, null);
        }
      }
    } catch {}
  };

  let idleTimedOut = false;
  let softWallTimedOut = false;
  const reader = res.body.getReader();
  try {
    while (!doneSignal) {
      if (shouldAbort && shouldAbort()) {
        doneSignal = true;
        break;
      }
      let effectiveTimeout = idleTimeoutMs;
      if (wallDeadline > 0) {
        const remaining = wallDeadline - Date.now();
        if (remaining <= 0) {
          softWallTimedOut = true;
          break;
        }
        effectiveTimeout = Math.min(idleTimeoutMs, remaining);
      }
      const { done, value } = await readWithIdleTimeout(reader, effectiveTimeout);
      if (done) break;
      const decoded = decoder.decode(value, { stream: true });
      if (!sawDataLine && rawAll.length < 16384) rawAll += decoded;
      buffer += decoded;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const l of lines) {
        processLine(l);
        if (doneSignal) break;
      }
    }
    if (!doneSignal && buffer) processLine(buffer);
  } catch (err) {
    if (err?.isTimeout) {
      if (wallDeadline > 0 && Date.now() >= wallDeadline - 250) softWallTimedOut = true;
      else idleTimedOut = true;
    } else {
      throw err;
    }
  } finally {
    if (doneSignal || idleTimedOut || softWallTimedOut) reader.cancel().catch(() => {});
  }

  if (streamErr && !accumulated.trim()) throw streamErr;

  if (!sawDataLine && rawAll.trim().startsWith('{')) {
    try {
      const data = JSON.parse(rawAll.trim());
      if (data?.error) {
        const err = new Error(`AI error: ${String(data.error.message || JSON.stringify(data.error)).slice(0, 200)}`);
        err.status = data.error.code || 502;
        throw err;
      }
      const fallbackText = data?.choices?.[0]?.message?.content || '';
      if (fallbackText) return buildUsageResult(fallbackText, data?.usage);
    } catch (e) {
      if (e.status) throw e;
    }
  }

  const clean = cleanModelText(accumulated);
  if (softWallTimedOut) {
    const partialText = clean || (thoughtAccumulated ? '⏳ مدل هنوز در حال تفکر بود و زمان اجرای سرور به پایان رسید. برای ادامه دقیقاً از همینجا دکمه «▶️ ادامه» را بزنید.' : '');
    return buildUsageResult(partialText, lastUsage, { partial: true, thinking: thoughtAccumulated });
  }
  if (idleTimedOut) {
    if (clean.length > 0) return buildUsageResult(clean, lastUsage, { partial: true, thinking: thoughtAccumulated });
    const err = new Error(`stream idle timeout after ${idleTimeoutMs}ms`);
    err.isTimeout = true;
    throw err;
  }
  return buildUsageResult(clean, lastUsage, { thinking: thoughtAccumulated });
}

/**
 * Call any OpenAI-compatible provider (OpenAI, Gemini, Groq, DeepSeek, OpenRouter, FreeAI, Custom).
 */
async function callOpenAICompat(baseUrl, apiKey, model, messages, maxTokens, onStream, opts = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const stream = typeof onStream === 'function';
  const connectTimeoutMs = opts.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;

  const res = await fetchWithConnectTimeout(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: maxTokens, stream }),
    },
    connectTimeoutMs
  );

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`${opts.label || 'AI'} ${res.status}: ${errText.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (stream && !ct.includes('application/json') && res.body?.getReader) {
    return parseOpenAISSE(res, onStream, {
      idleTimeoutMs: opts.idleTimeoutMs || DEFAULT_IDLE_CHUNK_TIMEOUT_MS,
      maxStreamMs: opts.maxStreamMs || 0,
      shouldAbort: opts.shouldAbort,
    });
  }

  const data = await res.json();
  if (data?.error) {
    const err = new Error(`${opts.label || 'AI'} error: ${String(data.error.message || JSON.stringify(data.error)).slice(0, 200)}`);
    err.status = data.error.code || 502;
    throw err;
  }
  return buildUsageResult(data?.choices?.[0]?.message?.content || '', data?.usage);
}

/**
 * Native Anthropic Messages API (/v1/messages) with SSE streaming & dialect translation.
 */
async function callAnthropic(baseUrl, apiKey, model, messages, maxTokens, onStream, opts = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}/messages`;
  const stream = typeof onStream === 'function';
  const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
  const chatMsgs = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: Array.isArray(m.content)
        ? m.content.map((p) => {
            if (p.type === 'text') return { type: 'text', text: p.text };
            if (p.type === 'image_url' && p.image_url?.url?.startsWith('data:')) {
              const match = p.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
              if (match) {
                return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
              }
            }
            return { type: 'text', text: '' };
          })
        : String(m.content || ''),
    }));

  const body = {
    model,
    max_tokens: maxTokens,
    messages: chatMsgs,
    stream,
    ...(systemMsg ? { system: systemMsg } : {}),
  };

  const res = await fetchWithConnectTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    opts.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS
  );

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`Anthropic ${res.status}: ${errText.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }

  if (!stream || !res.body?.getReader) {
    const data = await res.json();
    const text = (data?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    return buildUsageResult(text, data?.usage);
  }

  let accumulated = '';
  let thought = '';
  let usage = null;
  let doneSignal = false;
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const reader = res.body.getReader();

  try {
    while (!doneSignal) {
      if (opts.shouldAbort && opts.shouldAbort()) break;
      const { done, value } = await readWithIdleTimeout(reader, opts.idleTimeoutMs || DEFAULT_IDLE_CHUNK_TIMEOUT_MS);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        try {
          const ev = JSON.parse(trimmed.slice(5).trim());
          if (ev.type === 'content_block_delta') {
            if (ev.delta?.type === 'text_delta' && ev.delta.text) {
              accumulated += ev.delta.text;
              onStream(ev.delta.text, accumulated, null);
            } else if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
              thought += ev.delta.thinking;
              if (!accumulated) onStream(null, '', { thinking: thought });
            }
          } else if (ev.type === 'message_delta' && ev.usage) {
            usage = ev.usage;
          } else if (ev.type === 'message_stop') {
            doneSignal = true;
            break;
          }
        } catch {}
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return buildUsageResult(accumulated, usage);
}

/**
 * Main router entry point: tries providers & keys per routing policy with failover.
 */
export async function routeChat({
  db,
  encSecret,
  maxStreamMs = 0,
  maxPollMs = undefined,
  userId,
  messages,
  providerSlugs,
  routingPolicy = 'fallback',
  modelOverrides = {},
  providerRows = [],
  maxTokens = 4096,
  existingTaskId = null,
  manusTaskId = null,
  checkOnly = false,
  onTaskCreated = null,
  pinnedKeyId = null,
  onStream = null,
  onManusUpdate = null,
  signal = null,
  shouldAbort = null,
}) {
  let lastError = null;

  for (let provIdx = 0; provIdx < providerSlugs.length; provIdx++) {
    const slug = providerSlugs[provIdx];
    const hasMoreProviders = provIdx < providerSlugs.length - 1;
    const triedKeys = [];

    for (let attempt = 0; attempt < 3; attempt++) {
      if (shouldAbort && shouldAbort()) throw new Error('درخواست لغو شد.');

      let keyRow = null;
      if (pinnedKeyId && attempt === 0) {
        keyRow = await db.getKeyById(pinnedKeyId, userId);
        if (!keyRow || keyRow.providerSlug !== slug || keyRow.status === 'dead') keyRow = null;
      }
      if (!keyRow) {
        if (pinnedKeyId && attempt > 0) break;
        keyRow = await db.getNextKey(userId, slug, routingPolicy, triedKeys);
      }
      if (!keyRow) break;
      triedKeys.push(keyRow.id);

      const plainKey = await decryptKey(keyRow.apiKeyEnc, encSecret);
      const provRow = providerRows.find((p) => p.slug === slug);
      let provModels = [];
      try { provModels = JSON.parse(provRow?.models || '[]'); } catch {}

      const candidateModels = [
        modelOverrides[slug],
        provRow?.defaultModel,
        ...provModels,
        slug === 'gemini' ? 'gemini-2.5-flash' : slug === 'anthropic' ? 'claude-sonnet-4-20250514' : 'gpt-4o-mini',
      ].filter((m, i, arr) => m && arr.indexOf(m) === i);

      const connectTimeoutMs = hasMoreProviders ? FALLBACK_CONNECT_TIMEOUT_MS : DEFAULT_CONNECT_TIMEOUT_MS;
      let keySucceeded = false;

      for (const model of candidateModels) {
        try {
          let result;
          if (slug === 'anthropic') {
            result = await callAnthropic(
              provRow?.baseUrl || 'https://api.anthropic.com/v1',
              plainKey,
              model,
              messages,
              maxTokens,
              onStream,
              { connectTimeoutMs, shouldAbort }
            );
          } else if (isManusProvider(provRow || { slug })) {
            const manusRes = await runManusTask({
              provider: provRow || { id: slug, slug, baseUrl: 'https://api.manus.ai', apiType: 'manus-v2' },
              apiKey: plainKey,
              model,
              messages,
              existingTaskId: manusTaskId || existingTaskId,
              checkOnly,
              onTaskCreated,
              ...(maxPollMs != null ? { maxPollMs } : {}),
              onStream,
              onManusUpdate,
              signal,
              shouldAbort,
            });
            result = buildUsageResult(manusRes.text, null, {
              ...manusRes,
              taskId: manusRes.manusTaskId,
            });
          } else {
            const baseUrl =
              slug === 'gemini'
                ? 'https://generativelanguage.googleapis.com/v1beta/openai'
                : provRow?.baseUrl || 'https://api.openai.com/v1';
            result = await callOpenAICompat(baseUrl, plainKey, model, messages, maxTokens, onStream, {
              connectTimeoutMs,
              maxStreamMs,
              shouldAbort,
              label: provRow?.name || slug,
            });
          }

          if (
            result &&
            (result.text ||
              result.mediaList?.length ||
              result.attachments?.length ||
              result.images?.length ||
              result.manusTaskId)
          ) {
            keySucceeded = true;
            await db.markKeyResult(keyRow.id, true);
            await db.recordUsage({
              userId,
              keyId: keyRow.id,
              provider: slug,
              model,
              promptTokens: result.promptTokens,
              completionTokens: result.completionTokens,
            }).catch(() => {});
            return {
              text: result.text,
              thinking: result.thinking || '',
              provider: slug,
              model,
              partial: Boolean(result.partial),
              mediaList: result.mediaList,
              usage: result,
              taskId: result.taskId || result.manusTaskId || null,
              manusTaskId: result.manusTaskId || null,
              manusTaskUrl: result.manusTaskUrl || null,
              manusStatus: result.manusStatus || null,
              manusStillRunning: Boolean(result.manusStillRunning),
              manusPlan: result.manusPlan || [],
              manusTools: result.manusTools || [],
              attachments: result.attachments || [],
              images: result.images || [],
              questionOptions: result.questionOptions || [],
              errorMessage: result.errorMessage || '',
            };
          }
          const emptyErr = new Error(`مدل ${model} پاسخ خالی برگرداند`);
          emptyErr.status = 502;
          throw emptyErr;
        } catch (err) {
          lastError = err;
          const isModelError =
            err.status === 404 ||
            (err.status === 400 && /model|not found|not serve|does not exist|not supported|unknown|invalid_model|unavailable/i.test(err.message || ''));
          if (isModelError) continue;
          break;
        }
      }

      if (!keySucceeded) {
        await db.markKeyResult(keyRow.id, false, lastError?.status || 500);
      }
    }
  }

  const finalErr = new Error(
    `تمام ارائه‌دهنده‌ها و کلیدهای کمبو شکست خوردند. آخرین خطا: ${lastError?.message || 'نامشخص'}`
  );
  if (lastError?.isTimeout) finalErr.isTimeout = true;
  throw finalErr;
}
