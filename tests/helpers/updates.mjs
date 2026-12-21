// Synthetic Telegram updates only. Invented ids and names.

import { armyForTopic } from '../../src/members.js';
import { mapArmyTopic } from '../../src/members.js';
import { readSettings } from '../../src/settings.js';

export const CHAT = -1001000000001;
export const OTHER_CHAT = -1001000000002;
export const SETTER_ID = 900;
export const ADMIN_ID = 1;

export function telegramDate(day = '2026-06-01', time = '10:00:00') {
  return Math.floor(Date.parse(`${day}T${time}Z`) / 1000);
}

/**
 * A message update. `replyTo` is a message id; it becomes a reply_to_message with
 * the same chat id.
 */
export function messageUpdate({
  updateId = 1,
  messageId = 1,
  fromId = 1001,
  username = 'user_a',
  chatId = CHAT,
  chatType = 'supergroup',
  topicId = 101,
  date = telegramDate(),
  editDate = null,
  text = '',
  entities = null,
  caption = null,
  captionEntities = null,
  replyTo = null,
  replyToThreadRoot = false,
  senderChat = null,
  isBot = false,
  forwardFrom = null,
  leftMemberId = null,
  document = null,
} = {}) {
  const message = {
    message_id: messageId,
    date,
    chat: { id: chatId, type: chatType, title: 'Synthetic chat' },
    from: fromId === null ? undefined : {
      id: fromId,
      is_bot: isBot,
      first_name: 'Synthetic',
      username: username ?? undefined,
    },
  };
  if (chatType === 'supergroup') {
    message.is_topic_message = true;
    message.message_thread_id = topicId;
  }
  if (text) message.text = text;
  if (entities) message.entities = entities;
  if (caption) message.caption = caption;
  if (captionEntities) message.caption_entities = captionEntities;
  if (replyTo !== null) {
    message.reply_to_message = {
      message_id: replyTo,
      date,
      chat: { id: chatId, type: chatType },
    };
  }
  if (replyToThreadRoot && topicId) {
    message.reply_to_message = {
      message_id: topicId,
      date,
      chat: { id: chatId, type: chatType },
      forum_topic_created: { name: 'Synthetic topic', color: 0x123456 },
    };
  }
  if (senderChat) message.sender_chat = senderChat;
  if (leftMemberId !== null) message.left_chat_member = { id: leftMemberId, is_bot: false, first_name: 'Synthetic' };
  if (forwardFrom) message.forward_origin = { type: 'user', sender_user: { id: forwardFrom } };
  if (editDate !== null) message.edit_date = editDate;
  if (document) {
    message.document = {
      file_id: document.file_id ?? 'synthetic-file',
      file_name: document.file_name ?? 'synthetic.csv',
      file_size: document.file_size ?? 100,
      mime_type: document.mime_type ?? 'text/csv',
    };
  }
  return {
    update_id: updateId,
    ...(editDate !== null ? { edited_message: message } : { message }),
  };
}

export function privateUpdate({
  updateId = 1,
  messageId = 1,
  fromId = 1001,
  username = 'user_a',
  text = '/start',
  date = telegramDate(),
} = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date,
      chat: { id: fromId, type: 'private' },
      from: {
        id: fromId,
        is_bot: false,
        first_name: 'Synthetic',
        username: username ?? undefined,
      },
      text,
    },
  };
}

/** Configure the synthetic supergroup, topic, setters and settings. */
export async function prepareSupergroup(world, {
  chatId = CHAT,
  topicId = 101,
  armyId = 1,
  setterIds = [SETTER_ID],
  admins = [ADMIN_ID],
} = {}) {
  await world.adapter.run(
    "UPDATE settings SET value = ? WHERE key = 'supergroup_chat_id'",
    [String(chatId)],
  );
  await world.adapter.run(
    "DELETE FROM army_topics WHERE chat_id = ?",
    [chatId],
  );
  await mapArmyTopic(world.adapter, {
    chatId, topicId, armyId, actorUserId: ADMIN_ID, now: telegramDate(),
  });
  for (const userId of setterIds) {
    await world.adapter.run(
      'INSERT OR IGNORE INTO setters (user_id, added_by, added_at) VALUES (?, ?, ?)',
      [userId, ADMIN_ID, telegramDate()],
    );
  }
  world.settings = await readSettings(world.adapter);
  return { chatId, topicId, armyId, setterIds, admins };
}

export async function topicArmy(world, chatId = CHAT, topicId = 101) {
  return armyForTopic(world.adapter, chatId, topicId);
}
