// Whole-database JSON backup, sent to one admin through the outbox.
//
// This is the only data export. It is never written to the repository and never
// logged.

import { utcDay } from './scoring.js';

export const BACKUP_TABLES = [
  'settings',
  'armies',
  'army_topics',
  'setters',
  'members',
  'memberships',
  'tasks',
  'replies',
  'links',
  'notices',
  'duplicate_overrides',
  'reply_exclusions',
  'manual_completions',
  'outbox',
  'failed_updates',
  'audit_log',
  'bot_state',
  'command_usage',
];

export async function buildBackup(db, { now }) {
  const tables = {};
  for (const table of BACKUP_TABLES) {
    tables[table] = await db.all(`SELECT * FROM ${table}`);
  }
  return {
    format: 'telegram-task-tracker-backup',
    version: 1,
    generated_at: now,
    generated_day: utcDay(now),
    tables,
  };
}

/** Send the backup as a JSON document. Returns a Telegram-shaped result. */
export async function sendBackup(db, telegram, { chatId, now }) {
  const backup = await buildBackup(db, { now });
  const filename = `backup-${backup.generated_day}.json`;
  if (typeof telegram.sendDocument !== 'function') {
    return { ok: false, errorCode: 0, retryAfter: null };
  }
  return telegram.sendDocument(chatId, filename, JSON.stringify(backup, null, 2), {
    caption: `Backup ${backup.generated_day}`,
  });
}
