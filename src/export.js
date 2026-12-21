// CSV export for the owner. Contains personal data, so it is sent only to the
// super admin's private chat through the outbox and never written to the repo.

import { utcDay } from './scoring.js';

function safeCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Neutralise spreadsheet formulas before quoting.
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export async function buildMembersCsv(db) {
  const rows = await db.all(
    `SELECT m.id AS member_id, m.user_id AS telegram_user_id,
            m.username, m.x_username, m.created_at,
            ms.army_id, a.name AS army_name,
            ms.active_from_day, ms.active_to_day
     FROM members m
     LEFT JOIN memberships ms ON ms.id = (
       SELECT id FROM memberships WHERE member_id = m.id
       ORDER BY active_from_day DESC, id DESC LIMIT 1
     )
     LEFT JOIN armies a ON a.id = ms.army_id
     ORDER BY m.id`,
  );
  const header = [
    'member_id', 'telegram_user_id', 'username', 'x_username', 'created_at',
    'army_id', 'army_name', 'active_from_day', 'active_to_day',
  ];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push([
      row.member_id, row.telegram_user_id, row.username, row.x_username, row.created_at,
      row.army_id, row.army_name, row.active_from_day, row.active_to_day,
    ].map(safeCell).join(','));
  }
  return lines.join('\n');
}

export async function sendMembersCsv(db, telegram, { chatId, now }) {
  const csv = await buildMembersCsv(db);
  const day = utcDay(now);
  const filename = `tracker-members-${day}.csv`;
  if (typeof telegram?.sendDocument !== 'function') {
    return { ok: false, errorCode: 0, retryAfter: null };
  }
  return telegram.sendDocument(chatId, filename, csv, {
    caption: `Members export ${day}. This file contains personal data; keep it private.`,
    mime: 'text/csv',
  });
}
