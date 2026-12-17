import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE, ts } from './helpers/world.mjs';
import {
  addMember,
  armyForTopic,
  editMember,
  eraseMember,
  linkOnSight,
  listUnlinkedMembers,
  mapArmyTopic,
  parseMemberLines,
  relinkMember,
} from '../src/members.js';
import { addDuplicateOverride, getMemberAudit, getMemberScore } from '../src/scoring.js';

const CHAT = -1001000000001;

test('bulk member lines accept @username, numeric id and optional X username', () => {
  const parsed = parseMemberLines(`
    @user_a x_name_a
    1002
    @user_b
    # comment
    not a line

    @user_c @x_name_c extra
  `);
  assert.deepEqual(parsed, [
    { userId: null, username: 'user_a', xUsername: 'x_name_a' },
    { userId: 1002, username: null, xUsername: null },
    { userId: null, username: 'user_b', xUsername: null },
    { userId: null, username: 'user_c', xUsername: 'x_name_c' },
  ]);
});

test('a pending member is linked on sight and a changed username is updated', async () => {
  const world = await makeWorld({ members: [] });
  try {
    const added = await addMember(world.adapter, {
      username: 'user_a', armyId: 1, joinDay: '2026-06-01',
      actorUserId: 1, now: ts('2026-06-01'),
    });
    assert.equal(added.created, true);
    assert.equal((await listUnlinkedMembers(world.adapter)).length, 1);

    const linked = await linkOnSight(world.adapter, { userId: 1001, username: 'user_a' });
    assert.equal(linked.id, added.memberId);
    assert.equal((await listUnlinkedMembers(world.adapter)).length, 0);

    const renamed = await linkOnSight(world.adapter, { userId: 1001, username: 'user_a_new' });
    assert.equal(renamed.id, added.memberId);
    const row = await world.adapter.get('SELECT username FROM members WHERE id = ?', [added.memberId]);
    assert.equal(row.username, 'user_a_new');
  } finally {
    world.close();
  }
});

test('adding an existing username does not create a second member row', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    const result = await addMember(world.adapter, {
      username: 'user_a', armyId: 1, joinDay: '2026-06-01',
      actorUserId: 1, now: ts('2026-06-02'),
    });
    assert.equal(result.memberId, world.memberId('user_a'));
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS count FROM members WHERE username = 'user_a'")).count, 1);
    await assert.rejects(
      addMember(world.adapter, {
        username: 'user_a', userId: 2002, armyId: 1, joinDay: '2026-06-01',
        actorUserId: 1, now: ts('2026-06-02'),
      }),
      /already linked/,
    );
  } finally {
    world.close();
  }
});

test('members can be added by numeric id and edited', async () => {
  const world = await makeWorld({ members: [] });
  try {
    const added = await addMember(world.adapter, {
      userId: 1002, armyId: 2, joinDay: '2026-06-01',
      actorUserId: 1, now: ts('2026-06-01'),
    });
    await editMember(world.adapter, {
      memberId: added.memberId, xUsername: 'x_user_b', actorUserId: 1, now: ts('2026-06-02'),
    });
    const row = await world.adapter.get('SELECT * FROM members WHERE id = ?', [added.memberId]);
    assert.equal(row.user_id, 1002);
    assert.equal(row.x_username, 'x_user_b');
    assert.equal(row.username, null);
  } finally {
    world.close();
  }
});

test('re-linking to a new id makes the old id stop counting', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    assert.equal((await getMemberScore(world.adapter, {
      memberId: world.memberId('user_a'), ...JUNE, settings: world.settings,
    })).counted, 1);
    await relinkMember(world.adapter, {
      memberId: world.memberId('user_a'), userId: 1002, actorUserId: 1,
      now: ts('2026-06-02'), reason: 'new account',
    });
    assert.equal((await getMemberScore(world.adapter, {
      memberId: world.memberId('user_a'), ...JUNE, settings: world.settings,
    })).counted, 0);
  } finally {
    world.close();
  }
});

test('erase permanently deletes member personal data and keeps an anonymous audit entry', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    const memberId = world.memberId('user_a');
    await addDuplicateOverride(world.adapter, {
      replyChatId: CHAT, replyMessageId: 10, actorUserId: 1,
      reason: 'test', now: ts('2026-06-02'),
    });
    await world.adapter.run(
      `INSERT INTO notices (reply_chat_id, reply_message_id, status, created_at, updated_at)
       VALUES (?, 10, 'duplicate', 1, 1)`,
      [CHAT],
    );
    await world.adapter.run(
      `INSERT INTO outbox (method, params_json, dedupe_key, send_after, created_at)
       VALUES ('sendMessage', ?, 'member-dm', 0, 0)`,
      [JSON.stringify({ chat_id: 1001, text: 'private' })],
    );
    await world.adapter.run(
      `INSERT INTO failed_updates (update_json, received_at, last_error)
       VALUES (?, 0, 'Error')`,
      [JSON.stringify({ update_id: 9, message: { from: { id: 1001 }, text: 'private' } })],
    );
    await world.adapter.run(
      'INSERT INTO command_usage (user_id, window_minute, count) VALUES (1001, 1, 1)',
    );
    await eraseMember(world.adapter, {
      memberId, actorUserId: 1, now: ts('2026-06-03'), reason: 'request',
    });
    for (const [sql, params] of [
      ['SELECT COUNT(*) AS n FROM members WHERE user_id = ?', [1001]],
      ['SELECT COUNT(*) AS n FROM memberships WHERE member_id = ?', [memberId]],
      ['SELECT COUNT(*) AS n FROM replies WHERE sender_user_id = ?', [1001]],
      ['SELECT COUNT(*) AS n FROM links WHERE chat_id = ? AND message_id = 10', [CHAT]],
      ['SELECT COUNT(*) AS n FROM notices WHERE reply_chat_id = ? AND reply_message_id = 10', [CHAT]],
      ['SELECT COUNT(*) AS n FROM duplicate_overrides WHERE reply_chat_id = ? AND reply_message_id = 10', [CHAT]],
      ["SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key = 'member-dm'", []],
      ['SELECT COUNT(*) AS n FROM failed_updates', []],
      ['SELECT COUNT(*) AS n FROM command_usage WHERE user_id = 1001', []],
    ]) {
      const row = await world.adapter.get(sql, params);
      assert.equal(row.n, 0, sql);
    }
    const audit = await world.adapter.get(
      "SELECT * FROM audit_log WHERE action = 'erase_member' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(audit);
    assert.equal(audit.target_id, String(memberId));
    assert.equal(audit.reason, 'request');
    assert.equal(JSON.stringify(audit).includes('user_a'), false);
    assert.equal((await getMemberAudit(world.adapter, {
      memberId, ...JUNE, settings: world.settings,
    })).length, 0);
  } finally {
    world.close();
  }
});

test('topic-to-Army mapping is stored and editable', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await mapArmyTopic(world.adapter, {
      chatId: CHAT, topicId: 700, armyId: 3, actorUserId: 1, now: ts('2026-06-01'),
    });
    assert.equal((await armyForTopic(world.adapter, CHAT, 700)).army_id, 3);
    await mapArmyTopic(world.adapter, {
      chatId: CHAT, topicId: 700, armyId: 4, actorUserId: 1, now: ts('2026-06-02'),
    });
    assert.equal((await armyForTopic(world.adapter, CHAT, 700)).army_id, 4);
    assert.equal((await armyForTopic(world.adapter, CHAT, 701)), null);
    await mapArmyTopic(world.adapter, {
      chatId: CHAT, topicId: 700, armyId: 4, actorUserId: 1, now: ts('2026-06-03'),
    });
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'map_topic'")).count, 2);
  } finally {
    world.close();
  }
});
