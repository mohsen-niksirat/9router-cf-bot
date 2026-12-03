/**
 * Lightweight Telegram Bot API client for Cloudflare Workers.
 * Includes automatic 429 retry_after backoff and binary file upload/download.
 */

export class TelegramApi {
  constructor(botToken) {
    this.token = botToken;
    this.baseUrl = `https://api.telegram.org/bot${botToken}`;
    this.fileBaseUrl = `https://api.telegram.org/file/bot${botToken}`;
    this._meCache = null;
  }

  async call(method, payload = {}, retries = 2) {
    const url = `${this.baseUrl}/${method}`;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
      if (data.ok) return data.result;

      // Handle Telegram 429 flood control gracefully
      if (res.status === 429 && attempt < retries) {
        const waitSec = Math.min(data?.parameters?.retry_after || 2, 10);
        await new Promise((r) => setTimeout(r, waitSec * 1000));
        continue;
      }

      const err = new Error(`Telegram ${method} ${res.status}: ${data.description || 'Unknown error'}`);
      err.status = res.status;
      err.telegramError = data;
      throw err;
    }
  }

  async callMultipart(method, formData) {
    const res = await fetch(`${this.baseUrl}/${method}`, {
      method: 'POST',
      body: formData,
    });
    const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
    if (!data.ok) {
      const err = new Error(`Telegram ${method} ${res.status}: ${data.description || 'Unknown error'}`);
      err.status = res.status;
      throw err;
    }
    return data.result;
  }

  async getMe() {
    if (!this._meCache) {
      this._meCache = await this.call('getMe');
    }
    return this._meCache;
  }

  sendMessage(params) {
    return this.call('sendMessage', params);
  }

  editMessageText(params) {
    return this.call('editMessageText', params);
  }

  editMessageReplyMarkup(params) {
    return this.call('editMessageReplyMarkup', params);
  }

  answerCallbackQuery(params) {
    return this.call('answerCallbackQuery', params);
  }

  async getChatMember(chatIdOrParams, userId) {
    const payload =
      typeof chatIdOrParams === 'object' && chatIdOrParams !== null
        ? chatIdOrParams
        : { chat_id: chatIdOrParams, user_id: userId };
    try {
      return await this.call('getChatMember', payload);
    } catch {
      return null;
    }
  }

  setChatMenuButton(params) {
    return this.call('setChatMenuButton', params);
  }

  setWebhook(params) {
    return this.call('setWebhook', params);
  }

  async setMessageReaction(chatId, messageId, emoji) {
    if (!chatId || !messageId) return null;
    const reaction = emoji ? [{ type: 'emoji', emoji }] : [];
    return this.call(
      'setMessageReaction',
      { chat_id: chatId, message_id: messageId, reaction },
      0
    ).catch(() => null);
  }

  sendChatAction(chatId, action = 'typing') {
    return this.call('sendChatAction', { chat_id: chatId, action }, 0).catch(() => null);
  }

  deleteMessage(chatIdOrParams, messageId) {
    const payload =
      typeof chatIdOrParams === 'object' && chatIdOrParams !== null
        ? chatIdOrParams
        : { chat_id: chatIdOrParams, message_id: messageId };
    return this.call('deleteMessage', payload, 0);
  }

  answerInlineQuery(inlineQueryId, results, extra = {}) {
    return this.call('answerInlineQuery', {
      inline_query_id: inlineQueryId,
      results,
      ...extra,
    });
  }

  async _fetchUrlAsBlob(url, fallbackName = 'file.bin', fallbackMime = 'application/octet-stream') {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch media URL (${res.status})`);
    }
    const contentType = res.headers.get('content-type') || fallbackMime;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const urlName = url.split('?')[0].split('/').pop();
    const filename = fallbackName || urlName || 'file.bin';
    return { bytes, mime: contentType.split(';')[0].trim() || fallbackMime, filename };
  }

  async sendPhoto({ chat_id, photo, caption, filename, reply_to_message_id, allow_sending_without_reply }) {
    if (typeof photo === 'string') {
      try {
        return await this.call('sendPhoto', {
          chat_id,
          photo,
          caption,
          reply_to_message_id,
          allow_sending_without_reply,
        });
      } catch (err) {
        if (!/^https?:\/\//i.test(photo)) throw err;
        const fetched = await this._fetchUrlAsBlob(photo, filename || 'image.png', 'image/png');
        const fd = new FormData();
        fd.append('chat_id', String(chat_id));
        if (caption) fd.append('caption', caption);
        if (reply_to_message_id) fd.append('reply_to_message_id', String(reply_to_message_id));
        if (allow_sending_without_reply) fd.append('allow_sending_without_reply', 'true');
        const blob = new Blob([fetched.bytes], { type: fetched.mime });
        fd.append('photo', blob, fetched.filename);
        return this.callMultipart('sendPhoto', fd);
      }
    }
    const fd = new FormData();
    fd.append('chat_id', String(chat_id));
    if (caption) fd.append('caption', caption);
    if (reply_to_message_id) fd.append('reply_to_message_id', String(reply_to_message_id));
    if (allow_sending_without_reply) fd.append('allow_sending_without_reply', 'true');
    const blob = photo instanceof Blob
      ? photo
      : new Blob([photo.bytes || photo], { type: photo.mime || 'image/png' });
    fd.append('photo', blob, filename || photo.filename || 'image.png');
    return this.callMultipart('sendPhoto', fd);
  }

  async sendDocument({ chat_id, document, filename, caption, reply_to_message_id, allow_sending_without_reply }) {
    if (typeof document === 'string') {
      try {
        return await this.call('sendDocument', {
          chat_id,
          document,
          caption,
          reply_to_message_id,
          allow_sending_without_reply,
        });
      } catch (err) {
        if (!/^https?:\/\//i.test(document)) throw err;
        const fetched = await this._fetchUrlAsBlob(document, filename || 'file.bin', 'application/octet-stream');
        const fd = new FormData();
        fd.append('chat_id', String(chat_id));
        if (caption) fd.append('caption', caption);
        if (reply_to_message_id) fd.append('reply_to_message_id', String(reply_to_message_id));
        if (allow_sending_without_reply) fd.append('allow_sending_without_reply', 'true');
        const blob = new Blob([fetched.bytes], { type: fetched.mime });
        fd.append('document', blob, filename || fetched.filename);
        return this.callMultipart('sendDocument', fd);
      }
    }
    const fd = new FormData();
    fd.append('chat_id', String(chat_id));
    if (caption) fd.append('caption', caption);
    if (reply_to_message_id) fd.append('reply_to_message_id', String(reply_to_message_id));
    if (allow_sending_without_reply) fd.append('allow_sending_without_reply', 'true');
    const blob = document instanceof Blob
      ? document
      : new Blob([document.bytes || document], { type: document.mime || 'application/octet-stream' });
    fd.append('document', blob, filename || document.filename || 'file.png');
    return this.callMultipart('sendDocument', fd);
  }

  async getFileContent(fileId, timeoutMs = 15000) {
    const fileInfo = await this.call('getFile', { file_id: fileId });
    if (!fileInfo?.file_path) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.fileBaseUrl}/${fileInfo.file_path}`, { signal: ctrl.signal });
      if (!res.ok) return null;
      return new Uint8Array(await res.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function sendPhoto(token, chatId, photoUrlOrBlob, caption = undefined, opts = {}) {
  const api = new TelegramApi(token);
  return api.sendPhoto({
    chat_id: chatId,
    photo: photoUrlOrBlob,
    caption,
    ...opts,
  });
}

export async function sendDocument(token, chatId, fileUrlOrBlob, filename = undefined, caption = undefined, opts = {}) {
  const api = new TelegramApi(token);
  return api.sendDocument({
    chat_id: chatId,
    document: fileUrlOrBlob,
    filename,
    caption,
    ...opts,
  });
}
