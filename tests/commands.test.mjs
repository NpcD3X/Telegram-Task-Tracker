import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE } from './helpers/world.mjs';
import {
  CHAT, ADMIN_ID, SETTER_ID, messageUpdate, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { fakeTelegram } from '../src/telegram.js';
import { readSettings } from '../src/settings.js';
import { getMemberScore, voidTask } from '../src/scoring.js';
import { drainOutbox } from '../src/outbox.js';
import { runCron } from '../src/cron.js';
import { buildBackup } from '../src/backup.js';

async function ctx(world, { telegram = fakeTelegram(), now = telegramDate('2026-06-01', '12:00:00') } = {}) {
  world.settings = await readSettings(world.adapter);
  return {
    settings: world.settings,
    supergroupChatId: CHAT,
    adminIds: [ADMIN_ID],
    now,
    telegram,
    retryFailed: async () => ({ tried: 0, succeeded: 0, failed: 0 }),
  };
}

async function privateCommand(world, text, options = {}) {
  const context = await ctx(world, options);
  const messageId = options.messageId ?? 1000;
  await processUpdate(world.adapter, privateUpdate({
    fromId: options.fromId ?? ADMIN_ID,
    username: options.username ?? 'admin',
    text,
    messageId,
  }), context);
  return { context, messageId };
}

async function lastText(world) {
  const row = await world.adapter.get('SELECT * FROM outbox ORDER BY id DESC LIMIT 1');
  return row ? JSON.parse(row.params_json) : null;
}

test('a member /start shows score, split and outstanding task links', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '11:00:00', links: links('https://x.com/a/status/5') },
    ],
  });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/start', { fromId: 1001, username: 'user_a', messageId: 50 });
    const text = (await lastText(world)).text;
    assert.match(text, /Your score/);
    assert.match(text, /1\/2 \(50\.0%\)/);
    assert.match(text, /X 1\/2/);
    assert.match(text, /Outstanding \(1\)/);
    assert.match(text, /https:\/\/t\.me\/c\//);
    assert.match(text, /<a href=/);
  } finally {
    world.close();
  }
});

test('/outstanding paginates every remaining task with a link', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: Array.from({ length: 25 }, (_, index) => ({
      messageId: 100 + index,
      day: '2026-06-01',
      links: links(`https://x.com/setter/status/${100 + index}`),
    })),
  });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/outstanding 2026-06 3', { fromId: 1001, username: 'user_a', messageId: 55 });
    const text = (await lastText(world)).text;
    assert.match(text, /Page 3\/3/);
    assert.match(text, /2026-06-01/);
    assert.match(text, /https:\/\/t\.me\/c\//);
    assert.match(text, /no reply/);
  } finally {
    world.close();
  }
});

test('member ranges over 12 months are refused; a 12-month range is accepted', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-01-01' }],
  });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/score 2026-01-01..2027-02-01', {
      fromId: 1001, username: 'user_a', messageId: 60,
    });
    assert.match((await lastText(world)).text, /limited to 12 months/);
    await privateCommand(world, '/outstanding 2026-01-01..2027-02-01', {
      fromId: 1001, username: 'user_a', messageId: 61,
    });
    assert.match((await lastText(world)).text, /limited to 12 months/);
    await privateCommand(world, '/score 2026-01-01..2026-12-31', {
      fromId: 1001, username: 'user_a', messageId: 62,
    });
    assert.match((await lastText(world)).text, /Your score — 2026-01-01..2026-12-31/);
  } finally {
    world.close();
  }
});

test('a member is limited to ten commands a minute', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    await prepareSupergroup(world);
    for (let index = 0; index < 10; index += 1) {
      await privateCommand(world, '/myid', {
        fromId: 1001, username: 'user_a', messageId: 300 + index,
      });
    }
    await privateCommand(world, '/myid', {
      fromId: 1001, username: 'user_a', messageId: 311,
    });
    assert.match((await lastText(world)).text, /Too many commands/);
    await privateCommand(world, '/myid', {
      fromId: 1001, username: 'user_a', messageId: 312,
    });
    assert.equal((await lastText(world)).text, 'Too many commands. Please wait a minute and try again.');
    assert.equal((await world.adapter.get('SELECT SUM(count) AS count FROM command_usage')).count, 10);
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS count FROM outbox WHERE params_json LIKE '%Too many commands%'")).count, 1);
  } finally {
    world.close();
  }
});

test('an unlinked member is told what to do; /myid shows the numeric id', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/start', { fromId: 2001, username: 'stranger', messageId: 51 });
    assert.match((await lastText(world)).text, /not linked/);
    await privateCommand(world, '/myid', { fromId: 2001, username: 'stranger', messageId: 52 });
    assert.match((await lastText(world)).text, /<code>2001<\/code>/);
  } finally {
    world.close();
  }
});

test('admin score, missed, audit and tasks screens are produced', async () => {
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
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/5') },
    ],
  });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/score Global 2026-06', { messageId: 100 });
    let text = (await lastText(world)).text;
    assert.match(text, /Global Army — 2026-06/);
    assert.match(text, /@user_a/);
    assert.match(text, /Average/);

    await privateCommand(world, '/missed Global 85 2026-06', { messageId: 101 });
    text = (await lastText(world)).text;
    assert.match(text, /below 85%/);
    assert.match(text, /@user_b/);

    await privateCommand(world, '/audit @user_a 2026-06', { messageId: 102 });
    text = (await lastText(world)).text;
    assert.match(text, /Counted/);
    assert.match(text, /Not counted/);
    assert.match(text, /X 1\/2|CHAT 0\/0/);

    await privateCommand(world, '/tasks Global today', { messageId: 103 });
    text = (await lastText(world)).text;
    assert.match(text, /Global tasks — today/);
    const keyboard = (await lastText(world)).reply_markup.inline_keyboard;
    assert.ok(keyboard.length >= 1);
    assert.match(keyboard[0][0].callback_data, /^v:/);
  } finally {
    world.close();
  }
});

test('non-admins cannot reach admin screens or callbacks', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/status', { fromId: 3003, username: 'stranger', messageId: 110 });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM outbox')).count, 0);
    await privateCommand(world, '/settings', { fromId: 3003, username: 'stranger', messageId: 111 });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM outbox')).count, 0);

    const context = await ctx(world);
    await processUpdate(world.adapter, {
      update_id: 2,
      callback_query: {
        id: 'cb-no',
        from: { id: 3003 },
        message: { message_id: 500, chat: { id: 3003, type: 'private' } },
        data: 's:dn:false',
      },
    }, context);
    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'duplicate_notice_enabled'")).value, 'true');
    const answer = await lastText(world);
    assert.equal(answer.text, 'Not available.');
  } finally {
    world.close();
  }
});

test('the settings button changes a setting, edits the screen and writes audit', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/settings', { messageId: 120 });
    const keyboard = (await lastText(world)).reply_markup.inline_keyboard;
    assert.equal(keyboard[0][0].callback_data, 's:cm:false', 'master switch is the first button');
    const data = keyboard.flat().map((button) => button.callback_data).find((item) => item.startsWith('s:dn:'));
    assert.equal(data, 's:dn:false');

    const context = await ctx(world);
    await processUpdate(world.adapter, {
      update_id: 3,
      callback_query: {
        id: 'cb-settings',
        from: { id: ADMIN_ID },
        message: { message_id: 700, chat: { id: ADMIN_ID, type: 'private' } },
        data,
      },
    }, context);

    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'duplicate_notice_enabled'")).value, 'false');
    const edit = await world.adapter.get("SELECT * FROM outbox WHERE method = 'editMessageText' ORDER BY id DESC LIMIT 1");
    assert.ok(edit);
    assert.match(JSON.parse(edit.params_json).text, /duplicate_notice_enabled = false/);
    assert.doesNotMatch(JSON.parse(edit.params_json).reply_markup.inline_keyboard[0][0].callback_data, /Promise/);
    const audit = await world.adapter.get("SELECT * FROM audit_log WHERE action = 'change_setting' ORDER BY id DESC LIMIT 1");
    assert.ok(audit);
    assert.equal(audit.target_id, 'duplicate_notice_enabled');
  } finally {
    world.close();
  }
});

test('pressing a setting button for the current value does nothing and audits nothing', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/settings', { messageId: 121 });
    const context = await ctx(world);
    await processUpdate(world.adapter, {
      update_id: 33,
      callback_query: {
        id: 'cb-same',
        from: { id: ADMIN_ID },
        message: { message_id: 701, chat: { id: ADMIN_ID, type: 'private' } },
        data: 's:dn:true',
      },
    }, context);
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'change_setting'")).count, 0);
    const answer = await lastText(world);
    assert.equal(answer.text, 'No change.');
  } finally {
    world.close();
  }
});

test('all generated callback data stays under 64 bytes and message text under 4096', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    await prepareSupergroup(world);
    for (const [index, text] of ['/settings', '/tasks Global today', '/members 1', '/status', '/duplicates'].entries()) {
      await privateCommand(world, text, { messageId: 200 + index });
    }
    const rows = await world.adapter.all('SELECT * FROM outbox');
    for (const row of rows) {
      const params = JSON.parse(row.params_json);
      assert.ok((params.text ?? '').length <= 4096, row.dedupe_key ?? row.id);
      for (const keyboardRow of params.reply_markup?.inline_keyboard ?? []) {
        for (const button of keyboardRow) {
          assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64, button.callback_data);
        }
      }
    }
  } finally {
    world.close();
  }
});

test('void and undo buttons change the task and audit the actor', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    await prepareSupergroup(world);
    const context = await ctx(world);
    await processUpdate(world.adapter, {
      update_id: 4,
      callback_query: {
        id: 'cb-void',
        from: { id: ADMIN_ID },
        message: { message_id: 700, chat: { id: ADMIN_ID, type: 'private' } },
        data: `v:${CHAT}:1`,
      },
    }, context);
    assert.ok((await world.adapter.get('SELECT voided_at FROM tasks WHERE message_id = 1')).voided_at);
    let audit = await world.adapter.get("SELECT * FROM audit_log WHERE action = 'void_task'");
    assert.equal(audit.actor_user_id, ADMIN_ID);

    await processUpdate(world.adapter, {
      update_id: 5,
      callback_query: {
        id: 'cb-undo',
        from: { id: ADMIN_ID },
        message: { message_id: 701, chat: { id: ADMIN_ID, type: 'private' } },
        data: `u:${CHAT}:1`,
      },
    }, context);
    assert.equal((await world.adapter.get('SELECT voided_at FROM tasks WHERE message_id = 1')).voided_at, null);
    audit = await world.adapter.get("SELECT * FROM audit_log WHERE action = 'undo_void_task'");
    assert.equal(audit.actor_user_id, ADMIN_ID);
  } finally {
    world.close();
  }
});

test('/void and /undo accept a pasted link, and /complete and /uncomplete work', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/void https://x.com/setter/status/1', { messageId: 130 });
    assert.ok((await world.adapter.get('SELECT voided_at FROM tasks WHERE message_id = 1')).voided_at);
    await privateCommand(world, '/undo https://x.com/setter/status/1', { messageId: 131 });
    assert.equal((await world.adapter.get('SELECT voided_at FROM tasks WHERE message_id = 1')).voided_at, null);

    await privateCommand(world, '/complete @user_a https://x.com/setter/status/1 done offline', { messageId: 132 });
    const memberId = (await world.adapter.get("SELECT id FROM members WHERE username = 'user_a'")).id;
    assert.equal((await getMemberScore(world.adapter, {
      memberId, ...JUNE, settings: world.settings,
    })).counted, 1);
    const manual = await world.adapter.get('SELECT * FROM manual_completions WHERE member_id = ?', [memberId]);
    assert.equal(manual.reason, 'done offline');

    await privateCommand(world, '/uncomplete @user_a https://x.com/setter/status/1 mistake', { messageId: 133 });
    assert.equal((await getMemberScore(world.adapter, {
      memberId, ...JUNE, settings: world.settings,
    })).counted, 0);
  } finally {
    world.close();
  }
});

test('/setchat sets the supergroup id and /maptopic edits the mapping', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/setchat -1001000000099', { messageId: 149 });
    assert.equal((await world.adapter.get("SELECT value FROM settings WHERE key = 'supergroup_chat_id'")).value, '-1001000000099');
    await privateCommand(world, '/maptopic 105 Russian', { messageId: 150 });
    assert.equal((await world.adapter.get('SELECT army_id FROM army_topics WHERE topic_id = 105')).army_id, 5);
    const audit = await world.adapter.get("SELECT * FROM audit_log WHERE action = 'set_supergroup'");
    assert.ok(audit);
  } finally {
    world.close();
  }
});

test('bulk add, member list, relink, remove, restore and erase commands work', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/addmember Persian 2026-06-01\n@user_a x_a\n1002\n@user_b', { messageId: 140 });
    const rows = await world.adapter.all('SELECT username, user_id FROM members ORDER BY username IS NULL, username');
    assert.equal(rows.length, 3);

    await privateCommand(world, '/members 1', { messageId: 141 });
    assert.match((await lastText(world)).text, /user_a/);

    await privateCommand(world, '/relink @user_a 1001', { messageId: 142 });
    assert.equal((await world.adapter.get("SELECT user_id FROM members WHERE username = 'user_a'")).user_id, 1001);

    await privateCommand(world, '/remove @user_a 2026-06-10', { messageId: 143 });
    assert.equal((await world.adapter.get("SELECT active_to_day FROM memberships WHERE member_id = (SELECT id FROM members WHERE username = 'user_a')")).active_to_day, '2026-06-10');
    await privateCommand(world, '/restore @user_a', { messageId: 144 });
    assert.equal((await world.adapter.get("SELECT active_to_day FROM memberships WHERE member_id = (SELECT id FROM members WHERE username = 'user_a')")).active_to_day, null);

    const erased = await world.adapter.get("SELECT id FROM members WHERE username = 'user_b'");
    await privateCommand(world, '/erase @user_b confirm', { messageId: 145 });
    assert.equal(await world.adapter.get('SELECT id FROM members WHERE id = ?', [erased.id]), null);
    const audit = await world.adapter.get("SELECT * FROM audit_log WHERE action = 'erase_member' ORDER BY id DESC LIMIT 1");
    assert.ok(audit);
  } finally {
    world.close();
  }
});

test('/task adds a missed setter task, refuses non-setters and already recorded tasks', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const context = await ctx(world);
    const target = messageUpdate({
      messageId: 900, fromId: SETTER_ID, text: 'https://x.com/setter/status/44',
      date: telegramDate('2026-06-01', '09:00:00'),
    }).message;
    const command = messageUpdate({
      messageId: 901, fromId: ADMIN_ID, text: '/task',
      date: telegramDate('2026-06-01', '12:00:00'),
    }).message;
    command.reply_to_message = target;
    await processUpdate(world.adapter, { update_id: 6, message: command }, context);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 1);
    const audit = await world.adapter.get("SELECT * FROM audit_log WHERE action = 'add_task'");
    assert.ok(audit);

    await processUpdate(world.adapter, { update_id: 7, message: command }, context);
    assert.match((await lastText(world)).text, /Already recorded/);

    const stranger = messageUpdate({
      messageId: 902, fromId: 9999, text: '/task',
      date: telegramDate('2026-06-01', '12:01:00'),
    }).message;
    stranger.reply_to_message = target;
    const before = (await world.adapter.get('SELECT COUNT(*) AS count FROM outbox')).count;
    await processUpdate(world.adapter, { update_id: 8, message: stranger }, context);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM outbox')).count, before);
  } finally {
    world.close();
  }
});

test('/override with a reason unflags one reply and audits it', async () => {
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
    await prepareSupergroup(world);
    await privateCommand(world, '/override https://x.com/b/status/500 different work', { messageId: 148 });
    const override = await world.adapter.get('SELECT * FROM duplicate_overrides WHERE reply_message_id = 11');
    assert.ok(override);
    assert.equal(override.reason, 'different work');
    const audit = await world.adapter.get("SELECT * FROM audit_log WHERE action = 'override_duplicate' ORDER BY id DESC LIMIT 1");
    assert.equal(audit.reason, 'different work');
    const member = (await world.adapter.get("SELECT id FROM members WHERE username = 'user_b'")).id;
    assert.equal((await getMemberScore(world.adapter, {
      memberId: member, ...JUNE, settings: world.settings,
    })).counted, 1);
  } finally {
    world.close();
  }
});

test('/status reports webhook, counts and the 70% storage warning', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const telegram = {
      calls: [],
      async call(method, params) {
        this.calls.push({ method, params });
        if (method === 'getWebhookInfo') {
          return { ok: true, result: { pending_update_count: 2, last_error_date: 1 } };
        }
        return { ok: true, result: {} };
      },
    };
    world.adapter.sizeBytes = async () => 360 * 1024 * 1024;
    await privateCommand(world, '/status', { messageId: 150, telegram });
    const text = (await lastText(world)).text;
    assert.match(text, /last error set, pending 2/);
    assert.match(text, /360\.0 MB of 500 MB/);
    assert.match(text, /70%/);
    await world.adapter.run(
      `INSERT INTO bot_state (key, value) VALUES ('last_digest_at', '1700000000')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    await world.adapter.run(
      `INSERT INTO bot_state (key, value) VALUES ('last_health_at', '1700000100')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    await world.adapter.run(
      `INSERT INTO bot_state (key, value) VALUES ('last_backup_at', '1700000200')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    await privateCommand(world, '/status', { messageId: 151, telegram });
    const jobs = (await lastText(world)).text;
    assert.match(jobs, /Last digest: 2023-11-14/);
    assert.match(jobs, /Last health: 2023-11-14/);
    assert.match(jobs, /Last backup: 2023-11-14/);
    assert.equal((await lastText(world)).reply_markup.inline_keyboard[0][0].text, 'Retry failed updates');
    const state = await world.adapter.get("SELECT value FROM bot_state WHERE key = 'storage_warned'");
    assert.equal(state.value, 'true');
  } finally {
    world.close();
  }
});

test('/backup queues a whole-database JSON document and the drain sends it', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    await prepareSupergroup(world);
    await privateCommand(world, '/backup', { messageId: 160 });
    const row = await world.adapter.get("SELECT * FROM outbox WHERE method = 'backup'");
    assert.ok(row);
    const telegram = fakeTelegram();
    await drainOutbox(world.adapter, {
      telegram, now: telegramDate('2026-06-01', '12:01:00'), budget: 10, sleep: async () => {},
    });
    const call = telegram.calls.find((item) => item.method === 'sendDocument');
    assert.ok(call);
    assert.match(call.filename, /^backup-2026-06-01\.json$/);
    const backup = JSON.parse(call.content);
    assert.equal(backup.format, 'telegram-task-tracker-backup');
    assert.ok(Array.isArray(backup.tables.tasks));
    assert.equal(backup.tables.tasks.length, 1);
    assert.ok(Array.isArray(backup.tables.command_usage));
  } finally {
    world.close();
  }
});

test('the weekly backup, digest, health, purge and outbox all run in one cron dispatcher', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-05-01' }],
    tasks: [{ messageId: 1, day: '2026-05-31', links: links('https://x.com/setter/status/1') }],
    replies: [
      {
        messageId: 20, replyTo: 999, userId: 1001, day: '2026-04-01',
        links: links('https://x.com/a/status/500'),
      },
    ],
  });
  try {
    await prepareSupergroup(world);
    const telegram = fakeTelegram();
    const sleep = async () => {};
    const digestRun = await runCron(null, world.adapter, {
      telegram, adminIds: [ADMIN_ID], now: telegramDate('2026-06-01', '00:05:00'), sleep,
    });
    assert.equal(digestRun.digest, true);
    const digest = await world.adapter.get("SELECT * FROM outbox WHERE dedupe_key LIKE 'digest:%'");
    assert.ok(digest);
    assert.match(JSON.parse(digest.params_json).text, /2026-05-31/);

    const healthRun = await runCron(null, world.adapter, {
      telegram, adminIds: [ADMIN_ID], now: telegramDate('2026-06-01', '00:10:00'), sleep,
    });
    assert.equal(healthRun.health, true);
    assert.ok((await world.adapter.get("SELECT value FROM bot_state WHERE key = 'last_health_at'")).value);

    const backupRun = await runCron(null, world.adapter, {
      telegram, adminIds: [ADMIN_ID], now: telegramDate('2026-06-01', '00:30:00'), sleep,
    });
    assert.equal(backupRun.backup, true);
    assert.ok(telegram.calls.some((call) => call.method === 'sendDocument'));

    const purgeRun = await runCron(null, world.adapter, {
      telegram, adminIds: [ADMIN_ID], now: telegramDate('2026-06-01', '03:00:00'), sleep,
    });
    assert.equal(purgeRun.purge, true);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM replies WHERE message_id = 20')).count, 0);

    const state = await world.adapter.get("SELECT value FROM bot_state WHERE key = 'last_cron_at'");
    assert.equal(state.value, String(telegramDate('2026-06-01', '03:00:00')));
  } finally {
    world.close();
  }
});

test('health check DMs admins when webhook info reports a problem', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const telegram = {
      calls: [],
      async call(method) {
        this.calls.push(method);
        if (method === 'getWebhookInfo') {
          return { ok: true, result: { pending_update_count: 4, last_error_date: 1 } };
        }
        return { ok: true, result: {} };
      },
    };
    await runCron(null, world.adapter, {
      telegram, adminIds: [ADMIN_ID], now: telegramDate('2026-06-01', '00:10:00'), sleep: async () => {},
    });
    const health = await world.adapter.get("SELECT * FROM outbox WHERE dedupe_key LIKE 'health:%'");
    assert.ok(health);
    const text = JSON.parse(health.params_json).text;
    assert.match(text, /webhook last_error/);
    assert.match(text, /4 pending/);
  } finally {
    world.close();
  }
});

test('the immediate drain sends command replies but leaves notices for the slow drain', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await world.adapter.run(
      `INSERT INTO notices (reply_chat_id, reply_message_id, status, created_at, updated_at)
       VALUES (?, 10, 'pending', 1, 1)`,
      [CHAT],
    );
    const { enqueueOutbox, drainOutbox } = await import('../src/outbox.js');
    await enqueueOutbox(world.adapter, {
      params: { chat_id: ADMIN_ID, text: 'command reply' },
      dedupeKey: 'cmd:test', sendAfter: 0, now: 0,
    });
    await enqueueOutbox(world.adapter, {
      method: 'sendMessage',
      params: { chat_id: CHAT, text: 'notice' },
      noticeReplyChatId: CHAT, noticeReplyMessageId: 10,
      noticeKind: 'duplicate', dedupeKey: 'notice:test', sendAfter: 0, now: 0,
    });
    const telegram = fakeTelegram();
    await drainOutbox(world.adapter, {
      telegram, now: 100, budget: 5, sleep: async () => {}, immediateOnly: true,
    });
    assert.deepEqual(telegram.calls.map((call) => call.params.text), ['command reply']);
    assert.equal((await world.adapter.get("SELECT sent_at FROM outbox WHERE dedupe_key = 'notice:test'")).sent_at, null);
  } finally {
    world.close();
  }
});

test('buildBackup includes every stored table and no prettified secret', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const backup = await buildBackup(world.adapter, { now: telegramDate() });
    assert.equal(backup.format, 'telegram-task-tracker-backup');
    for (const table of ['settings', 'members', 'tasks', 'links', 'audit_log', 'failed_updates']) {
      assert.ok(Array.isArray(backup.tables[table]), table);
    }
    assert.equal(JSON.stringify(backup).includes('synthetic-webhook-secret'), false);
  } finally {
    world.close();
  }
});
