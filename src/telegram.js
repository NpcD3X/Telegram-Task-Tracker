// Telegram Bot API client and output escaping.
//
// The token is read from the Worker secret and is never logged, stored or put in
// an error. Network errors lose their response body on purpose: a Bot API error
// description can contain a chat title or other user text.

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Public message link for a supergroup message. Returns null when impossible. */
/**
 * Turns a Telegram error description into a short whitelisted reason. The text itself is never
 * kept: it can contain chat titles or user text. 'message_missing' means the message no longer
 * exists, 'message_present' means it exists but this call was not allowed to change it,
 * 'chat_unavailable' means the bot cannot see the chat, anything else is 'other'.
 */
export function failureReason(description) {
  const text = String(description ?? '').toLowerCase();
  if (text.includes('message to edit not found')) return 'message_missing';
  if (text.includes("can't be edited") || text.includes('message is not modified')) return 'message_present';
  if (text.includes('chat not found') || text.includes('was kicked') || text.includes('not a member')
    || text.includes('was blocked')) return 'chat_unavailable';
  return 'other';
}

export function messageLink(chatId, messageId, topicId = 0) {
  if (typeof chatId !== 'number' || typeof messageId !== 'number') return null;
  if (chatId >= 0) return null;
  const text = String(chatId);
  if (!text.startsWith('-100')) return null;
  const internal = text.slice(4);
  if (!/^\d+$/.test(internal)) return null;
  const base = `https://t.me/c/${internal}`;
  if (topicId && topicId > 0) return `${base}/${topicId}/${messageId}`;
  return `${base}/${messageId}`;
}

export function utcTimeLabel(timestampSeconds) {
  return new Date(timestampSeconds * 1000).toISOString().slice(11, 16);
}

export function parseAdminIds(value) {
  if (typeof value !== 'string' || value.trim() === '') return [];
  return [...new Set(
    value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => /^\d+$/.test(part))
      .map(Number),
  )];
}

/**
 * Build a Telegram client. `call(method, params)` is injectable for tests and
 * returns { ok, result, errorCode, retryAfter }. It never throws on a Bot API
 * "ok: false"; it returns the error code. A network failure throws a plain Error
 * with no response body.
 */
export function makeTelegram(token, fetchImpl = globalThis.fetch) {
  if (!token) {
    return {
      async call() {
        return { ok: false, errorCode: 0, retryAfter: null, missingToken: true };
      },
      async sendDocument() {
        return { ok: false, errorCode: 0, retryAfter: null, missingToken: true };
      },
      async download() {
        return { ok: false, errorCode: 0, missingToken: true };
      },
    };
  }
  return {
    async call(method, params = {}) {
      const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (!body || typeof body !== 'object') {
        return { ok: false, errorCode: response.status || 0, retryAfter: null };
      }
      if (body.ok === true) return { ok: true, result: body.result };
      const retryAfter = body.parameters?.retry_after;
      return {
        ok: false,
        errorCode: Number(body.error_code ?? response.status ?? 0),
        retryAfter: Number.isFinite(retryAfter) ? Number(retryAfter) : null,
        // The description is deliberately dropped; only a whitelisted reason is kept.
        reason: failureReason(body.description),
      };
    },

    async download(fileId) {
      const info = await this.call('getFile', { file_id: fileId });
      if (!info.ok) return { ok: false, errorCode: info.errorCode ?? 0 };
      const path = info.result?.file_path;
      if (!path) return { ok: false, errorCode: 0 };
      const response = await fetchImpl(`https://api.telegram.org/file/bot${token}/${path}`);
      if (!response.ok) return { ok: false, errorCode: response.status || 0 };
      return { ok: true, bytes: new Uint8Array(await response.arrayBuffer()) };
    },

    async sendDocument(chatId, filename, content, {
      caption = null, mime = 'application/json',
    } = {}) {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      if (caption) form.append('caption', caption);
      form.append('document', new Blob([content], { type: mime }), filename);
      const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendDocument`, {
        method: 'POST',
        body: form,
      });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (!body || typeof body !== 'object') {
        return { ok: false, errorCode: response.status || 0, retryAfter: null };
      }
      if (body.ok === true) return { ok: true, result: body.result };
      return {
        ok: false,
        errorCode: Number(body.error_code ?? response.status ?? 0),
        retryAfter: Number.isFinite(body.parameters?.retry_after)
          ? Number(body.parameters.retry_after)
          : null,
      };
    },
  };
}

/** A failed Telegram answer for tests: fakeFailure('message_missing'), fakeFailure('other', 429). */
export function fakeFailure(reason = 'other', errorCode = 400, retryAfter = null) {
  return { ok: false, errorCode, retryAfter, reason };
}

export function fakeTelegram({ fail = null, results = [], files = {} } = {}) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      const failure = typeof fail === 'function' ? fail(method, params) : fail;
      if (failure) return failure;
      const result = results[index] ?? { message_id: 9000 + index + 1, chat: { id: params.chat_id } };
      index += 1;
      return { ok: true, result };
    },
    async download(fileId) {
      calls.push({ method: 'download', fileId });
      const file = files[fileId];
      if (file === undefined) return { ok: false, errorCode: 404 };
      const bytes = typeof file === 'string' ? new TextEncoder().encode(file) : new Uint8Array(file);
      return { ok: true, bytes };
    },
    async sendDocument(chatId, filename, content, options = {}) {
      calls.push({ method: 'sendDocument', chatId, filename, content, options });
      const failure = typeof fail === 'function' ? fail('sendDocument', { chat_id: chatId }) : fail;
      if (failure) return failure;
      return { ok: true, result: { message_id: 9000 + calls.length, chat: { id: chatId } } };
    },
  };
}
