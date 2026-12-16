import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE } from './helpers/world.mjs';
import {
  CHAT,
  ADMIN_ID,
  SETTER_ID,
  messageUpdate,
  prepareSupergroup,
  privateUpdate,
  telegramDate,
} from './helpers/updates.mjs';
import { processUpdate, ANONYMOUS_ADMIN_ID } from '../src/webhook.js';
import { getMemberScore, getScoreRows, undoVoidTask, voidTask } from '../src/scoring.js';
import { drainOutbox } from '../src/outbox.js';
import { fakeTelegram } from '../src/telegram.js';
import {
  COMBINED_NOTICE_TEXT,
  COUNTED_NOTICE_TEXT,
  DUPLICATE_NOTICE_TEXT,
  WRONG_TYPE_NOTICE_TEXT,
  reconcileNoticesForTask,
} from '../src/notices.js';
import { readSettings } from '../src/settings.js';
import { addMember, linkOnSight } from '../src/members.js';

async function deliver(world, update, { admins = [ADMIN_ID], now = telegramDate(), chatId = CHAT } = {}) {
  return processUpdate(world.adapter, update, {
    settings: world.settings,
    supergroupChatId: chatId,
    adminIds: admins,
    now,
  });
}

async function outbox(world) {
  return world.adapter.all('SELECT * FROM outbox ORDER BY id');
}

async function counts(world, name) {
  return getMemberScore(world.adapter, {
    memberId: world.memberId(name), ...JUNE, settings: world.settings,
  });
}

test('a setter task in a tracked topic is stored and the setter gets a receipt', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world, { armyId: 3, topicId: 101 });
    const result = await deliver(world, messageUpdate({
      messageId: 10,
      fromId: SETTER_ID,
      username: 'setter',
      text: 'new task https://x.com/setter/status/123',
      date: telegramDate('2026-06-01', '09:14:00'),
    }));
    assert.equal(result.kind, 'task');
    const task = await world.adapter.get(
      'SELECT * FROM tasks WHERE chat_id = ? AND message_id = 10', [CHAT],
    );
    assert.equal(task.army_id, 3);
    assert.equal(task.type, 'X');
    assert.equal(task.posted_day, '2026-06-01');
    const queued = await outbox(world);
    const receipt = queued.find((row) => row.dedupe_key?.startsWith('setter-receipt:'));
    assert.ok(receipt);
    const params = JSON.parse(receipt.params_json);
    assert.equal(params.chat_id, SETTER_ID);
    assert.equal(
      params.text,
      'Recorded: Persian Army, X task, 09:14 UTC, https://x.com/setter/status/123',
    );
  } finally {
    world.close();
  }
});

test('untracked topics, non-setters, no-link posts and bots are ignored', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    assert.equal((await deliver(world, messageUpdate({
      messageId: 11, fromId: SETTER_ID, topicId: 999, text: 'https://x.com/a/status/1',
    }))).handled, false);
    assert.equal((await deliver(world, messageUpdate({
      messageId: 12, fromId: 1001, username: 'user_a', text: 'https://x.com/a/status/1',
    }))).handled, false);
    assert.equal((await deliver(world, messageUpdate({
      messageId: 13, fromId: SETTER_ID, text: 'no link here',
    }))).handled, false);
    assert.equal((await deliver(world, messageUpdate({
      messageId: 14, fromId: SETTER_ID, text: 'https://x.com/a/status/1', isBot: true,
    }))).handled, false);
    const row = await world.adapter.get('SELECT COUNT(*) AS count FROM tasks');
    assert.equal(row.count, 0);
  } finally {
    world.close();
  }
});

test('caption links and forwarded setter posts count as tasks', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 20, fromId: SETTER_ID,
      caption: 'photo task https://t.me/c/1/2',
      date: telegramDate('2026-06-01', '10:00:00'),
    }));
    await deliver(world, messageUpdate({
      messageId: 21, fromId: SETTER_ID, forwardFrom: 555,
      text: 'https://x.com/a/status/9',
    }));
    const rows = await world.adapter.all('SELECT message_id, type FROM tasks ORDER BY message_id');
    assert.deepEqual(rows.map((row) => [row.message_id, row.type]), [[20, 'CHAT'], [21, 'X']]);
  } finally {
    world.close();
  }
});

test('anonymous senders are ignored and admins get one warning', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 30, fromId: 500, senderChat: { id: 500, type: 'channel' },
      text: 'https://x.com/a/status/1',
    }));
    await deliver(world, messageUpdate({
      messageId: 31, fromId: ANONYMOUS_ADMIN_ID,
      text: 'https://x.com/a/status/2',
    }));
    await deliver(world, messageUpdate({
      messageId: 30, fromId: 500, senderChat: { id: 500, type: 'channel' },
      text: 'https://x.com/a/status/1', editDate: telegramDate(),
    }));
    const tasks = await world.adapter.get('SELECT COUNT(*) AS count FROM tasks');
    assert.equal(tasks.count, 0);
    const queued = await outbox(world);
    assert.equal(queued.length, 2);
    for (const row of queued) {
      assert.equal(JSON.parse(row.params_json).chat_id, ADMIN_ID);
      assert.match(JSON.parse(row.params_json).text, /anonymous/);
    }
  } finally {
    world.close();
  }
});

test('a direct reply counts; a reply to a reply and the topic root do not', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 40, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 41, fromId: 1001, replyTo: 40, text: 'https://x.com/user_a/status/500',
    }));
    assert.equal((await counts(world, 'user_a')).counted, 1);

    await deliver(world, messageUpdate({
      messageId: 42, fromId: 1001, replyTo: 41, text: 'https://x.com/user_a/status/501',
    }));
    const nested = await world.adapter.get(
      'SELECT COUNT(*) AS count FROM replies WHERE message_id = 42',
    );
    assert.equal(nested.count, 0);

    await deliver(world, messageUpdate({
      messageId: 43, fromId: 1001, replyToThreadRoot: true,
      text: 'https://x.com/user_a/status/502',
    }));
    const root = await world.adapter.get(
      'SELECT COUNT(*) AS count FROM replies WHERE message_id = 43',
    );
    assert.equal(root.count, 0);
  } finally {
    world.close();
  }
});

test('a reply to an unknown message with a classified link is stored as an orphan', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 50, fromId: 1001, replyTo: 999,
      text: 'https://x.com/user_a/status/500',
    }));
    await deliver(world, messageUpdate({
      messageId: 51, fromId: 1001, replyTo: 998,
      text: 'https://example.com/not-classified',
    }));
    const rows = await world.adapter.all('SELECT message_id FROM replies ORDER BY message_id');
    assert.deepEqual(rows.map((row) => row.message_id), [50]);
  } finally {
    world.close();
  }
});

test('a duplicate reply gets one notice with reply_parameters and the topic', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 60, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 61, fromId: SETTER_ID, text: 'https://x.com/setter/status/20',
    }));
    await deliver(world, messageUpdate({
      messageId: 62, fromId: 1001, replyTo: 60, text: 'https://x.com/user_a/status/500',
    }));
    await deliver(world, messageUpdate({
      messageId: 63, fromId: 1002, replyTo: 61, text: 'https://x.com/user_b/status/500',
    }));
    const notices = await world.adapter.all('SELECT * FROM notices');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].reply_message_id, 63);
    assert.equal(notices[0].status, 'pending');
    const queued = await outbox(world);
    const notice = queued.find((row) => row.notice_kind === 'duplicate');
    assert.ok(notice);
    const params = JSON.parse(notice.params_json);
    assert.equal(params.chat_id, CHAT);
    assert.equal(params.message_thread_id, 101);
    assert.equal(params.reply_parameters.message_id, 63);
    assert.equal(params.text, DUPLICATE_NOTICE_TEXT);
    assert.equal(params.text.includes('user_a'), false);
  } finally {
    world.close();
  }
});

test('no notice for a non-member, a completed task or when notices are disabled', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 70, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 71, fromId: 1001, replyTo: 70, text: 'https://x.com/user_a/status/500',
    }));
    await deliver(world, messageUpdate({
      messageId: 72, fromId: 1002, replyTo: 70, text: 'https://x.com/user_b/status/500',
    }));
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM notices')).count, 0);

    await deliver(world, messageUpdate({
      messageId: 73, fromId: 1003, username: 'stranger', replyTo: 70,
      text: 'https://x.com/stranger/status/500',
    }));
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM notices')).count, 0);

    await world.adapter.run(
      "UPDATE settings SET value = 'false' WHERE key = 'duplicate_notice_enabled'",
    );
    world.settings = await readSettings(world.adapter);
    await deliver(world, messageUpdate({
      messageId: 74, fromId: SETTER_ID, text: 'https://x.com/setter/status/20',
    }));
    await deliver(world, messageUpdate({
      messageId: 75, fromId: 1001, replyTo: 74, text: 'https://x.com/user_a/status/501',
    }));
    await deliver(world, messageUpdate({
      messageId: 76, fromId: 1002, replyTo: 74, text: 'https://x.com/user_b/status/501',
    }));
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM notices')).count, 0);
  } finally {
    world.close();
  }
});

test('wrong-type notices only when the setting is on', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 80, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 81, fromId: 1001, replyTo: 80, text: 'https://t.me/c/1/2',
    }));
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM notices')).count, 0);
    await world.adapter.run("UPDATE settings SET value = 'true' WHERE key = 'notify_wrong_type'");
    world.settings = await readSettings(world.adapter);
    await deliver(world, messageUpdate({
      messageId: 82, fromId: SETTER_ID, text: 'https://x.com/setter/status/20',
    }));
    await deliver(world, messageUpdate({
      messageId: 83, fromId: 1001, replyTo: 82, text: 'https://t.me/c/1/3',
    }));
    const notice = await world.adapter.get('SELECT * FROM notices');
    assert.equal(notice.status, 'pending');
    const queued = await outbox(world);
    const row = queued.find((item) => item.notice_kind === 'wrong_type');
    assert.equal(JSON.parse(row.params_json).text, WRONG_TYPE_NOTICE_TEXT);
  } finally {
    world.close();
  }
});

test('more than five notices in a minute become one combined notice', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(world);
    const tasks = [];
    for (let index = 0; index < 7; index += 1) {
      tasks.push(messageUpdate({
        messageId: 100 + index, fromId: SETTER_ID,
        text: `https://x.com/setter/status/${100 + index}`,
        date: telegramDate('2026-06-01', '10:00:00'),
      }));
    }
    for (const update of tasks) await deliver(world, update);
    await deliver(world, messageUpdate({
      messageId: 200, fromId: 1001, replyTo: 100,
      text: 'https://x.com/user_a/status/500', date: telegramDate('2026-06-01', '11:00:00'),
    }));
    for (let index = 1; index < 7; index += 1) {
      await deliver(world, messageUpdate({
        messageId: 200 + index, fromId: 1002, replyTo: 100 + index,
        text: 'https://x.com/user_b/status/500',
        date: telegramDate('2026-06-01', '11:01:00'),
      }));
    }
    const queued = await outbox(world);
    const notices = queued.filter((row) => row.notice_kind === 'duplicate' || row.notice_kind === 'combined');
    assert.equal(notices.filter((row) => row.notice_kind === 'duplicate').length, 5);
    assert.equal(notices.filter((row) => row.notice_kind === 'combined').length, 1);
    assert.equal(
      JSON.parse(notices.find((row) => row.notice_kind === 'combined').params_json).text,
      COMBINED_NOTICE_TEXT,
    );
  } finally {
    world.close();
  }
});

test('a sent duplicate notice is edited to counted when the reply is fixed', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 300, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 301, fromId: SETTER_ID, text: 'https://x.com/setter/status/20',
    }));
    await deliver(world, messageUpdate({
      messageId: 302, fromId: 1001, replyTo: 300, text: 'https://x.com/user_a/status/500',
    }));
    await deliver(world, messageUpdate({
      messageId: 303, fromId: 1002, replyTo: 301, text: 'https://x.com/user_b/status/500',
    }));

    const telegram = fakeTelegram();
    const now = telegramDate('2026-06-01', '12:00:00');
    await drainOutbox(world.adapter, { telegram, now, budget: 20, sleep: async () => {} });
    const sent = await world.adapter.get('SELECT * FROM notices WHERE reply_message_id = 303');
    assert.equal(sent.status, 'duplicate');
    assert.ok(sent.notice_message_id);

    await deliver(world, messageUpdate({
      messageId: 303, fromId: 1002, replyTo: 301,
      text: 'https://x.com/user_b/status/500 https://x.com/user_b/status/501',
      editDate: telegramDate('2026-06-01', '12:05:00'),
    }));
    const edited = await world.adapter.get(
      "SELECT * FROM outbox WHERE method = 'editMessageText' AND sent_at IS NULL",
    );
    assert.ok(edited);
    const params = JSON.parse(edited.params_json);
    assert.equal(params.chat_id, CHAT);
    assert.equal(params.message_id, sent.notice_message_id);
    assert.equal(params.text, COUNTED_NOTICE_TEXT);

    await drainOutbox(world.adapter, { telegram, now: now + 60, budget: 20, sleep: async () => {} });
    const after = await world.adapter.get('SELECT * FROM notices WHERE reply_message_id = 303');
    assert.equal(after.status, 'counted');
  } finally {
    world.close();
  }
});

test('voiding the earlier use edits the old notice to counted', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 400, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 401, fromId: SETTER_ID, text: 'https://x.com/setter/status/20',
    }));
    await deliver(world, messageUpdate({
      messageId: 402, fromId: 1001, replyTo: 400, text: 'https://x.com/user_a/status/500',
    }));
    await deliver(world, messageUpdate({
      messageId: 403, fromId: 1002, replyTo: 401, text: 'https://x.com/user_b/status/500',
    }));
    const telegram = fakeTelegram();
    await drainOutbox(world.adapter, {
      telegram, now: telegramDate('2026-06-01', '12:00:00'), budget: 20, sleep: async () => {},
    });
    assert.equal((await world.adapter.get(
      'SELECT status FROM notices WHERE reply_message_id = 403',
    )).status, 'duplicate');

    await voidTask(world.adapter, {
      chatId: CHAT, messageId: 400, actorUserId: ADMIN_ID,
      reason: 'test', now: telegramDate('2026-06-01', '12:10:00'),
    });
    await reconcileNoticesForTask(world.adapter, {
      task: { chat_id: CHAT, message_id: 400 },
      settings: world.settings,
      now: telegramDate('2026-06-01', '12:10:00'),
    });
    const edit = await world.adapter.get(
      "SELECT * FROM outbox WHERE method = 'editMessageText' AND sent_at IS NULL",
    );
    assert.ok(edit);
    assert.equal(JSON.parse(edit.params_json).text, COUNTED_NOTICE_TEXT);

    await drainOutbox(world.adapter, {
      telegram, now: telegramDate('2026-06-01', '12:11:00'), budget: 20, sleep: async () => {},
    });
    assert.equal((await world.adapter.get(
      'SELECT status FROM notices WHERE reply_message_id = 403',
    )).status, 'counted');
  } finally {
    world.close();
  }
});

test('a retry after a partial write still sends the missing receipt, once', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const update = messageUpdate({
      messageId: 505, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
    });
    // Simulate a task row written before the receipt failed.
    await world.adapter.run(
      `INSERT INTO tasks (chat_id, message_id, topic_id, army_id, setter_id, posted_at, posted_day, type, created_at)
       VALUES (?, 505, 101, 1, ?, ?, '2026-06-01', 'X', ?)`,
      [CHAT, SETTER_ID, telegramDate('2026-06-01', '10:00:00'), telegramDate('2026-06-01')],
    );
    await deliver(world, update);
    const receipts = await world.adapter.all("SELECT * FROM outbox WHERE dedupe_key LIKE 'setter-receipt:%'");
    assert.equal(receipts.length, 1);
    await deliver(world, update);
    assert.equal((await world.adapter.all("SELECT * FROM outbox WHERE dedupe_key LIKE 'setter-receipt:%'")).length, 1);
  } finally {
    world.close();
  }
});

test('replaying the same task update is idempotent and sends one receipt', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const update = messageUpdate({
      messageId: 500, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
    });
    await deliver(world, update);
    await deliver(world, update);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 1);
    const receipts = await world.adapter.all("SELECT * FROM outbox WHERE dedupe_key LIKE 'setter-receipt:%'");
    assert.equal(receipts.length, 1);
  } finally {
    world.close();
  }
});

test('replaying the same task edit logs one edit', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 510, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
      date: telegramDate('2026-06-01', '10:00:00'),
    }));
    const edit = messageUpdate({
      messageId: 510, fromId: SETTER_ID, text: 'https://t.me/c/1/2',
      date: telegramDate('2026-06-01', '10:00:00'),
      editDate: telegramDate('2026-06-01', '11:00:00'),
    });
    await deliver(world, edit);
    await deliver(world, edit);
    const task = await world.adapter.get('SELECT type FROM tasks WHERE message_id = 510');
    assert.equal(task.type, 'CHAT');
    const audits = await world.adapter.all("SELECT * FROM audit_log WHERE action = 'edit_task'");
    assert.equal(audits.length, 1);
    const receipts = await world.adapter.all("SELECT * FROM outbox WHERE dedupe_key LIKE 'setter-receipt:%'");
    assert.equal(receipts.length, 1);
  } finally {
    world.close();
  }
});

test('member linking happens on a seen message and on /start', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await addMember(world.adapter, {
      username: 'user_a', armyId: 1, joinDay: '2026-06-01',
      actorUserId: ADMIN_ID, now: telegramDate(),
    });
    await deliver(world, messageUpdate({
      messageId: 600, fromId: 1001, username: 'user_a', text: 'hello',
    }));
    const linked = await world.adapter.get('SELECT * FROM members WHERE username = ?', ['user_a']);
    assert.equal(linked.user_id, 1001);

    await addMember(world.adapter, {
      username: 'user_b', armyId: 1, joinDay: '2026-06-01',
      actorUserId: ADMIN_ID, now: telegramDate(),
    });
    await deliver(world, privateUpdate({ fromId: 1002, username: 'user_b' }));
    const linkedB = await world.adapter.get('SELECT * FROM members WHERE username = ?', ['user_b']);
    assert.equal(linkedB.user_id, 1002);

    await linkOnSight(world.adapter, { userId: 1001, username: 'user_a_renamed' });
    const renamed = await world.adapter.get('SELECT username FROM members WHERE user_id = 1001');
    assert.equal(renamed.username, 'user_a_renamed');
  } finally {
    world.close();
  }
});

test('edited reply that adds a new link counts and a task edit changes the expected type', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 700, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 701, fromId: 1001, replyTo: 700,
      text: 'https://x.com/user_a/status/500', date: telegramDate('2026-06-01', '11:00:00'),
    }));
    await deliver(world, messageUpdate({
      messageId: 701, fromId: 1001, replyTo: 700,
      text: 'https://x.com/user_a/status/500 https://x.com/user_a/status/501',
      date: telegramDate('2026-06-01', '11:00:00'),
      editDate: telegramDate('2026-06-01', '11:10:00'),
    }));
    assert.equal((await counts(world, 'user_a')).counted, 1);

    await deliver(world, messageUpdate({
      messageId: 700, fromId: SETTER_ID,
      text: 'https://t.me/c/1/2',
      date: telegramDate('2026-06-01', '10:00:00'),
      editDate: telegramDate('2026-06-01', '11:20:00'),
    }));
    const task = await world.adapter.get('SELECT type FROM tasks WHERE message_id = 700');
    assert.equal(task.type, 'CHAT');
    assert.equal((await counts(world, 'user_a')).counted, 0);
  } finally {
    world.close();
  }
});

test('a voided task does not count and an undo restores it, through updates and actions', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 800, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 801, fromId: 1001, replyTo: 800, text: 'https://x.com/user_a/status/500',
    }));
    assert.equal((await counts(world, 'user_a')).counted, 1);
    await voidTask(world.adapter, {
      chatId: CHAT, messageId: 800, actorUserId: ADMIN_ID, reason: 'test',
      now: telegramDate('2026-06-01', '12:00:00'),
    });
    assert.equal((await counts(world, 'user_a')).eligible, 0);
    await undoVoidTask(world.adapter, {
      chatId: CHAT, messageId: 800, actorUserId: ADMIN_ID, reason: 'undo',
      now: telegramDate('2026-06-01', '12:01:00'),
    });
    assert.equal((await counts(world, 'user_a')).counted, 1);
  } finally {
    world.close();
  }
});

test('a member who left triggers an admin warning with a remove button', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 950, fromId: 500, username: null,
      text: '', leftMemberId: 1001,
    }));
    const queued = await world.adapter.get(
      "SELECT * FROM outbox WHERE dedupe_key LIKE 'left-member:%'",
    );
    assert.ok(queued);
    const params = JSON.parse(queued.params_json);
    assert.match(params.text, /left the group/);
    assert.match(params.reply_markup.inline_keyboard[0][0].callback_data, /^x:/);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 0);
  } finally {
    world.close();
  }
});

test('a reply edit that removes the earlier use edits another member notice', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(world);
    await deliver(world, messageUpdate({
      messageId: 960, fromId: SETTER_ID, text: 'https://x.com/setter/status/10',
    }));
    await deliver(world, messageUpdate({
      messageId: 961, fromId: SETTER_ID, text: 'https://x.com/setter/status/20',
    }));
    await deliver(world, messageUpdate({
      messageId: 962, fromId: 1001, replyTo: 960,
      text: 'https://x.com/user_a/status/500', date: telegramDate('2026-06-01', '11:00:00'),
    }));
    await deliver(world, messageUpdate({
      messageId: 963, fromId: 1002, replyTo: 961,
      text: 'https://x.com/user_b/status/500', date: telegramDate('2026-06-01', '11:01:00'),
    }));
    const telegram = fakeTelegram();
    await drainOutbox(world.adapter, {
      telegram, now: telegramDate('2026-06-01', '12:00:00'), budget: 20, sleep: async () => {},
    });
    assert.equal((await world.adapter.get(
      'SELECT status FROM notices WHERE reply_message_id = 963',
    )).status, 'duplicate');

    await deliver(world, messageUpdate({
      messageId: 962, fromId: 1001, replyTo: 960, text: 'done without a link',
      date: telegramDate('2026-06-01', '11:00:00'),
      editDate: telegramDate('2026-06-01', '12:05:00'),
    }));
    const edit = await world.adapter.get(
      "SELECT * FROM outbox WHERE method = 'editMessageText' AND sent_at IS NULL",
    );
    assert.ok(edit);
    assert.equal(JSON.parse(edit.params_json).text, COUNTED_NOTICE_TEXT);
  } finally {
    world.close();
  }
});

test('a task for an Army with no eligible member still records and receipts', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world, { armyId: 5 });
    await deliver(world, messageUpdate({
      messageId: 900, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
    }));
    const rows = await getScoreRows(world.adapter, { armyId: 5, ...JUNE, settings: world.settings });
    assert.deepEqual(rows, []);
    assert.equal((await outbox(world)).length, 1);
  } finally {
    world.close();
  }
});
