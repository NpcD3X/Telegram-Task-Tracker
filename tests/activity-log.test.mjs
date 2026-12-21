// Activity log: every private command and callback is recorded, silent users
// are recorded but get nothing, logs never store message text, logging cannot
// break a response, views are super-admin only and pruning is bounded.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.mjs';
import { makeCtx } from './helpers/context.mjs';
import {
  ADMIN_ID, CHAT, messageUpdate, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate, handleWebhookRequest } from '../src/webhook.js';
import { fakeTelegram } from '../src/telegram.js';
import { runCron } from '../src/cron.js';
import {
  activitySummary, activityUserView, activityView, logActivity, pruneActivity,
} from '../src/admin.js';
import { openTestDb } from './helpers/sqlite.mjs';
import { sqliteAdapter } from '../src/db.js';

const SUPER_ID = 900;
const MEMBER_ID = 1001;
const NOW = telegramDate('2026-06-20', '12:00:00');
const SECRET = 'synthetic-webhook-secret';

let counter = 0;

async function logWorld() {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: MEMBER_ID, joinDay: '2026-06-01' }],
  });
  await prepareSupergroup(world);
  return world;
}

async function privateCommand(world, text, {
  fromId = MEMBER_ID,
  username = 'user_a',
  now = NOW,
  openReplies = true,
  settings = {},
  superAdminId = SUPER_ID,
} = {}) {
  counter += 1;
  const ctx = await makeCtx(world, {
    now, superAdminId, openReplies, settings,
  });
  await processUpdate(world.adapter, privateUpdate({
    fromId, username, text, messageId: 7000 + counter,
  }), ctx);
}

async function callback(world, data, {
  fromId = ADMIN_ID,
  now = NOW,
  openReplies = true,
  settings = {},
  superAdminId = SUPER_ID,
} = {}) {
  counter += 1;
  const ctx = await makeCtx(world, {
    now, superAdminId, openReplies, settings,
  });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, {
    update_id: 8000 + counter,
    callback_query: {
      id: `log-cb-${counter}`,
      from: { id: fromId },
      message: { message_id: 700, chat: { id: fromId, type: 'private' } },
      data,
    },
  }, ctx);
  const rows = await world.adapter.all('SELECT * FROM outbox WHERE id > ? ORDER BY id', [before]);
  return rows;
}

async function command(world, text, { fromId = SUPER_ID, now = NOW } = {}) {
  counter += 1;
  const ctx = await makeCtx(world, { now, superAdminId: SUPER_ID });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, privateUpdate({
    fromId, username: 'synthetic', text, messageId: 7500 + counter,
  }), ctx);
  const rows = await world.adapter.all('SELECT * FROM outbox WHERE id > ? ORDER BY id', [before]);
  const sent = rows.filter((row) => row.method === 'sendMessage').at(-1);
  return {
    text: sent ? JSON.parse(sent.params_json).text : null,
    params: sent ? JSON.parse(sent.params_json) : null,
    answer: rows.filter((row) => row.method === 'answerCallbackQuery').map((row) => JSON.parse(row.params_json).text).at(-1),
  };
}

const buttons = (params) => params?.reply_markup?.inline_keyboard?.flat() ?? [];
const labels = (params) => buttons(params).map((button) => button.text);

async function rows(world) {
  return world.adapter.all('SELECT * FROM activity_log ORDER BY id');
}

test('every private command and callback is logged, including denied and silent ones', async () => {
  const world = await logWorld();
  try {
    await privateCommand(world, '/start https://example.com/private-thing');
    await privateCommand(world, '/status', { fromId: ADMIN_ID, username: 'synthetic' });
    await privateCommand(world, '/admin');
    await privateCommand(world, '/score', {
      openReplies: false,
      settings: { silent_members: true, silent_admins: false, silent_everyone: false },
    });
    await callback(world, 'k:s');

    const entries = await rows(world);
    assert.ok(entries.some((row) => row.action === '/start' && row.kind === 'member_command' && row.outcome === 'replied'));
    assert.ok(entries.some((row) => row.action === '/status' && row.kind === 'admin_command' && row.outcome === 'replied'));
    assert.ok(entries.some((row) => row.action === '/admin' && row.kind === 'denied' && row.outcome === 'denied' && row.reason === 'no_permission'));
    assert.ok(entries.some((row) => row.action === '/score' && row.kind === 'member_command' && row.outcome === 'silent'));
    assert.ok(entries.some((row) => row.action === 'k:s' && row.kind === 'admin_button' && row.outcome === 'replied'));
    assert.equal(JSON.stringify(entries).includes('example.com'), false, 'no message text or links');
    assert.equal(JSON.stringify(entries).includes('private-thing'), false);
  } finally {
    world.close();
  }
});

test('a silenced callback is logged and gets no answer', async () => {
  const world = await logWorld();
  try {
    const sent = await callback(world, 'k:s', {
      fromId: MEMBER_ID,
      openReplies: false,
      settings: { silent_members: true, silent_admins: false, silent_everyone: false },
    });
    assert.equal(sent.length, 0);
    const entry = (await rows(world)).at(-1);
    // A member trying an admin button is recorded as denied, even while silent.
    assert.equal(entry.kind, 'denied');
    assert.equal(entry.outcome, 'denied');
    assert.equal(entry.reason, 'no_permission');
  } finally {
    world.close();
  }
});

test('the command throttle records a throttled outcome and still replies', async () => {
  const world = await logWorld();
  try {
    await privateCommand(world, '/start');
    for (let index = 0; index < 10; index += 1) {
      await privateCommand(world, '/score');
    }
    const entries = (await rows(world)).filter((row) => row.actor_id === MEMBER_ID);
    assert.ok(entries.some((row) => row.outcome === 'throttled' && row.reason === 'throttle'));
    const throttle = await world.adapter.get(
      "SELECT COUNT(*) AS n FROM outbox WHERE params_json LIKE '%Too many commands%'",
    );
    assert.equal(Number(throttle.n), 1);
  } finally {
    world.close();
  }
});

test('logging failure never breaks the reply', async () => {
  const world = await logWorld();
  try {
    await world.adapter.run('DROP TABLE activity_log');
    await privateCommand(world, '/start');
    assert.ok(await world.adapter.get(
      "SELECT 1 AS ok FROM outbox WHERE method = 'sendMessage'",
    ));
    assert.equal(await logActivity(world.adapter, {
      ts: NOW, kind: 'member_command', action: '/start', outcome: 'replied',
    }), false);
    const view = await activityView(world.adapter, {});
    assert.match(view.text, /schema update pending/);
  } finally {
    world.close();
  }
});

test('webhook, digest and deleted-check system events are written', async () => {
  const world = await logWorld();
  try {
    const request = new Request('https://example.invalid/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: '{"not valid json"',
    });
    await handleWebhookRequest(request, {
      db: world.adapter,
      webhookSecret: SECRET,
      adminIds: [ADMIN_ID],
      policy: { superAdminId: SUPER_ID, forceReplies: true },
      now: NOW,
      telegram: fakeTelegram(),
    });
    let entries = await rows(world);
    assert.ok(entries.some((row) => row.kind === 'system' && row.action === 'failed_update' && row.reason === 'invalid_json'));

    await runCron(null, world.adapter, {
      telegram: fakeTelegram(),
      adminIds: [ADMIN_ID],
      now: telegramDate('2026-06-20', '00:05:00'),
      sleep: async () => {},
      deletedCheck: true,
    });
    entries = await rows(world);
    assert.ok(entries.some((row) => row.kind === 'system' && row.action === 'daily_digest'));
    assert.ok(entries.some((row) => row.kind === 'system' && row.action === 'deleted_check'));
  } finally {
    world.close();
  }
});

test('activity views filter, paginate, and show per-user and seven-day summaries', async () => {
  const world = await logWorld();
  try {
    const base = { ts: NOW, actorRole: 'member', target: null, reason: 'members_default_on' };
    for (let index = 0; index < 12; index += 1) {
      await logActivity(world.adapter, {
        ...base, actorId: MEMBER_ID, kind: 'member_command', action: '/start', outcome: 'replied',
      });
    }
    await logActivity(world.adapter, {
      ...base, actorId: ADMIN_ID, actorRole: 'admin', kind: 'admin_command', action: '/status', outcome: 'replied',
    });
    await logActivity(world.adapter, {
      ...base, actorId: 2002, kind: 'denied', action: '/admin', outcome: 'denied', reason: 'no_permission',
    });
    await logActivity(world.adapter, {
      ...base, actorId: MEMBER_ID, kind: 'member_command', action: '/score', outcome: 'silent', reason: 'members_switch_on',
    });

    const members = await activityView(world.adapter, { filter: 'members', page: 1 });
    assert.equal(members.filter, 'members');
    assert.match(members.text, /member_command/);
    assert.doesNotMatch(members.text, /admin_command/);
    assert.equal(members.total, 13);
    assert.equal(members.pages, 2);

    const denied = await activityView(world.adapter, { filter: 'denied' });
    assert.match(denied.text, /no_permission/);
    assert.equal(denied.total, 1);

    const silenced = await activityView(world.adapter, { filter: 'silenced' });
    assert.match(silenced.text, /members_switch_on/);

    const user = await activityUserView(world.adapter, { userId: MEMBER_ID });
    assert.match(user.text, /Entries: 13/);
    assert.match(user.text, /Replied: 12/);
    assert.match(user.text, /Silent: 1/);
    assert.match(user.text, /First seen:/);
    assert.match(user.text, /Last seen:/);

    const summary = await activitySummary(world.adapter, { now: NOW });
    assert.match(summary.text, /2026-06-20: 15 events/);
    assert.match(summary.text, /silent 1/);
    assert.match(summary.text, /denied 1/);
  } finally {
    world.close();
  }
});

test('the logs screen is super-admin only and its filters work', async () => {
  const world = await logWorld();
  try {
    await logActivity(world.adapter, {
      ts: NOW, actorId: MEMBER_ID, actorRole: 'member', kind: 'member_command',
      action: '/start', outcome: 'replied',
    });
    await logActivity(world.adapter, {
      ts: NOW, actorId: 2002, actorRole: 'other', kind: 'denied',
      action: '/admin', outcome: 'denied', reason: 'no_permission',
    });

    const home = await command(world, '/admin');
    assert.ok(labels(home.params).includes('Logs'));
    const logs = await command(world, '/admin logs');
    assert.match(logs.text, /Activity log — all/);
    assert.ok(labels(logs.params).includes('Members'));
    assert.ok(labels(logs.params).includes('Denied'));
    assert.match(logs.text, /Per-user first\/last seen/);

    const denied = await command(world, '/admin logs denied');
    assert.match(denied.text, /Activity log — denied/);
    assert.match(denied.text, /no_permission/);
    assert.doesNotMatch(denied.text, /\/start/);

    const user = await command(world, `/admin logs user ${MEMBER_ID}`);
    assert.match(user.text, new RegExp(`Activity for user ${MEMBER_ID}`));
    const usage = await command(world, '/admin usage');
    assert.match(usage.text, /Activity, last 7 days/);

    const adminDenied = await command(world, '/admin logs', { fromId: ADMIN_ID });
    assert.match(adminDenied.text, /Only the super admin can read the activity log/);
  } finally {
    world.close();
  }
});

test('pruning deletes only old rows, in bounded batches', async () => {
  const world = await logWorld();
  try {
    const old = NOW - 40 * 86400;
    for (let index = 0; index < 450; index += 1) {
      await logActivity(world.adapter, {
        ts: old, actorId: MEMBER_ID, actorRole: 'member', kind: 'member_command',
        action: '/start', outcome: 'replied',
      });
    }
    await logActivity(world.adapter, {
      ts: NOW - 86400, actorId: MEMBER_ID, actorRole: 'member', kind: 'member_command',
      action: '/start', outcome: 'replied',
    });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM activity_log')).n, 451);
    assert.equal(await pruneActivity(world.adapter, { now: NOW, days: 30, limit: 200 }), 200);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM activity_log')).n, 251);
    assert.equal(await pruneActivity(world.adapter, { now: NOW, days: 30, limit: 200 }), 200);
    assert.equal(await pruneActivity(world.adapter, { now: NOW, days: 30, limit: 200 }), 50);
    const left = await world.adapter.get('SELECT COUNT(*) AS n FROM activity_log');
    assert.equal(Number(left.n), 1, 'only the recent row remains');
  } finally {
    world.close();
  }
});

test('the daily job prunes in bounded batches and logs the system event', async () => {
  const world = await logWorld();
  try {
    await world.adapter.run(
      "UPDATE settings SET value = '7' WHERE key = 'log_retention_days'",
    );
    const old = NOW - 40 * 86400;
    for (let index = 0; index < 250; index += 1) {
      await logActivity(world.adapter, {
        ts: old, actorId: MEMBER_ID, actorRole: 'member', kind: 'member_command',
        action: '/start', outcome: 'replied',
      });
    }
    const result = await runCron(null, world.adapter, {
      telegram: fakeTelegram(),
      adminIds: [ADMIN_ID],
      now: telegramDate('2026-06-20', '03:00:00'),
      sleep: async () => {},
    });
    assert.ok(result.pruned >= 250);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM activity_log')).n, 1);
    assert.ok(await world.adapter.get(
      "SELECT 1 AS ok FROM activity_log WHERE action = 'prune_activity'",
    ));
  } finally {
    world.close();
  }
});

test('activity views tolerate a missing activity_log table', async () => {
  const raw = openTestDb({ migrations: false });
  const db = sqliteAdapter(raw);
  try {
    const view = await activityView(db, {});
    assert.match(view.text, /schema update pending/);
    const user = await activityUserView(db, { userId: 1001 });
    assert.match(user.text, /schema update pending/);
    const summary = await activitySummary(db, {});
    assert.match(summary.text, /schema update pending/);
    assert.equal(await pruneActivity(db, { now: NOW }), 0);
  } finally {
    raw.close();
  }
});
