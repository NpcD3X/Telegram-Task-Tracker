// Daily task receipt. Instead of one private message per recorded task, the bot
// sends one summary at 18:00 UTC listing every task recorded in the last 24 hours.

import { enqueueOutbox } from './outbox.js';
import { escapeHtml } from './telegram.js';

export function taskTypeLabel(type) {
  if (type === 'X') return 'X';
  if (type === 'CHAT') return 'chat';
  return 'unrecognised';
}

const MAX_LINES = 40;

function stamp(seconds) {
  return new Date(seconds * 1000).toISOString().slice(5, 16).replace('T', ' ');
}

/**
 * Build the summary text for tasks recorded in the 24 hours before `now`.
 * Returns null when nothing was recorded. Voided tasks are left out.
 */
export async function buildTaskReceipt(db, { now }) {
  const rows = await db.all(
    `SELECT t.posted_at, t.type, a.name AS army,
            (SELECT l.url FROM links l
              WHERE l.chat_id = t.chat_id AND l.message_id = t.message_id
                AND l.origin = 'task' AND l.removed_at IS NULL
              ORDER BY l.id LIMIT 1) AS url
     FROM tasks t JOIN armies a ON a.id = t.army_id
     WHERE t.created_at > ? AND t.created_at <= ? AND t.voided_at IS NULL
     ORDER BY t.posted_at, t.message_id
     LIMIT ?`,
    [now - 24 * 3600, now, MAX_LINES + 1],
  );
  if (rows.length === 0) return null;
  const shown = rows.slice(0, MAX_LINES);
  const lines = shown.map((row) => {
    const link = row.url ? ` — ${escapeHtml(row.url)}` : '';
    return `${escapeHtml(row.army)} — ${taskTypeLabel(row.type)} — ${stamp(row.posted_at)} UTC${link}`;
  });
  if (rows.length > MAX_LINES) lines.push(`…and more. Use /tasks for the full list.`);
  const count = rows.length > MAX_LINES ? `${MAX_LINES}+` : String(rows.length);
  return `<b>Tasks recorded in the last 24 hours (${count})</b>\n${lines.join('\n')}`;
}

/** Queue the summary for every setter and admin. One message each, once per day. */
export async function queueDailyTaskReceipt(db, { adminIds, now }) {
  const text = await buildTaskReceipt(db, { now });
  if (!text) return 0;
  const setters = await db.all('SELECT user_id FROM setters');
  const recipients = [...new Set([...setters.map((row) => Number(row.user_id)), ...adminIds])];
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  let queued = 0;
  for (const chatId of recipients) {
    const inserted = await enqueueOutbox(db, {
      method: 'sendMessage',
      params: { chat_id: chatId, text, parse_mode: 'HTML' },
      dedupeKey: `task-receipt:${day}:${chatId}`,
      sendAfter: now,
      now,
    });
    if (inserted) queued += 1;
  }
  return queued;
}
