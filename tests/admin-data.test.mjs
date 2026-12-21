// Admin data tools: checks, failed/outbox, audit viewer, impact and CSV export.
// Synthetic ids and names only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links } from './helpers/world.mjs';
import { makeCtx } from './helpers/context.mjs';
import {
  ADMIN_ID, CHAT, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { fakeTelegram } from '../src/telegram.js';
import { drainOutbox } from '../src/outbox.js';
import { appendAudit } from '../src/scoring.js';
import { buildMembersCsv } from '../src/export.js';

const SUPER_ID = 900;
const MEMBER_ID = 1001;
const NOW = telegramDate('2026-06-20', '12:00:00');

let counter = 0;

async function dataWorld({ members = null } = {}) {
  const world = await makeWorld({
    members: members ?? [
      { username: 'user_a', userId: MEMBER_ID, xUsername: 'x_a', joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, xUsername: null, joinDay: '2026-06-01' },
    ],
    tasks: [{ messageId: 1, day: '2026-06-02', links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 10, replyTo: 1, userId: MEMBER_ID, day: '2026-06-02', links: links('https://x.com/a/status/10') },
    ],
  });
  await prepareSupergroup(world);
  return world;
}

async function press(world, data, {
  fromId = SUPER_ID,
  chatId = null,
  now = NOW,
  adminIds = [ADMIN_ID],
  superAdminId = SUPER_ID,
  telegram = fakeTelegram(),
  retryFailed = null,
} = {}) {
  counter += 1;
  const ctx = await makeCtx(world, {
    now, adminIds, superAdminId, telegram,
    ...(retryFailed ? { retryFailed } : {}),
  });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, {
    update_id: 9000 + counter,
    callback_query: {
      id: `data-cb-${counter}`,
      from: { id: fromId },
      message: { message_id: 700, chat: { id: chatId ?? fromId, type: 'private' } },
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

async function command(world, text, { fromId = SUPER_ID, now = NOW } = {}) {
  counter += 1;
  const ctx = await makeCtx(world, { now, superAdminId: SUPER_ID });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, privateUpdate({
    fromId, username: 'synthetic', text, messageId: 9500 + counter,
  }), ctx);
  const rows = await world.adapter.all('SELECT * FROM outbox WHERE id > ? ORDER BY id', [before]);
  const sent = rows.filter((row) => row.method === 'sendMessage').at(-1);
  return {
    text: sent ? JSON.parse(sent.params_json).text : null,
    params: sent ? JSON.parse(sent.params_json) : null,
    rows,
  };
}

const buttons = (params) => params?.reply_markup?.inline_keyboard?.flat() ?? [];
const labels = (params) => buttons(params).map((button) => button.text);
const tokenFrom = (params) => {
  const yes = buttons(params).find((button) => button.callback_data.startsWith('ad:yes:'));
  assert.ok(yes, 'a Yes button with a confirm token');
  return yes.callback_data.slice('ad:yes:'.length);
};

test('data checks count blank handles, unlinked members and orphaned rows', async () => {
  const world = await dataWorld({
    members: [
      { username: 'user_a', userId: MEMBER_ID, xUsername: 'x_a', joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, xUsername: null, joinDay: '2026-06-01' },
      { username: 'user_c', userId: null, xUsername: 'x_c', joinDay: '2026-06-01' },
      { username: null, userId: null, xUsername: 'x_d', joinDay: '2026-06-01' },
    ],
  });
  try {
    await world.addReply({ messageId: 50, replyTo: 999, userId: MEMBER_ID, links: links('https://x.com/a/status/50') });
    const checks = await press(world, 'ad:checks');
    assert.match(checks.text, /Blank X handles: 1/);
    assert.match(checks.text, /Members with no Telegram id: 2/);
    assert.match(checks.text, /Members with no username: 1/);
    assert.match(checks.text, /Orphaned replies: 1/);
    assert.ok(labels(checks.params).includes('Run deleted-task check'));

    const deleted = await press(world, 'ad:deleted');
    assert.match(deleted.text, /Checked 0 tasks/);
    assert.match(deleted.text, /none look deleted/);
    assert.equal(deleted.answer, 'Checked.');
  } finally {
    world.close();
  }
});

test('failed updates and outbox are listed and the retry button reports the result', async () => {
  const world = await dataWorld();
  try {
    await world.adapter.run(
      `INSERT INTO failed_updates (update_json, received_at, last_error)
       VALUES ('{}', ?, 'synthetic_error')`,
      [NOW - 60],
    );
    await world.adapter.run(
      `INSERT INTO outbox (method, params_json, send_after, created_at, attempts, last_error)
       VALUES ('sendMessage', '{}', ?, ?, 2, 'network')`,
      [NOW, NOW],
    );
    const view = await press(world, 'ad:failed');
    assert.match(view.text, /Open failed updates: 1/);
    assert.match(view.text, /Unsent outbox: 1/);
    assert.match(view.text, /synthetic_error/);
    assert.ok(labels(view.params).includes('Retry failed updates'));

    const retry = await press(world, 'ad:retry', {
      retryFailed: async () => ({ tried: 3, succeeded: 2, failed: 1 }),
    });
    assert.match(retry.text, /Retry: 3 tried, 2 recovered, 1 still failing/);
    assert.equal(retry.answer, 'Retry finished.');
  } finally {
    world.close();
  }
});

test('the audit viewer pages the append-only audit log for the super admin only', async () => {
  const world = await dataWorld();
  try {
    for (let index = 0; index < 12; index += 1) {
      await appendAudit(world.adapter, {
        actorUserId: ADMIN_ID,
        action: 'synthetic_change',
        targetType: 'setting',
        targetId: `key_${index}`,
        reason: null,
        details: { before: false, after: true },
        at: NOW,
      });
    }
    const first = await press(world, 'ad:audit:1');
    assert.match(first.text, /Audit log/);
    assert.match(first.text, /Page 1\/2/);
    assert.match(first.text, /synthetic_change/);
    assert.match(first.text, /actor 1/);
    assert.ok(labels(first.params).includes('Next'));
    const second = await press(world, 'ad:audit:2');
    assert.match(second.text, /Page 2\/2/);

    const denied = await command(world, '/admin audit', { fromId: ADMIN_ID });
    assert.match(denied.text, /Only the super admin can read the audit log/);
  } finally {
    world.close();
  }
});

test('impact shows army totals and paginated member contributions', async () => {
  const members = Array.from({ length: 12 }, (_, index) => ({
    username: index === 0 ? 'user_a' : `user_${index}`,
    userId: index === 0 ? MEMBER_ID : 3000 + index,
    xUsername: `x_${index}`,
    joinDay: '2026-06-01',
  }));
  const world = await dataWorld({ members });
  try {
    const first = await press(world, 'ad:impact:1');
    assert.match(first.text, /Impact — 2026-06/);
    assert.match(first.text, /Global: 1\/12/);
    assert.match(first.text, /Members: 12 · Page 1\/2/);
    assert.ok(labels(first.params).includes('Next'));
    const second = await press(world, 'ad:impact:2');
    assert.match(second.text, /Page 2\/2/);
  } finally {
    world.close();
  }
});

test('a CSV export is confirmed, queued to the super admin private chat, and safe', async () => {
  const world = await dataWorld({
    members: [
      { username: 'user_a', userId: MEMBER_ID, xUsername: '=1+1', joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, xUsername: 'x_b', joinDay: '2026-06-01' },
    ],
  });
  try {
    await world.adapter.run(
      "UPDATE members SET x_username = '=1+1' WHERE user_id = ?",
      [MEMBER_ID],
    );
    const prompt = await press(world, 'ad:export', { chatId: CHAT });
    assert.match(prompt.text, /contains personal data/);
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS n FROM outbox WHERE method = 'export_csv'")).n, 0);
    const token = tokenFrom(prompt.params);
    const queued = await press(world, `ad:yes:${token}`, { chatId: CHAT });
    assert.match(queued.text, /Export queued to your private chat/);
    const row = await world.adapter.get("SELECT * FROM outbox WHERE method = 'export_csv'");
    assert.ok(row);
    const params = JSON.parse(row.params_json);
    assert.equal(params.chat_id, SUPER_ID, 'never the group chat');
    assert.notEqual(params.chat_id, CHAT);

    const csv = await buildMembersCsv(world.adapter);
    assert.match(csv, /^member_id,telegram_user_id,username,x_username/);
    assert.match(csv, /'=1\+1/, 'formula cells are neutralised');

    const telegram = fakeTelegram();
    await drainOutbox(world.adapter, {
      telegram, now: NOW, budget: 5, sleep: async () => {},
    });
    const document = telegram.calls.find((call) => call.method === 'sendDocument');
    assert.ok(document);
    assert.equal(document.chatId, SUPER_ID);
    assert.match(document.filename, /^tracker-members-2026-06-20\.csv$/);
    assert.match(document.content, /member_id,telegram_user_id/);
    assert.equal(document.options.mime, 'text/csv');

    const adminPrompt = await press(world, 'ad:export', { fromId: ADMIN_ID });
    assert.match(adminPrompt.text, /Only the super admin can export data/);
  } finally {
    world.close();
  }
});

test('the new data screens are data-permission gated', async () => {
  const world = await dataWorld();
  try {
    const denied = await press(world, 'ad:checks', {
      fromId: ADMIN_ID,
      // Bootstrap admins have all permissions, so use a bot-added settings-only admin.
    });
    assert.match(denied.text, /Data checks/);

    const { addAdmin } = await import('../src/admin.js');
    await addAdmin(world.adapter, {
      userId: 1005, permissions: 'settings', addedBy: SUPER_ID, now: NOW,
    });
    const settingsOnly = await press(world, 'ad:checks', { fromId: 1005 });
    assert.match(settingsOnly.text, /You do not have the data permission/);
    const settingsImpact = await press(world, 'ad:impact:1', { fromId: 1005 });
    assert.match(settingsImpact.text, /You do not have the data permission/);
  } finally {
    world.close();
  }
});
