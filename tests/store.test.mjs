import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE, ts } from './helpers/world.mjs';
import { purgeOldData, storeReply, storeTask } from '../src/store.js';
import {
  getMemberAudit,
  getMemberScore,
  getReplyStatus,
  listUnclassifiedReplies,
} from '../src/scoring.js';

const CHAT = -1001000000001;

test('storing the same task or reply twice is idempotent', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/50') },
    ],
  });
  try {
    await storeTask(world.adapter, {
      chatId: CHAT, messageId: 1, topicId: 101, armyId: 1, setterId: 900,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: links('https://x.com/setter/status/1'),
      now: ts('2026-06-05'),
    });
    await storeReply(world.adapter, {
      chatId: CHAT, messageId: 10, replyToMessageId: 1, senderUserId: 1001,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: links('https://x.com/a/status/50'),
      now: ts('2026-06-05'),
    });
    const counts = await world.adapter.get(
      `SELECT
        (SELECT COUNT(*) FROM tasks) AS tasks,
        (SELECT COUNT(*) FROM replies) AS replies,
        (SELECT COUNT(*) FROM links) AS links`,
    );
    assert.equal(counts.tasks, 1);
    assert.equal(counts.replies, 1);
    assert.equal(counts.links, 2);
    assert.equal((await getMemberScore(world.adapter, {
      memberId: world.memberId('bob'), ...JUNE, settings: world.settings,
    })).counted, 1);
  } finally {
    world.close();
  }
});

test('an edit that removes every task link keeps the task but marks it unrecognised', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    const result = await storeTask(world.adapter, {
      chatId: CHAT, messageId: 1, topicId: 101, armyId: 1, setterId: 900,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: [],
      editedAt: ts('2026-06-01', '11:00:00'),
      now: ts('2026-06-01', '11:00:00'),
    });
    assert.equal(result.type, 'unrecognised');
    const task = await world.adapter.get('SELECT * FROM tasks WHERE chat_id = ? AND message_id = 1', [CHAT]);
    assert.equal(task.type, 'unrecognised');
    assert.equal(task.posted_at, ts('2026-06-01', '10:00:00'));
    const removed = await world.adapter.all(
      `SELECT removed_at FROM links WHERE chat_id = ? AND message_id = 1 AND origin = 'task'`,
      [CHAT],
    );
    assert.equal(removed.length, 1);
    assert.equal(removed[0].removed_at, ts('2026-06-01', '11:00:00'));
  } finally {
    world.close();
  }
});

test('a link added by an earlier edit keeps its edit time on a later edit', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      {
        messageId: 45, replyTo: 1, userId: 1001, time: '10:00:00',
        links: links('https://x.com/a/status/100'),
      },
    ],
  });
  try {
    await storeReply(world.adapter, {
      chatId: CHAT, messageId: 45, replyToMessageId: 1, senderUserId: 1001,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: links('https://x.com/a/status/100', 'https://x.com/a/status/200'),
      editedAt: ts('2026-06-01', '12:00:00'),
      now: ts('2026-06-01', '12:00:00'),
    });
    await storeReply(world.adapter, {
      chatId: CHAT, messageId: 45, replyToMessageId: 1, senderUserId: 1001,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: links('https://x.com/a/status/100', 'https://x.com/a/status/200', 'https://x.com/a/status/300'),
      editedAt: ts('2026-06-01', '13:00:00'),
      now: ts('2026-06-01', '13:00:00'),
    });
    const rows = await world.adapter.all(
      `SELECT key, link_time FROM links
       WHERE chat_id = ? AND message_id = 45 AND origin = 'reply' ORDER BY key`,
      [CHAT],
    );
    assert.deepEqual(rows.map((row) => [row.key, row.link_time]), [
      ['x:100', ts('2026-06-01', '10:00:00')],
      ['x:200', ts('2026-06-01', '12:00:00')],
      ['x:300', ts('2026-06-01', '13:00:00')],
    ]);
  } finally {
    world.close();
  }
});

test('a reply first seen through an edit uses the edit date for its links', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    await storeReply(world.adapter, {
      chatId: CHAT, messageId: 46, replyToMessageId: 1, senderUserId: 1001,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: links('https://x.com/a/status/100'),
      editedAt: ts('2026-06-01', '12:00:00'),
      now: ts('2026-06-01', '12:00:00'),
    });
    const row = await world.adapter.get(
      `SELECT link_time FROM links WHERE chat_id = ? AND message_id = 46`,
      [CHAT],
    );
    assert.equal(row.link_time, ts('2026-06-01', '12:00:00'));
  } finally {
    world.close();
  }
});

test('an orphan reply is stored, purged after 30 days, and attaches to a later task', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-05-01' }],
    replies: [
      {
        messageId: 20, replyTo: 999, userId: 1001,
        postedAt: ts('2026-06-01', '11:00:00'),
        links: links('https://x.com/a/status/500'),
      },
    ],
  });
  try {
    const orphanStatus = await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 20, settings: world.settings,
    });
    assert.equal(orphanStatus.orphan, true);
    const before = await getMemberScore(world.adapter, {
      memberId: world.memberId('bob'), ...JUNE, settings: world.settings,
    });
    assert.equal(before.eligible, 0);

    await storeTask(world.adapter, {
      chatId: CHAT, messageId: 999, topicId: 101, armyId: 1, setterId: 900,
      postedAt: ts('2026-06-01', '09:00:00'),
      links: links('https://x.com/setter/status/999'),
      now: ts('2026-06-02'),
    });
    const after = await getMemberScore(world.adapter, {
      memberId: world.memberId('bob'), ...JUNE, settings: world.settings,
    });
    assert.equal(after.eligible, 1);
    assert.equal(after.counted, 1);
    const audit = await getMemberAudit(world.adapter, {
      memberId: world.memberId('bob'), ...JUNE, settings: world.settings,
    });
    assert.equal(audit[0].message_id, 999);
  } finally {
    world.close();
  }
});

test('purge removes orphan replies older than 30 days and old failed updates', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-05-01' }],
    replies: [
      {
        messageId: 30, replyTo: 999, userId: 1001,
        postedAt: ts('2026-05-01', '10:00:00'),
        links: links('https://x.com/a/status/500'),
      },
      {
        messageId: 31, replyTo: 998, userId: 1001,
        postedAt: ts('2026-05-20', '10:00:00'),
        links: links('https://x.com/a/status/501'),
      },
    ],
  });
  try {
    await world.adapter.run(
      `INSERT INTO failed_updates (update_json, received_at, last_error)
       VALUES ('{"update_id":1}', ?, 'test')`,
      [ts('2026-04-01')],
    );
    const purged = await purgeOldData(world.adapter, { now: ts('2026-06-15') });
    assert.equal(purged.orphans, 1);
    assert.equal(purged.failed, 1);
    const rows = await world.adapter.all('SELECT message_id FROM replies ORDER BY message_id');
    assert.deepEqual(rows.map((row) => row.message_id), [31]);
    const failed = await world.adapter.get('SELECT COUNT(*) AS count FROM failed_updates');
    assert.equal(failed.count, 0);
    await world.adapter.run(
      `INSERT INTO outbox (method, params_json, dedupe_key, send_after, sent_at, created_at)
       VALUES ('sendMessage', '{}', 'old-sent', 0, ?, 0)`,
      [ts('2026-04-01')],
    );
    await world.adapter.run(
      'INSERT INTO command_usage (user_id, window_minute, count) VALUES (1001, 1, 1)',
    );
    await purgeOldData(world.adapter, { now: ts('2026-06-15') });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM outbox')).count, 0);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM command_usage')).count, 0);
  } finally {
    world.close();
  }
});

test('reply edits can change a hidden text_link and re-time the new link', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    await storeReply(world.adapter, {
      chatId: CHAT, messageId: 40, replyToMessageId: 1, senderUserId: 1001,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: links('https://x.com/a/status/100'),
      now: ts('2026-06-01', '10:00:00'),
    });
    await storeReply(world.adapter, {
      chatId: CHAT, messageId: 40, replyToMessageId: 1, senderUserId: 1001,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: links('https://x.com/a/status/200'),
      editedAt: ts('2026-06-01', '12:00:00'),
      now: ts('2026-06-01', '12:00:00'),
    });
    const rows = await world.adapter.all(
      `SELECT key, removed_at, link_time FROM links
       WHERE chat_id = ? AND message_id = 40 AND origin = 'reply' ORDER BY key`,
      [CHAT],
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0].key, 'x:100');
    assert.equal(rows[0].removed_at, ts('2026-06-01', '12:00:00'));
    assert.equal(rows[1].key, 'x:200');
    assert.equal(rows[1].link_time, ts('2026-06-01', '12:00:00'));
  } finally {
    world.close();
  }
});

test('replies with only unknown hosts are listed as unclassified', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      {
        messageId: 50, replyTo: 1, userId: 1001,
        links: links('https://example.com/not-a-task'),
      },
    ],
  });
  try {
    const rows = await listUnclassifiedReplies(world.adapter);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].message_id, 50);
    const status = await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 50, settings: world.settings,
    });
    assert.equal(status.status, 'none');
  } finally {
    world.close();
  }
});
