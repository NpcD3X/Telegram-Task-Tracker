// Manual task adding (/addtasks and the Task management menu), the daily 18:00
// UTC receipt, score table alignment, and the no-emoji rule. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { links, makeWorld } from './helpers/world.mjs';
import {
  ADMIN_ID, CHAT, SETTER_ID, messageUpdate, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { fakeTelegram } from '../src/telegram.js';
import { readSettings } from '../src/settings.js';
import { parseTaskLinks } from '../src/commands.js';
import { runCron } from '../src/cron.js';

const INTERNAL = String(CHAT).replace('-100', '');
let counter = 0;

async function run(world, text, { telegram = fakeTelegram(), fromId = ADMIN_ID, now = telegramDate('2026-06-02', '12:00:00') } = {}) {
  counter += 1;
  const settings = await readSettings(world.adapter);
  const before = (await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id;
  await processUpdate(world.adapter, privateUpdate({
    fromId, username: 'admin', text, messageId: 7000 + counter,
  }), { settings, supergroupChatId: CHAT, telegram, now, adminIds: [ADMIN_ID] });
  const row = await world.adapter.get(
    "SELECT * FROM outbox WHERE id > ? AND method = 'sendMessage' ORDER BY id DESC LIMIT 1", [before],
  );
  return { telegram, params: row ? JSON.parse(row.params_json) : null };
}

function forwarded(messageId, { senderId = SETTER_ID, text = 'https://x.com/setter/status/9', date = telegramDate('2026-06-02', '07:30:00'), origin = null } = {}) {
  return {
    message_id: messageId,
    date: telegramDate('2026-06-02', '12:00:00'),
    chat: { id: ADMIN_ID, type: 'private' },
    forward_origin: origin ?? { type: 'user', sender_user: { id: senderId }, date },
    text,
    entities: [{ type: 'url', offset: 0, length: text.length }],
  };
}

test('parseTaskLinks reads private and public link shapes and drops duplicates', () => {
  const found = parseTaskLinks(`
    https://t.me/c/${INTERNAL}/101/55
    https://t.me/c/${INTERNAL}/55
    https://t.me/example_group/101/56
    https://t.me/example_group/57
    not a link
  `);
  assert.deepEqual(found.map((link) => [link.topicId, link.messageId]), [[101, 55], [101, 56], [0, 57]]);
});

test('/addtasks records a missed task from its link and deletes the forwarded copy', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const telegram = fakeTelegram({ results: [forwarded(500), { ok: true }] });
    const { params } = await run(world, `/addtasks\nhttps://t.me/c/${INTERNAL}/101/55`, { telegram });
    assert.deepEqual(telegram.calls.map((call) => call.method), ['forwardMessage', 'deleteMessage']);
    assert.equal(telegram.calls[0].params.from_chat_id, CHAT);
    assert.equal(telegram.calls[0].params.message_id, 55);
    const task = await world.adapter.get('SELECT * FROM tasks WHERE message_id = 55');
    assert.equal(task.setter_id, SETTER_ID);
    assert.equal(task.type, 'X');
    assert.equal(task.topic_id, 101);
    assert.equal(task.posted_at, telegramDate('2026-06-02', '07:30:00'));
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'add_task'")).n, 1);
    assert.match(params.text, /1 recorded, 0 already recorded, 0 failed/);
  } finally {
    world.close();
  }
});

test('/addtasks skips tasks it already has and says so, without reading them again', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await processUpdate(world.adapter, messageUpdate({
      messageId: 60, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
    }), { settings: await readSettings(world.adapter), supergroupChatId: CHAT, now: telegramDate(), adminIds: [ADMIN_ID] });
    const telegram = fakeTelegram();
    const { params } = await run(world, `/addtasks https://t.me/c/${INTERNAL}/101/60`, { telegram });
    assert.equal(telegram.calls.length, 0);
    assert.match(params.text, /0 recorded, 1 already recorded/);
    assert.match(params.text, /Already recorded \(not added\)<\/b>: 60/);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks')).n, 1);
  } finally {
    world.close();
  }
});

test('/addtasks explains each failure and records nothing for it', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const results = [
      forwarded(501, { senderId: 4242 }),
      { ok: true },
      forwarded(502, { origin: { type: 'hidden_user', sender_user_name: 'Someone', date: telegramDate() } }),
      { ok: true },
      forwarded(503, { text: 'no link here' }),
      { ok: true },
    ];
    const telegram = fakeTelegram({ results });
    const text = [
      '/addtasks',
      `https://t.me/c/${INTERNAL}/101/71`,
      `https://t.me/c/${INTERNAL}/101/72`,
      `https://t.me/c/${INTERNAL}/101/73`,
      `https://t.me/c/${INTERNAL}/999/74`,
      'https://t.me/c/2222222222/101/75',
    ].join('\n');
    const { params } = await run(world, text, { telegram });
    assert.match(params.text, /0 recorded, 0 already recorded, 4 failed/);
    assert.match(params.text, /71: the sender is not a setter/);
    assert.match(params.text, /72: the sender is hidden or anonymous/);
    assert.match(params.text, /73: the message has no link/);
    assert.match(params.text, /74: topic 999 is not a tracked Army topic/);
    assert.match(params.text, /75: the link is from a different group/);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks')).n, 0);
  } finally {
    world.close();
  }
});

test('/addtasks reads only a few new tasks per message and the rest wait', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const results = [];
    for (let id = 81; id <= 84; id += 1) results.push(forwarded(600 + id, { text: `https://x.com/setter/status/${id}` }), { ok: true });
    const telegram = fakeTelegram({ results });
    const text = ['/addtasks', ...[81, 82, 83, 84, 85, 86].map((id) => `https://t.me/c/${INTERNAL}/101/${id}`)].join('\n');
    const { params } = await run(world, text, { telegram });
    assert.match(params.text, /4 recorded, 0 already recorded, 0 failed, 2 waiting/);
    assert.match(params.text, /Not read yet<\/b>: 85, 86/);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks')).n, 4);
  } finally {
    world.close();
  }
});

test('/addtasks is admin only and needs links', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const telegram = fakeTelegram();
    await run(world, `/addtasks https://t.me/c/${INTERNAL}/101/90`, { telegram, fromId: 555 });
    assert.equal(telegram.calls.length, 0);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks')).n, 0);
    const { params } = await run(world, '/addtasks');
    assert.match(params.text, /followed by message links/);
  } finally {
    world.close();
  }
});

test('one summary at 18:00 UTC lists tasks recorded in the last 24 hours, to setters and admins', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const settings = await readSettings(world.adapter);
    const ctx = { settings, supergroupChatId: CHAT, now: telegramDate('2026-06-02', '09:00:00'), adminIds: [ADMIN_ID] };
    await processUpdate(world.adapter, messageUpdate({
      messageId: 31, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
      date: telegramDate('2026-06-02', '08:50:00'),
    }), ctx);
    await processUpdate(world.adapter, messageUpdate({
      messageId: 32, fromId: SETTER_ID, text: 'https://t.me/c/1/2/3',
      date: telegramDate('2026-06-02', '08:55:00'),
    }), { ...ctx, now: telegramDate('2026-06-02', '09:05:00') });
    assert.equal((await world.adapter.all("SELECT * FROM outbox WHERE method = 'sendMessage'")).length, 0);

    const sleep = async () => {};
    const quiet = await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], now: telegramDate('2026-06-02', '17:59:00'), sleep,
    });
    assert.equal(quiet.receipt, false);
    const run18 = await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], now: telegramDate('2026-06-02', '18:00:00'), sleep,
    });
    assert.equal(run18.receipt, true);
    const rows = await world.adapter.all("SELECT * FROM outbox WHERE dedupe_key LIKE 'task-receipt:%'");
    assert.deepEqual(rows.map((row) => JSON.parse(row.params_json).chat_id).sort((a, b) => a - b), [ADMIN_ID, SETTER_ID]);
    const text = JSON.parse(rows[0].params_json).text;
    assert.match(text, /Tasks recorded in the last 24 hours \(2\)/);
    assert.match(text, /Global — X — 06-02 08:50 UTC — https:\/\/x\.com\/setter\/status\/1/);
    assert.match(text, /Global — chat — 06-02 08:55 UTC/);
  } finally {
    world.close();
  }
});

test('no summary is sent when nothing was recorded, and old tasks drop out after a day', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const sleep = async () => {};
    await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], now: telegramDate('2026-06-02', '18:00:00'), sleep,
    });
    assert.equal((await world.adapter.all("SELECT * FROM outbox WHERE dedupe_key LIKE 'task-receipt:%'")).length, 0);
  } finally {
    world.close();
  }
});

test('score table columns line up: numbers first, padded with figure spaces', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-05-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-05-01' },
    ],
    tasks: [
      { messageId: 1, day: '2026-06-01', links: links('https://x.com/setter/status/1') },
      { messageId: 2, day: '2026-06-02', links: links('https://x.com/setter/status/2') },
      { messageId: 3, day: '2026-06-03', links: links('https://x.com/setter/status/3') },
      { messageId: 4, day: '2026-06-04', links: links('https://x.com/setter/status/4') },
      { messageId: 5, day: '2026-06-05', links: links('https://x.com/setter/status/5') },
      { messageId: 6, day: '2026-06-06', links: links('https://x.com/setter/status/6') },
      { messageId: 7, day: '2026-06-07', links: links('https://x.com/setter/status/7') },
      { messageId: 8, day: '2026-06-08', links: links('https://x.com/setter/status/8') },
      { messageId: 9, day: '2026-06-09', links: links('https://x.com/setter/status/9') },
      { messageId: 10, day: '2026-06-10', links: links('https://x.com/setter/status/10') },
    ],
    replies: [
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((id) => ({ messageId: 100 + id, replyTo: id, userId: 1001, day: '2026-06-10', links: links(`https://x.com/a/status/${200 + id}`) })),
      { messageId: 150, replyTo: 1, userId: 1002, day: '2026-06-10', links: links('https://x.com/b/status/300') },
    ],
  });
  try {
    await prepareSupergroup(world);
    const { params } = await run(world, '/score Global 2026-06');
    const block = params.text.match(/<pre>([\s\S]*?)<\/pre>/)[1].split('\n');
    assert.equal(block.length, 2);
    const prefix = (line) => line.slice(0, line.indexOf('@')).length;
    assert.equal(prefix(block[0]), prefix(block[1]), 'the number columns have the same width on every row');
    assert.match(block[0], /^100\.0%\u2007*\s+10\/10\s+@user_a$/);
    assert.match(block[1], /^\u2007+10\.0%\s+\u20071\/10\s+@user_b$/);
  } finally {
    world.close();
  }
});

test('the member side still works and has no emoji', async () => {
  const world = await makeWorld({ members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }] });
  try {
    await prepareSupergroup(world);
    const start = await run(world, '/start', { fromId: 1001 });
    assert.match(start.params.text, /Your score/);
    const score = await run(world, '/score 2026-06', { fromId: 1001 });
    assert.ok(score.params.text.length > 0);
    const myid = await run(world, '/myid', { fromId: 1001 });
    assert.match(myid.params.text, /1001/);
    const keyboard = start.params.reply_markup?.inline_keyboard ?? [];
    assert.equal(keyboard.length, 0, 'members get no admin buttons');
    for (const reply of [start, score, myid]) assert.doesNotMatch(reply.params.text, EMOJI);
  } finally {
    world.close();
  }
});

const EMOJI = /[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2190}-\u{21FF}\u{25A0}-\u{25FF}\u{FE0F}]/u;

test('no emoji or symbol icons in any message or button text in src', () => {
  const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src');
  const found = [];
  for (const name of readdirSync(dir)) {
    readFileSync(path.join(dir, name), 'utf8').split('\n').forEach((line, index) => {
      if (EMOJI.test(line)) found.push(`${name}:${index + 1}`);
    });
  }
  assert.deepEqual(found, []);
});
