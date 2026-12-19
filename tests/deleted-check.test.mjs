// The deleted-task check: Telegram never says a message was deleted, so the bot probes each task of
// yesterday (editMessageReplyMarkup: "can't be edited" = exists, "not found" = gone) and warns admins.
// Nothing is ever voided by the check. All chats, users and handles here are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links } from './helpers/world.mjs';
import {
  CHAT, ADMIN_ID, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import {
  fakeTelegram, fakeFailure, failureReason, makeTelegram,
} from '../src/telegram.js';
import { readSettings } from '../src/settings.js';
import { runCron } from '../src/cron.js';
import { probeTasks, buildDeletedNotice, PROBE_CAP } from '../src/probe.js';

const DAY = '2026-05-31';
const taskRows = (ids, day = DAY) => ids.map((messageId) => ({
  messageId, day, links: links(`https://x.com/setter/status/${messageId}`),
}));
const noSleep = async () => {};
const digestTime = telegramDate('2026-06-01', '00:05:00');

// Telegram answers by message id: { 1: 'message_missing', 2: 'message_present', ... }.
function telegramFor(map, other = null) {
  return fakeTelegram({
    fail: (method, params) => {
      if (method !== 'editMessageReplyMarkup') return other;
      const reason = map[params.message_id];
      return reason ? fakeFailure(reason) : other;
    },
  });
}

const probeCalls = (telegram) => telegram.calls.filter((call) => call.method === 'editMessageReplyMarkup');
const outboxTexts = async (world) => (await world.adapter.all('SELECT * FROM outbox ORDER BY id'))
  .map((row) => ({ key: row.dedupe_key, params: JSON.parse(row.params_json) }));

async function ctx(world, telegram = fakeTelegram(), now = telegramDate('2026-06-01', '12:00:00')) {
  world.settings = await readSettings(world.adapter);
  return {
    settings: world.settings, supergroupChatId: CHAT, adminIds: [ADMIN_ID], now, telegram,
    sleep: noSleep, retryFailed: async () => ({ tried: 0, succeeded: 0, failed: 0 }),
  };
}

async function command(world, text, { fromId = ADMIN_ID, messageId = 2000, telegram } = {}) {
  const context = await ctx(world, telegram);
  await processUpdate(world.adapter, privateUpdate({ fromId, username: 'someone', text, messageId }), context);
}

test('the classifier keeps only a whitelisted reason and never the description', async () => {
  assert.equal(failureReason('Bad Request: message to edit not found'), 'message_missing');
  assert.equal(failureReason("Bad Request: message can't be edited"), 'message_present');
  assert.equal(failureReason('Bad Request: message is not modified'), 'message_present');
  assert.equal(failureReason('Bad Request: chat not found'), 'chat_unavailable');
  assert.equal(failureReason('Forbidden: bot was kicked from the supergroup chat'), 'chat_unavailable');
  assert.equal(failureReason('Bad Request: something else'), 'other');
  assert.equal(failureReason(undefined), 'other');

  const secretish = 'chat title secret-looking-string-0000';
  const telegram = makeTelegram('fake-token', async () => ({
    json: async () => ({
      ok: false, error_code: 400, description: `Bad Request: message to edit not found ${secretish}`,
    }),
    status: 400,
  }));
  const answer = await telegram.call('editMessageReplyMarkup', { chat_id: CHAT, message_id: 1 });
  assert.equal(answer.ok, false);
  assert.equal(answer.reason, 'message_missing');
  assert.ok(!JSON.stringify(answer).includes(secretish));
  assert.ok(!('description' in answer));
});

test('a deleted task is flagged, an existing one is not, an unreadable answer is never flagged', async () => {
  const world = await makeWorld({ tasks: taskRows([1, 2, 3, 4]) });
  try {
    await prepareSupergroup(world);
    await world.adapter.run(
      'UPDATE tasks SET voided_at = 1, voided_by = 1, void_reason = ? WHERE message_id = 4', ['test'],
    );
    const telegram = telegramFor({ 1: 'message_missing', 2: 'message_present', 3: 'other' });
    const pauses = [];
    const result = await probeTasks(world.adapter, telegram, { days: [DAY], sleep: async (ms) => { pauses.push(ms); } });
    assert.deepEqual(result.missing.map((task) => task.message_id), [1]);
    assert.equal(result.checked, 2);
    assert.equal(result.unknown, 1);
    assert.equal(result.unchecked, 0);
    assert.equal(result.aborted, null);
    assert.equal(pauses.length, 2, 'a pause between probes, none before the first');
    assert.deepEqual(probeCalls(telegram).map((call) => call.params.message_id), [1, 2, 3]);
    for (const call of probeCalls(telegram)) {
      assert.deepEqual(Object.keys(call.params).sort(), ['chat_id', 'message_id']);
    }
  } finally {
    world.close();
  }
});

test('the probe stops without flagging anything on rate limits, access errors and network errors', async () => {
  const world = await makeWorld({ tasks: taskRows([1, 2, 3]) });
  try {
    await prepareSupergroup(world);
    const cases = [
      ['429', fakeFailure('other', 429, 7), /slow down/],
      ['403', fakeFailure('other', 403), /cannot see the group/],
      ['401', fakeFailure('other', 401), /cannot see the group/],
      ['chat gone', fakeFailure('chat_unavailable', 400), /cannot see the group/],
    ];
    for (const [name, failure, why] of cases) {
      const telegram = fakeTelegram({ fail: (method) => (method === 'editMessageReplyMarkup' ? failure : null) });
      const result = await probeTasks(world.adapter, telegram, { days: [DAY], sleep: noSleep });
      assert.equal(result.missing.length, 0, name);
      assert.match(result.aborted, why, name);
      assert.equal(result.unchecked, 3, name);
      assert.equal(probeCalls(telegram).length, 1, `${name}: stops after the first answer`);
    }
    const throwing = { async call() { throw new Error('network down'); } };
    const result = await probeTasks(world.adapter, throwing, { days: [DAY], sleep: noSleep });
    assert.equal(result.missing.length, 0);
    assert.match(result.aborted, /could not be reached/);
    assert.equal(result.unchecked, 3);
    const none = await probeTasks(world.adapter, { call: async () => ({ ok: false, errorCode: 0, missingToken: true }) }, { days: [DAY], sleep: noSleep });
    assert.match(none.aborted, /token is not set/);
    assert.equal(none.missing.length, 0);
  } finally {
    world.close();
  }
});

test('only the cap is probed and the message says how many were not checked', async () => {
  const ids = Array.from({ length: 35 }, (_, i) => i + 1);
  const world = await makeWorld({ tasks: taskRows(ids) });
  try {
    await prepareSupergroup(world);
    const telegram = telegramFor({ 2: 'message_missing' }, fakeFailure('message_present'));
    const result = await probeTasks(world.adapter, telegram, { days: [DAY], sleep: noSleep });
    assert.equal(PROBE_CAP, 30);
    assert.equal(probeCalls(telegram).length, 30);
    assert.equal(result.checked, 30);
    assert.equal(result.unchecked, 5);
    const notice = buildDeletedNotice(result, [DAY]);
    assert.match(notice.text, /5 tasks could not be checked/);
    assert.match(notice.text, /1 task from 2026-05-31 look deleted/);
  } finally {
    world.close();
  }
});

test('the notice caps its buttons at ten and points to /tasks for the rest', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => i + 1);
  const world = await makeWorld({ tasks: taskRows(ids) });
  try {
    await prepareSupergroup(world);
    const telegram = fakeTelegram({ fail: (method) => (method === 'editMessageReplyMarkup' ? fakeFailure('message_missing') : null) });
    const result = await probeTasks(world.adapter, telegram, { days: [DAY], sleep: noSleep });
    const notice = buildDeletedNotice(result, [DAY]);
    assert.equal(notice.keyboard.length, 10);
    assert.match(notice.text, /and 2 more: send \/tasks/);
    assert.equal(buildDeletedNotice({ missing: [], checked: 3, unknown: 0, unchecked: 0, aborted: null }, [DAY]), null);
  } finally {
    world.close();
  }
});

test('the digest keeps its count message and adds a second message with exact Void buttons', async () => {
  const world = await makeWorld({ tasks: taskRows([1, 2]) });
  try {
    await prepareSupergroup(world);
    const telegram = telegramFor({ 1: 'message_missing', 2: 'message_present' });
    const run = await runCron(null, world.adapter, { telegram, adminIds: [ADMIN_ID], now: digestTime, sleep: noSleep });
    assert.equal(run.digest, true);
    const rows = await outboxTexts(world);
    const count = rows.find((row) => row.key.startsWith('digest:'));
    assert.ok(count);
    assert.match(count.params.text, /<b>Yesterday — 2026-05-31<\/b>/);
    assert.match(count.params.text, /Global: 2</, 'both tasks are still counted');
    assert.equal(count.key, `digest:${DAY}:${ADMIN_ID}:${ADMIN_ID}`);
    const warning = rows.find((row) => row.key.startsWith('digest-missing:'));
    assert.ok(warning);
    assert.equal(warning.key, `digest-missing:${DAY}:${ADMIN_ID}:${ADMIN_ID}`);
    assert.match(warning.params.text, /1 task from 2026-05-31 look deleted in Telegram/);
    assert.match(warning.params.text, /still counted/);
    assert.deepEqual(warning.params.reply_markup.inline_keyboard, [[{ text: 'Void #1', callback_data: `v:${CHAT}:1` }]]);
    assert.ok(!('voided_at' in count.params));
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE voided_at IS NULL')).n, 2, 'nothing was voided');
  } finally {
    world.close();
  }
});

test('no second message when every task exists, and a rerun does not queue a duplicate', async () => {
  const world = await makeWorld({ tasks: taskRows([1, 2]) });
  try {
    await prepareSupergroup(world);
    const telegram = telegramFor({}, fakeFailure('message_present'));
    await runCron(null, world.adapter, { telegram, adminIds: [ADMIN_ID], now: digestTime, sleep: noSleep });
    assert.equal((await outboxTexts(world)).filter((row) => row.key.startsWith('digest-missing:')).length, 0);

    const gone = telegramFor({ 1: 'message_missing' }, fakeFailure('message_present'));
    await runCron(null, world.adapter, { telegram: gone, adminIds: [ADMIN_ID], now: digestTime, sleep: noSleep });
    await runCron(null, world.adapter, { telegram: gone, adminIds: [ADMIN_ID], now: digestTime, sleep: noSleep });
    assert.equal((await outboxTexts(world)).filter((row) => row.key.startsWith('digest-missing:')).length, 1);
  } finally {
    world.close();
  }
});

test('a failed probe never stops the digest, and the warning says what could not be checked', async () => {
  const world = await makeWorld({ tasks: taskRows([1, 2]) });
  try {
    await prepareSupergroup(world);
    const throwing = {
      calls: [],
      async call(method, params) { this.calls.push({ method, params }); if (method === 'editMessageReplyMarkup') throw new Error('boom'); return { ok: true, result: {} }; },
      async sendDocument() { return { ok: true, result: {} }; },
    };
    await runCron(null, world.adapter, { telegram: throwing, adminIds: [ADMIN_ID], now: digestTime, sleep: noSleep });
    const rows = await outboxTexts(world);
    assert.ok(rows.some((row) => row.key.startsWith('digest:')), 'the count message is queued');
    const note = rows.find((row) => row.key.startsWith('digest-missing:'));
    assert.match(note.params.text, /2 tasks could not be checked\. Stopped early: Telegram could not be reached/);
    assert.ok(!note.params.reply_markup, 'no Void buttons when nothing was found');
    assert.ok(!note.params.text.includes('boom'));
  } finally {
    world.close();
  }
});

test('DELETED_CHECK=off (deletedCheck: false) makes no probe calls', async () => {
  const world = await makeWorld({ tasks: taskRows([1]) });
  try {
    await prepareSupergroup(world);
    const telegram = telegramFor({ 1: 'message_missing' });
    await runCron(null, world.adapter, { telegram, adminIds: [ADMIN_ID], now: digestTime, sleep: noSleep, deletedCheck: false });
    assert.equal(probeCalls(telegram).length, 0);
    assert.equal((await outboxTexts(world)).filter((row) => row.key.startsWith('digest-missing:')).length, 0);
    assert.ok((await outboxTexts(world)).some((row) => row.key.startsWith('digest:')));
  } finally {
    world.close();
  }
});

test('tapping Void on a flagged task voids and audits it, and it is not probed again', async () => {
  const world = await makeWorld({ tasks: taskRows([1, 2]) });
  try {
    await prepareSupergroup(world);
    const telegram = telegramFor({ 1: 'message_missing' }, fakeFailure('message_present'));
    await runCron(null, world.adapter, { telegram, adminIds: [ADMIN_ID], now: digestTime, sleep: noSleep });
    const context = await ctx(world, telegram);
    await processUpdate(world.adapter, {
      update_id: 90,
      callback_query: {
        id: 'cb-flagged', from: { id: ADMIN_ID },
        message: { message_id: 800, chat: { id: ADMIN_ID, type: 'private' } },
        data: `v:${CHAT}:1`,
      },
    }, context);
    assert.ok((await world.adapter.get('SELECT voided_at FROM tasks WHERE message_id = 1')).voided_at);
    assert.equal((await world.adapter.get("SELECT actor_user_id FROM audit_log WHERE action = 'void_task'")).actor_user_id, ADMIN_ID);
    const result = await probeTasks(world.adapter, telegram, { days: [DAY], sleep: noSleep });
    assert.deepEqual(result.missing, []);
    assert.equal(result.checked, 1, 'only the remaining task is probed');
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE posted_day = ? AND voided_at IS NULL', [DAY])).n, 1, 'the next count drops');
  } finally {
    world.close();
  }
});

test('/checkdeleted: admins get the result with Void buttons, everyone else gets nothing', async () => {
  const world = await makeWorld({
    tasks: [...taskRows([1, 2]), ...taskRows([3], '2026-06-01')],
  });
  try {
    await prepareSupergroup(world);
    const telegram = telegramFor({ 1: 'message_missing', 3: 'message_missing' }, fakeFailure('message_present'));
    await command(world, '/checkdeleted', { telegram, messageId: 2001 });
    let rows = (await outboxTexts(world)).filter((row) => row.key.includes('checkdeleted'));
    assert.equal(rows.length, 1);
    assert.match(rows[0].params.text, /Checked 3 tasks from 2026-05-31 and 2026-06-01: 2 look deleted\./);
    assert.deepEqual(rows[0].params.reply_markup.inline_keyboard.map((row) => row[0].callback_data), [`v:${CHAT}:1`, `v:${CHAT}:3`]);

    await command(world, '/checkdeleted 2026-05-31', { telegram, messageId: 2002 });
    rows = (await outboxTexts(world)).filter((row) => row.key.includes('checkdeleted'));
    assert.match(rows[1].params.text, /Checked 2 tasks from 2026-05-31: 1 look deleted\./);

    await command(world, '/checkdeleted tomorrow', { telegram, messageId: 2003 });
    rows = (await outboxTexts(world)).filter((row) => row.key.includes('checkdeleted'));
    assert.match(rows[2].params.text, /Use \/checkdeleted/);

    const before = probeCalls(telegram).length;
    await command(world, '/checkdeleted', { fromId: 555, telegram, messageId: 2004 });
    assert.equal(probeCalls(telegram).length, before, 'a non-admin triggers no probe');
    assert.equal((await outboxTexts(world)).filter((row) => row.key.includes(':2004:')).length, 0);

    await command(world, '/help', { telegram, messageId: 2005 });
    const help = (await outboxTexts(world)).find((row) => row.key.endsWith(':2005:help'));
    assert.match(help.params.text, /\/checkdeleted/);
  } finally {
    world.close();
  }
});

test('/checkdeleted says plainly when nothing could be checked', async () => {
  const world = await makeWorld({ tasks: taskRows([1]) });
  try {
    await prepareSupergroup(world);
    const telegram = fakeTelegram({ fail: (method) => (method === 'editMessageReplyMarkup' ? fakeFailure('other', 403) : null) });
    await command(world, '/checkdeleted 2026-05-31', { telegram, messageId: 2010 });
    const row = (await outboxTexts(world)).find((r) => r.key.includes('checkdeleted'));
    assert.match(row.params.text, /Checked 0 tasks/);
    assert.match(row.params.text, /1 task could not be checked\. Stopped early/);
    assert.ok(!row.params.reply_markup);
  } finally {
    world.close();
  }
});
