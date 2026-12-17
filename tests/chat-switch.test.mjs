// The master switch for messages in the group chat (setting chat_messages_enabled).
// Synthetic ids only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.mjs';
import { drainOutbox, enqueueOutbox } from '../src/outbox.js';
import {
  SETTING_DEFINITIONS, normaliseSettings, readSettings, writeSetting,
} from '../src/settings.js';
import { SETTING_SHORT } from '../src/commands.js';

const GROUP = -1001000000001;
const ADMIN = 5001;

function fakeTelegram() {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      return { ok: true, result: { message_id: 900 + calls.length, chat: { id: params.chat_id } } };
    },
    async sendDocument(chatId) {
      calls.push({ method: 'sendDocument', params: { chat_id: chatId } });
      return { ok: true, result: { message_id: 1, chat: { id: chatId } } };
    },
  };
}

async function queueMix(db) {
  await enqueueOutbox(db, { params: { chat_id: GROUP, text: 'notice' }, dedupeKey: 'g1', sendAfter: 0, now: 0 });
  await enqueueOutbox(db, {
    method: 'editMessageText',
    params: { chat_id: GROUP, message_id: 5, text: 'edit' }, dedupeKey: 'g2', sendAfter: 0, now: 0,
  });
  await enqueueOutbox(db, { params: { chat_id: ADMIN, text: 'admin dm' }, dedupeKey: 'a1', sendAfter: 0, now: 0 });
  await enqueueOutbox(db, {
    method: 'answerCallbackQuery', params: { callback_query_id: 'cb' }, dedupeKey: 'c1', sendAfter: 0, now: 0,
  });
}

test('the switch is a normal admin setting, on by default', async () => {
  const definition = SETTING_DEFINITIONS.find((item) => item.key === 'chat_messages_enabled');
  assert.ok(definition);
  assert.equal(definition.default, 'true');
  assert.deepEqual(definition.values, ['true', 'false']);
  assert.ok(SETTING_SHORT.chat_messages_enabled);
  assert.equal(normaliseSettings({}).chat_messages_enabled, true);
  assert.equal(normaliseSettings({ chat_messages_enabled: 'false' }).chat_messages_enabled, false);
  assert.equal(normaliseSettings({ chat_messages_enabled: 'junk' }).chat_messages_enabled, true);
});

test('with the switch on, group messages are sent as before', async () => {
  const world = await makeWorld();
  try {
    await queueMix(world.adapter);
    const telegram = fakeTelegram();
    const result = await drainOutbox(world.adapter, { telegram, now: 10, budget: 10, sleep: async () => {} });
    assert.equal(result.sent, 4);
    assert.equal(result.suppressed, 0);
    assert.equal(telegram.calls.filter((call) => call.params.chat_id === GROUP).length, 2);
  } finally {
    world.close();
  }
});

test('with the switch off, nothing reaches a group, but DMs and callbacks still go', async () => {
  const world = await makeWorld();
  try {
    await writeSetting(world.adapter, 'chat_messages_enabled', 'false');
    assert.equal((await readSettings(world.adapter)).chat_messages_enabled, false);
    await queueMix(world.adapter);
    const telegram = fakeTelegram();
    const sleeps = [];
    const result = await drainOutbox(world.adapter, {
      telegram, now: 10, budget: 10, sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(result.suppressed, 2);
    assert.equal(result.sent, 2);
    assert.deepEqual(
      telegram.calls.map((call) => call.method).sort(),
      ['answerCallbackQuery', 'sendMessage'],
    );
    assert.equal(telegram.calls.some((call) => call.params.chat_id === GROUP), false);
    assert.equal(sleeps.length, 1, 'only real sends are paced');
    const rows = await world.adapter.all("SELECT dedupe_key, last_error FROM outbox WHERE dedupe_key IN ('g1','g2')");
    assert.deepEqual(rows.map((row) => row.last_error), ['chat_messages_off', 'chat_messages_off']);
  } finally {
    world.close();
  }
});

test('messages held back while off are dropped, not sent when the switch is turned on', async () => {
  const world = await makeWorld();
  try {
    await writeSetting(world.adapter, 'chat_messages_enabled', 'false');
    await queueMix(world.adapter);
    await drainOutbox(world.adapter, { telegram: fakeTelegram(), now: 10, budget: 10, sleep: async () => {} });
    await writeSetting(world.adapter, 'chat_messages_enabled', 'true');
    const telegram = fakeTelegram();
    const result = await drainOutbox(world.adapter, { telegram, now: 20, budget: 10, sleep: async () => {} });
    assert.equal(result.sent, 0);
    assert.equal(telegram.calls.length, 0);
  } finally {
    world.close();
  }
});

test('a suppressed notice leaves no message id behind and a later edit cannot target one', async () => {
  const world = await makeWorld();
  try {
    await writeSetting(world.adapter, 'chat_messages_enabled', 'false');
    await world.adapter.run(
      `INSERT INTO notices (reply_chat_id, reply_message_id, status, created_at, updated_at)
       VALUES (?, 10, 'pending', 1, 1)`,
      [GROUP],
    );
    await enqueueOutbox(world.adapter, {
      params: { chat_id: GROUP, text: 'notice' },
      noticeReplyChatId: GROUP, noticeReplyMessageId: 10, noticeKind: 'duplicate',
      dedupeKey: 'n1', sendAfter: 0, now: 0,
    });
    const telegram = fakeTelegram();
    await drainOutbox(world.adapter, { telegram, now: 10, budget: 5, sleep: async () => {} });
    assert.equal(telegram.calls.length, 0);
    const notice = await world.adapter.get('SELECT notice_message_id FROM notices WHERE reply_message_id = 10');
    assert.equal(notice.notice_message_id, null);
  } finally {
    world.close();
  }
});
