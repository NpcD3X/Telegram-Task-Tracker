// A tiny synthetic world for tests. No real names, ids or exports.

import { openTestDb } from './sqlite.mjs';
import { sqliteAdapter } from '../../src/db.js';
import { parseLink } from '../../src/links.js';
import { readSettings } from '../../src/settings.js';
import { addMember, linkOnSight } from '../../src/members.js';
import { storeReply, storeTask } from '../../src/store.js';

export function ts(day, time = '00:00:00') {
  return Math.floor(Date.parse(`${day}T${time}Z`) / 1000);
}

export function links(...raws) {
  return raws.flat().filter(Boolean).map((raw) => parseLink(raw));
}

export async function makeWorld({
  members = [],
  tasks = [],
  replies = [],
  settings = {},
} = {}) {
  const db = openTestDb();
  const adapter = sqliteAdapter(db);
  const now = ts('2026-06-01', '00:00:00');
  const byName = new Map();

  for (const key of Object.keys(settings)) {
    await adapter.run(
      `UPDATE settings SET value = ? WHERE key = ?`,
      [String(settings[key]), key],
    );
  }
  const currentSettings = await readSettings(adapter);

  for (const member of members) {
    const result = await addMember(adapter, {
      userId: member.userId ?? null,
      username: member.username ?? null,
      xUsername: member.xUsername ?? null,
      armyId: member.armyId ?? 1,
      joinDay: member.joinDay ?? '2026-06-01',
      actorUserId: 1,
      now,
    });
    if (member.username) byName.set(member.username.toLowerCase(), result.memberId);
    if (member.userId) byName.set(`id:${member.userId}`, result.memberId);
    if (member.linkAfter) {
      const linked = await linkOnSight(adapter, {
        userId: member.userId,
        username: member.username,
      });
      if (linked) byName.set(member.username?.toLowerCase() ?? '', linked.id);
    }
  }

  for (const task of tasks) {
    await storeTask(adapter, {
      chatId: task.chatId ?? -1001000000001,
      messageId: task.messageId,
      topicId: task.topicId ?? (task.armyId ?? 1) + 100,
      armyId: task.armyId ?? 1,
      setterId: task.setterId ?? 900,
      postedAt: task.postedAt ?? ts(task.day ?? '2026-06-01', task.time ?? '10:00:00'),
      links: task.links ?? links('https://x.com/setter/status/999'),
      editedAt: task.editedAt ?? null,
      now,
    });
  }

  for (const reply of replies) {
    await storeReply(adapter, {
      chatId: reply.chatId ?? -1001000000001,
      messageId: reply.messageId,
      replyToMessageId: reply.replyTo,
      senderUserId: reply.userId,
      postedAt: reply.postedAt ?? ts(reply.day ?? '2026-06-01', reply.time ?? '11:00:00'),
      links: reply.links ?? [],
      editedAt: reply.editedAt ?? null,
      now,
    });
  }

  return {
    db,
    adapter,
    settings: currentSettings,
    byName,
    memberId(name) {
      const id = byName.get(String(name).toLowerCase()) ?? byName.get(name);
      if (!id) throw new Error(`unknown synthetic member ${name}`);
      return id;
    },
    async addTask(task) {
      await storeTask(adapter, {
        chatId: task.chatId ?? -1001000000001,
        messageId: task.messageId,
        topicId: task.topicId ?? (task.armyId ?? 1) + 100,
        armyId: task.armyId ?? 1,
        setterId: task.setterId ?? 900,
        postedAt: task.postedAt ?? ts(task.day ?? '2026-06-01', task.time ?? '10:00:00'),
        links: task.links ?? links('https://x.com/setter/status/999'),
        editedAt: task.editedAt ?? null,
        now,
      });
    },
    async addReply(reply) {
      await storeReply(adapter, {
        chatId: reply.chatId ?? -1001000000001,
        messageId: reply.messageId,
        replyToMessageId: reply.replyTo,
        senderUserId: reply.userId,
        postedAt: reply.postedAt ?? ts(reply.day ?? '2026-06-01', reply.time ?? '11:00:00'),
        links: reply.links ?? [],
        editedAt: reply.editedAt ?? null,
        now,
      });
    },
    close() {
      db.close();
    },
  };
}

export const JUNE = { startDay: '2026-06-01', endDayExclusive: '2026-07-01' };
