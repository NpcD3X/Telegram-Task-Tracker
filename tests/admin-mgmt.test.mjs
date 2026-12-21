// Admin management menu: sync status, diagnostics, switches, panic/restore,
// admin list, permissions and confirm tokens. Synthetic ids only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.mjs';
import { makeCtx } from './helpers/context.mjs';
import {
  ADMIN_ID, CHAT, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { fakeTelegram } from '../src/telegram.js';
import {
  addAdmin, adminRecord, listAdmins, newConfirm, removeAdmin,
  setAdminPermissions, syncStatus,
} from '../src/admin.js';
import { openTestDb } from './helpers/sqlite.mjs';
import { sqliteAdapter } from '../src/db.js';

const SUPER_ID = 900;
const MEMBER_ID = 1001;
const BOT_ADMIN = 1003;
const DATA_ADMIN = 1004;
const NOW = telegramDate('2026-06-20', '12:00:00');

let counter = 0;

async function adminWorld() {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: MEMBER_ID, joinDay: '2026-06-01' },
      { username: 'user_b', userId: BOT_ADMIN, joinDay: '2026-06-01' },
      { username: 'user_c', userId: DATA_ADMIN, joinDay: '2026-06-01' },
    ],
  });
  await prepareSupergroup(world);
  return world;
}

async function press(world, data, {
  fromId = SUPER_ID,
  now = NOW,
  adminIds = [ADMIN_ID],
  superAdminId = SUPER_ID,
  openReplies = true,
  settings = {},
  telegram = fakeTelegram(),
} = {}) {
  counter += 1;
  const ctx = await makeCtx(world, {
    now, adminIds, superAdminId, openReplies, settings, telegram,
  });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, {
    update_id: 5000 + counter,
    callback_query: {
      id: `admin-cb-${counter}`,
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

async function command(world, text, {
  fromId = SUPER_ID,
  now = NOW,
  adminIds = [ADMIN_ID],
  superAdminId = SUPER_ID,
  telegram = fakeTelegram(),
} = {}) {
  counter += 1;
  const ctx = await makeCtx(world, {
    now, adminIds, superAdminId, telegram,
  });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, privateUpdate({
    fromId, username: 'synthetic', text, messageId: 6000 + counter,
  }), ctx);
  const rows = await world.adapter.all('SELECT * FROM outbox WHERE id > ? ORDER BY id', [before]);
  const sent = rows.filter((row) => row.method === 'sendMessage').at(-1);
  return sent ? JSON.parse(sent.params_json) : null;
}

const buttons = (params) => params?.reply_markup?.inline_keyboard?.flat() ?? [];
const labels = (params) => buttons(params).map((button) => button.text);
const tokenFrom = (params) => {
  const yes = buttons(params).find((button) => button.callback_data.startsWith('ad:yes:'));
  assert.ok(yes, 'a Yes button with a confirm token');
  return yes.callback_data.slice('ad:yes:'.length);
};

async function confirmAndPress(world, params, options = {}) {
  return press(world, `ad:yes:${tokenFrom(params)}`, options);
}

test('the admin menu shows every section the role and permissions allow', async () => {
  const world = await adminWorld();
  try {
    const superHome = await press(world, 'ad:home');
    for (const label of ['Sync status', 'Diagnostics', 'Switches', 'Silence everyone', 'Restore replies', 'Admins']) {
      assert.ok(labels(superHome.params).includes(label), label);
    }

    const bootstrap = await press(world, 'ad:home', { fromId: ADMIN_ID });
    for (const label of ['Sync status', 'Diagnostics', 'Switches', 'Silence everyone', 'Restore replies']) {
      assert.ok(labels(bootstrap.params).includes(label), label);
    }
    assert.ok(!labels(bootstrap.params).includes('Admins'));

    assert.equal((await addAdmin(world.adapter, {
      userId: BOT_ADMIN, permissions: 'settings', addedBy: SUPER_ID, now: NOW,
    })).ok, true);
    const settingsOnly = await press(world, 'ad:home', { fromId: BOT_ADMIN });
    assert.ok(labels(settingsOnly.params).includes('Diagnostics'));
    assert.ok(labels(settingsOnly.params).includes('Switches'));
    assert.ok(!labels(settingsOnly.params).includes('Sync status'));
    assert.ok(!labels(settingsOnly.params).includes('Admins'));

    assert.equal((await addAdmin(world.adapter, {
      userId: DATA_ADMIN, permissions: 'data', addedBy: SUPER_ID, now: NOW,
    })).ok, true);
    const dataOnly = await press(world, 'ad:home', { fromId: DATA_ADMIN });
    assert.ok(labels(dataOnly.params).includes('Sync status'));
    assert.ok(!labels(dataOnly.params).includes('Diagnostics'));
    assert.ok(!labels(dataOnly.params).includes('Switches'));
  } finally {
    world.close();
  }
});

test('admin management is disabled when SUPER_ADMIN_ID is missing or invalid', async () => {
  const world = await adminWorld();
  try {
    const home = await press(world, 'ad:home', { fromId: ADMIN_ID, superAdminId: null });
    assert.equal(home.answer, 'Admin management is disabled: SUPER_ADMIN_ID is not set.');
    assert.equal(home.text, null);

    const commandResult = await command(world, '/admin', {
      fromId: ADMIN_ID, superAdminId: null,
    });
    assert.match(commandResult.text, /Admin management is disabled: SUPER_ADMIN_ID is not set/);

    const invalid = await press(world, 'ad:home', { fromId: ADMIN_ID, superAdminId: -1 });
    assert.equal(invalid.answer, 'Admin management is disabled: SUPER_ADMIN_ID is not set.');
  } finally {
    world.close();
  }
});

test('non-admins get no admin screen and forged callbacks are refused', async () => {
  const world = await adminWorld();
  try {
    const member = await press(world, 'ad:home', { fromId: MEMBER_ID });
    assert.equal(member.answer, 'Not available.');
    assert.equal(member.text, null);

    const silent = await press(world, 'ad:home', {
      fromId: MEMBER_ID,
      openReplies: false,
      settings: { silent_members: true, silent_admins: false, silent_everyone: false },
    });
    assert.equal(silent.rows.length, 0);

    await addAdmin(world.adapter, {
      userId: BOT_ADMIN, permissions: 'settings', addedBy: SUPER_ID, now: NOW,
    });
    const forged = await press(world, 'ad:sync', { fromId: BOT_ADMIN });
    assert.equal(forged.answer, 'Not allowed.');
    assert.equal(forged.text, null);

    const bootstrapAdmins = await press(world, 'ad:admins', { fromId: ADMIN_ID });
    assert.match(bootstrapAdmins.text, /Only the super admin can manage admins/);

    const bootstrapRemove = await press(world, `ad:rm:${BOT_ADMIN}`, { fromId: ADMIN_ID });
    assert.equal(bootstrapRemove.answer, 'Not allowed.');
    assert.equal(bootstrapRemove.text, null);
  } finally {
    world.close();
  }
});

test('sync status states its rule, each count and an up-to-date verdict', async () => {
  const world = await adminWorld();
  try {
    await world.adapter.run(
      `INSERT INTO failed_updates (update_json, received_at, last_error)
       VALUES ('{}', ?, 'synthetic_error')`,
      [NOW - 60],
    );
    await world.adapter.run(
      `INSERT INTO outbox (method, params_json, send_after, created_at)
       VALUES ('sendMessage', '{}', ?, ?)`,
      [NOW, NOW],
    );
    const bad = await press(world, 'ad:sync', {
      telegram: fakeTelegram({ results: [{ pending_update_count: 2, last_error_date: NOW - 60 }] }),
    });
    assert.match(bad.text, /NOT up to date/);
    assert.match(bad.text, /Rule: 0 failed updates/);
    assert.match(bad.text, /Failed updates: 1/);
    assert.match(bad.text, /Outbox pending: 1/);
    assert.match(bad.text, /Webhook: pending 2, last error set in the last hour/);

    await world.adapter.run('UPDATE failed_updates SET resolved_at = ?', [NOW]);
    await world.adapter.run('UPDATE outbox SET sent_at = ?', [NOW]);
    const good = await press(world, 'ad:sync', {
      telegram: fakeTelegram({ results: [{ pending_update_count: 0 }] }),
    });
    assert.match(good.text, /up to date/);
    assert.match(good.text, /Failed updates: 0/);
    assert.match(good.text, /Outbox pending: 0/);
    assert.match(good.text, /Webhook: pending 0, last error none in the last hour/);
  } finally {
    world.close();
  }
});

test('sync status tolerates an older failed_updates table and missing 0004 tables', async () => {
  const raw = openTestDb({ migrations: false });
  const db = sqliteAdapter(raw);
  try {
    raw.exec(`
      CREATE TABLE failed_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        update_json TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        last_error TEXT NOT NULL,
        retried_at INTEGER,
        resolved_at INTEGER
      );
      CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, sent_at INTEGER);
      CREATE TABLE bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    raw.prepare(
      `INSERT INTO failed_updates (update_json, received_at, last_error)
       VALUES ('{}', ?, 'synthetic_error')`,
    ).run(NOW - 60);
    const status = await syncStatus(db, { now: NOW });
    assert.equal(status.ok, false);
    assert.equal(status.failed, 1);
    assert.match(status.text, /Failed updates: 1/);
    assert.match(status.text, /schema update pending/);
    assert.ok(status.schemaPending.includes('admins'));
    assert.ok(status.schemaPending.includes('import_batches'));
  } finally {
    raw.close();
  }
});

test('a switch changes only after a confirm, expires, and never applies twice', async () => {
  const world = await adminWorld();
  try {
    const screen = await press(world, 'ad:switches');
    assert.match(screen.text, /trial_mode = off/);
    assert.match(screen.text, /chat_messages_enabled = on/);

    const prompt = await press(world, 'ad:sw:trial_mode');
    assert.match(prompt.text, /Set trial_mode to true/);
    const token = tokenFrom(prompt.params);

    const applied = await press(world, `ad:yes:${token}`);
    assert.match(applied.text, /trial_mode = true/);
    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'trial_mode'")).value, 'true');
    const audit = await world.adapter.get(
      "SELECT * FROM audit_log WHERE action = 'change_setting' AND target_id = 'trial_mode' ORDER BY id DESC",
    );
    assert.ok(audit);
    assert.match(audit.details_json, /"before":false/);
    assert.match(audit.details_json, /"after":"true"/);

    const again = await press(world, `ad:yes:${token}`);
    assert.equal(again.answer, 'Already applied.');
    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'trial_mode'")).value, 'true');

    const expiring = await press(world, 'ad:sw:trial_mode');
    const expiredToken = tokenFrom(expiring.params);
    const expired = await press(world, `ad:yes:${expiredToken}`, { now: NOW + 301 });
    assert.equal(expired.answer, 'This confirm step expired.');
    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'trial_mode'")).value, 'true');

    const otherUser = await press(world, 'ad:sw:trial_mode');
    const otherToken = tokenFrom(otherUser.params);
    const wrongUser = await press(world, `ad:yes:${otherToken}`, { fromId: ADMIN_ID });
    assert.equal(wrongUser.answer, 'That confirm step belongs to someone else.');
    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'trial_mode'")).value, 'true');
  } finally {
    world.close();
  }
});

test('the group-messages switch uses the same confirm path', async () => {
  const world = await adminWorld();
  try {
    const prompt = await press(world, 'ad:sw:chat_messages_enabled');
    assert.match(prompt.text, /Set chat_messages_enabled to false/);
    await confirmAndPress(world, prompt.params);
    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'chat_messages_enabled'")).value, 'false');
    const audit = await world.adapter.get(
      "SELECT * FROM audit_log WHERE action = 'change_setting' AND target_id = 'chat_messages_enabled' ORDER BY id DESC",
    );
    assert.ok(audit);
  } finally {
    world.close();
  }
});

test('panic silences everyone except the super admin; restore turns replies back on', async () => {
  const world = await adminWorld();
  try {
    const panic = await press(world, 'ad:panic');
    const panicResult = await confirmAndPress(world, panic.params);
    assert.match(panicResult.text, /Everyone except the super admin is now silent/);
    const rows = await world.adapter.all("SELECT key, value FROM settings WHERE key LIKE 'silent_%'");
    assert.deepEqual(Object.fromEntries(rows.map((row) => [row.key, row.value])), {
      silent_members: 'true', silent_admins: 'true', silent_everyone: 'true',
    });
    assert.ok(await world.adapter.get(
      "SELECT 1 AS ok FROM audit_log WHERE action = 'panic_silence'",
    ));

    const stillSuper = await press(world, 'ad:home');
    assert.ok(stillSuper.text, 'the super admin still gets a reply');

    const restore = await press(world, 'ad:restore');
    const restored = await confirmAndPress(world, restore.params);
    assert.match(restored.text, /Replies are restored/);
    const after = await world.adapter.all("SELECT key, value FROM settings WHERE key LIKE 'silent_%'");
    assert.deepEqual(Object.fromEntries(after.map((row) => [row.key, row.value])), {
      silent_members: 'false', silent_admins: 'false', silent_everyone: 'false',
    });
    assert.ok(await world.adapter.get(
      "SELECT 1 AS ok FROM audit_log WHERE action = 'restore_replies'",
    ));
  } finally {
    world.close();
  }
});

test('the admin list adds, lists, edits permissions and removes a bot-added admin', async () => {
  const world = await adminWorld();
  try {
    const added = await command(world, `/admin add ${BOT_ADMIN} scores,members`);
    assert.match(added.text, new RegExp(`admin ${BOT_ADMIN} — bot-added — scores,members`));
    const row = await world.adapter.get('SELECT * FROM admins WHERE user_id = ?', [BOT_ADMIN]);
    assert.equal(row.permissions, 'scores,members');

    const invalid = await command(world, '/admin add -1001234567890');
    assert.match(invalid.text, /invalid_id/);
    const locked = await command(world, `/admin add ${ADMIN_ID}`);
    assert.match(locked.text, /locked/);

    const list = await command(world, '/admin admins');
    assert.match(list.text, new RegExp(`admin ${BOT_ADMIN} — bot-added — scores,members`));
    assert.match(list.text, /env bootstrap/);

    const changed = await command(world, `/admin permissions ${BOT_ADMIN} data`);
    assert.match(changed.text, new RegExp(`Admin ${BOT_ADMIN} permissions: data`));
    assert.equal((await world.adapter.get('SELECT permissions FROM admins WHERE user_id = ?', [BOT_ADMIN])).permissions, 'data');
    assert.ok(await world.adapter.get(
      "SELECT 1 AS ok FROM audit_log WHERE action = 'change_admin_permissions'",
    ));

    const card = await press(world, `ad:card:${BOT_ADMIN}`);
    assert.match(card.text, /Permissions: data/);
    assert.ok(labels(card.params).includes('scores: off'));
    const toggled = await press(world, `ad:perm:${BOT_ADMIN}:scores`);
    assert.match(toggled.text, /Permissions: scores,data/);
    assert.equal((await world.adapter.get('SELECT permissions FROM admins WHERE user_id = ?', [BOT_ADMIN])).permissions, 'scores,data');

    const remove = await press(world, `ad:rm:${BOT_ADMIN}`);
    assert.match(remove.text, new RegExp(`Remove admin ${BOT_ADMIN}`));
    const token = tokenFrom(remove.params);
    const removed = await press(world, `ad:yes:${token}`);
    assert.match(removed.text, new RegExp(`Removed admin ${BOT_ADMIN}`));
    assert.equal((await world.adapter.get('SELECT * FROM admins WHERE user_id = ?', [BOT_ADMIN])), null);
    assert.ok(await world.adapter.get(
      "SELECT 1 AS ok FROM audit_log WHERE action = 'remove_admin'",
    ));
    const twice = await press(world, `ad:yes:${token}`);
    assert.equal(twice.answer, 'Already applied.');
    assert.equal((await world.adapter.get('SELECT * FROM admins WHERE user_id = ?', [BOT_ADMIN])), null);
  } finally {
    world.close();
  }
});

test('environment admins are locked against removal and permission changes', async () => {
  const world = await adminWorld();
  try {
    assert.deepEqual(
      await removeAdmin(world.adapter, {
        userId: SUPER_ID, superAdminId: SUPER_ID, adminIds: [ADMIN_ID],
      }),
      { ok: false, reason: 'locked' },
    );
    assert.deepEqual(
      await removeAdmin(world.adapter, {
        userId: ADMIN_ID, superAdminId: SUPER_ID, adminIds: [ADMIN_ID],
      }),
      { ok: false, reason: 'locked' },
    );
    assert.deepEqual(
      await setAdminPermissions(world.adapter, {
        userId: ADMIN_ID, permissions: 'scores', superAdminId: SUPER_ID, adminIds: [ADMIN_ID],
      }),
      { ok: false, reason: 'locked' },
    );
    const card = await press(world, `ad:card:${ADMIN_ID}`);
    assert.match(card.text, /Locked: yes/);
    assert.match(card.text, /cannot be removed or demoted/);
    assert.ok(!labels(card.params).includes('Remove admin'));
  } finally {
    world.close();
  }
});

test('diagnostics names the role and the rule that decided the reply', async () => {
  const world = await adminWorld();
  try {
    const superDiag = await press(world, 'ad:diag');
    assert.match(superDiag.text, /Role: super_admin/);
    assert.match(superDiag.text, /Reply now: yes/);
    assert.match(superDiag.text, /Reason: super_admin_always/);
    assert.match(superDiag.text, /SUPER_ADMIN_ID: configured/);
    assert.match(superDiag.text, /FORCE_REPLIES: off/);

    const adminDiag = await press(world, 'ad:diag', { fromId: ADMIN_ID });
    assert.match(adminDiag.text, /Role: admin/);
    assert.match(adminDiag.text, /Reason: admins_default_on/);
  } finally {
    world.close();
  }
});

test('admin screens say schema update pending when 0004 is absent', async () => {
  const world = await adminWorld();
  try {
    for (const table of ['admins', 'import_batches', 'activity_log', 'admin_confirms']) {
      await world.adapter.run(`DROP TABLE IF EXISTS ${table}`);
    }
    const home = await press(world, 'ad:home');
    assert.match(home.text, /Admin management/);
    const list = await command(world, '/admin admins', { fromId: SUPER_ID });
    assert.match(list.text, /schema update pending/);
    const add = await command(world, `/admin add ${BOT_ADMIN}`, { fromId: SUPER_ID });
    assert.match(add.text, /schema update pending/);
    const panic = await press(world, 'ad:panic');
    assert.match(panic.text, /Could not create a confirm step: schema update pending/);
    const record = await adminRecord(world.adapter, SUPER_ID, { superAdminId: SUPER_ID, adminIds: [] });
    assert.equal(record.role, 'super_admin');
    const listed = await listAdmins(world.adapter, { superAdminId: SUPER_ID, adminIds: [ADMIN_ID] });
    assert.equal(listed.schemaPending, true);
    assert.equal(listed.rows.length, 2);
  } finally {
    world.close();
  }
});

test('the admin home keeps every button, two per row, in purpose groups', async () => {
  const world = await adminWorld();
  try {
    const home = await press(world, 'ad:home');
    const rows = home.params.reply_markup.inline_keyboard;
    assert.equal(rows.length, 7);
    assert.ok(rows.every((row) => row.length <= 2));
    const data = buttons(home.params).map((button) => button.callback_data);
    assert.equal(data.length, 14);
    assert.equal(new Set(data).size, 14);
    // Silence and Restore stay together on one row.
    const panic = rows.find((row) => row.some((button) => button.callback_data === 'ad:panic'));
    assert.deepEqual(panic.map((button) => button.callback_data), ['ad:panic', 'ad:restore']);
    // Main menu is last.
    assert.equal(rows.at(-1).at(-1).callback_data, 'k:h');

    // A role with fewer permissions loses buttons but never leaves an empty row.
    const bootstrap = await press(world, 'ad:home', { fromId: ADMIN_ID });
    const bootstrapRows = bootstrap.params.reply_markup.inline_keyboard;
    assert.ok(bootstrapRows.every((row) => row.length >= 1 && row.length <= 2));
    assert.ok(!buttons(bootstrap.params).some((button) => ['ad:logs', 'ad:audit:1', 'ad:admins', 'ad:export'].includes(button.callback_data)));
  } finally {
    world.close?.();
  }
});
