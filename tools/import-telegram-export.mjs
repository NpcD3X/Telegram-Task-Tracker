// Telegram Desktop JSON export importer, for the owner to run locally.
//
// It uses the same parser, store functions, migrations and scoring as the bot.
// Synthetic fixtures only in the repository. An export contains the final state
// of each message, not its edit history or deleted messages; the local database is
// therefore an approximation of what the live bot saw.

import { readFileSync } from 'node:fs';
import { isClassifiedKind, extractLinks } from '../src/links.js';
import { mapArmyTopic } from '../src/members.js';
import { storeReply, storeTask } from '../src/store.js';
import { assertPrivatePath, openLocalDb, list, parseCli } from './lib.mjs';

/** Convert an export chat id to the Bot API supergroup id. */
export function exportChatId(data) {
  const id = Number(data.id);
  if (!Number.isSafeInteger(id)) return null;
  if (id < 0) return id;
  if (data.type === 'supergroup' || data.type === 'channel') {
    return Number(`-100${id}`);
  }
  return -id;
}

/**
 * Flatten an export text array and turn link/text_link objects into Bot API-style
 * entities with UTF-16 offsets. Export formats vary; unknown parts stay plain.
 */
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
    const hidden = typeof part.href === 'string'
      ? part.href
      : typeof part.url === 'string'
        ? part.url
        : null;
    if (part.type === 'link') {
      entities.push({
        type: 'url',
        offset: start,
        length: visible.length,
        ...(hidden && hidden !== visible ? { url: hidden } : {}),
      });
    } else {
      entities.push({
        type: 'text_link',
        offset: start,
        length: Math.max(visible.length, 1),
        url: hidden ?? visible,
      });
    }
  }
  return { text, entities };
}

/** Turn an export message into the message shape the real parser reads. */
export function exportMessageToBot(message) {
  const source = typeof message.text === 'string' || Array.isArray(message.text)
    ? message.text
    : message.caption;
  const flattened = flattenExportText(source);
  return {
    text: flattened.text,
    entities: flattened.entities,
    caption: undefined,
  };
}

export function exportFromUserId(message) {
  if (typeof message.from_id === 'number') return message.from_id;
  if (typeof message.from_id !== 'string') return null;
  const match = /^user(\d+)$/.exec(message.from_id);
  return match ? Number(match[1]) : null;
}

export function exportTopicId(message) {
  for (const key of ['forum_topic_id', 'topic_id', 'message_thread_id']) {
    if (message[key] !== undefined && message[key] !== null) {
      const value = Number(message[key]);
      if (Number.isSafeInteger(value)) return value;
    }
  }
  return 0;
}

export function exportTimestamp(message) {
  if (message.date_unixtime !== undefined && message.date_unixtime !== null) {
    const seconds = Number(message.date_unixtime);
    if (Number.isFinite(seconds)) return Math.floor(seconds);
  }
  if (typeof message.date === 'string') {
    const hasZone = /(?:Z|[+-]\d\d:\d\d)$/.test(message.date);
    const millis = Date.parse(hasZone ? message.date : `${message.date}Z`);
    if (Number.isFinite(millis)) return Math.floor(millis / 1000);
  }
  return null;
}

/** Pick the one chat to import from a single-chat or multi-chat export. */
export function pickExportChat(data, preferredChatId = null) {
  const chats = Array.isArray(data.messages)
    ? [data]
    : Array.isArray(data.chats?.list)
      ? data.chats.list
      : [];
  if (preferredChatId !== null) {
    return chats.find((chat) => exportChatId(chat) === preferredChatId) ?? null;
  }
  return chats.find((chat) => chat.type === 'supergroup' || chat.type === 'channel')
    ?? chats[0]
    ?? null;
}

async function resolveArmyByName(db, name) {
  return db.get('SELECT * FROM armies WHERE lower(name) = lower(?)', [name]);
}

/**
 * Import an export object. `db` is an adapter. Options:
 *  - chatId: force the Bot API chat id
 *  - maps: [{ topicId, armyName }]
 *  - setterIds: [id]
 *  - now
 */
export async function importTelegramExport(adapter, data, {
  chatId = null, maps = [], setterIds = [], now = Math.floor(Date.now() / 1000),
} = {}) {
  const chat = pickExportChat(data, chatId);
  if (!chat) throw new Error('no chat found in export');
  const botChatId = chatId ?? exportChatId(chat);
  if (!botChatId) throw new Error('chat id missing from export');

  await adapter.run(
    `INSERT INTO settings (key, value) VALUES ('supergroup_chat_id', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [String(botChatId)],
  );
  for (const setterId of setterIds) {
    await adapter.run(
      'INSERT OR IGNORE INTO setters (user_id, added_by, added_at) VALUES (?, 0, ?)',
      [Number(setterId), now],
    );
  }
  for (const mapping of maps) {
    const army = await resolveArmyByName(adapter, mapping.armyName);
    if (!army) throw new Error(`unknown Army ${mapping.armyName}`);
    await mapArmyTopic(adapter, {
      chatId: botChatId,
      topicId: Number(mapping.topicId),
      armyId: army.id,
      actorUserId: 0,
      now,
    });
  }

  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const tasks = new Map();
  const summary = {
    chatId: botChatId,
    messages: messages.length,
    tasks: 0,
    replies: 0,
    orphans: 0,
    skippedTopic: 0,
    skippedSender: 0,
    skippedNoLink: 0,
    skippedMalformed: 0,
  };

  // Tasks first, so replies can attach even when the export order is unusual.
  for (const message of messages) {
    if (message.type !== 'message') continue;
    const messageId = Number(message.id);
    const postedAt = exportTimestamp(message);
    if (!Number.isSafeInteger(messageId) || !Number.isSafeInteger(postedAt) || postedAt <= 0) {
      summary.skippedMalformed += 1;
      continue;
    }
    const fromId = exportFromUserId(message);
    if (!fromId) {
      summary.skippedSender += 1;
      continue;
    }
    const setter = await adapter.get('SELECT 1 AS ok FROM setters WHERE user_id = ?', [fromId]);
    if (!setter) {
      summary.skippedSender += 1;
      continue;
    }
    const topicId = exportTopicId(message);
    const mapping = await adapter.get(
      'SELECT army_id FROM army_topics WHERE chat_id = ? AND topic_id = ?',
      [botChatId, topicId],
    );
    if (!mapping) {
      summary.skippedTopic += 1;
      continue;
    }
    const links = extractLinks(exportMessageToBot(message));
    if (links.length === 0) {
      summary.skippedNoLink += 1;
      continue;
    }
    await storeTask(adapter, {
      chatId: botChatId,
      messageId,
      topicId,
      armyId: mapping.army_id,
      setterId: fromId,
      postedAt,
      links,
      editedAt: null,
      now,
    });
    tasks.set(messageId, mapping.army_id);
    summary.tasks += 1;
  }

  const replyIds = new Set();
  for (const message of messages) {
    if (message.type !== 'message') continue;
    const messageId = Number(message.id);
    const postedAt = exportTimestamp(message);
    if (!Number.isSafeInteger(messageId) || !Number.isSafeInteger(postedAt) || postedAt <= 0) {
      continue;
    }
    const replyTo = Number(message.reply_to_message_id);
    if (!Number.isSafeInteger(replyTo)) continue;
    const fromId = exportFromUserId(message);
    if (!fromId) continue;
    const topicId = exportTopicId(message);
    const links = extractLinks(exportMessageToBot(message));
    if (links.length === 0) continue;
    if (replyIds.has(messageId)) continue;

    const targetTask = tasks.has(replyTo);
    if (targetTask) {
      await storeReply(adapter, {
        chatId: botChatId,
        messageId,
        replyToMessageId: replyTo,
        senderUserId: fromId,
        postedAt,
        links,
        editedAt: null,
        now,
      });
      replyIds.add(messageId);
      summary.replies += 1;
      continue;
    }

    // Plain forum post pointing at the topic root is not an orphan reply.
    if (topicId && replyTo === topicId) continue;
    const targetReply = await adapter.get(
      'SELECT 1 AS ok FROM replies WHERE chat_id = ? AND message_id = ?',
      [botChatId, replyTo],
    );
    if (targetReply) continue;
    if (!links.some((link) => isClassifiedKind(link.kind))) continue;
    await storeReply(adapter, {
      chatId: botChatId,
      messageId,
      replyToMessageId: replyTo,
      senderUserId: fromId,
      postedAt,
      links,
      editedAt: null,
      now,
    });
    replyIds.add(messageId);
    summary.orphans += 1;
  }

  return summary;
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                        */
/* ------------------------------------------------------------------------- */

async function main() {
  const args = parseCli(process.argv.slice(2));
  if (!args.export || !args.db) {
    console.error('Usage: node tools/import-telegram-export.mjs --export result.json --db local.sqlite [--chat-id -100...] [--map topic=Army] [--setter id]');
    process.exitCode = 2;
    return;
  }
  assertPrivatePath(args.export, '--export');
  assertPrivatePath(args.db, '--db');
  const data = JSON.parse(readFileSync(args.export, 'utf8'));
  const { adapter, db } = openLocalDb(args.db);
  const maps = (await (async () => {
    const values = [];
    for (const item of list(args.map)) {
      const [topicId, ...rest] = String(item).split('=');
      values.push({ topicId, armyName: rest.join('=') });
    }
    return values;
  })());
  try {
    const summary = await importTelegramExport(adapter, data, {
      chatId: args['chat-id'] ? Number(args['chat-id']) : null,
      maps,
      setterIds: list(args.setter).map(Number),
      now: args.now ? Number(args.now) : Math.floor(Date.now() / 1000),
    });
    console.log(JSON.stringify(summary, null, 2));
    console.log(`Imported into ${args.db}. No real export is ever committed.`);
  } finally {
    db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`Import failed: ${error.message}`);
    process.exitCode = 1;
  });
}
