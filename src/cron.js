// One cron trigger, one dispatcher. Runs every minute.
//
// - outbox every minute (about one message per second, budgeted)
// - daily 00:05 UTC digest of yesterday's tasks, then a check for tasks deleted in Telegram
// - daily 00:10 UTC health check (webhook info and storage)
// - daily 18:00 UTC receipt: tasks recorded in the last 24 hours, to setters and admins
// - weekly Monday 00:30 UTC backup
// - daily 03:00 UTC purge of orphan replies and old failed updates

import {
  countUnsentOutbox,
  drainOutbox,
  enqueueAdminMessages,
  enqueueOutbox,
} from './outbox.js';
import { purgeOldData } from './store.js';
import { queueDailyTaskReceipt } from './receipts.js';
import { runDeletedCheck } from './probe.js';
import { logActivity, pruneActivity } from './admin.js';
import { readSettings } from './settings.js';
import { continueImportWork } from './import.js';
import { addDays, utcDay } from './scoring.js';
import { escapeHtml } from './telegram.js';

const FREE_DB_LIMIT = 500 * 1024 * 1024;
const WARN_DB = 350 * 1024 * 1024;

async function setState(db, key, value) {
  await db.run(
    `INSERT INTO bot_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, String(value)],
  );
}

async function getState(db, key) {
  const row = await db.get('SELECT value FROM bot_state WHERE key = ?', [key]);
  return row?.value ?? null;
}

async function digest(db, adminIds, now, { telegram = null, sleep = null, deletedCheck = false } = {}) {
  const yesterday = addDays(utcDay(now), -1);
  const rows = await db.all(
    `SELECT a.name, COUNT(*) AS count
     FROM tasks t JOIN armies a ON a.id = t.army_id
     WHERE t.posted_day = ? AND t.voided_at IS NULL
     GROUP BY a.name
     ORDER BY a.name`,
    [yesterday],
  );
  const lines = [];
  if (rows.length === 0) lines.push('No tasks recorded.');
  for (const row of rows) lines.push(`${escapeHtml(row.name)}: ${row.count}`);
  const settings = await readSettings(db).catch(() => null);
  const trial = settings?.trial_mode ? 'TRIAL — ' : '';
  await enqueueAdminMessages(db, adminIds, `<b>${trial}Yesterday — ${escapeHtml(yesterday)}</b>\n<pre>${lines.join('\n')}</pre>`, {
    dedupePrefix: `digest:${yesterday}:${adminIds.join('-')}`,
    now,
  });
  await setState(db, 'last_digest_at', now);
  await logActivity(db, {
    ts: now,
    kind: 'system',
    action: 'daily_digest',
    outcome: 'replied',
    reason: `${rows.length} armies`,
  });
  // Ask Telegram whether yesterday's tasks still exist. A failure here never stops the digest.
  if (deletedCheck && telegram?.call) {
    try {
      const result = await runDeletedCheck(db, telegram, { adminIds, now, sleep });
      await logActivity(db, {
        ts: now,
        kind: 'system',
        action: 'deleted_check',
        outcome: 'replied',
        reason: `checked ${result.checked}, missing ${result.missing.length}`,
      });
    } catch {
      // The count message above is already queued.
      await logActivity(db, {
        ts: now,
        kind: 'system',
        action: 'deleted_check',
        outcome: 'error',
        reason: 'deleted_check_failed',
      });
    }
  }
}

async function health(db, telegram, adminIds, now) {
  const issues = [];
  if (telegram?.call) {
    try {
      const info = await telegram.call('getWebhookInfo', {});
      if (info.ok) {
        const pending = Number(info.result?.pending_update_count ?? 0);
        const lastError = Boolean(info.result?.last_error_date);
        if (lastError) issues.push('webhook last_error is set');
        if (pending > 0) issues.push(`webhook has ${pending} pending updates`);
      } else {
        issues.push('webhook info is unavailable');
      }
    } catch {
      issues.push('webhook info is unavailable');
    }
  }

  let size = 0;
  try {
    size = await db.sizeBytes();
    await setState(db, 'db_size_bytes', size);
  } catch {
    size = Number((await getState(db, 'db_size_bytes')) ?? 0);
  }
  if (size >= WARN_DB) {
    issues.push(`database is at ${(size / (1024 * 1024)).toFixed(1)} MB, at or above 70% of the free 500 MB limit`);
    await setState(db, 'storage_warned', 'true');
  } else {
    await setState(db, 'storage_warned', 'false');
  }

  const unsent = await countUnsentOutbox(db);
  if (unsent > 50) issues.push(`${unsent} unsent outbox messages`);

  if (issues.length > 0 && adminIds.length > 0) {
    await enqueueAdminMessages(db, adminIds, `Health check:\n${issues.map((line) => `• ${escapeHtml(line)}`).join('\n')}`, {
      dedupePrefix: `health:${utcDay(now)}`,
      now,
    });
  }
  await setState(db, 'last_health_at', now);
  return { size, issues };
}

async function weeklyBackup(db, adminIds, now) {
  if (adminIds.length === 0) return;
  const day = utcDay(now);
  const date = new Date(`${day}T00:00:00Z`);
  const offset = (date.getUTCDay() + 6) % 7;
  const monday = addDays(day, -offset);
  await enqueueOutbox(db, {
    method: 'backup',
    params: { chat_id: adminIds[0] },
    dedupeKey: `backup:week:${monday}:${adminIds[0]}`,
    sendAfter: now,
    now,
  });
  await setState(db, 'last_backup_at', now);
}

/**
 * Run the minute dispatch. `sleep` is injectable for tests. Returns counts for
 * tests and diagnostics.
 */
export async function runCron(controller, db, {
  telegram = null,
  adminIds = [],
  superAdminId = null,
  now = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  deletedCheck = true,
} = {}) {
  const seconds = now ?? Math.floor((controller?.scheduledTime ?? Date.now()) / 1000);
  await setState(db, 'last_cron_at', seconds);
  const date = new Date(seconds * 1000);
  const hour = date.getUTCHours();
  const minute = date.getUTCMinutes();
  const weekday = date.getUTCDay();

  if (hour === 0 && minute === 5) {
    await digest(db, adminIds, seconds, { telegram, sleep, deletedCheck });
  }
  if (hour === 0 && minute === 10) {
    await health(db, telegram, adminIds, seconds);
  }
  if (hour === 18 && minute === 0) {
    await queueDailyTaskReceipt(db, { adminIds, now: seconds });
  }
  if (weekday === 1 && hour === 0 && minute === 30) {
    await weeklyBackup(db, adminIds, seconds);
  }
  let pruned = 0;
  if (hour === 3 && minute === 0) {
    await purgeOldData(db, { now: seconds });
    // Bounded: at most five batches of 200 per daily run, never one unbounded delete.
    const settings = await readSettings(db).catch(() => null);
    const days = Math.max(1, Number(settings?.log_retention_days ?? 30) || 30);
    for (let batch = 0; batch < 5; batch += 1) {
      const removed = await pruneActivity(db, { now: seconds, days, limit: 200 });
      pruned += removed;
      if (removed < 200) break;
    }
    await logActivity(db, {
      ts: seconds,
      kind: 'system',
      action: 'prune_activity',
      outcome: 'replied',
      reason: `${pruned} rows`,
    });
  }

  let importWork = null;
  try {
    importWork = await continueImportWork(db, {
      now: seconds, superAdminId,
    });
  } catch {
    // Import work never stops the rest of the cron.
  }

  const drained = await drainOutbox(db, {
    telegram,
    now: seconds,
    budget: 10,
    sleep,
  });
  return {
    at: seconds,
    digest: hour === 0 && minute === 5,
    health: hour === 0 && minute === 10,
    receipt: hour === 18 && minute === 0,
    backup: weekday === 1 && hour === 0 && minute === 30,
    purge: hour === 3 && minute === 0,
    pruned,
    importWork,
    drained,
  };
}

export { FREE_DB_LIMIT, WARN_DB };
