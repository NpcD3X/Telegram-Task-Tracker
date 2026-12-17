import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, JUNE } from './helpers/world.mjs';
import {
  ADMIN_ID, CHAT, SETTER_ID, messageUpdate, prepareSupergroup, telegramDate,
} from './helpers/updates.mjs';
import {
  exportChatId,
  exportFromUserId,
  exportMessageToBot,
  exportTopicId,
  flattenExportText,
  importTelegramExport,
} from '../tools/import-telegram-export.mjs';
import { processUpdate } from '../src/webhook.js';
import { parseOldScoreLine, verifyOldScores } from '../tools/verify-old-scores.mjs';
import { getMemberScore, getScoreRows } from '../src/scoring.js';
import { readSettings } from '../src/settings.js';

const UNIX = (day, time = '00:00:00') => String(Math.floor(Date.parse(`${day}T${time}Z`) / 1000));

function syntheticExport() {
  return {
    id: 1000000001,
    type: 'supergroup',
    name: 'Synthetic chat',
    messages: [
      {
        id: 1,
        type: 'message',
        date: '2026-06-01T09:00:00',
        date_unixtime: UNIX('2026-06-01', '09:00:00'),
        from: 'Synthetic setter',
        from_id: 'user900',
        forum_topic_id: 101,
        text: [{ type: 'link', text: 'https://x.com/setter/status/1' }],
      },
      {
        id: 2,
        type: 'message',
        date: '2026-06-02T09:00:00',
        date_unixtime: UNIX('2026-06-02', '09:00:00'),
        from_id: 'user900',
        forum_topic_id: 101,
        text: 'chat task https://t.me/setter/2',
      },
      {
        id: 3,
        type: 'message',
        date: '2026-06-03T09:00:00',
        date_unixtime: UNIX('2026-06-03', '09:00:00'),
        from_id: 'user900',
        forum_topic_id: 999,
        text: 'https://x.com/setter/status/3',
      },
      {
        id: 4,
        type: 'message',
        date: '2026-06-03T10:00:00',
        date_unixtime: UNIX('2026-06-03', '10:00:00'),
        from_id: 'user1001',
        forum_topic_id: 101,
        text: 'https://x.com/user_a/status/4',
      },
      {
        id: 5,
        type: 'message',
        date: '2026-06-04T09:00:00',
        date_unixtime: UNIX('2026-06-04', '09:00:00'),
        from_id: 'user900',
        forum_topic_id: 101,
        text: ['see ', { type: 'text_link', text: 'click', href: 'https://x.com/setter/status/9' }],
      },
      {
        id: 6,
        type: 'message',
        date: '2026-06-05T09:00:00',
        date_unixtime: UNIX('2026-06-05', '09:00:00'),
        from_id: 'user900',
        forum_topic_id: 101,
        media_type: 'photo',
        text: 'photo task https://t.me/c/1/6',
      },
      {
        id: 10,
        type: 'message',
        date: '2026-06-01T11:00:00',
        date_unixtime: UNIX('2026-06-01', '11:00:00'),
        from_id: 'user1001',
        forum_topic_id: 101,
        reply_to_message_id: 1,
        text: 'https://x.com/user_a/status/500',
      },
      {
        id: 11,
        type: 'message',
        date: '2026-06-01T11:05:00',
        date_unixtime: UNIX('2026-06-01', '11:05:00'),
        from_id: 'user1001',
        forum_topic_id: 101,
        reply_to_message_id: 10,
        text: 'https://x.com/user_a/status/501',
      },
      {
        id: 12,
        type: 'message',
        date: '2026-06-06T11:00:00',
        date_unixtime: UNIX('2026-06-06', '11:00:00'),
        from_id: 'user1002',
        forum_topic_id: 101,
        reply_to_message_id: 999,
        text: 'https://x.com/user_b/status/502',
      },
    ],
  };
}

test('export helpers flatten hidden links and convert ids and dates', () => {
  assert.equal(exportChatId({ id: 1000000001, type: 'supergroup' }), CHAT);
  assert.equal(exportChatId({ id: -1001000000001, type: 'supergroup' }), CHAT);
  const flat = flattenExportText(['a ', { type: 'link', text: 'https://x.com/a/status/1' }]);
  assert.equal(flat.text, 'a https://x.com/a/status/1');
  assert.equal(flat.entities[0].type, 'url');
  assert.equal(flat.entities[0].offset, 2);
  const hidden = exportMessageToBot({
    text: ['look ', { type: 'text_link', text: 'here', href: 'https://x.com/a/status/9' }],
  });
  assert.match(hidden.text, /look here/);
  assert.equal(hidden.entities[0].type, 'text_link');
  assert.equal(hidden.entities[0].url, 'https://x.com/a/status/9');
});

test('importing a synthetic Telegram Desktop export creates the same stored data', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(world);
    const summary = await importTelegramExport(world.adapter, syntheticExport(), {
      now: Date.parse('2026-06-10T00:00:00Z') / 1000,
    });
    assert.equal(summary.tasks, 4);
    assert.equal(summary.replies, 1);
    assert.equal(summary.orphans, 1);
    const tasks = await world.adapter.all('SELECT message_id, type FROM tasks ORDER BY message_id');
    assert.deepEqual(tasks.map((row) => [row.message_id, row.type]), [
      [1, 'X'], [2, 'CHAT'], [5, 'X'], [6, 'CHAT'],
    ]);
    const replies = await world.adapter.all('SELECT message_id, reply_to_message_id FROM replies ORDER BY message_id');
    assert.deepEqual(replies.map((row) => [row.message_id, row.reply_to_message_id]), [[10, 1], [12, 999]]);
    const score = await getMemberScore(world.adapter, {
      memberId: world.memberId('user_a'), ...JUNE, settings: await readSettings(world.adapter),
    });
    assert.equal(score.eligible, 4);
    assert.equal(score.counted, 1);
    assert.equal(score.x_eligible, 2);
    assert.equal(score.x_counted, 1);
  } finally {
    world.close();
  }
});

function snapshots(db) {
  return {
    tasks: db.prepare(
      `SELECT chat_id, message_id, topic_id, army_id, setter_id, posted_at, posted_day, type, voided_at, edited_at
       FROM tasks ORDER BY chat_id, message_id`,
    ).all(),
    replies: db.prepare(
      `SELECT chat_id, message_id, reply_to_message_id, sender_user_id, posted_at, posted_day, edited_at
       FROM replies ORDER BY chat_id, message_id`,
    ).all(),
    links: db.prepare(
      `SELECT chat_id, message_id, origin, identity, key, kind, url, link_time, link_day, link_month, removed_at
       FROM links ORDER BY chat_id, message_id, origin, identity`,
    ).all(),
  };
}

test('the importer and the webhook store the same rows for the same messages', async () => {
  const now = telegramDate('2026-06-10', '00:00:00');
  const importWorld = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  const hookWorld = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(importWorld);
    await prepareSupergroup(hookWorld);
    const data = syntheticExport();
    await importTelegramExport(importWorld.adapter, data, { now });

    const context = {
      settings: hookWorld.settings,
      supergroupChatId: CHAT,
      adminIds: [ADMIN_ID],
      now,
    };
    for (const message of data.messages) {
      const bot = exportMessageToBot(message);
      await processUpdate(hookWorld.adapter, messageUpdate({
        updateId: Number(message.id),
        messageId: Number(message.id),
        fromId: exportFromUserId(message),
        username: exportFromUserId(message) === SETTER_ID
          ? 'setter'
          : exportFromUserId(message) === 1001 ? 'user_a' : 'user_b',
        topicId: exportTopicId(message),
        date: Number(message.date_unixtime),
        text: bot.text,
        entities: bot.entities,
        replyTo: message.reply_to_message_id === undefined ? null : Number(message.reply_to_message_id),
      }), context);
    }

    assert.deepEqual(snapshots(hookWorld.db), snapshots(importWorld.db));
    const importRows = await getScoreRows(importWorld.adapter, {
      armyId: 1, ...JUNE, settings: importWorld.settings,
    });
    const hookRows = await getScoreRows(hookWorld.adapter, {
      armyId: 1, ...JUNE, settings: hookWorld.settings,
    });
    assert.deepEqual(hookRows, importRows);
  } finally {
    importWorld.close();
    hookWorld.close();
  }
});

test('import options set mappings, setters and the chat id; a second import is idempotent', async () => {
  const world = await makeWorld({ members: [] });
  try {
    const data = {
      id: 1000000002,
      type: 'supergroup',
      messages: [{
        id: 1,
        type: 'message',
        date_unixtime: UNIX('2026-06-01'),
        from_id: 'user901',
        forum_topic_id: 202,
        text: 'https://x.com/setter/status/1',
      }],
    };
    const summary = await importTelegramExport(world.adapter, data, {
      maps: [{ topicId: 202, armyName: 'Persian' }],
      setterIds: [901],
      now: UNIX('2026-06-02'),
    });
    assert.equal(summary.chatId, -1001000000002);
    assert.equal(summary.tasks, 1);
    const again = await importTelegramExport(world.adapter, data, {
      maps: [{ topicId: 202, armyName: 'Persian' }],
      setterIds: [901],
      now: UNIX('2026-06-03'),
    });
    assert.equal(again.tasks, 1);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 1);
    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'supergroup_chat_id'")).value, '-1001000000002');
  } finally {
    world.close();
  }
});

test('the importer skips malformed messages instead of dating them at 1970', async () => {
  const world = await makeWorld({ members: [] });
  try {
    const data = {
      id: 1000000003,
      type: 'supergroup',
      messages: [
        { id: 0, type: 'message', from_id: 'user901', forum_topic_id: 202, text: 'https://x.com/setter/status/1' },
        { id: 2, type: 'message', from_id: 'user901', forum_topic_id: 202, text: 'https://x.com/setter/status/2' },
      ],
    };
    const summary = await importTelegramExport(world.adapter, data, {
      maps: [{ topicId: 202, armyName: 'Persian' }],
      setterIds: [901],
      now: UNIX('2026-06-02'),
    });
    assert.equal(summary.tasks, 0);
    assert.equal(summary.skippedMalformed, 2);
  } finally {
    world.close();
  }
});

test('the verifier parses old lines and reports member and task differences', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
  });
  try {
    await prepareSupergroup(world);
    await importTelegramExport(world.adapter, syntheticExport(), {
      now: Date.parse('2026-06-10T00:00:00Z') / 1000,
    });
    const settings = await readSettings(world.adapter);
    const member = await world.adapter.get("SELECT id FROM members WHERE username = 'user_a'");
    const good = await verifyOldScores(world.adapter, '@user_a 1 0 4 25.0%', {
      armyId: 1, ...JUNE, settings, rangeLabel: '2026-06',
    });
    assert.equal(good.differences.length, 0);
    assert.match(good.lines.join('\n'), /OK @user_a/);

    const bad = await verifyOldScores(world.adapter, 'user_a 2 3 4 50.0%', {
      armyId: 1, ...JUNE, settings, rangeLabel: '2026-06',
    });
    assert.equal(bad.differences.length, 1);
    assert.match(bad.differences[0], /counted 1 vs old 2/);
    assert.match(bad.differences[0], /bonus 3/);
    assert.match(bad.lines.join('\n'), /task 2026-06-01 X/);
    assert.match(bad.lines.join('\n'), /missed/);

    const missing = await verifyOldScores(world.adapter, '@nobody 1 0 1 100.0%', {
      armyId: 1, ...JUNE, settings, rangeLabel: '2026-06',
    });
    assert.equal(missing.missing.length, 1);
    assert.match(missing.differences[0], /missing local member/);
  } finally {
    world.close();
  }
});

test('old score lines parse the documented shape and ignore junk', () => {
  assert.deepEqual(parseOldScoreLine('@user_a 38 0 41 92.7%'), {
    name: '@user_a', score: 38, bonus: 0, eligible: 41, percent: 92.7, raw: '@user_a 38 0 41 92.7%',
  });
  assert.equal(parseOldScoreLine(''), null);
  assert.equal(parseOldScoreLine('# comment'), null);
  assert.equal(parseOldScoreLine('not a score line'), null);
});
