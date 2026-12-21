// Telegram webhook handling: task detection, direct-reply detection, edits,
// anonymous senders, member linking, duplicate notices, and the
// failed-updates safety net.
//
// Every authenticated update is answered 200. An internal error stores the raw
// update in failed_updates and DMs the admins, so Telegram does not retry forever
// and nothing is silently lost.

import { extractLinks, isClassifiedKind } from './links.js';
import { linkOnSight, armyForTopic, findMemberByUserId } from './members.js';
import {
  reconcileNoticesForTask,
  reconcileNoticesForKeys,
  reconcileReplyNotice,
} from './notices.js';
import { enqueueAdminMessages, enqueueOutbox } from './outbox.js';
import { readSettings } from './settings.js';
import { appendAudit, displayName } from './scoring.js';
import { escapeHtml } from './telegram.js';
import {
  handlePrivateCommand, handleCallback, handleGroupTaskCommand, handleImportInput,
} from './commands.js';
import { buildPolicy, logActivity } from './admin.js';
import { storeReply, storeTask } from './store.js';

export const ANONYMOUS_ADMIN_ID = 1087968824;

export async function readSupergroupChatId(db) {
  const row = await db.get("SELECT value FROM settings WHERE key = 'supergroup_chat_id'");
  const value = Number(row?.value ?? '');
  return Number.isSafeInteger(value) && value < 0 ? value : null;
}

async function setState(db, key, value) {
  await db.run(
    `INSERT INTO bot_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, String(value)],
  );
}

function isAnonymous(message) {
  return Boolean(message.sender_chat) || message.from?.id === ANONYMOUS_ADMIN_ID;
}

async function warnAnonymous(db, { message, topicId, adminIds, now }) {
  if (adminIds.length === 0) return;
  const text = `Warning: A possible task in topic ${topicId} was ignored because the sender is anonymous. No task was recorded.`;
  await enqueueAdminMessages(db, adminIds, text, {
    dedupePrefix: `anon-warning:${message.chat.id}:${message.message_id}`,
    now,
  });
}

async function existingTask(db, message) {
  return db.get(
    'SELECT * FROM tasks WHERE chat_id = ? AND message_id = ?',
    [message.chat.id, message.message_id],
  );
}

async function handleTaskMessage(db, {
  message, edited, armyId, links, settings, now,
}) {
  const from = message.from;
  if (!from || from.is_bot) return false;
  const setter = await db.get('SELECT 1 AS ok FROM setters WHERE user_id = ?', [from.id]);
  if (!setter) return false;

  const before = await existingTask(db, message);
  const editedAt = message.edit_date ?? null;

  // A replayed edited_message with the same edit date has already been applied.
  if (edited && before && Number(before.edited_at ?? -1) === Number(editedAt ?? -2)) {
    return true;
  }
  if (links.length === 0 && !before) return false;

  const result = await storeTask(db, {
    chatId: message.chat.id,
    messageId: message.message_id,
    topicId: message.message_thread_id ?? 0,
    armyId,
    setterId: from.id,
    postedAt: message.date,
    links,
    editedAt,
    now,
  });

  if (edited) {
    await appendAudit(db, {
      actorUserId: from.id,
      action: 'edit_task',
      targetType: 'task',
      targetId: `${message.chat.id}:${message.message_id}`,
      reason: null,
      details: {
        type_before: before?.type ?? null,
        type_after: result.type,
      },
      at: now,
    });
    await reconcileNoticesForTask(db, {
      task: {
        chat_id: message.chat.id,
        message_id: message.message_id,
      },
      settings,
      now,
    });
  }
  return true;
}

async function handleReply(db, {
  message, edited, links, settings, now,
}) {
  const from = message.from;
  if (!from || from.is_bot) return false;
  if (isAnonymous(message)) return false;

  const existing = await db.get(
    'SELECT * FROM replies WHERE chat_id = ? AND message_id = ?',
    [message.chat.id, message.message_id],
  );
  const target = message.reply_to_message
    ? { message_id: message.reply_to_message.message_id }
    : existing
      ? { message_id: existing.reply_to_message_id }
      : null;
  if (!target) return false;

  const targetTask = await db.get(
    'SELECT * FROM tasks WHERE chat_id = ? AND message_id = ?',
    [message.chat.id, target.message_id],
  );

  // Forum quirk: a plain post's reply_to_message points at the topic root. Only a
  // stored task message is a completion, so ignore that shape.
  if (
    !targetTask &&
    message.message_thread_id &&
    target.message_id === message.message_thread_id
  ) {
    return false;
  }

  // A reply to another reply is never a completion. Do not store it as an orphan.
  if (!targetTask) {
    const targetReply = await db.get(
      'SELECT 1 AS ok FROM replies WHERE chat_id = ? AND message_id = ?',
      [message.chat.id, target.message_id],
    );
    if (targetReply) return false;
  }

  if (links.length === 0) {
    if (existing && edited) {
      await storeReply(db, {
        chatId: message.chat.id,
        messageId: message.message_id,
        replyToMessageId: target.message_id,
        senderUserId: from.id,
        postedAt: message.date,
        links: [],
        editedAt: message.edit_date ?? null,
        now,
      });
      if (targetTask) {
        await reconcileReplyNotice(db, {
          chatId: message.chat.id,
          messageId: message.message_id,
          settings,
          now,
        });
        const keys = await db.all(
          `SELECT key FROM links
           WHERE chat_id = ? AND message_id = ? AND origin = 'reply' AND key IS NOT NULL`,
          [message.chat.id, message.message_id],
        );
        await reconcileNoticesForKeys(db, {
          keys: keys.map((row) => row.key), settings, now,
        });
      }
    }
    return false;
  }

  if (!targetTask && !links.some((link) => isClassifiedKind(link.kind))) {
    return false;
  }

  await storeReply(db, {
    chatId: message.chat.id,
    messageId: message.message_id,
    replyToMessageId: target.message_id,
    senderUserId: from.id,
    postedAt: message.date,
    links,
    editedAt: message.edit_date ?? null,
    now,
  });

  if (targetTask) {
    await reconcileReplyNotice(db, {
      chatId: message.chat.id,
      messageId: message.message_id,
      settings,
      now,
    });
    if (edited) {
      const keys = await db.all(
        `SELECT key FROM links
         WHERE chat_id = ? AND message_id = ? AND origin = 'reply' AND key IS NOT NULL`,
        [message.chat.id, message.message_id],
      );
      await reconcileNoticesForKeys(db, {
        keys: keys.map((row) => row.key), settings, now,
      });
    }
  }
  return true;
}

/** Process one update. Throws on internal errors; the caller stores it. */
export async function processUpdate(db, update, {
  settings, supergroupChatId, adminIds = [], policy = null,
  now, telegram = null, retryFailed = null, sleep = null,
}) {
  if (!update || typeof update !== 'object') return { handled: false };

  if (update.callback_query) {
    await handleCallback(db, update.callback_query, {
      settings, adminIds, policy, now, telegram, retryFailed, supergroupChatId,
    });
    return { handled: true, kind: 'callback' };
  }

  const edited = Boolean(update.edited_message);
  const message = update.message ?? update.edited_message;
  if (!message) return { handled: false };

  const from = message.from;
  if (from && !message.sender_chat && from.username) {
    await linkOnSight(db, { userId: from.id, username: from.username });
  }

  if (message.chat?.type === 'private') {
    const importHandled = await handleImportInput(db, message, {
      settings, supergroupChatId, adminIds, policy, now, telegram, retryFailed, sleep,
    });
    if (importHandled) return { handled: true, kind: 'import' };
    const handled = await handlePrivateCommand(db, message, {
      settings, supergroupChatId, adminIds, policy, now, telegram, retryFailed, sleep,
    });
    return { handled, kind: 'private' };
  }

  if (!supergroupChatId || message.chat?.id !== supergroupChatId) {
    return { handled: false };
  }

  if (message.left_chat_member) {
    const left = await findMemberByUserId(db, message.left_chat_member.id);
    if (left && adminIds.length > 0) {
      await enqueueAdminMessages(db, adminIds, `${escapeHtml(displayName(left))} left the group. Remove from tracking?`, {
        dedupePrefix: `left-member:${message.chat.id}:${message.message_id}:${left.id}`,
        now,
        keyboard: [[{ text: 'Remove from tracking', callback_data: `x:${left.id}` }]],
      });
    }
    return { handled: true, kind: 'left_member' };
  }

  const topicId = message.message_thread_id ?? 0;
  const mapping = await armyForTopic(db, supergroupChatId, topicId);
  if (!mapping) return { handled: false };

  const links = extractLinks(message);

  if (isAnonymous(message)) {
    if (links.length > 0) {
      await warnAnonymous(db, { message, topicId, adminIds, now });
    }
    return { handled: true, kind: 'anonymous' };
  }

  const groupCommand = await handleGroupTaskCommand(db, message, {
    settings, supergroupChatId, adminIds, policy, now, telegram, retryFailed,
  });
  if (groupCommand) return { handled: true, kind: 'task_command' };

  const taskHandled = await handleTaskMessage(db, {
    message, edited, armyId: mapping.army_id, links, settings, now,
  });
  if (taskHandled) return { handled: true, kind: 'task' };

  const replyHandled = await handleReply(db, { message, edited, links, settings, now });
  if (replyHandled) return { handled: true, kind: 'reply' };

  return { handled: false };
}

async function saveFailedUpdate(db, raw, errorName, now) {
  if (typeof raw !== 'string') raw = '{}';
  const result = await db.run(
    `INSERT INTO failed_updates (update_json, received_at, last_error)
     VALUES (?, ?, ?)`,
    [raw, now, errorName],
  );
  await logActivity(db, {
    ts: now,
    kind: 'system',
    action: 'failed_update',
    outcome: 'error',
    reason: errorName,
  });
  return result.lastInsertRowid;
}

async function notifyFailedUpdate(db, adminIds, failedId, errorName, now) {
  if (adminIds.length === 0) return;
  const text = `Warning: An update failed and was saved for retry (failed update ${failedId}). Error type: ${escapeHtml(errorName)}.`;
  await enqueueAdminMessages(db, adminIds, text, {
    dedupePrefix: `failed-update:${failedId}`,
    now,
  });
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  let mismatch = left.length === right.length ? 0 : 1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    mismatch |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return mismatch === 0;
}

/**
 * Handle an authenticated webhook request.
 * `db` is an adapter, `telegram` is the outbox client. Never logs the token.
 */
export async function handleWebhookRequest(request, {
  db,
  webhookSecret,
  adminIds,
  policy = null,
  now,
  telegram = null,
}) {
  if (request.method !== 'POST') {
    return new Response('method not allowed', { status: 405 });
  }
  const provided = request.headers.get('x-telegram-bot-api-secret-token');
  if (!webhookSecret || !safeEqual(provided, webhookSecret)) {
    return new Response('unauthorized', { status: 401 });
  }

  const raw = await request.text();
  let update;
  try {
    update = JSON.parse(raw);
  } catch {
    try {
      const id = await saveFailedUpdate(db, raw, 'invalid_json', now);
      await notifyFailedUpdate(db, adminIds, id, 'invalid_json', now);
    } catch {
      return new Response('error', { status: 500 });
    }
    return new Response('ok', { status: 200 });
  }

  try {
    await setState(db, 'last_update_at', now);
    // A settings read failure must not silence admins. The gate gets an explicit
    // failed-switch policy; members stay silent, admins and the super admin reply.
    let settings = null;
    let settingsFailed = false;
    try {
      settings = await readSettings(db);
    } catch {
      settingsFailed = true;
    }
    const replyPolicy = buildPolicy({
      superAdminId: policy?.superAdminId ?? null,
      forceReplies: policy?.forceReplies === true,
      settings,
      settingsFailed,
    });
    const supergroupChatId = await readSupergroupChatId(db);
    await processUpdate(db, update, {
      settings, supergroupChatId, adminIds, policy: replyPolicy, now, telegram,
      retryFailed: (options = {}) => retryFailedUpdates(db, {
        settings, supergroupChatId, adminIds, policy: replyPolicy, now, telegram, ...options,
      }),
    });
    return new Response('ok', { status: 200 });
  } catch (error) {
    const name = error && error.name ? String(error.name) : 'Error';
    try {
      const id = await saveFailedUpdate(db, raw, name, now);
      await notifyFailedUpdate(db, adminIds, id, name, now);
    } catch {
      return new Response('error', { status: 500 });
    }
    return new Response('ok', { status: 200 });
  }
}

/** Replay failed updates. All task/reply/outbox writes are idempotent. */
export async function retryFailedUpdates(db, {
  settings, supergroupChatId, adminIds = [], policy = null, now, telegram = null, limit = 5,
}) {
  const rows = await db.all(
    `SELECT * FROM failed_updates
     WHERE resolved_at IS NULL
     ORDER BY received_at, id
     LIMIT ?`,
    [limit],
  );
  let succeeded = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const update = JSON.parse(row.update_json);
      await processUpdate(db, update, {
        settings, supergroupChatId, adminIds, policy, now, telegram,
        retryFailed: (options = {}) => retryFailedUpdates(db, {
          settings, supergroupChatId, adminIds, policy, now, telegram, ...options,
        }),
      });
      await db.run(
        'UPDATE failed_updates SET resolved_at = ?, retried_at = ? WHERE id = ?',
        [now, now, row.id],
      );
      succeeded += 1;
    } catch (error) {
      const name = error && error.name ? String(error.name) : 'Error';
      await db.run(
        'UPDATE failed_updates SET retried_at = ?, last_error = ? WHERE id = ?',
        [now, name, row.id],
      );
      failed += 1;
    }
  }
  return { tried: rows.length, succeeded, failed };
}
