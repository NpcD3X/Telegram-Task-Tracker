// Shared import pipeline: Telegram Desktop JSON, CSV and pasted rows.
//
// Parse -> dry run -> confirm -> apply in small resumable chunks -> undo by id.
// Items are stored without message text; only ids, timestamps, links and state.

import { extractLinks } from './links.js';
import { storeReply, storeTask } from './store.js';
import { enqueueOutbox } from './outbox.js';

export const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
export const IMPORT_ITEM_CAP = 500;
// Measured in tests: 22 D1 calls for a two-task chunk with one link each.
// The worst case is about 8 calls for one one-link task and 6 for a reply, so
// two items leave margin under the 50-query limit after the cron outbox drain
// and the batch bookkeeping around them.
export const APPLY_CHUNK = 2;
const UNDO_CHUNK = 10;

export function newBatchId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `imp_${uuid.replace(/-/g, '').slice(0, 16)}`;
  return `imp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Decode UTF-8 (with or without BOM), UTF-16LE or UTF-16BE. */
export function decodeImportText(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(data.subarray(2));
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(data.subarray(2));
  }
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(data.subarray(3));
  }
  return new TextDecoder('utf-8').decode(data);
}

/** A CSV reader with quotes, escaped quotes and newlines inside cells. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const source = String(text ?? '');
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      row.push(cell);
      cell = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else {
      cell += char;
    }
  }
  row.push(cell);
  if (row.some((value) => value !== '')) rows.push(row);
  return rows;
}

function headerIndex(header, names) {
  for (const name of names) {
    const index = header.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
}

function cell(row, index) {
  return index >= 0 ? String(row[index] ?? '').trim() : '';
}

function parseTimestamp(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
  }
  const hasZone = /(?:Z|[+-]\d\d:\d\d)$/.test(text);
  const millis = Date.parse(hasZone ? text : `${text}Z`);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : null;
}

/** Normalise one logical task/reply row. Never throws. */
export function normaliseRow(raw, { defaultChatId = null } = {}) {
  const chatValue = raw.chat_id === '' || raw.chat_id === undefined || raw.chat_id === null
    ? defaultChatId
    : raw.chat_id;
  const chatId = Number(chatValue);
  const messageId = Number(raw.message_id);
  const postedAt = parseTimestamp(raw.posted_at ?? raw.date_unixtime ?? raw.date);
  const senderId = Number(raw.sender_id ?? raw.user_id ?? raw.from_id);
  const topicId = Number(raw.topic_id ?? raw.thread_id ?? 0) || 0;
  const replyTo = Number(raw.reply_to ?? raw.reply_to_message_id ?? 0) || 0;
  const kind = String(raw.kind ?? (replyTo > 0 ? 'reply' : 'task')).toLowerCase();
  const links = extractLinks({ text: String(raw.links ?? raw.text ?? ''), entities: [] });
  if (!Number.isSafeInteger(chatId) || chatId === 0) {
    return { ok: false, reason: 'invalid_chat' };
  }
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    return { ok: false, reason: 'invalid_message_id' };
  }
  if (!Number.isSafeInteger(postedAt) || postedAt <= 0) {
    return { ok: false, reason: 'invalid_time' };
  }
  if (!Number.isSafeInteger(senderId) || senderId <= 0) {
    return { ok: false, reason: 'invalid_sender' };
  }
  if (kind !== 'task' && kind !== 'reply') {
    return { ok: false, reason: 'invalid_kind' };
  }
  if (kind === 'reply' && (!Number.isSafeInteger(replyTo) || replyTo <= 0)) {
    return { ok: false, reason: 'invalid_reply_to' };
  }
  if (links.length === 0) {
    return { ok: false, reason: 'no_link' };
  }
  return {
    ok: true,
    item: {
      chatId,
      messageId,
      postedAt,
      topicId,
      senderId,
      kind,
      replyTo: kind === 'reply' ? replyTo : null,
      links,
    },
  };
}

/** Telegram Desktop export helpers kept pure for the Worker. */
export function exportChatId(chat) {
  const id = Number(chat?.id);
  if (!Number.isSafeInteger(id)) return null;
  if (id < 0) return id;
  if (chat.type === 'supergroup' || chat.type === 'channel') return Number(`-100${id}`);
  return -id;
}

export function flattenExportText(value) {
  if (typeof value === 'string') return { text: value, entities: [] };
  if (!Array.isArray(value)) return { text: '', entities: [] };
  let text = '';
  const entities = [];
  for (const part of value) {
    if (typeof part === 'string') {
      text += part;
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const visible = typeof part.text === 'string' ? part.text : '';
    const start = text.length;
    text += visible;
    if (part.type !== 'link' && part.type !== 'text_link') continue;
    const href = typeof part.href === 'string'
      ? part.href
      : typeof part.url === 'string'
        ? part.url
        : null;
    entities.push(part.type === 'link'
      ? { type: 'url', offset: start, length: visible.length, ...(href && href !== visible ? { url: href } : {}) }
      : { type: 'text_link', offset: start, length: Math.max(visible.length, 1), url: href ?? visible });
  }
  return { text, entities };
}

export function exportTimestamp(message) {
  if (message?.date_unixtime !== undefined && message?.date_unixtime !== null) {
    const seconds = Number(message.date_unixtime);
    if (Number.isFinite(seconds)) return Math.floor(seconds);
  }
  if (typeof message?.date === 'string') return parseTimestamp(message.date);
  return null;
}

export function exportFromUserId(message) {
  if (typeof message?.from_id === 'number') return message.from_id;
  if (typeof message?.from_id !== 'string') return null;
  const match = /^user(\d+)$/.exec(message.from_id);
  return match ? Number(match[1]) : null;
}

export function exportTopicId(message) {
  for (const key of ['forum_topic_id', 'topic_id', 'message_thread_id']) {
    if (message?.[key] !== undefined && message?.[key] !== null) {
      const value = Number(message[key]);
      if (Number.isSafeInteger(value)) return value;
    }
  }
  return 0;
}

function pickExportChat(data, preferredChatId) {
  const chats = Array.isArray(data?.messages)
    ? [data]
    : Array.isArray(data?.chats?.list)
      ? data.chats.list
      : [];
  if (preferredChatId !== null) {
    return chats.find((chat) => exportChatId(chat) === preferredChatId) ?? null;
  }
  return chats.find((chat) => chat.type === 'supergroup' || chat.type === 'channel')
    ?? chats[0]
    ?? null;
}

/** Parse a Telegram Desktop JSON export into normalised items plus skip counts. */
export function parseTelegramJson(text, { defaultChatId = null } = {}) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  const chat = pickExportChat(data, defaultChatId);
  if (!chat) return { ok: false, error: 'no_chat' };
  const chatId = defaultChatId ?? exportChatId(chat);
  if (!chatId) return { ok: false, error: 'no_chat_id' };
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const items = [];
  const counts = {
    service: 0, edited: 0, deleted: 0, invalid: 0, no_link: 0,
  };
  for (const message of messages) {
    if (message?.type !== 'message') {
      counts.service += 1;
      continue;
    }
    if (message.edit_date || message.edited) {
      counts.edited += 1;
      continue;
    }
    if (message.deleted) {
      counts.deleted += 1;
      continue;
    }
    const source = typeof message.text === 'string' || Array.isArray(message.text)
      ? message.text
      : message.caption;
    const flat = flattenExportText(source);
    const links = extractLinks({ text: flat.text, entities: flat.entities });
    if (links.length === 0) {
      counts.no_link += 1;
      continue;
    }
    const messageId = Number(message.id);
    const postedAt = exportTimestamp(message);
    const senderId = exportFromUserId(message);
    const replyTo = Number(message.reply_to_message_id);
    const kind = Number.isSafeInteger(replyTo) && replyTo > 0 ? 'reply' : 'task';
    if (!Number.isSafeInteger(messageId) || !Number.isSafeInteger(postedAt)
      || !Number.isSafeInteger(senderId)) {
      counts.invalid += 1;
      continue;
    }
    items.push({
      chatId,
      messageId,
      postedAt,
      topicId: exportTopicId(message),
      senderId,
      kind,
      replyTo: kind === 'reply' ? replyTo : null,
      links,
    });
  }
  return { ok: true, chatId, items, counts };
}

/** Parse CSV or pasted rows. A header row is required. */
export function parseRows(text, { defaultChatId = null } = {}) {
  const rows = parseCsv(text);
  const counts = { service: 0, edited: 0, deleted: 0, invalid: 0, no_link: 0 };
  if (rows.length === 0) return { ok: false, error: 'empty' };
  const header = rows[0].map((value) => String(value).trim().toLowerCase());
  const index = {
    chat: headerIndex(header, ['chat_id', 'chat']),
    message: headerIndex(header, ['message_id', 'id']),
    posted: headerIndex(header, ['posted_at', 'date_unixtime', 'date']),
    topic: headerIndex(header, ['topic_id', 'thread_id']),
    sender: headerIndex(header, ['sender_id', 'user_id', 'from_id']),
    kind: headerIndex(header, ['kind', 'type']),
    reply: headerIndex(header, ['reply_to', 'reply_to_message_id']),
    links: headerIndex(header, ['links', 'link', 'text', 'url']),
  };
  if (index.message < 0) return { ok: false, error: 'header' };
  const items = [];
  for (const row of rows.slice(1)) {
    const raw = {
      chat_id: cell(row, index.chat),
      message_id: cell(row, index.message),
      posted_at: cell(row, index.posted),
      topic_id: cell(row, index.topic),
      sender_id: cell(row, index.sender),
      kind: cell(row, index.kind),
      reply_to: cell(row, index.reply),
      links: cell(row, index.links),
    };
    const kind = String(raw.kind ?? '').toLowerCase();
    if (['service', 'edited', 'deleted', 'skip'].includes(kind)) {
      counts[kind === 'skip' ? 'service' : kind] += 1;
      continue;
    }
    const normalised = normaliseRow(raw, { defaultChatId });
    if (!normalised.ok) {
      counts[normalised.reason === 'no_link' ? 'no_link' : 'invalid'] += 1;
      continue;
    }
    items.push(normalised.item);
  }
  return { ok: true, items, counts };
}

function stateForReason(reason) {
  return reason === 'no_link' ? 'skipped' : 'invalid';
}

/** Store a dry-run batch and its items. Items never contain message text. */
export async function createImportBatch(db, {
  source, createdBy, now, items, counts = {}, preview = {},
}) {
  const id = newBatchId();
  const allCounts = {
    service: 0, edited: 0, deleted: 0, invalid: 0, no_link: 0,
    topic_missing: 0, duplicate: 0, new: 0, ...counts,
  };
  try {
    await db.run(
      `INSERT INTO import_batches (id, source, created_by, created_at, status, counts)
       VALUES (?, ?, ?, ?, 'preview', ?)`,
      [id, String(source).slice(0, 40), createdBy ?? null, now, JSON.stringify(allCounts)],
    );
    for (let start = 0; start < items.length; start += 50) {
      const chunk = items.slice(start, start + 50);
      const values = [];
      const params = [];
      for (const item of chunk) {
        values.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        params.push(
          id, item.seq, item.chatId, item.messageId, item.postedAt, item.topicId,
          item.senderId, item.kind, item.replyTo, JSON.stringify(item.links),
          item.state ?? 'pending', item.error ?? null,
        );
      }
      await db.run(
        `INSERT INTO import_items
           (batch_id, seq, chat_id, message_id, posted_at, topic_id, sender_id,
            kind, reply_to, links_json, state, error)
         VALUES ${values.join(', ')}`,
        params,
      );
    }
    return { ok: true, id, counts: allCounts, preview };
  } catch (error) {
    return { ok: false, error: error?.name === 'Error' ? 'schema' : String(error?.name ?? 'schema') };
  }
}

/** Compare items with what is already stored, then mark pending/duplicate/skipped. */
export async function planImport(db, { items, defaultChatId = null }) {
  const chats = [...new Set(items.map((item) => item.chatId).filter(Boolean))];
  const marks = chats.map(() => '?').join(',');
  const topicMap = new Map();
  const existingTasks = new Set();
  const existingReplies = new Set();
  if (chats.length > 0) {
    try {
      const topics = await db.all(
        `SELECT chat_id, topic_id, army_id FROM army_topics WHERE chat_id IN (${marks})`,
        chats,
      );
      for (const row of topics) topicMap.set(`${row.chat_id}:${row.topic_id}`, row.army_id);
    } catch {
      // Missing mappings leave task items skipped.
    }
    try {
      const rows = await db.all(
        `SELECT chat_id, message_id FROM tasks WHERE chat_id IN (${marks})`,
        chats,
      );
      for (const row of rows) existingTasks.add(`${row.chat_id}:${row.message_id}`);
    } catch {
      // No tasks table: everything is new.
    }
    try {
      const rows = await db.all(
        `SELECT chat_id, message_id FROM replies WHERE chat_id IN (${marks})`,
        chats,
      );
      for (const row of rows) existingReplies.add(`${row.chat_id}:${row.message_id}`);
    } catch {
      // No replies table: everything is new.
    }
  }
  const seen = new Set();
  const planned = [];
  const counts = {
    service: 0, edited: 0, deleted: 0, invalid: 0, no_link: 0,
    topic_missing: 0, duplicate: 0, new: 0,
  };
  items.forEach((item, index) => {
    const key = `${item.chatId}:${item.messageId}`;
    const seq = Number(item.seq ?? index);
    if (seen.has(key)) {
      counts.duplicate += 1;
      planned.push({ ...item, seq, state: 'duplicate', error: 'duplicate_in_batch' });
      return;
    }
    seen.add(key);
    if (item.kind === 'task' && !topicMap.has(`${item.chatId}:${item.topicId}`)) {
      counts.topic_missing += 1;
      planned.push({ ...item, seq, state: 'skipped', error: 'topic_missing' });
      return;
    }
    const existing = item.kind === 'task' ? existingTasks : existingReplies;
    if (existing.has(key)) {
      counts.duplicate += 1;
      planned.push({ ...item, seq, state: 'duplicate', error: 'already_stored' });
      return;
    }
    counts.new += 1;
    planned.push({ ...item, seq, state: 'pending', error: null });
  });
  return { items: planned, counts };
}

export async function getImportBatch(db, id) {
  try {
    return await db.get('SELECT * FROM import_batches WHERE id = ?', [String(id)]);
  } catch {
    return null;
  }
}

export async function importStateCounts(db, id) {
  try {
    const rows = await db.all(
      `SELECT state, COUNT(*) AS n FROM import_items WHERE batch_id = ? GROUP BY state`,
      [String(id)],
    );
    return Object.fromEntries(rows.map((row) => [row.state, Number(row.n ?? 0)]));
  } catch {
    return null;
  }
}

export async function listImportBatches(db, { limit = 5 } = {}) {
  try {
    const rows = await db.all(
      `SELECT * FROM import_batches ORDER BY created_at DESC, id DESC LIMIT ?`,
      [Math.max(1, Math.min(10, Number(limit) || 5))],
    );
    return { ok: true, rows };
  } catch {
    return { ok: false, rows: [] };
  }
}

/** Claim a running/undoing batch for one tick. CAS on the counts string. */
export async function claimImportBatch(db, { id, now, leaseSeconds = 90 }) {
  const batch = await getImportBatch(db, id);
  if (!batch) return null;
  if (!['running', 'undoing'].includes(batch.status)) return null;
  let counts;
  try {
    counts = JSON.parse(batch.counts ?? '{}');
  } catch {
    counts = {};
  }
  if (Number(counts.lease_until ?? 0) > Number(now)) return null;
  const next = { ...counts, lease_until: Number(now) + Math.max(30, Number(leaseSeconds) || 90) };
  try {
    const result = await db.run(
      `UPDATE import_batches SET counts = ?
       WHERE id = ? AND status = ? AND counts = ?`,
      [JSON.stringify(next), String(id), batch.status, batch.counts],
    );
    if (Number(result?.changes ?? 0) !== 1) return null;
    return { ...batch, counts: JSON.stringify(next) };
  } catch {
    return null;
  }
}

async function setBatchState(db, id, status, extra = {}) {
  const batch = await getImportBatch(db, id);
  if (!batch) return { ok: false, error: 'not_found' };
  let counts;
  try {
    counts = JSON.parse(batch.counts ?? '{}');
  } catch {
    counts = {};
  }
  const next = { ...counts, ...extra, lease_until: 0 };
  try {
    await db.run(
      'UPDATE import_batches SET status = ?, counts = ? WHERE id = ?',
      [status, JSON.stringify(next), String(id)],
    );
    return { ok: true, batch: await getImportBatch(db, id) };
  } catch {
    return { ok: false, error: 'schema' };
  }
}

/** Apply marks a batch running; the cron tick continues it. */
export async function startImportBatch(db, { id }) {
  const batch = await getImportBatch(db, id);
  if (!batch) return { ok: false, error: 'not_found' };
  if (['applied', 'undone'].includes(batch.status)) return { ok: false, error: 'finished' };
  return setBatchState(db, id, 'running', { finished_sent: false });
}

export async function startImportUndo(db, { id }) {
  const batch = await getImportBatch(db, id);
  if (!batch) return { ok: false, error: 'not_found' };
  if (batch.status === 'undone') return { ok: false, error: 'finished' };
  return setBatchState(db, id, 'undoing', { finished_sent: false });
}

export async function pauseImportBatch(db, { id }) {
  return setBatchState(db, id, 'paused');
}

export async function cancelImportBatch(db, { id }) {
  return setBatchState(db, id, 'cancelled');
}

/** Apply the next small chunk. Idempotent: applied items are skipped. */
export async function applyImportChunk(db, { id, now, limit = APPLY_CHUNK }) {
  const batch = await getImportBatch(db, id);
  if (!batch) return { ok: false, error: 'not_found' };
  if (batch.status === 'undone') return { ok: false, error: 'undone' };
  let pending;
  try {
    pending = await db.all(
      `SELECT * FROM import_items WHERE batch_id = ? AND state = 'pending'
       ORDER BY seq LIMIT ?`,
      [String(id), Math.max(1, Math.min(APPLY_CHUNK, Number(limit) || APPLY_CHUNK))],
    );
  } catch {
    return { ok: false, error: 'schema' };
  }
  let applied = 0;
  let failed = 0;
  for (const item of pending) {
    let links;
    try {
      links = JSON.parse(item.links_json);
    } catch {
      failed += 1;
      await db.run(
        "UPDATE import_items SET state = 'invalid', error = 'bad_links' WHERE batch_id = ? AND seq = ?",
        [String(id), item.seq],
      );
      continue;
    }
    try {
      if (item.kind === 'task') {
        const existing = await db.get(
          'SELECT 1 AS ok FROM tasks WHERE chat_id = ? AND message_id = ?',
          [item.chat_id, item.message_id],
        );
        if (existing) {
          await db.run(
            "UPDATE import_items SET state = 'duplicate', error = 'already_stored' WHERE batch_id = ? AND seq = ?",
            [String(id), item.seq],
          );
          continue;
        }
        const mapping = await db.get(
          'SELECT army_id FROM army_topics WHERE chat_id = ? AND topic_id = ?',
          [item.chat_id, item.topic_id],
        );
        if (!mapping) {
          await db.run(
            "UPDATE import_items SET state = 'skipped', error = 'topic_missing' WHERE batch_id = ? AND seq = ?",
            [String(id), item.seq],
          );
          continue;
        }
        await storeTask(db, {
          chatId: Number(item.chat_id),
          messageId: Number(item.message_id),
          topicId: Number(item.topic_id),
          armyId: Number(mapping.army_id),
          setterId: Number(item.sender_id),
          postedAt: Number(item.posted_at),
          links,
          editedAt: null,
          now,
        });
      } else {
        const existing = await db.get(
          'SELECT 1 AS ok FROM replies WHERE chat_id = ? AND message_id = ?',
          [item.chat_id, item.message_id],
        );
        if (existing) {
          await db.run(
            "UPDATE import_items SET state = 'duplicate', error = 'already_stored' WHERE batch_id = ? AND seq = ?",
            [String(id), item.seq],
          );
          continue;
        }
        await storeReply(db, {
          chatId: Number(item.chat_id),
          messageId: Number(item.message_id),
          replyToMessageId: Number(item.reply_to),
          senderUserId: Number(item.sender_id),
          postedAt: Number(item.posted_at),
          links,
          editedAt: null,
          now,
        });
      }
      await db.run(
        "UPDATE import_items SET state = 'applied', error = NULL WHERE batch_id = ? AND seq = ?",
        [String(id), item.seq],
      );
      applied += 1;
    } catch (error) {
      failed += 1;
      await db.run(
        "UPDATE import_items SET state = 'failed', error = ? WHERE batch_id = ? AND seq = ?",
        [String(error?.name ?? 'Error').slice(0, 40), String(id), item.seq],
      );
    }
  }
  const states = await importStateCounts(db, id) ?? {};
  const remaining = Number(states.pending ?? 0);
  try {
    const counts = JSON.parse(batch.counts ?? '{}');
    counts.applied = Number(states.applied ?? 0);
    counts.failed = Number(states.failed ?? 0);
    counts.pending = remaining;
    counts.duplicate = Number(states.duplicate ?? 0);
    counts.invalid = Number(states.invalid ?? 0);
    counts.skipped = Number(states.skipped ?? 0);
    counts.lease_until = 0;
    await db.run(
      `UPDATE import_batches SET status = ?, counts = ? WHERE id = ?`,
      [remaining === 0 ? 'applied' : 'running', JSON.stringify(counts), String(id)],
    );
  } catch {
    // Counts are informational; the item states are the source of truth.
  }
  return {
    ok: true, applied, failed, remaining, states, batch: await getImportBatch(db, id),
  };
}


/** Put failed rows back in the pending queue so the owner can retry them. */
export async function retryImportFailed(db, { id }) {
  const batch = await getImportBatch(db, id);
  if (!batch) return { ok: false, error: 'not_found' };
  let counts;
  try {
    counts = JSON.parse(batch.counts ?? '{}');
  } catch {
    counts = {};
  }
  counts.lease_until = 0;
  try {
    const result = await db.run(
      "UPDATE import_items SET state = 'pending', error = NULL WHERE batch_id = ? AND state = 'failed'",
      [String(id)],
    );
    await db.run(
      "UPDATE import_batches SET status = 'running', counts = ? WHERE id = ?",
      [JSON.stringify(counts), String(id)],
    );
    return { ok: true, retried: Number(result?.changes ?? 0) };
  } catch {
    return { ok: false, error: 'schema' };
  }
}

/** Undo one small chunk of applied items, by import id. */
export async function undoImportChunk(db, { id, now, limit = UNDO_CHUNK }) {
  const batch = await getImportBatch(db, id);
  if (!batch) return { ok: false, error: 'not_found' };
  let rows;
  try {
    rows = await db.all(
      `SELECT * FROM import_items WHERE batch_id = ? AND state = 'applied'
       ORDER BY seq LIMIT ?`,
      [String(id), Math.max(1, Math.min(UNDO_CHUNK, Number(limit) || UNDO_CHUNK))],
    );
  } catch {
    return { ok: false, error: 'schema' };
  }
  let removed = 0;
  for (const item of rows) {
    try {
      const origin = item.kind === 'task' ? 'task' : 'reply';
      await db.run(
        'DELETE FROM links WHERE chat_id = ? AND message_id = ? AND origin = ?',
        [item.chat_id, item.message_id, origin],
      );
      if (item.kind === 'task') {
        await db.run(
          'DELETE FROM tasks WHERE chat_id = ? AND message_id = ?',
          [item.chat_id, item.message_id],
        );
      } else {
        await db.run(
          'DELETE FROM replies WHERE chat_id = ? AND message_id = ?',
          [item.chat_id, item.message_id],
        );
      }
      await db.run(
        "UPDATE import_items SET state = 'undone' WHERE batch_id = ? AND seq = ?",
        [String(id), item.seq],
      );
      removed += 1;
    } catch {
      // A single row never aborts the undo.
    }
  }
  const states = await importStateCounts(db, id) ?? {};
  const remaining = Number(states.applied ?? 0);
  try {
    const counts = JSON.parse(batch.counts ?? '{}');
    counts.undone = Number(states.undone ?? 0);
    counts.applied = remaining;
    counts.lease_until = 0;
    await db.run(
      'UPDATE import_batches SET status = ?, counts = ? WHERE id = ?',
      [remaining === 0 ? 'undone' : 'undoing', JSON.stringify(counts), String(id)],
    );
  } catch {
    // Status is informational.
  }
  return {
    ok: true, removed, remaining, states, batch: await getImportBatch(db, id),
  };
}

/** Send one finished message per batch, after apply or undo reaches the end. */
export async function notifyFinishedImports(db, { now, superAdminId = null }) {
  if (!superAdminId) return 0;
  let rows;
  try {
    rows = await db.all(
      `SELECT * FROM import_batches WHERE status IN ('applied', 'undone')
       ORDER BY created_at, id LIMIT 20`,
    );
  } catch {
    return 0;
  }
  let notified = 0;
  for (const batch of rows) {
    let counts;
    try {
      counts = JSON.parse(batch.counts ?? '{}');
    } catch {
      counts = {};
    }
    if (counts.finished_sent) continue;
    const states = await importStateCounts(db, batch.id) ?? {};
    const text = batch.status === 'applied'
      ? `Import ${batch.id} finished. Applied ${Number(states.applied ?? 0)}, failed ${Number(states.failed ?? 0)}, duplicate ${Number(states.duplicate ?? 0)}, invalid ${Number(states.invalid ?? 0)}, skipped ${Number(states.skipped ?? 0)}.`
      : `Import ${batch.id} undo finished. Undone ${Number(states.undone ?? 0)}; still applied ${Number(states.applied ?? 0)}.`;
    await enqueueOutbox(db, {
      method: 'sendMessage',
      params: { chat_id: Number(superAdminId), text },
      dedupeKey: `import-finished:${batch.id}`,
      sendAfter: now,
      now,
    });
    counts.finished_sent = true;
    try {
      await db.run(
        'UPDATE import_batches SET counts = ? WHERE id = ? AND counts = ?',
        [JSON.stringify(counts), batch.id, batch.counts],
      );
    } catch {
      // The outbox dedupe key still makes the message one row.
    }
    notified += 1;
  }
  return notified;
}

/** Manual fallback: claim one batch and apply or undo exactly one chunk. */
export async function runImportChunk(db, {
  id, now, kind = 'apply', superAdminId = null, leaseSeconds = 90,
}) {
  const batch = await getImportBatch(db, id);
  if (!batch) return { ok: false, error: 'not_found' };
  if (kind === 'undo' && batch.status !== 'undoing') {
    const started = await startImportUndo(db, { id });
    if (!started.ok) return started;
  }
  if (kind === 'apply' && batch.status !== 'running') {
    const started = await startImportBatch(db, { id });
    if (!started.ok) return started;
  }
  const claimed = await claimImportBatch(db, { id, now, leaseSeconds });
  if (!claimed) return { ok: true, busy: true, batch: await getImportBatch(db, id) };
  const result = kind === 'undo'
    ? await undoImportChunk(db, { id, now })
    : await applyImportChunk(db, { id, now });
  await notifyFinishedImports(db, { now, superAdminId });
  return { ...result, busy: false };
}

/** Cron entry: one chunk for one claimed running/undoing batch per tick. */
export async function continueImportWork(db, {
  now, superAdminId = null, leaseSeconds = 90,
}) {
  let rows;
  try {
    rows = await db.all(
      `SELECT id, status FROM import_batches
       WHERE status IN ('running', 'undoing')
       ORDER BY created_at, id LIMIT 5`,
    );
  } catch {
    return { processed: null, notified: 0 };
  }
  let processed = null;
  for (const row of rows) {
    const claimed = await claimImportBatch(db, {
      id: row.id, now, leaseSeconds,
    });
    if (!claimed) continue;
    processed = row.status === 'undoing'
      ? await undoImportChunk(db, { id: row.id, now })
      : await applyImportChunk(db, { id: row.id, now });
    processed.kind = row.status === 'undoing' ? 'undo' : 'apply';
    break;
  }
  const notified = await notifyFinishedImports(db, { now, superAdminId });
  return { processed, notified };
}
