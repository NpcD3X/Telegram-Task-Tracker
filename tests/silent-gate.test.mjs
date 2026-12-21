// The silent-mode gate: roles, every switch combination, break-glass and the
// two fail-safe cases. Synthetic ids only; no real accounts or names.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links } from './helpers/world.mjs';
import { makeCtx } from './helpers/context.mjs';
import {
  CHAT, ADMIN_ID, SETTER_ID, messageUpdate, prepareSupergroup, privateUpdate,
  telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { openTestDb } from './helpers/sqlite.mjs';
import { sqliteAdapter } from '../src/db.js';
import {
  buildPolicy, decideReply, gateFor, readSwitches, resolveRole,
} from '../src/admin.js';

const MEMBER_ID = 1001;
const OTHER_ID = 2002;
const SUPER_ID = 900;
const ROLE_ID = {
  super_admin: SUPER_ID,
  admin: ADMIN_ID,
  member: MEMBER_ID,
  other: OTHER_ID,
};

function switchesFor({ members, admins, everyone }) {
  return { members, admins, everyone, failed: false };
}

function settingsFor({ members, admins, everyone }) {
  return {
    silent_members: members,
    silent_admins: admins,
    silent_everyone: everyone,
  };
}

function expectedReply(role, switches) {
  if (role === 'super_admin') return true;
  if (role === 'admin') return !(switches.everyone || switches.admins);
  return !(switches.everyone || switches.members);
}

async function silentWorld() {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: MEMBER_ID, joinDay: '2026-06-01' }],
  });
  await prepareSupergroup(world, { setterIds: [SETTER_ID, MEMBER_ID] });
  return world;
}

async function outboxCount(world) {
  return Number((await world.adapter.get('SELECT COUNT(*) AS n FROM outbox')).n);
}

let ids = 0;
function next() {
  ids += 1;
  return ids;
}

/** Every direct-response path: private reply, callback answer, group command. */
async function runEveryPath(world, user, policy, now = telegramDate('2026-06-01', '12:00:00')) {
  const ctx = await makeCtx(world, { now, policy });
  const before = await outboxCount(world);
  const messageId = 3000 + next();
  await processUpdate(world.adapter, privateUpdate({
    fromId: user,
    username: user === MEMBER_ID ? 'user_a' : 'synthetic',
    text: '/start',
    messageId,
  }), ctx);
  await processUpdate(world.adapter, {
    update_id: 7000 + next(),
    callback_query: {
      id: `synthetic-cb-${next()}`,
      from: { id: user },
      message: { message_id: 700, chat: { id: user, type: 'private' } },
      data: 'k:scores',
    },
  }, ctx);
  await processUpdate(world.adapter, messageUpdate({
    updateId: 8000 + next(),
    messageId: 4000 + next(),
    fromId: user,
    username: 'synthetic',
    text: '/task',
    topicId: 101,
    date: now,
  }), ctx);
  return (await outboxCount(world)) - before;
}

test('the decision matrix covers every role and switch combination', () => {
  for (const members of [true, false]) {
    for (const admins of [true, false]) {
      for (const everyone of [true, false]) {
        const switches = switchesFor({ members, admins, everyone });
        for (const role of Object.keys(ROLE_ID)) {
          const decision = decideReply({ role, switches, superAdminId: SUPER_ID });
          assert.equal(
            decision.reply,
            expectedReply(role, switches),
            `${role} with ${JSON.stringify(switches)}`,
          );
          assert.ok(decision.reason, 'every decision states its reason');
        }
      }
    }
  }
});

test('the super admin is never silenced and FORCE_REPLIES overrides every switch', () => {
  const switches = switchesFor({ members: true, admins: true, everyone: true });
  assert.equal(decideReply({ role: 'super_admin', switches, superAdminId: SUPER_ID }).reply, true);
  for (const role of Object.keys(ROLE_ID)) {
    assert.equal(decideReply({
      role, switches, superAdminId: SUPER_ID, force: true,
    }).reply, true);
  }
});

test('a missing or invalid SUPER_ADMIN_ID never silences admins', () => {
  const switches = switchesFor({ members: true, admins: true, everyone: true });
  for (const superAdminId of [null, 0, -1, 'not-an-id']) {
    const decision = decideReply({ role: 'admin', switches, superAdminId });
    assert.equal(decision.reply, true);
    assert.equal(decision.reason, 'super_admin_missing_admin_on');
  }
});

test('unreadable settings keep members silent and admins on', () => {
  const policy = buildPolicy({ superAdminId: SUPER_ID, settingsFailed: true });
  assert.deepEqual(readSwitches(null), {
    members: true, admins: false, everyone: false, failed: true,
  });
  assert.equal(decideReply({
    role: 'member', switches: policy.switches, superAdminId: SUPER_ID,
  }).reply, false);
  assert.equal(decideReply({
    role: 'other', switches: policy.switches, superAdminId: SUPER_ID,
  }).reply, false);
  assert.equal(decideReply({
    role: 'admin', switches: policy.switches, superAdminId: SUPER_ID,
  }).reply, true);
  assert.equal(decideReply({
    role: 'super_admin', switches: policy.switches, superAdminId: SUPER_ID,
  }).reply, true);
});

test('a missing ctx.policy is the unreadable-settings fail-safe', async () => {
  const world = await silentWorld();
  try {
    const member = await gateFor(world.adapter, {
      userId: MEMBER_ID, adminIds: [ADMIN_ID], policy: null,
    });
    assert.equal(member.role, 'member');
    assert.equal(member.reply, false);
    const superAdmin = await gateFor(world.adapter, {
      userId: SUPER_ID, adminIds: [], policy: null,
    });
    // Without a policy the env super id is unknown; the bootstrap admin still replies.
    assert.equal(superAdmin.reply, false);
    const admin = await gateFor(world.adapter, {
      userId: ADMIN_ID, adminIds: [ADMIN_ID], policy: null,
    });
    assert.equal(admin.reply, true);
  } finally {
    world.close();
  }
});

test('every silent role sends nothing on private, callback and group paths', async () => {
  const world = await silentWorld();
  try {
    for (const members of [true, false]) {
      for (const admins of [true, false]) {
        for (const everyone of [true, false]) {
          const switches = switchesFor({ members, admins, everyone });
          for (const [role, user] of Object.entries(ROLE_ID)) {
            const policy = buildPolicy({
              superAdminId: SUPER_ID,
              settings: settingsFor(switches),
            });
            const sent = await runEveryPath(world, user, policy);
            const allowed = expectedReply(role, switches);
            if (allowed) {
              assert.ok(sent > 0, `${role} ${JSON.stringify(switches)} should reply`);
            } else {
              assert.equal(sent, 0, `${role} ${JSON.stringify(switches)} must be silent`);
            }
          }
        }
      }
    }
  } finally {
    world.close();
  }
});

test('a silent member gets no throttle message after the command limit', async () => {
  const world = await silentWorld();
  try {
    const policy = buildPolicy({
      superAdminId: SUPER_ID,
      settings: { silent_members: true, silent_admins: false, silent_everyone: false },
    });
    const ctx = await makeCtx(world, { policy });
    for (let index = 0; index < 12; index += 1) {
      await processUpdate(world.adapter, privateUpdate({
        fromId: MEMBER_ID,
        username: 'user_a',
        text: '/score',
        messageId: 6000 + index,
      }), ctx);
    }
    assert.equal(await outboxCount(world), 0);
  } finally {
    world.close();
  }
});

test('break-glass replies for a silenced member, and the author still sees why', async () => {
  const world = await silentWorld();
  try {
    const silent = buildPolicy({
      superAdminId: SUPER_ID,
      settings: { silent_members: true, silent_admins: true, silent_everyone: true },
    });
    assert.equal(await runEveryPath(world, MEMBER_ID, silent), 0);
    const forced = buildPolicy({
      superAdminId: SUPER_ID,
      forceReplies: true,
      settings: { silent_members: true, silent_admins: true, silent_everyone: true },
    });
    const ctx = await makeCtx(world, { policy: forced });
    assert.equal(ctx.policy.forceReplies, true);
    const before = await outboxCount(world);
    await processUpdate(world.adapter, privateUpdate({
      fromId: MEMBER_ID, username: 'user_a', text: '/start', messageId: 6500,
    }), ctx);
    assert.ok((await outboxCount(world)) > before);
  } finally {
    world.close();
  }
});

test('silence does not stop task tracking, replies or scoring', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: MEMBER_ID, joinDay: '2026-06-01' }],
  });
  await prepareSupergroup(world);
  try {
    const policy = buildPolicy({
      superAdminId: SUPER_ID,
      settings: { silent_members: true, silent_admins: false, silent_everyone: false },
    });
    const ctx = await makeCtx(world, { policy, now: telegramDate('2026-06-01', '10:00:00') });
    await processUpdate(world.adapter, messageUpdate({
      messageId: 11,
      fromId: SETTER_ID,
      username: 'setter',
      text: 'https://x.com/setter/status/11',
      date: telegramDate('2026-06-01', '09:00:00'),
    }), ctx);
    await processUpdate(world.adapter, messageUpdate({
      messageId: 12,
      fromId: MEMBER_ID,
      username: 'user_a',
      text: 'https://x.com/a/status/12',
      replyTo: 11,
      date: telegramDate('2026-06-01', '09:30:00'),
    }), ctx);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks')).n, 1);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM replies')).n, 1);
    assert.equal((await world.adapter.get(
      "SELECT COUNT(*) AS n FROM links WHERE origin = 'reply'",
    )).n, 1);

    await world.adapter.run('DELETE FROM outbox');
    await processUpdate(world.adapter, privateUpdate({
      fromId: MEMBER_ID, username: 'user_a', text: '/start', messageId: 13,
    }), ctx);
    assert.equal(await outboxCount(world), 0);
  } finally {
    world.close();
  }
});

test('roles still work when the 0004 tables are absent', async () => {
  const raw = openTestDb({ migrations: false });
  const db = sqliteAdapter(raw);
  try {
    assert.equal(await resolveRole(db, SUPER_ID, { superAdminId: SUPER_ID }), 'super_admin');
    assert.equal(await resolveRole(db, ADMIN_ID, { adminIds: [ADMIN_ID] }), 'admin');
    assert.equal(await resolveRole(db, MEMBER_ID, { adminIds: [] }), 'other');
    const admin = await gateFor(db, {
      userId: ADMIN_ID,
      adminIds: [ADMIN_ID],
      policy: buildPolicy({ superAdminId: SUPER_ID, settingsFailed: true }),
    });
    assert.equal(admin.role, 'admin');
    assert.equal(admin.reply, true);
  } finally {
    raw.close();
  }
});

test('the migration is additive and creates the four admin tables', async () => {
  const world = await makeWorld({ members: [] });
  try {
    const rows = await world.adapter.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
    const names = rows.map((row) => row.name);
    for (const table of ['admins', 'activity_log', 'import_batches', 'admin_confirms']) {
      assert.ok(names.includes(table), table);
    }
  } finally {
    world.close();
  }
});
