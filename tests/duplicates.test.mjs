import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE, ts } from './helpers/world.mjs';
import { readSettings } from '../src/settings.js';
import {
  addDuplicateOverride,
  addManualCompletion,
  getMemberAudit,
  getMemberScore,
  getReplyStatus,
  getScoreRows,
  removeManualCompletion,
  taskCompletedByAnyone,
  undoVoidTask,
  voidTask,
} from '../src/scoring.js';
import { storeReply, storeTask } from '../src/store.js';

const CHAT = -1001000000001;

async function setSetting(world, key, value) {
  await world.adapter.run('UPDATE settings SET value = ? WHERE key = ?', [value, key]);
  world.settings = await readSettings(world.adapter);
}

async function counts(world, username) {
  return getMemberScore(world.adapter, {
    memberId: world.memberId(username), ...JUNE, settings: world.settings,
  });
}

test('first use counts across members and tasks; later use is flagged', async () => {
  const world = await makeWorld({
    members: [
      { username: 'alice', userId: 1001, joinDay: '2026-06-01' },
      { username: 'bob', userId: 1002, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 11, replyTo: 2, userId: 1002, time: '11:00:00', links: links('https://x.com/b/status/500') },
    ],
  });
  try {
    assert.equal((await counts(world, 'alice')).counted, 1);
    assert.equal((await counts(world, 'bob')).counted, 0);
    const status = await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 11, settings: world.settings,
    });
    assert.equal(status.status, 'duplicate');
  } finally {
    world.close();
  }
});

test('same time is tie-broken by message id, even when inserted out of order', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 301, replyTo: 1, userId: 1001, time: '12:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 300, replyTo: 2, userId: 1001, time: '12:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    assert.equal((await counts(world, 'bob')).counted, 1);
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 300, settings: world.settings,
    })).status, 'counted');
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 301, settings: world.settings,
    })).status, 'duplicate');
  } finally {
    world.close();
  }
});

test('same-second link across two members is a tie: lower message id wins in both arrival orders', async () => {
  const build = (reverse) => makeWorld({
    members: [
      { username: 'alice', userId: 1001, joinDay: '2026-06-01' },
      { username: 'bob', userId: 1002, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: reverse
      ? [
        { messageId: 301, replyTo: 2, userId: 1002, time: '12:00:00', links: links('https://x.com/b/status/500') },
        { messageId: 300, replyTo: 1, userId: 1001, time: '12:00:00', links: links('https://x.com/a/status/500') },
      ]
      : [
        { messageId: 300, replyTo: 1, userId: 1001, time: '12:00:00', links: links('https://x.com/a/status/500') },
        { messageId: 301, replyTo: 2, userId: 1002, time: '12:00:00', links: links('https://x.com/b/status/500') },
      ],
  });
  const forward = await build(false);
  const reverse = await build(true);
  try {
    for (const world of [forward, reverse]) {
      assert.equal((await getReplyStatus(world.adapter, {
        chatId: CHAT, messageId: 300, settings: world.settings,
      })).status, 'counted');
      assert.equal((await getReplyStatus(world.adapter, {
        chatId: CHAT, messageId: 301, settings: world.settings,
      })).status, 'duplicate');
      assert.equal((await counts(world, 'alice')).counted, 1);
      assert.equal((await counts(world, 'bob')).counted, 0);
    }
  } finally {
    forward.close();
    reverse.close();
  }
});

test('earlier arrival inserted later wins because dedupe is computed at query time', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 500, replyTo: 2, userId: 1001, time: '12:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 501, replyTo: 1, userId: 1001, time: '11:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 501, settings: world.settings,
    })).status, 'counted');
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 500, settings: world.settings,
    })).status, 'duplicate');
  } finally {
    world.close();
  }
});

test('an edit that adds a link uses the edit date and the reply counts', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 600, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/10') },
    ],
  });
  try {
    await storeReply(world.adapter, {
      chatId: CHAT,
      messageId: 600,
      replyToMessageId: 1,
      senderUserId: 1001,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: links('https://x.com/a/status/10', 'https://x.com/a/status/11'),
      editedAt: ts('2026-06-01', '12:00:00'),
      now: ts('2026-06-01', '12:00:00'),
    });
    assert.equal((await counts(world, 'bob')).counted, 1);
    const rows = await world.adapter.all(
      `SELECT key, link_time FROM links WHERE chat_id = ? AND message_id = 600 AND origin = 'reply' ORDER BY key`,
      [CHAT],
    );
    assert.deepEqual(rows.map((row) => [row.key, row.link_time]), [
      ['x:10', ts('2026-06-01', '10:00:00')],
      ['x:11', ts('2026-06-01', '12:00:00')],
    ]);
  } finally {
    world.close();
  }
});

test('a link removed by an edit stops being a prior use', async () => {
  const world = await makeWorld({
    members: [
      { username: 'alice', userId: 1001, joinDay: '2026-06-01' },
      { username: 'bob', userId: 1002, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 700, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/10') },
      { messageId: 701, replyTo: 2, userId: 1002, time: '11:00:00', links: links('https://x.com/a/status/10') },
    ],
  });
  try {
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 701, settings: world.settings,
    })).status, 'duplicate');
    await storeReply(world.adapter, {
      chatId: CHAT,
      messageId: 700,
      replyToMessageId: 1,
      senderUserId: 1001,
      postedAt: ts('2026-06-01', '10:00:00'),
      links: [],
      editedAt: ts('2026-06-01', '12:00:00'),
      now: ts('2026-06-01', '12:00:00'),
    });
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 701, settings: world.settings,
    })).status, 'counted');
    assert.equal((await counts(world, 'alice')).counted, 0);
  } finally {
    world.close();
  }
});

test('a voided task stops using links and leaves the eligible set; undo restores both', async () => {
  const world = await makeWorld({
    members: [
      { username: 'alice', userId: 1001, joinDay: '2026-06-01' },
      { username: 'bob', userId: 1002, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 800, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 801, replyTo: 2, userId: 1002, time: '11:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 801, settings: world.settings,
    })).status, 'duplicate');
    await voidTask(world.adapter, {
      chatId: CHAT, messageId: 1, actorUserId: 1, reason: 'test', now: ts('2026-06-02'),
    });
    const alice = await counts(world, 'alice');
    assert.equal(alice.eligible, 1);
    assert.equal(alice.counted, 0);
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 801, settings: world.settings,
    })).status, 'counted');
    await undoVoidTask(world.adapter, {
      chatId: CHAT, messageId: 1, actorUserId: 1, reason: 'undo', now: ts('2026-06-03'),
    });
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 801, settings: world.settings,
    })).status, 'duplicate');
    assert.equal((await counts(world, 'alice')).eligible, 2);
  } finally {
    world.close();
  }
});

test('an override affects only that reply', async () => {
  const world = await makeWorld({
    members: [
      { username: 'alice', userId: 1001, joinDay: '2026-06-01' },
      { username: 'bob', userId: 1002, joinDay: '2026-06-01' },
      { username: 'carol', userId: 1003, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
      { messageId: 3, links: links('https://x.com/setter/status/3') },
    ],
    replies: [
      { messageId: 900, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 901, replyTo: 2, userId: 1002, time: '11:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 902, replyTo: 3, userId: 1003, time: '12:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    await addDuplicateOverride(world.adapter, {
      replyChatId: CHAT, replyMessageId: 901, actorUserId: 1,
      reason: 'different work', now: ts('2026-06-02'),
    });
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 901, settings: world.settings,
    })).status, 'counted');
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 902, settings: world.settings,
    })).status, 'duplicate');
    assert.equal((await counts(world, 'bob')).counted, 1);
    assert.equal((await counts(world, 'carol')).counted, 0);
  } finally {
    world.close();
  }
});

test('a task own link is not proof by default and is proof when the setting is on', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/100') }],
    replies: [
      { messageId: 1000, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/bob/status/100') },
    ],
  });
  try {
    assert.equal((await counts(world, 'bob')).counted, 0);
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 1000, settings: world.settings,
    })).status, 'wrong_type');
    await setSetting(world, 'task_own_link_counts', 'true');
    assert.equal((await counts(world, 'bob')).counted, 1);
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 1000, settings: world.settings,
    })).status, 'counted');
  } finally {
    world.close();
  }
});

test('dedupe scope month compares only the same UTC month', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-05-01' }],
    tasks: [
      { messageId: 1, day: '2026-06-30', time: '10:00:00', links: links('https://x.com/setter/status/1') },
      { messageId: 2, day: '2026-07-01', time: '10:00:00', links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 1100, replyTo: 1, userId: 1001, day: '2026-06-30', time: '11:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 1101, replyTo: 2, userId: 1001, day: '2026-07-01', time: '11:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 1101, settings: world.settings,
    })).status, 'duplicate');
    await setSetting(world, 'dedupe_scope', 'month');
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 1101, settings: world.settings,
    })).status, 'counted');
  } finally {
    world.close();
  }
});

test('CHAT tasks accept Telegram and Discord message links; X tasks reject them', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, links: links('https://t.me/setter/1') },
      { messageId: 2, links: links('https://t.me/setter/2') },
      { messageId: 3, links: links('https://x.com/setter/status/3') },
    ],
    replies: [
      { messageId: 1200, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://t.me/c/1/222') },
      { messageId: 1201, replyTo: 2, userId: 1001, time: '11:00:00', links: links('https://discord.com/channels/1/2/333') },
      { messageId: 1202, replyTo: 3, userId: 1001, time: '12:00:00', links: links('https://t.me/c/1/444') },
    ],
  });
  try {
    const score = await counts(world, 'bob');
    assert.equal(score.eligible, 3);
    assert.equal(score.counted, 2);
    assert.equal(score.x_eligible, 1);
    assert.equal(score.x_counted, 0);
    assert.equal(score.chat_eligible, 2);
    assert.equal(score.chat_counted, 2);
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 1202, settings: world.settings,
    })).status, 'wrong_type');
  } finally {
    world.close();
  }
});

test('profile-only and shortened links obey their settings', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 1300, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/bob') },
      { messageId: 1301, replyTo: 2, userId: 1001, time: '11:00:00', links: links('https://t.co/abc') },
    ],
  });
  try {
    assert.equal((await counts(world, 'bob')).counted, 0);
    await setSetting(world, 'profile_only_x_counts', 'true');
    await setSetting(world, 'shortened_links_count', 'true');
    assert.equal((await counts(world, 'bob')).counted, 2);
  } finally {
    world.close();
  }
});

test('manual completions and overrides do not duplicate audit rows on replay', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 11, replyTo: 2, userId: 1002, time: '11:00:00', links: links('https://x.com/b/status/500') },
    ],
  });
  try {
    const memberId = world.memberId('user_a');
    await addManualCompletion(world.adapter, {
      taskChatId: CHAT, taskMessageId: 2, memberId, actorUserId: 1,
      reason: 'same reason', now: ts('2026-06-02'),
    });
    await addManualCompletion(world.adapter, {
      taskChatId: CHAT, taskMessageId: 2, memberId, actorUserId: 1,
      reason: 'same reason', now: ts('2026-06-03'),
    });
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'add_manual_completion'")).count, 1);

    await addDuplicateOverride(world.adapter, {
      replyChatId: CHAT, replyMessageId: 11, actorUserId: 1,
      reason: 'same override', now: ts('2026-06-02'),
    });
    await addDuplicateOverride(world.adapter, {
      replyChatId: CHAT, replyMessageId: 11, actorUserId: 1,
      reason: 'same override', now: ts('2026-06-03'),
    });
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'override_duplicate'")).count, 1);
  } finally {
    world.close();
  }
});

test('editing a task recomputes its type and links', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 1400, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://t.me/c/1/222') },
    ],
  });
  try {
    assert.equal((await counts(world, 'bob')).counted, 0);
    await storeTask(world.adapter, {
      chatId: CHAT,
      messageId: 1,
      topicId: 101,
      armyId: 1,
      setterId: 900,
      postedAt: ts('2026-06-01', '09:00:00'),
      links: links('https://t.me/setter/1'),
      editedAt: ts('2026-06-01', '11:00:00'),
      now: ts('2026-06-01', '11:00:00'),
    });
    const task = await world.adapter.get('SELECT type FROM tasks WHERE chat_id = ? AND message_id = 1', [CHAT]);
    assert.equal(task.type, 'CHAT');
    assert.equal((await counts(world, 'bob')).counted, 1);
  } finally {
    world.close();
  }
});

test('a reply with one duplicate and one new link counts', async () => {
  const world = await makeWorld({
    members: [
      { username: 'alice', userId: 1001, joinDay: '2026-06-01' },
      { username: 'bob', userId: 1002, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 1500, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 1501, replyTo: 2, userId: 1002, time: '11:00:00', links: links('https://x.com/a/status/500', 'https://x.com/a/status/501') },
    ],
  });
  try {
    assert.equal((await counts(world, 'bob')).counted, 1);
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 1501, settings: world.settings,
    })).status, 'counted');
  } finally {
    world.close();
  }
});

test('task completion is detected for notice suppression, and voiding clears it', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 1600, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    assert.equal(await taskCompletedByAnyone(world.adapter, {
      chatId: CHAT, messageId: 1, settings: world.settings,
    }), true);
    await voidTask(world.adapter, {
      chatId: CHAT, messageId: 1, actorUserId: 1, reason: 'test', now: ts('2026-06-02'),
    });
    assert.equal(await taskCompletedByAnyone(world.adapter, {
      chatId: CHAT, messageId: 1, settings: world.settings,
    }), false);
  } finally {
    world.close();
  }
});

test('a non-member reply does not mark a task completed for notice suppression', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 20, replyTo: 1, userId: 9999, time: '10:00:00', links: links('https://x.com/stranger/status/500') },
    ],
  });
  try {
    assert.equal(await taskCompletedByAnyone(world.adapter, {
      chatId: CHAT, messageId: 1, settings: world.settings,
    }), false);
    assert.equal((await counts(world, 'user_a')).counted, 0);
  } finally {
    world.close();
  }
});

test('manual completion adds and removes a count without using links', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    const memberId = world.memberId('bob');
    await addManualCompletion(world.adapter, {
      taskChatId: CHAT, taskMessageId: 1, memberId, actorUserId: 1,
      reason: 'done offline', now: ts('2026-06-02'),
    });
    assert.equal((await counts(world, 'bob')).counted, 1);
    const audit = await getMemberAudit(world.adapter, {
      memberId, ...JUNE, settings: world.settings,
    });
    assert.equal(audit[0].manual_counted, true);
    assert.equal(audit[0].flag_reason, 'manual completion');
    await removeManualCompletion(world.adapter, {
      taskChatId: CHAT, taskMessageId: 1, memberId, actorUserId: 1,
      reason: 'mistake', now: ts('2026-06-03'),
    });
    assert.equal((await counts(world, 'bob')).counted, 0);
  } finally {
    world.close();
  }
});

test('Telegram and Discord canonical forms collide across hosts and case', async () => {
  const world = await makeWorld({
    members: [
      { username: 'alice', userId: 1001, joinDay: '2026-06-01' },
      { username: 'bob', userId: 1002, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://t.me/setter/1') },
      { messageId: 2, links: links('https://t.me/setter/2') },
      { messageId: 3, links: links('https://discord.com/channels/1/2/3') },
      { messageId: 4, links: links('https://discord.com/channels/1/2/4') },
    ],
    replies: [
      { messageId: 1700, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://t.me/Name/500') },
      { messageId: 1701, replyTo: 2, userId: 1002, time: '11:00:00', links: links('https://telegram.me/NAME/topic/000500') },
      { messageId: 1702, replyTo: 3, userId: 1001, time: '12:00:00', links: links('https://canary.discord.com/channels/10/20/300') },
      { messageId: 1703, replyTo: 4, userId: 1002, time: '13:00:00', links: links('https://discordapp.com/channels/10/20/300') },
    ],
  });
  try {
    assert.equal((await counts(world, 'bob')).counted, 0);
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 1701, settings: world.settings,
    })).status, 'duplicate');
    assert.equal((await getReplyStatus(world.adapter, {
      chatId: CHAT, messageId: 1703, settings: world.settings,
    })).status, 'duplicate');
  } finally {
    world.close();
  }
});

test('a task own link removed by an edit is no longer excluded as proof', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/100') }],
    replies: [
      { messageId: 1800, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/bob/status/100') },
    ],
  });
  try {
    assert.equal((await counts(world, 'bob')).counted, 0);
    await storeTask(world.adapter, {
      chatId: CHAT,
      messageId: 1,
      topicId: 101,
      armyId: 1,
      setterId: 900,
      postedAt: ts('2026-06-01', '09:00:00'),
      links: links('https://x.com/setter/status/200'),
      editedAt: ts('2026-06-01', '11:00:00'),
      now: ts('2026-06-01', '11:00:00'),
    });
    assert.equal((await counts(world, 'bob')).counted, 1);
  } finally {
    world.close();
  }
});

test('unrecognised tasks never count and show the reason', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{
      messageId: 1,
      links: links('https://x.com/setter/status/1', 'https://t.me/setter/2'),
    }],
    replies: [
      { messageId: 1900, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    assert.equal((await counts(world, 'bob')).counted, 0);
    const audit = await getMemberAudit(world.adapter, {
      memberId: world.memberId('bob'), ...JUNE, settings: world.settings,
    });
    assert.equal(audit[0].flag_reason, 'task unrecognised');
  } finally {
    world.close();
  }
});
