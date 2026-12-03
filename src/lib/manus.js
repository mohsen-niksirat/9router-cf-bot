/**
 * Native Manus AI v2 engine for Cloudflare Workers.
 * - Direct fetch to https://api.manus.ai/v2/* with zero CORS issues
 * - File upload via POST /v2/file.upload + PUT upload_url
 * - Task creation/continuation via /v2/task.create & /v2/task.sendMessage
 * - Live polling via /v2/task.detail & /v2/task.listMessages
 */

const DEFAULT_MANUS_BASE_URL = 'https://api.manus.ai';
const VALID_PROFILES = ['standard', 'max', 'lite'];
const TERMINAL_STATUSES = new Set([
  'stopped',
  'completed',
  'done',
  'waiting',
  'failed',
  'error',
]);

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)(\?.*)?$/i;

export function isManusProvider(provider) {
  if (!provider) return false;
  if (typeof provider === 'string') {
    return provider.toLowerCase() === 'manus' || /api\.manus\.ai/i.test(provider);
  }
  return (
    provider?.apiType === 'manus-v2' ||
    provider?.id === 'manus' ||
    provider?.slug === 'manus' ||
    /api\.manus\.ai/i.test(provider?.baseUrl || '')
  );
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || DEFAULT_MANUS_BASE_URL).replace(/\/+$/, '');
}

function normalizeProfile(model) {
  const m = String(model || '').trim().toLowerCase();
  if (VALID_PROFILES.includes(m)) return m;
  if (m.includes('lite')) return 'lite';
  if (m.includes('max') || m.includes('pro')) return 'max';
  return 'standard';
}

function isImageFile(filename, contentType, type) {
  if (type === 'image') return true;
  if (contentType && /^image\//i.test(contentType)) return true;
  if (filename && IMAGE_EXT_RE.test(filename)) return true;
  return false;
}

function decodeBase64DataUrl(dataUrl) {
  const match = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  const contentType = match[1] || 'application/octet-stream';
  const b64 = match[2];
  const binStr = atob(b64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  const ext = contentType.split('/')[1]?.split('+')[0] || 'bin';
  return { contentType, bytes, ext };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Upload a file to Manus v2:
 * 1) POST /v2/file.upload -> { upload_url, file: { id } }
 * 2) PUT upload_url with raw bytes
 * Returns file.id
 */
export async function uploadManusFile({
  baseUrl = DEFAULT_MANUS_BASE_URL,
  apiKey,
  filename = 'attachment.bin',
  bytes,
  contentType = 'application/octet-stream',
  signal,
} = {}) {
  const base = normalizeBaseUrl(baseUrl);
  const initRes = await fetch(`${base}/v2/file.upload`, {
    method: 'POST',
    headers: {
      'x-manus-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      filename,
      content_type: contentType,
    }),
    signal,
  });

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    const err = new Error(`Manus file.upload ${initRes.status}: ${errText.slice(0, 200)}`);
    err.status = initRes.status;
    throw err;
  }

  const data = await initRes.json();
  const uploadUrl = data.upload_url || data.data?.upload_url || data.file?.upload_url;
  const fileId =
    data.file?.id ||
    data.file_id ||
    data.id ||
    data.data?.file?.id ||
    data.data?.file_id ||
    data.data?.id;

  if (!fileId) {
    throw new Error('Manus file.upload did not return a file id');
  }

  if (uploadUrl && bytes != null) {
    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body: bytes,
      signal,
    });
    if (!putRes.ok) {
      const errText = await putRes.text().catch(() => '');
      const err = new Error(`Manus file PUT ${putRes.status}: ${errText.slice(0, 200)}`);
      err.status = putRes.status;
      throw err;
    }
  }

  return fileId;
}

/**
 * Pure parser for Manus v2 task messages.
 * Extracts planSteps, toolEvents, thinking, text (with sandbox paths rewritten to signed URLs),
 * attachments, images (every image is in BOTH images and attachments), questionOptions, errorMessage.
 */
export function parseManusMessages(messages = [], onlyAfterLastUser = true) {
  const list = Array.isArray(messages) ? messages : [];
  let slice = list;

  if (onlyAfterLastUser) {
    let lastUserIdx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      const role = String(m?.role || m?.sender || m?.author || '').toLowerCase();
      const type = String(m?.type || '').toLowerCase();
      if (role === 'user' || type === 'user_message' || type === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) {
      slice = list.slice(lastUserIdx + 1);
    }
  }

  const planMap = new Map();
  const toolMap = new Map();
  const thinkingParts = [];
  const textParts = [];
  const attachments = [];
  const images = [];
  const seenAttachmentKeys = new Set();
  const questionOptions = [];
  const errorMessages = [];

  const upsertPlanStep = (step, idx) => {
    if (!step) return;
    const title = String(step.title || step.name || step.description || step.text || '').trim();
    if (!title) return;
    const id = String(step.id ?? step.step_id ?? `step_${idx}`);
    const status = String(step.status || step.state || 'pending').toLowerCase();
    planMap.set(id, { id, title, status });
  };

  const upsertToolEvent = (ev, idx) => {
    if (!ev) return;
    const tool = String(ev.tool || ev.name || ev.tool_name || ev.action || ev.type || 'tool').trim();
    const brief = String(
      ev.brief || ev.summary || ev.description || ev.title || ev.command || ev.query || ''
    ).trim();
    const id = String(ev.id ?? ev.call_id ?? ev.tool_call_id ?? `tool_${idx}`);
    const status = String(ev.status || ev.state || 'completed').toLowerCase();
    toolMap.set(id, { id, tool, brief, status });
  };

  const addAttachment = (raw) => {
    if (!raw) return;
    const url = String(raw.url || raw.signed_url || raw.download_url || raw.file_url || raw.src || '').trim();
    const path = String(raw.path || raw.file_path || raw.sandbox_path || '').trim();
    const filename = String(
      raw.filename ||
        raw.file_name ||
        raw.name ||
        (path ? path.split('/').pop() : '') ||
        (url ? url.split('?')[0].split('/').pop() : '') ||
        'file'
    ).trim();
    const contentType = String(raw.content_type || raw.contentType || raw.mime_type || raw.mimeType || '').trim();
    const type = String(raw.type || '').trim() || (isImageFile(filename, contentType, raw.type) ? 'image' : 'file');
    const isImage = isImageFile(filename, contentType, type);
    const coverImage = String(raw.cover_image || raw.coverImage || raw.thumbnail_url || raw.thumbnail || '').trim() || null;

    if (!url && !path) return;
    const dedupKey = `${url}|${path}|${filename}`;
    if (seenAttachmentKeys.has(dedupKey)) return;
    seenAttachmentKeys.add(dedupKey);

    const item = {
      filename,
      contentType,
      url,
      path,
      type,
      isImage,
      coverImage,
    };
    attachments.push(item);
    if (isImage) {
      images.push(item);
    }
  };

  const addOptions = (opts) => {
    if (!Array.isArray(opts)) return;
    for (const o of opts) {
      const label = typeof o === 'string' ? o.trim() : String(o?.label || o?.text || o?.title || o?.value || '').trim();
      if (label && !questionOptions.includes(label)) {
        questionOptions.push(label);
      }
    }
  };

  const processBlock = (block, idx) => {
    if (!block) return;
    if (typeof block === 'string') {
      if (block.trim()) textParts.push(block);
      return;
    }

    const bType = String(block.type || '').toLowerCase();

    if (bType === 'thinking' || bType === 'reasoning' || bType === 'thought') {
      const t = block.thinking || block.reasoning || block.text || block.content || '';
      if (typeof t === 'string' && t.trim()) thinkingParts.push(t.trim());
      return;
    }

    if (bType === 'plan' || bType === 'task_plan' || bType === 'plan_update') {
      const steps = block.steps || block.phases || block.items || [];
      if (Array.isArray(steps)) steps.forEach((s, i) => upsertPlanStep(s, i));
      return;
    }

    if (
      bType === 'tool_use' ||
      bType === 'tool_call' ||
      bType === 'tool_result' ||
      bType === 'tool' ||
      bType === 'action'
    ) {
      upsertToolEvent(block, idx);
      if (Array.isArray(block.attachments)) block.attachments.forEach(addAttachment);
      if (Array.isArray(block.files)) block.files.forEach(addAttachment);
      return;
    }

    if (bType === 'file' || bType === 'attachment' || bType === 'image' || bType === 'image_url') {
      if (bType === 'image_url' && block.image_url?.url) {
        addAttachment({ url: block.image_url.url, type: 'image', filename: block.filename || 'image.png' });
      } else {
        addAttachment(block);
      }
      return;
    }

    if (bType === 'question' || bType === 'ask_user' || bType === 'options') {
      if (typeof block.text === 'string' && block.text.trim()) textParts.push(block.text);
      if (typeof block.question === 'string' && block.question.trim()) textParts.push(block.question);
      addOptions(block.options || block.choices || block.suggested_replies);
      return;
    }

    if (bType === 'error') {
      const errMsg = String(block.message || block.error || block.text || '').trim();
      if (errMsg) errorMessages.push(errMsg);
      return;
    }

    if (typeof block.text === 'string' && block.text.trim()) {
      textParts.push(block.text);
    } else if (typeof block.content === 'string' && block.content.trim()) {
      textParts.push(block.content);
    }

    if (Array.isArray(block.attachments)) block.attachments.forEach(addAttachment);
    if (Array.isArray(block.files)) block.files.forEach(addAttachment);
    if (Array.isArray(block.options)) addOptions(block.options);
  };

  slice.forEach((msg, mIdx) => {
    if (!msg) return;
    const mType = String(msg.type || '').toLowerCase();
    const role = String(msg.role || msg.sender || '').toLowerCase();
    if (role === 'user' || mType === 'user_message' || msg.user_message) return;

    // Official Manus API v2 event envelopes:
    if (mType === 'assistant_message' || (msg.assistant_message && typeof msg.assistant_message === 'object')) {
      const am = msg.assistant_message || msg;
      if (typeof am.content === 'string' && am.content.trim()) {
        textParts.push(am.content);
      } else if (Array.isArray(am.content)) {
        am.content.forEach((b, bIdx) => processBlock(b, `${mIdx}_am_${bIdx}`));
      } else if (typeof am.text === 'string' && am.text.trim()) {
        textParts.push(am.text);
      }
      if (Array.isArray(am.attachments)) am.attachments.forEach(addAttachment);
      if (Array.isArray(am.files)) am.files.forEach(addAttachment);
      if (am.question_expectation?.options) addOptions(am.question_expectation.options);
      if (Array.isArray(am.options || am.choices)) addOptions(am.options || am.choices);
      return;
    }

    if (mType === 'plan_update' || (msg.plan_update && typeof msg.plan_update === 'object')) {
      const pu = msg.plan_update || msg;
      const steps = pu.steps || pu.phases || pu.items || pu.plan?.steps || [];
      if (Array.isArray(steps)) steps.forEach((s, i) => upsertPlanStep(s, i));
      return;
    }

    if (mType === 'new_plan_step' || (msg.new_plan_step && typeof msg.new_plan_step === 'object')) {
      const ns = msg.new_plan_step || msg;
      upsertPlanStep(ns, mIdx);
      return;
    }

    if (mType === 'tool_used' || (msg.tool_used && typeof msg.tool_used === 'object')) {
      const tu = msg.tool_used || msg;
      upsertToolEvent(tu, mIdx);
      if (Array.isArray(tu.attachments)) tu.attachments.forEach(addAttachment);
      if (Array.isArray(tu.files)) tu.files.forEach(addAttachment);
      return;
    }

    if (mType === 'explanation' || (msg.explanation && typeof msg.explanation === 'object')) {
      const ex = msg.explanation;
      const exText = typeof ex === 'string' ? ex : ex?.content || ex?.text || msg.content || msg.text || '';
      if (typeof exText === 'string' && exText.trim()) thinkingParts.push(exText.trim());
      return;
    }

    if (mType === 'error_message' || (msg.error_message && typeof msg.error_message === 'object')) {
      const em = msg.error_message;
      const errStr = typeof em === 'string' ? em : em?.message || em?.content || em?.text || '';
      if (errStr) errorMessages.push(String(errStr));
      return;
    }

    if (typeof msg.thinking === 'string' && msg.thinking.trim()) {
      thinkingParts.push(msg.thinking.trim());
    }
    if (typeof msg.reasoning === 'string' && msg.reasoning.trim()) {
      thinkingParts.push(msg.reasoning.trim());
    }
    if (Array.isArray(msg.plan?.steps)) {
      msg.plan.steps.forEach((s, i) => upsertPlanStep(s, i));
    } else if (Array.isArray(msg.steps)) {
      msg.steps.forEach((s, i) => upsertPlanStep(s, i));
    }
    if (Array.isArray(msg.tool_calls)) {
      msg.tool_calls.forEach((tc, i) => upsertToolEvent(tc, `${mIdx}_${i}`));
    }
    if (Array.isArray(msg.tools)) {
      msg.tools.forEach((tc, i) => upsertToolEvent(tc, `${mIdx}_${i}`));
    }
    if (Array.isArray(msg.attachments)) {
      msg.attachments.forEach(addAttachment);
    }
    if (Array.isArray(msg.files)) {
      msg.files.forEach(addAttachment);
    }
    if (msg.file && typeof msg.file === 'object') {
      addAttachment(msg.file);
    }
    if (Array.isArray(msg.options || msg.choices || msg.suggested_replies)) {
      addOptions(msg.options || msg.choices || msg.suggested_replies);
    }
    if (msg.error) {
      const e = typeof msg.error === 'string' ? msg.error : msg.error?.message || JSON.stringify(msg.error);
      if (e) errorMessages.push(String(e));
    }
    if (msg.error_message) {
      errorMessages.push(String(msg.error_message));
    }

    if (typeof msg.content === 'string') {
      if (msg.content.trim()) textParts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      msg.content.forEach((b, bIdx) => processBlock(b, `${mIdx}_${bIdx}`));
    } else if (msg.content && typeof msg.content === 'object') {
      processBlock(msg.content, `${mIdx}_0`);
    } else if (typeof msg.text === 'string' && msg.text.trim()) {
      textParts.push(msg.text);
    }
  });

  let text = textParts.join('\n\n').trim();
  for (const att of attachments) {
    if (att.path && att.url) {
      text = text.split(att.path).join(att.url);
    }
  }

  return {
    planSteps: Array.from(planMap.values()),
    toolEvents: Array.from(toolMap.values()),
    thinking: thinkingParts.join('\n').trim(),
    text,
    attachments,
    images,
    questionOptions,
    errorMessage: errorMessages.join('\n').trim(),
  };
}

/**
 * Run a Manus AI v2 task:
 * - Uploads user attachments via uploadManusFile (graceful fallback on failure)
 * - Calls /v2/task.sendMessage if existingTaskId is provided, else /v2/task.create
 * - Polls /v2/task.detail + /v2/task.listMessages until terminal status or timeout
 */
export async function runManusTask({
  provider,
  apiKey,
  model,
  messages = [],
  existingTaskId = null,
  checkOnly = false,
  onTaskCreated = null,
  pollIntervalMs = 1500,
  maxPollMs = 20000,
  onStream = null,
  onManusUpdate = null,
  signal = null,
  shouldAbort = null,
} = {}) {
  const base = normalizeBaseUrl(provider?.baseUrl);
  const profile = normalizeProfile(model);

  let taskId = existingTaskId || null;
  let taskUrl = taskId ? `https://manus.im/app/${taskId}` : '';

  if (!(checkOnly && taskId)) {
    const lastUser =
      [...messages].reverse().find((x) => x?.role === 'user') || messages[messages.length - 1];
    const contentParts = [];

    if (Array.isArray(lastUser?.content)) {
      let fileIdx = 0;
      for (const part of lastUser.content) {
        if (!part) continue;
        if (part.type === 'text' && part.text) {
          contentParts.push({ type: 'text', text: part.text });
        } else if (part.type === 'image_url' && part.image_url?.url) {
          fileIdx++;
          const url = part.image_url.url;
          const decoded = decodeBase64DataUrl(url);
          if (decoded) {
            const filename = part.filename || `user_input_photo_${fileIdx}.${decoded.ext}`;
            try {
              const fileId = await uploadManusFile({
                baseUrl: base,
                apiKey,
                filename,
                bytes: decoded.bytes,
                contentType: decoded.contentType,
                signal,
              });
              contentParts.push({ type: 'file', file_id: fileId, filename });
            } catch {
              contentParts.push({ type: 'file', file_data: url, filename });
            }
          } else {
            contentParts.push({
              type: 'file',
              file_url: url,
              filename: part.filename || `user_input_photo_${fileIdx}.jpg`,
            });
          }
        } else if (part.type === 'file' && (part.bytes || part.file_data)) {
          fileIdx++;
          const filename = part.filename || `attachment_${fileIdx}.bin`;
          const contentType = part.contentType || 'application/octet-stream';
          if (part.bytes) {
            try {
              const fileId = await uploadManusFile({
                baseUrl: base,
                apiKey,
                filename,
                bytes: part.bytes,
                contentType,
                signal,
              });
              contentParts.push({ type: 'file', file_id: fileId, filename });
            } catch {
              if (part.file_data) {
                contentParts.push({ type: 'file', file_data: part.file_data, filename });
              }
            }
          } else {
            contentParts.push({ type: 'file', file_data: part.file_data, filename });
          }
        }
      }
    } else {
      contentParts.push({ type: 'text', text: String(lastUser?.content || '') });
    }

    if (contentParts.length === 0) {
      contentParts.push({ type: 'text', text: 'Hello' });
    }

    if (taskId) {
      const sendRes = await fetch(`${base}/v2/task.sendMessage`, {
        method: 'POST',
        headers: {
          'x-manus-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          task_id: taskId,
          message: { content: contentParts },
        }),
        signal,
      }).catch(() => null);

      if (!sendRes || !sendRes.ok) {
        taskId = null;
      }
    }

    if (!taskId) {
      const createRes = await fetch(`${base}/v2/task.create`, {
        method: 'POST',
        headers: {
          'x-manus-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agent_profile: profile,
          share_visibility: 'private',
          message: { content: contentParts },
        }),
        signal,
      });

      if (!createRes.ok) {
        const errText = await createRes.text().catch(() => '');
        const err = new Error(`Manus ${createRes.status}: ${errText.slice(0, 200)}`);
        err.status = createRes.status;
        throw err;
      }

      const created = await createRes.json();
      taskId = created.task_id || created.id || created.data?.task_id || created.data?.id;
      taskUrl =
        created.task_url ||
        created.data?.task_url ||
        (taskId ? `https://manus.im/app/${taskId}` : '');

      if (taskId && typeof onTaskCreated === 'function') {
        await Promise.resolve(onTaskCreated(taskId)).catch(() => {});
      }
    }
  }

  const deadline = Date.now() + maxPollMs;
  let manusStatus = 'running';
  let summaryText = '';
  let lastParsed = parseManusMessages([], true);
  let lastStreamedText = '';
  let pollTick = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted || (shouldAbort && shouldAbort())) break;
    pollTick += 1;

    const [detailRes, msgsRes] = await Promise.all([
      fetch(`${base}/v2/task.detail?task_id=${encodeURIComponent(taskId)}`, {
        headers: { 'x-manus-api-key': apiKey },
        signal,
      }).catch(() => null),
      fetch(
        `${base}/v2/task.listMessages?task_id=${encodeURIComponent(taskId)}&verbose=true&order=asc&include_cover=true`,
        {
          headers: { 'x-manus-api-key': apiKey },
          signal,
        }
      ).catch(() => null),
    ]);

    let detailInfo = {};
    if (detailRes?.ok) {
      const d = await detailRes.json().catch(() => ({}));
      detailInfo = d.data || d.task || d || {};
      const nextStatus = detailInfo.agent_status || detailInfo.status;
      if (nextStatus) manusStatus = String(nextStatus).toLowerCase();
      if (detailInfo.summary) summaryText = String(detailInfo.summary);
      if (detailInfo.task_url) taskUrl = detailInfo.task_url;
    }

    if (msgsRes?.ok) {
      const mData = await msgsRes.json().catch(() => ({}));
      const rawMessages = Array.isArray(mData)
        ? mData
        : mData.messages || mData.data?.messages || mData.data || [];
      lastParsed = parseManusMessages(rawMessages, true);
    }

    const currentText = lastParsed.text || summaryText || '';
    const updatePayload = {
      manusTaskId: taskId,
      manusTaskUrl: taskUrl,
      manusStatus,
      manusPlan: lastParsed.planSteps,
      manusTools: lastParsed.toolEvents,
      thinking: lastParsed.thinking,
      text: currentText,
      attachments: lastParsed.attachments,
      images: lastParsed.images,
      questionOptions: lastParsed.questionOptions,
      errorMessage: lastParsed.errorMessage,
      statusDetail: detailInfo.status_detail || {},
    };

    if (typeof onManusUpdate === 'function') {
      onManusUpdate(updatePayload);
    }

    if (typeof onStream === 'function') {
      if (currentText && currentText !== lastStreamedText) {
        const delta = currentText.startsWith(lastStreamedText)
          ? currentText.slice(lastStreamedText.length)
          : currentText;
        lastStreamedText = currentText;
        onStream(delta, currentText, {
          agentStatus: manusStatus,
          statusDetail: detailInfo.status_detail || {},
          taskId,
          taskUrl,
          thinking: lastParsed.thinking,
        });
      } else {
        onStream(null, currentText, {
          agentStatus: manusStatus,
          statusDetail: detailInfo.status_detail || {},
          taskId,
          taskUrl,
          thinking: lastParsed.thinking,
        });
      }
    }

    if (TERMINAL_STATUSES.has(manusStatus)) {
      const hasOutput = Boolean(currentText || lastParsed.attachments.length > 0 || lastParsed.errorMessage);
      if (hasOutput || pollTick >= 6) break;
    }
    await sleep(pollIntervalMs, signal);
  }

  const aborted = Boolean(signal?.aborted || (shouldAbort && shouldAbort()));
  const manusStillRunning = !aborted && Date.now() >= deadline && !TERMINAL_STATUSES.has(manusStatus);

  return {
    text: lastParsed.text || summaryText || '',
    thinking: lastParsed.thinking,
    manusTaskId: taskId,
    manusTaskUrl: taskUrl,
    manusStatus,
    manusPlan: lastParsed.planSteps,
    manusTools: lastParsed.toolEvents,
    attachments: lastParsed.attachments,
    images: lastParsed.images,
    questionOptions: lastParsed.questionOptions,
    errorMessage: lastParsed.errorMessage,
    manusStillRunning,
    ...(manusStillRunning ? { partial: true } : {}),
  };
}
