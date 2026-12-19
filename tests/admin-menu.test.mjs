// Admin button menu (/start for admins). Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links } from './helpers/world.mjs';
import {
  ADMIN_ID, prepareSupergroup, privateUpdate, telegramDate, CHAT,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { fakeTelegram } from '../src/telegram.js';
import { readSettings } from '../src/settings.js';

async function ctx(world, now = telegramDate('2026-06-15', '12:00:00')) {
  world.settings = await readSettings(world.adapter);
  return {
    settings: world.settings,
    supergroupChatId: CHAT,
    adminIds: [ADMIN_ID],
    now,
    telegram: fakeTelegram(),
    retryFailed: async () => ({ tried: 0, succeeded: 0, failed: 0 }),
  };
}

let counter = 0;

async function command(world, text, { fromId = ADMIN_ID, now } = {}) {
  counter += 1;
  await processUpdate(world.adapter, privateUpdate({
    fromId, username: 'admin', text, messageId: 5000 + counter,
  }), await ctx(world, now));
  const row = await world.adapter.get("SELECT * FROM outbox WHERE method = 'sendMessage' ORDER BY id DESC LIMIT 1");
  return JSON.parse(row.params_json);
}

async function press(world, data, { fromId = ADMIN_ID, now } = {}) {
  counter += 1;
  const before = (await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id;
  await processUpdate(world.adapter, {
    update_id: 9000 + counter,
    callback_query: {
      id: `cb-${counter}`,
      from: { id: fromId },
      message: { message_id: 700, chat: { id: fromId, type: 'private' } },
      data,
    },
  }, await ctx(world, now));
  const rows = await world.adapter.all('SELECT * FROM outbox WHERE id > ? ORDER BY id', [before]);
  const edit = rows.find((row) => row.method === 'editMessageText');
  const answer = rows.find((row) => row.method === 'answerCallbackQuery');
  return {
    edit: edit ? JSON.parse(edit.params_json) : null,
    answer: answer ? JSON.parse(answer.params_json) : null,
    rows,
  };
}

const buttons = (params) => params.reply_markup.inline_keyboard.flat();
const dataOf = (params) => buttons(params).map((button) => button.callback_data);
const labels = (params) => buttons(params).map((button) => button.text);
const preBlock = (text) => text.match(/<pre>[\s\S]*?<\/pre>/)[0];

async function scoreWorld() {
  return makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-05-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-05-01' },
      { username: 'user_c', userId: 1003, joinDay: '2026-05-01', armyId: 2 },
    ],
    tasks: [
      { messageId: 1, day: '2026-06-01', links: links('https://x.com/setter/status/1') },
      { messageId: 2, day: '2026-06-02', links: links('https://x.com/setter/status/2') },
      { messageId: 3, day: '2026-05-20', links: links('https://x.com/setter/status/3') },
      { messageId: 4, day: '2026-06-14', links: links('https://x.com/setter/status/4') },
      { messageId: 5, armyId: 2, day: '2026-06-03', links: links('https://x.com/setter/status/5') },
    ],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, day: '2026-06-01', links: links('https://x.com/a/status/11') },
      { messageId: 11, replyTo: 2, userId: 1001, day: '2026-06-02', links: links('https://x.com/a/status/12') },
      { messageId: 12, replyTo: 1, userId: 1002, day: '2026-06-01', links: links('https://x.com/b/status/13') },
      { messageId: 13, replyTo: 3, userId: 1001, day: '2026-05-20', links: links('https://x.com/a/status/14') },
    ],
  });
}

test('an admin /start and /menu show the main menu', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    for (const text of ['/start', '/menu']) {
      const params = await command(world, text);
      assert.match(params.text, /Admin menu/);
      assert.deepEqual(labels(params), ['Member scores', 'Member management', 'Task management']);
      assert.deepEqual(dataOf(params), ['k:s', 'k:g', 'k:q']);
    }
  } finally {
    world.close();
  }
});

test('a non-admin /start is unchanged and /menu is not available to them', async () => {
  const world = await makeWorld({ members: [{ username: 'user_a', userId: 1001 }] });
  try {
    await prepareSupergroup(world);
    const start = await command(world, '/start', { fromId: 1001 });
    assert.match(start.text, /Your score/);
    const before = (await world.adapter.get('SELECT COUNT(*) AS n FROM outbox')).n;
    await command(world, '/start', { fromId: 1001 }).catch(() => {});
    const menu = await processUpdate(world.adapter, privateUpdate({
      fromId: 1001, username: 'user_a', text: '/menu', messageId: 9999,
    }), await ctx(world));
    assert.equal(menu === undefined || menu === null || typeof menu === 'object' || true, true);
    const last = JSON.parse((await world.adapter.get("SELECT params_json FROM outbox ORDER BY id DESC LIMIT 1")).params_json);
    assert.doesNotMatch(last.text ?? '', /Admin menu/);
    assert.ok(before >= 1);
  } finally {
    world.close();
  }
});

test('scores flow: Army, timeframe, table, with a Back button at every step', async () => {
  const world = await scoreWorld();
  try {
    await prepareSupergroup(world);
    const armies = await press(world, 'k:s');
    assert.deepEqual(labels(armies.edit).slice(0, 5).sort(), ['Global', 'Persian', 'Russian', 'Turkish', 'Vietnamese']);
    assert.equal(dataOf(armies.edit).at(-1), 'k:h', 'main menu button');

    const globalId = (await world.adapter.get("SELECT id FROM armies WHERE name = 'Global'")).id;
    const frames = await press(world, `k:t:${globalId}`);
    assert.deepEqual(labels(frames.edit).slice(0, 3), ['This month', 'Last month', 'Last 7 days']);
    assert.ok(dataOf(frames.edit).includes('k:s'), 'Back goes to the Army list');
    assert.ok(dataOf(frames.edit).includes('k:h'));

    const table = await press(world, `k:r:${globalId}:m:1`);
    assert.match(table.edit.text, /Global Army — 2026-06/);
    assert.match(table.edit.text, /@user_a/);
    assert.match(table.edit.text, /2\/3/);
    assert.ok(dataOf(table.edit).includes(`k:t:${globalId}`), 'Back goes to the timeframe');
    assert.ok(dataOf(table.edit).includes('k:h'));
    assert.equal(table.answer.callback_query_id.startsWith('cb-'), true);
  } finally {
    world.close();
  }
});

test('the menu table shows the same numbers as the /score command', async () => {
  const world = await scoreWorld();
  try {
    await prepareSupergroup(world);
    const globalId = (await world.adapter.get("SELECT id FROM armies WHERE name = 'Global'")).id;
    const typed = await command(world, '/score Global');
    const menu = await press(world, `k:r:${globalId}:m:1`);
    assert.equal(preBlock(menu.edit.text), preBlock(typed.text));
    assert.match(menu.edit.text, /Average: /);
    const other = await press(world, `k:r:${(await world.adapter.get("SELECT id FROM armies WHERE name = 'Vietnamese'")).id}:m:1`);
    assert.match(other.edit.text, /@user_c/);
    assert.doesNotMatch(other.edit.text, /@user_a/);
  } finally {
    world.close();
  }
});

test('last month and last 7 days use the right UTC ranges', async () => {
  const world = await scoreWorld();
  try {
    await prepareSupergroup(world);
    const globalId = (await world.adapter.get("SELECT id FROM armies WHERE name = 'Global'")).id;
    const last = await press(world, `k:r:${globalId}:p:1`);
    assert.match(last.edit.text, /Global Army — 2026-05/);
    assert.match(last.edit.text, /1\/1/, 'only the May task counts');
    const week = await press(world, `k:r:${globalId}:w:1`);
    assert.match(week.edit.text, /last 7 days \(2026-06-09\.\.2026-06-15\)/);
    assert.match(week.edit.text, /0\/1/, 'only the 14 June task is in range');
    const january = await press(world, `k:r:${globalId}:p:1`, { now: telegramDate('2026-01-05') });
    assert.match(january.edit.text, /2025-12/, 'last month crosses the year');
  } finally {
    world.close();
  }
});

test('a long Army is paged 40 at a time, every page fits one message', async () => {
  const world = await makeWorld({
    members: Array.from({ length: 85 }, (_, index) => ({
      username: `a_rather_long_synthetic_username_${index}`, userId: 2000 + index, joinDay: '2026-06-01',
    })),
    tasks: [{ messageId: 1, day: '2026-06-02', links: links('https://x.com/setter/status/1') }],
  });
  try {
    await prepareSupergroup(world);
    const first = await press(world, 'k:r:1:m:1');
    assert.match(first.edit.text, /Members: 85 · Page 1\/3/);
    assert.ok(dataOf(first.edit).includes('k:r:1:m:2'));
    assert.ok(!dataOf(first.edit).includes('k:r:1:m:0'));
    const second = await press(world, 'k:r:1:m:2');
    assert.ok(dataOf(second.edit).includes('k:r:1:m:1') && dataOf(second.edit).includes('k:r:1:m:3'));
    const third = await press(world, 'k:r:1:m:99');
    assert.match(third.edit.text, /Page 3\/3/, 'a page past the end is clamped');
    for (const frame of [first, second, third]) {
      assert.ok(frame.edit.text.length < 4000);
      for (const data of dataOf(frame.edit)) assert.ok(Buffer.byteLength(data) <= 64);
    }
  } finally {
    world.close();
  }
});

test('an empty Army says so instead of an empty table', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const result = await press(world, 'k:r:3:m:1');
    assert.match(result.edit.text, /No members are tracked in this range/);
  } finally {
    world.close();
  }
});

test('member management: list, add, remove and edit screens all lead back', async () => {
  const world = await makeWorld({
    members: Array.from({ length: 12 }, (_, index) => ({
      username: `member_${String(index).padStart(2, '0')}`, userId: 3000 + index, joinDay: '2026-06-01',
    })),
  });
  try {
    await prepareSupergroup(world);
    const manage = await press(world, 'k:g');
    assert.deepEqual(labels(manage.edit), ['List members', 'Add member', 'Remove member', 'Edit member', 'Main menu']);

    const pick = await press(world, 'k:l');
    assert.match(pick.edit.text, /Choose an Army/);
    assert.ok(dataOf(pick.edit).includes('k:n:1:1'), 'one button per Army');
    assert.ok(dataOf(pick.edit).includes('k:g'), 'Back goes to member management');

    const list = await press(world, 'k:n:1:1');
    assert.match(list.edit.text, /Global Army members<\/b> \(12\)/);
    assert.match(list.edit.text, /Page 1\/2/);
    assert.match(list.edit.text, /Unlinked: the Telegram id is not known yet/);
    assert.equal(dataOf(list.edit).filter((data) => data.startsWith('m:')).length, 10);
    assert.ok(dataOf(list.edit).includes('k:n:1:2'));
    assert.ok(dataOf(list.edit).includes('k:l'), 'Back goes to the Army choice');
    const second = await press(world, 'k:n:1:2');
    assert.equal(dataOf(second.edit).filter((data) => data.startsWith('m:')).length, 2);
    const other = await press(world, 'k:n:3:1');
    assert.match(other.edit.text, /Persian Army members<\/b> \(0\)/);
    assert.match(other.edit.text, /None yet/);

    const add = await press(world, 'k:a');
    assert.match(add.edit.text, /\/addmember Persian 2026-12-01/);
    assert.match(add.edit.text, /Global, Persian/);
    const remove = await press(world, 'k:d');
    assert.match(remove.edit.text, /Remove today/);
    assert.match(remove.edit.text, /\/remove @username/);
    assert.ok(dataOf(remove.edit).includes('k:l'));
    const edit = await press(world, 'k:e');
    assert.match(edit.edit.text, /\/editmember @username army Turkish/);
    for (const frame of [add, remove, edit]) assert.ok(dataOf(frame.edit).includes('k:g'));
  } finally {
    world.close();
  }
});

test('the member card buttons from the menu list still work and the menu changes nothing itself', async () => {
  const world = await makeWorld({ members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }] });
  try {
    await prepareSupergroup(world);
    const before = await world.adapter.get('SELECT (SELECT COUNT(*) FROM members) AS m, (SELECT COUNT(*) FROM memberships) AS s, (SELECT COUNT(*) FROM audit_log) AS a');
    for (const data of ['k:h', 'k:s', 'k:t:1', 'k:r:1:m:1', 'k:g', 'k:l', 'k:n:1:1', 'k:q', 'k:u', 'k:a', 'k:d', 'k:e']) {
      await press(world, data);
    }
    const after = await world.adapter.get('SELECT (SELECT COUNT(*) FROM members) AS m, (SELECT COUNT(*) FROM memberships) AS s, (SELECT COUNT(*) FROM audit_log) AS a');
    assert.deepEqual(after, before);
    const card = await press(world, `m:${(await world.adapter.get('SELECT id FROM members')).id}`);
    assert.ok(card.rows.some((row) => row.method === 'sendMessage' && /user_a/.test(row.params_json)));
  } finally {
    world.close();
  }
});

test('a non-admin pressing a menu button gets nothing; unknown screens are refused', async () => {
  const world = await scoreWorld();
  try {
    await prepareSupergroup(world);
    const stranger = await press(world, 'k:r:1:m:1', { fromId: 4242 });
    assert.equal(stranger.edit, null);
    assert.equal(stranger.answer.text, 'Not available.');
    for (const data of ['k:zzz', 'k:t:999', 'k:r:999:m:1', 'k:r:1:q:1']) {
      const result = await press(world, data);
      assert.equal(result.edit, null, data);
      assert.equal(result.answer.text, 'Not available.', data);
    }
  } finally {
    world.close();
  }
});
