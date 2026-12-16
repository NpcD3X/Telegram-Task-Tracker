// Duplicate and wrong-type notices, and editing an old notice when the status
// changes. The bot never names who used a link first.

import { findMemberByUserId } from './members.js';
import { enqueueOutbox } from './outbox.js';
import {
  getReplyStatus,
  taskCompletedByAnyone,
  utcDay,
} from './scoring.js';

export const DUPLICATE_NOTICE_TEXT =
  '⚠️ Duplicate link: this link was already used earlier, so this reply does not count. Reply to the task again with a new link.';
export const COUNTED_NOTICE_TEXT = '✅ Updated: this reply now counts';
export const WRONG_TYPE_NOTICE_TEXT =
  '⚠️ Wrong link type: this task needs a different kind of link, so this reply does not count.';
export const COMBINED_NOTICE_TEXT =
  '⚠️ Duplicate links: these links were already used earlier, so these replies do not count. Reply to the task again with a new link.';

const STATUS_TEXT = {
  duplicate: DUPLICATE_NOTICE_TEXT,
  wrong_type: WRONG_TYPE_NOTICE_TEXT,
  counted: COUNTED_NOTICE_TEXT,
};

function noticeParams(chatId, messageId, topicId, text) {
  const params = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
  };
  if (topicId && topicId > 0) params.message_thread_id = topicId;
  return params;
}

async function memberForReply(db, userId) {
  if (!userId) return null;
  return findMemberByUserId(db, userId);
}

async function eligibleForTask(db, memberId, armyId, day) {
  const row = await db.get(
    `SELECT 1 AS ok FROM memberships
     WHERE member_id = ? AND army_id = ?
       AND active_from_day <= ?
       AND (active_to_day IS NULL OR active_to_day > ?)
     LIMIT 1`,
    [memberId, armyId, day, day],
  );
  return Boolean(row);
}

async function noticeRow(db, chatId, messageId) {
  return db.get(
    'SELECT * FROM notices WHERE reply_chat_id = ? AND reply_message_id = ?',
    [chatId, messageId],
  );
}

async function cancelPendingNotice(db, chatId, messageId) {
  const notice = await noticeRow(db, chatId, messageId);
  if (!notice || notice.notice_message_id !== null) return false;
  await db.run(
    `DELETE FROM outbox
     WHERE notice_reply_chat_id = ? AND notice_reply_message_id = ? AND sent_at IS NULL`,
    [chatId, messageId],
  );
  await db.run(
    'DELETE FROM notices WHERE reply_chat_id = ? AND reply_message_id = ?',
    [chatId, messageId],
  );
  return true;
}

async function insertNoticeRow(db, chatId, messageId, now) {
  const result = await db.run(
    `INSERT INTO notices (reply_chat_id, reply_message_id, status, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?)
     ON CONFLICT(reply_chat_id, reply_message_id) DO NOTHING`,
    [chatId, messageId, now, now],
  );
  return result.changes > 0;
}

async function recentNoticeCount(db, userId, now) {
  const row = await db.get(
    `SELECT COUNT(*) AS count
     FROM notices n
     JOIN replies r ON r.chat_id = n.reply_chat_id AND r.message_id = n.reply_message_id
     WHERE r.sender_user_id = ? AND n.created_at >= ?`,
    [userId, now - 60],
  );
  return Number(row?.count ?? 0);
}

/**
 * Send the one notice a reply deserves, if any. Returns a short status string.
 * Never names the earlier user.
 */
export async function maybeNotifyReply(db, {
  chatId, messageId, status, reply, task, settings, now,
}) {
  if (!settings.duplicate_notice_enabled && !settings.notify_wrong_type) return 'disabled';
  if (!reply || !task) return 'no_task';
  if (task.voided_at !== null || task.type === 'unrecognised') return 'no_task';

  const member = await memberForReply(db, reply.sender_user_id);
  if (!member) return 'non_member';
  if (!(await eligibleForTask(db, member.id, task.army_id, utcDay(task.posted_at)))) {
    return 'not_eligible';
  }

  const existing = await noticeRow(db, chatId, messageId);

  if (status === 'duplicate') {
    if (!settings.duplicate_notice_enabled) return 'disabled';
    if (existing) return 'exists';
    if (await taskCompletedByAnyone(db, {
      chatId: task.chat_id, messageId: task.message_id, settings,
    })) return 'task_done';

    await insertNoticeRow(db, chatId, messageId, now);
    const recent = await recentNoticeCount(db, reply.sender_user_id, now);

    if (recent >= 6) {
      const params = noticeParams(chatId, messageId, task.topic_id, COMBINED_NOTICE_TEXT);
      const minute = Math.floor(now / 60);
      const dedupeKey = `combined:${reply.sender_user_id}:${minute}`;
      const inserted = await enqueueOutbox(db, {
        params,
        dedupeKey,
        noticeReplyChatId: chatId,
        noticeReplyMessageId: messageId,
        noticeKind: 'combined',
        sendAfter: now,
        now,
      });
      if (!inserted) {
        await db.run(
          `UPDATE notices SET status = 'combined', updated_at = ?
           WHERE reply_chat_id = ? AND reply_message_id = ?`,
          [now, chatId, messageId],
        );
      }
      return 'combined';
    }

    await enqueueOutbox(db, {
      method: 'sendMessage',
      params: noticeParams(chatId, messageId, task.topic_id, DUPLICATE_NOTICE_TEXT),
      dedupeKey: `notice:${chatId}:${messageId}`,
      noticeReplyChatId: chatId,
      noticeReplyMessageId: messageId,
      noticeKind: 'duplicate',
      sendAfter: now,
      now,
    });
    return 'duplicate';
  }

  if (status === 'wrong_type') {
    if (!settings.notify_wrong_type) return 'wrong_type_silent';
    if (existing) return 'exists';
    if (await taskCompletedByAnyone(db, {
      chatId: task.chat_id, messageId: task.message_id, settings,
    })) return 'task_done';

    await insertNoticeRow(db, chatId, messageId, now);
    await enqueueOutbox(db, {
      method: 'sendMessage',
      params: noticeParams(chatId, messageId, task.topic_id, WRONG_TYPE_NOTICE_TEXT),
      dedupeKey: `notice:${chatId}:${messageId}`,
      noticeReplyChatId: chatId,
      noticeReplyMessageId: messageId,
      noticeKind: 'wrong_type',
      sendAfter: now,
      now,
    });
    return 'wrong_type';
  }

  return 'none';
}

/**
 * Recompute one reply and edit its existing notice if the status changed.
 * Called after a reply edit, a void/undo, or an override.
 */
export async function reconcileReplyNotice(db, {
  chatId, messageId, settings, now,
}) {
  const status = await getReplyStatus(db, { chatId, messageId, settings });
  if (status.status === 'none' || status.orphan) {
    await cancelPendingNotice(db, chatId, messageId);
    return 'none';
  }
  const notice = await noticeRow(db, chatId, messageId);
  const text = STATUS_TEXT[status.status];

  // A pending edit can be stale after a quick second edit. Drop it before deciding.
  await db.run(
    `DELETE FROM outbox
     WHERE method = 'editMessageText'
       AND notice_reply_chat_id = ? AND notice_reply_message_id = ? AND sent_at IS NULL`,
    [chatId, messageId],
  );

  if (status.status === 'counted') {
    if (!notice || notice.status === 'counted') return 'counted';
    if (notice.notice_message_id === null) {
      // The duplicate notice had not been sent yet: cancel it instead of sending
      // a now-wrong notice and then an edit.
      await db.run(
        `DELETE FROM outbox
         WHERE notice_reply_chat_id = ? AND notice_reply_message_id = ? AND sent_at IS NULL`,
        [chatId, messageId],
      );
      await db.run(
        `UPDATE notices SET status = 'counted', updated_at = ?
         WHERE reply_chat_id = ? AND reply_message_id = ?`,
        [now, chatId, messageId],
      );
      return 'counted_cancelled';
    }
    await enqueueOutbox(db, {
      method: 'editMessageText',
      params: {
        chat_id: notice.notice_chat_id,
        message_id: notice.notice_message_id,
        text,
        parse_mode: 'HTML',
      },
      dedupeKey: `notice-edit:${chatId}:${messageId}:counted:${notice.updated_at}`,
      noticeReplyChatId: chatId,
      noticeReplyMessageId: messageId,
      noticeKind: 'counted',
      sendAfter: now,
      now,
    });
    return 'edited_counted';
  }

  if (status.status === 'duplicate' || status.status === 'wrong_type') {
    if (!notice) {
      const task = status.reply
        ? await db.get(
          'SELECT * FROM tasks WHERE chat_id = ? AND message_id = ?',
          [chatId, status.reply.reply_to_message_id],
        )
        : null;
      return maybeNotifyReply(db, {
        chatId, messageId, status: status.status, reply: status.reply, task, settings, now,
      });
    }
    if (notice.notice_message_id !== null && notice.status === 'counted') {
      await enqueueOutbox(db, {
        method: 'editMessageText',
        params: {
          chat_id: notice.notice_chat_id,
          message_id: notice.notice_message_id,
          text,
          parse_mode: 'HTML',
        },
        dedupeKey: `notice-edit:${chatId}:${messageId}:${status.status}:${notice.updated_at}`,
        noticeReplyChatId: chatId,
        noticeReplyMessageId: messageId,
        noticeKind: status.status,
        sendAfter: now,
        now,
      });
      return `edited_${status.status}`;
    }
    return 'kept';
  }

  return 'kept';
}

/** Reconcile every notice whose reply has a link with one of these keys. */
export async function reconcileNoticesForKeys(db, { keys, settings, now }) {
  const unique = [...new Set(keys.filter(Boolean))].slice(0, 100);
  if (unique.length === 0) return 0;
  const marks = unique.map(() => '?').join(', ');
  const rows = await db.all(
    `SELECT DISTINCT n.reply_chat_id, n.reply_message_id
     FROM notices n
     JOIN links l ON l.chat_id = n.reply_chat_id AND l.message_id = n.reply_message_id
     WHERE l.origin = 'reply' AND l.key IN (${marks})`,
    unique,
  );
  for (const row of rows) {
    await reconcileReplyNotice(db, {
      chatId: row.reply_chat_id, messageId: row.reply_message_id, settings, now,
    });
  }
  return rows.length;
}

/** Reconcile notices after a task edit, void or undo. */
export async function reconcileNoticesForTask(db, { task, settings, now }) {
  const rows = await db.all(
    `SELECT key FROM links
     WHERE chat_id = ? AND message_id = ? AND origin = 'task' AND key IS NOT NULL
     UNION
     SELECT l.key FROM links l
     JOIN replies r ON r.chat_id = l.chat_id AND r.message_id = l.message_id
     WHERE r.chat_id = ? AND r.reply_to_message_id = ?
       AND l.origin = 'reply' AND l.key IS NOT NULL`,
    [task.chat_id, task.message_id, task.chat_id, task.message_id],
  );
  return reconcileNoticesForKeys(db, {
    keys: rows.map((row) => row.key), settings, now,
  });
}

/** Public status labels for admin lists. */
export const NOTICE_STATUS_LABELS = {
  pending: 'pending',
  duplicate: 'duplicate notice sent',
  counted: 'counts now',
  combined: 'combined notice',
  wrong_type: 'wrong type notice',
  failed: 'failed',
};
