// Cross-phase decisions: trial label only, and the outbox purge on a silence flip.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.mjs';
import { makeCtx } from './helpers/context.mjs';
import {
  ADMIN_ID, CHAT, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { enqueueOutbox } from '../src/outbox.js';
import { runCron } from '../src/cron.js';
import { fakeTelegram } from '../src/telegram.js';

const SUPER_ID = 900;
const MEMBER_ID = 1001;
const NOW = telegramDate('2026-06-20', '12:00:00');

async function worldWithMember() {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: MEMBER_ID, joinDay: '2026-06-01' }],
  });
  await prepareSupergroup(world);
  return world;
}

async function setSetting(world, key, value) {
  await world.adapter.run(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
}

async function press(world, data, { fromId = ADMIN_ID } = {}) {
  const ctx = await makeCtx(world, { now: NOW, superAdminId: SUPER_ID });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, {
    update_id: 12000 + before,
    callback_query: {
      id: `decision-cb-${before}`,
      from: { id: fromId },
      message: { message_id: 700, chat: { id: fromId, type: 'private' } },
      data,
    },
  }, ctx);
  const rows = await world.adapter.all('SELECT * FROM outbox WHERE id > ? ORDER BY id', [before]);
  const sent = rows.filter((row) => row.method === 'sendMessage').at(-1);
  const answer = rows.filter((row) => row.method === 'answerCallbackQuery').at(-1);
  return {
    text: sent ? JSON.parse(sent.params_json).text : null,
    params: sent ? JSON.parse(sent.params_json) : null,
    answer: answer ? JSON.parse(answer.params_json).text : null,
    rows,
  };
}

async function queueRows(world) {
  const rows = [
    ['member direct', 'cmd:member:1', MEMBER_ID, 'sendMessage'],
    ['admin direct', 'ad:admin:1', ADMIN_ID, 'sendMessage'],
    ['super direct', 'cmd:super:1', SUPER_ID, 'sendMessage'],
    ['admin alert', 'failed-update:1', ADMIN_ID, 'sendMessage'],
    ['digest alert', 'digest:2026-06-20:1', ADMIN_ID, 'sendMessage'],
    ['group post', 'notice:1', CHAT, 'sendMessage'],
  ];
  for (const [label, key, chatId, method] of rows) {
    await enqueueOutbox(world.adapter, {
      method,
      params: method === 'answerCallbackQuery'
        ? { callback_query_id: `cb-${key}` }
        : { chat_id: chatId, text: label },
      dedupeKey: key,
      sendAfter: 0,
      now: 0,
    });
  }
  await enqueueOutbox(world.adapter, {
    method: 'answerCallbackQuery',
    params: { callback_query_id: 'cb-synthetic' },
    dedupeKey: 'callback-answer:cb-synthetic',
    sendAfter: 0,
    now: 0,
  });
  await enqueueOutbox(world.adapter, {
    method: 'sendMessage',
    params: { chat_id: MEMBER_ID, text: 'already sent' },
    dedupeKey: 'cmd:member:sent',
    sendAfter: 0,
    now: 0,
  });
  await world.adapter.run("UPDATE outbox SET sent_at = 1 WHERE dedupe_key = 'cmd:member:sent'");
}

async function keys(world) {
  return (await world.adapter.all('SELECT dedupe_key FROM outbox ORDER BY id'))
    .map((row) => row.dedupe_key);
}

test('silencing members deletes their queued direct replies and callback answers only', async () => {
  const world = await worldWithMember();
  try {
    await setSetting(world, 'silent_members', 'false');
    await queueRows(world);
    const result = await press(world, 's:sm:true');
    assert.equal(result.answer, 'silent_members = true');
    const left = await keys(world);
    assert.ok(!left.includes('cmd:member:1'), 'member direct reply deleted');
    assert.ok(!left.includes('callback-answer:cb-synthetic'), 'callback answer deleted');
    assert.ok(left.includes('ad:admin:1'), 'admin direct reply kept');
    assert.ok(left.includes('cmd:super:1'), 'super admin reply kept');
    assert.ok(left.includes('failed-update:1'), 'admin alert kept');
    assert.ok(left.includes('digest:2026-06-20:1'), 'digest alert kept');
    assert.ok(left.includes('notice:1'), 'group post kept');
    assert.ok(left.includes('cmd:member:sent'), 'already-sent reply kept');
  } finally {
    world.close();
  }
});

test('silencing admins deletes their direct replies but never admin alerts', async () => {
  const world = await worldWithMember();
  try {
    await setSetting(world, 'silent_admins', 'false');
    await queueRows(world);
    const result = await press(world, 's:sa:true');
    assert.equal(result.answer, 'silent_admins = true');
    const left = await keys(world);
    assert.ok(!left.includes('ad:admin:1'), 'admin direct reply deleted');
    assert.ok(!left.includes('callback-answer:cb-synthetic'), 'callback answer deleted');
    assert.ok(left.includes('failed-update:1'), 'failed-update alert kept');
    assert.ok(left.includes('digest:2026-06-20:1'), 'digest alert kept');
    assert.ok(left.includes('cmd:super:1'), 'super admin reply kept');
    assert.ok(left.includes('notice:1'), 'group post kept');
  } finally {
    world.close();
  }
});

test('panic purges both roles but keeps the super admin, alerts and group posts', async () => {
  const world = await worldWithMember();
  try {
    await queueRows(world);
    const prompt = await press(world, 'ad:panic', { fromId: SUPER_ID });
    const yes = prompt.params.reply_markup.inline_keyboard.flat()
      .find((button) => button.callback_data.startsWith('ad:yes:'));
    assert.ok(yes);
    const token = yes.callback_data.slice('ad:yes:'.length);
    await press(world, `ad:yes:${token}`, { fromId: SUPER_ID });
    const left = await keys(world);
    assert.ok(!left.includes('cmd:member:1'));
    assert.ok(!left.includes('ad:admin:1'));
    assert.ok(!left.includes('callback-answer:cb-synthetic'));
    assert.ok(left.includes('cmd:super:1'));
    assert.ok(left.includes('failed-update:1'));
    assert.ok(left.includes('digest:2026-06-20:1'));
    assert.ok(left.includes('notice:1'));
  } finally {
    world.close();
  }
});

test('trial_mode is a label in /status and in the daily digest header', async () => {
  const world = await worldWithMember();
  try {
    await setSetting(world, 'trial_mode', 'true');
    const ctx = await makeCtx(world, { now: NOW, superAdminId: SUPER_ID });
    await processUpdate(world.adapter, privateUpdate({
      fromId: ADMIN_ID, username: 'synthetic', text: '/status', messageId: 500,
    }), ctx);
    const status = await world.adapter.get(
      "SELECT params_json FROM outbox WHERE method = 'sendMessage' AND params_json LIKE '%Trial mode%' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(status);
    assert.match(JSON.parse(status.params_json).text, /Trial mode: TRIAL/);

    await runCron(null, world.adapter, {
      telegram: fakeTelegram(),
      adminIds: [ADMIN_ID],
      now: telegramDate('2026-06-21', '00:05:00'),
      sleep: async () => {},
      deletedCheck: false,
    });
    const digest = await world.adapter.get(
      "SELECT params_json FROM outbox WHERE dedupe_key LIKE 'digest:%' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(digest);
    assert.match(JSON.parse(digest.params_json).text, /TRIAL — Yesterday/);
  } finally {
    world.close();
  }
});
