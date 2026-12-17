// Writing tasks and replies, including link reconciliation on edits.
//
// Link rows are never thrown away: a link removed by an edit gets removed_at and
// stops counting. Re-adding it gets a fresh link_time. That keeps first-use
// correct when webhooks arrive out of order.

import { classifyTask } from './links.js';
import { utcDay, utcMonth } from './scoring.js';

function identityOf(link) {
  return link.key ?? `url:${link.url}`;
}

async function syncLinks(db, {
  chatId,
  messageId,
  origin,
  links,
  messageTime,
  addedTime,
  isEdit,
}) {
  const existing = await db.all(
    `SELECT id, identity, removed_at, link_time FROM links
     WHERE chat_id = ? AND message_id = ? AND origin = ?`,
    [chatId, messageId, origin],
  );
  const byIdentity = new Map(existing.map((row) => [row.identity, row]));
  const seen = new Set();

  for (const link of links) {
    const identity = identityOf(link);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const row = byIdentity.get(identity);
    const linkTime = row && row.removed_at === null
      ? Number(row.link_time)
      : isEdit
        ? addedTime
        : messageTime;
    const day = utcDay(linkTime);
    const month = utcMonth(day);
    if (row) {
      await db.run(
        `UPDATE links
         SET removed_at = NULL, kind = ?, url = ?, link_time = ?, link_day = ?, link_month = ?
         WHERE id = ?`,
        [link.kind, link.url, linkTime, day, month, row.id],
      );
    } else {
      await db.run(
        `INSERT INTO links
          (chat_id, message_id, origin, identity, key, kind, url, link_time, link_day, link_month, removed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(chat_id, message_id, origin, identity)
         DO UPDATE SET removed_at = NULL, kind = excluded.kind, url = excluded.url,
                       link_time = excluded.link_time, link_day = excluded.link_day,
                       link_month = excluded.link_month`,
        [
          chatId, messageId, origin, identity, link.key, link.kind, link.url,
          linkTime, day, month,
        ],
      );
    }
  }

  for (const row of existing) {
    if (!seen.has(row.identity) && row.removed_at === null) {
      await db.run('UPDATE links SET removed_at = ? WHERE id = ?', [addedTime, row.id]);
    }
  }
}

/**
 * Insert or update a task. Idempotent on chat id + message id.
 * The task's posted day/army never change; an edit only re-reads type and links.
 */
export async function storeTask(db, {
  chatId,
  messageId,
  topicId,
  armyId,
  setterId,
  postedAt,
  links,
  editedAt = null,
  now,
}) {
  const existing = await db.get(
    'SELECT chat_id, message_id, posted_at FROM tasks WHERE chat_id = ? AND message_id = ?',
    [chatId, messageId],
  );
  const type = classifyTask(links);
  if (existing) {
    await db.run(
      `UPDATE tasks SET type = ?, edited_at = CASE WHEN ? IS NOT NULL THEN ? ELSE edited_at END
       WHERE chat_id = ? AND message_id = ?`,
      [type, editedAt, editedAt, chatId, messageId],
    );
  } else {
    await db.run(
      `INSERT INTO tasks
        (chat_id, message_id, topic_id, army_id, setter_id, posted_at, posted_day, type,
         voided_at, voided_by, void_reason, edited_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      [
        chatId, messageId, topicId, armyId, setterId, postedAt, utcDay(postedAt), type,
        editedAt, now,
      ],
    );
  }

  await syncLinks(db, {
    chatId,
    messageId,
    origin: 'task',
    links,
    messageTime: existing?.posted_at ?? postedAt,
    addedTime: editedAt ?? postedAt,
    isEdit: editedAt !== null,
  });

  return {
    inserted: !existing,
    edited: Boolean(existing) && editedAt !== null,
    type,
    postedAt: existing?.posted_at ?? postedAt,
  };
}

/**
 * Insert or update a reply that contains links. Idempotent on chat id + message id.
 * Returns `{inserted, edited, type}`; a new reply with no links is not stored.
 */
export async function storeReply(db, {
  chatId,
  messageId,
  replyToMessageId,
  senderUserId,
  postedAt,
  links,
  editedAt = null,
  now,
}) {
  const existing = await db.get(
    'SELECT chat_id, message_id FROM replies WHERE chat_id = ? AND message_id = ?',
    [chatId, messageId],
  );
  if (!existing && links.length === 0) {
    return { inserted: false, edited: false, type: 'none' };
  }
  if (existing) {
    await db.run(
      `UPDATE replies
       SET edited_at = CASE WHEN ? IS NOT NULL THEN ? ELSE edited_at END,
           sender_user_id = ?, reply_to_message_id = ?
       WHERE chat_id = ? AND message_id = ?`,
      [editedAt, editedAt, senderUserId, replyToMessageId, chatId, messageId],
    );
  } else {
    await db.run(
      `INSERT INTO replies
        (chat_id, message_id, reply_to_message_id, sender_user_id, posted_at, posted_day, edited_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [chatId, messageId, replyToMessageId, senderUserId, postedAt, utcDay(postedAt), editedAt],
    );
  }

  await syncLinks(db, {
    chatId,
    messageId,
    origin: 'reply',
    links,
    messageTime: postedAt,
    addedTime: editedAt ?? postedAt,
    isEdit: editedAt !== null,
  });

  return {
    inserted: !existing,
    edited: Boolean(existing) && editedAt !== null,
    type: classifyTask(links),
  };
}

/** Delete orphan replies older than 30 days, failed updates older than 14 days. */
export async function purgeOldData(db, { now, orphanDays = 30, failedDays = 14 }) {
  const orphanCutoff = now - orphanDays * 86400;
  const failedCutoff = now - failedDays * 86400;
  const orphans = await db.all(
    `SELECT r.chat_id, r.message_id FROM replies r
     WHERE r.posted_at < ?
       AND NOT EXISTS (
         SELECT 1 FROM tasks t
         WHERE t.chat_id = r.chat_id AND t.message_id = r.reply_to_message_id
       )
     LIMIT 500`,
    [orphanCutoff],
  );
  for (const row of orphans) {
    await db.run(
      `DELETE FROM outbox
       WHERE notice_reply_chat_id = ? AND notice_reply_message_id = ? AND sent_at IS NULL`,
      [row.chat_id, row.message_id],
    );
    await db.run('DELETE FROM notices WHERE reply_chat_id = ? AND reply_message_id = ?', [
      row.chat_id, row.message_id,
    ]);
    await db.run('DELETE FROM duplicate_overrides WHERE reply_chat_id = ? AND reply_message_id = ?', [
      row.chat_id, row.message_id,
    ]);
    await db.run('DELETE FROM reply_exclusions WHERE chat_id = ? AND message_id = ?', [
      row.chat_id, row.message_id,
    ]);
    await db.run('DELETE FROM links WHERE chat_id = ? AND message_id = ? AND origin = ?', [
      row.chat_id, row.message_id, 'reply',
    ]);
    await db.run('DELETE FROM replies WHERE chat_id = ? AND message_id = ?', [
      row.chat_id, row.message_id,
    ]);
  }
  const failed = await db.run(
    'DELETE FROM failed_updates WHERE received_at < ?',
    [failedCutoff],
  );
  const sent = await db.run(
    'DELETE FROM outbox WHERE sent_at IS NOT NULL AND sent_at < ?',
    [now - 7 * 86400],
  );
  const usage = await db.run(
    'DELETE FROM command_usage WHERE window_minute < ?',
    [Math.floor(now / 60) - 1440],
  );
  return {
    orphans: orphans.length,
    failed: failed.changes,
    sentOutbox: sent.changes,
    commandUsage: usage.changes,
  };
}
