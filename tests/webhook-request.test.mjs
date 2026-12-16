import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './helpers/world.mjs';
import {
  CHAT, ADMIN_ID, SETTER_ID, messageUpdate, prepareSupergroup, telegramDate,
} from './helpers/updates.mjs';
import {
  handleWebhookRequest, readSupergroupChatId, retryFailedUpdates,
} from '../src/webhook.js';
import { readSettings } from '../src/settings.js';
import { drainOutbox, enqueueOutbox, countUnsentOutbox } from '../src/outbox.js';
import { fakeTelegram } from '../src/telegram.js';

const SECRET = 'synthetic-webhook-secret';

function request(update, { secret = SECRET, method = 'POST', body = null } = {}) {
  const headers = {};
  if (secret !== null) headers['X-Telegram-Bot-Api-Secret-Token'] = secret;
  return new Request('https://example.invalid/webhook', {
    method,
    headers,
    body: method === 'POST' ? (body ?? JSON.stringify(update)) : undefined,
  });
}

async function runtime(world) {
  return {
    db: world.adapter,
    webhookSecret: SECRET,
    adminIds: [ADMIN_ID],
    now: telegramDate('2026-06-01', '12:00:00'),
  };
}

test('the webhook rejects a wrong or missing secret without processing anything', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const update = messageUpdate({
      messageId: 10, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
    });
    const ctx = await runtime(world);
    assert.equal((await handleWebhookRequest(request(update, { secret: 'wrong' }), ctx)).status, 401);
    assert.equal((await handleWebhookRequest(request(update, { secret: null }), ctx)).status, 401);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 0);
  } finally {
    world.close();
  }
});

test('a valid webhook is accepted and a non-POST is rejected', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const update = messageUpdate({
      messageId: 11, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
    });
    const ctx = await runtime(world);
    const response = await handleWebhookRequest(request(update), ctx);
    assert.equal(response.status, 200);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 1);
    assert.equal(
      (await handleWebhookRequest(request(update, { method: 'GET' }), ctx)).status,
      405,
    );
  } finally {
    world.close();
  }
});

test('invalid JSON is saved for admins, answered 200, and never logged as text', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const ctx = await runtime(world);
    const response = await handleWebhookRequest(
      request(null, { body: '{"not valid json"', secret: SECRET }),
      ctx,
    );
    assert.equal(response.status, 200);
    const failed = await world.adapter.get('SELECT * FROM failed_updates');
    assert.ok(failed);
    assert.equal(failed.last_error, 'invalid_json');
    const outbox = await world.adapter.all('SELECT * FROM outbox');
    assert.equal(outbox.length, 1);
    assert.match(JSON.parse(outbox[0].params_json).text, /failed/);
  } finally {
    world.close();
  }
});

test('an internal error stores the raw update, DMs admins and retry recovers it', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    await world.adapter.run(
      `CREATE TRIGGER fail_new_task BEFORE INSERT ON tasks
       BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`,
    );
    const update = messageUpdate({
      messageId: 20, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
    });
    const ctx = await runtime(world);
    const response = await handleWebhookRequest(request(update), ctx);
    assert.equal(response.status, 200);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 0);
    const failed = await world.adapter.get('SELECT * FROM failed_updates');
    assert.ok(failed);
    assert.equal(failed.last_error, 'Error');
    assert.match(failed.update_json, /x\.com\/setter\/status\/1/);

    const adminMessages = await world.adapter.all('SELECT * FROM outbox');
    assert.equal(adminMessages.length, 1);

    await world.adapter.run('DROP TRIGGER fail_new_task');
    const settings = await readSettings(world.adapter);
    const supergroupChatId = await readSupergroupChatId(world.adapter);
    const replay = await retryFailedUpdates(world.adapter, {
      settings, supergroupChatId, adminIds: [ADMIN_ID],
      now: telegramDate('2026-06-01', '12:05:00'),
    });
    assert.deepEqual(replay, { tried: 1, succeeded: 1, failed: 0 });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 1);
    assert.equal((await world.adapter.get('SELECT resolved_at FROM failed_updates')).resolved_at, telegramDate('2026-06-01', '12:05:00'));
  } finally {
    world.close();
  }
});

test('retry is idempotent and does not duplicate the task or receipt', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await prepareSupergroup(world);
    const update = messageUpdate({
      messageId: 30, fromId: SETTER_ID, text: 'https://x.com/setter/status/1',
    });
    const ctx = await runtime(world);
    await handleWebhookRequest(request(update), ctx);
    const settings = await readSettings(world.adapter);
    const supergroupChatId = await readSupergroupChatId(world.adapter);
    await retryFailedUpdates(world.adapter, {
      settings, supergroupChatId, adminIds: [ADMIN_ID],
      now: telegramDate('2026-06-01', '12:05:00'), limit: 0,
    });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM tasks')).count, 1);
    const receipts = await world.adapter.all("SELECT * FROM outbox WHERE dedupe_key LIKE 'setter-receipt:%'");
    assert.equal(receipts.length, 1);
  } finally {
    world.close();
  }
});

test('an outbox send marks a notice sent only after Telegram accepts it', async () => {
  const world = await makeWorld({ members: [] });
  try {
    await world.adapter.run(
      `INSERT INTO notices (reply_chat_id, reply_message_id, status, created_at, updated_at)
       VALUES (?, 10, 'pending', 1, 1)`,
      [CHAT],
    );
    await enqueueOutbox(world.adapter, {
      method: 'sendMessage',
      params: {
        chat_id: CHAT, message_thread_id: 101, text: 'notice',
        reply_parameters: { message_id: 10 },
      },
      dedupeKey: 'notice:test:10',
      noticeReplyChatId: CHAT,
      noticeReplyMessageId: 10,
      noticeKind: 'duplicate',
      sendAfter: 0,
      now: 0,
    });
    const telegram = fakeTelegram();
    const result = await drainOutbox(world.adapter, {
      telegram, now: 10, budget: 10, sleep: async () => {},
    });
    assert.equal(result.sent, 1);
    assert.equal(telegram.calls.length, 1);
    assert.equal(telegram.calls[0].method, 'sendMessage');
    const notice = await world.adapter.get('SELECT * FROM notices');
    assert.equal(notice.status, 'duplicate');
    assert.equal(notice.notice_chat_id, CHAT);
    assert.ok(notice.notice_message_id);
    const row = await world.adapter.get('SELECT * FROM outbox');
    assert.ok(row.sent_at !== null);
  } finally {
    world.close();
  }
});

test('429 Retry-After, 403, network failure and payload errors keep rows', async () => {
  const world = await makeWorld({ members: [] });
  try {
    for (let index = 0; index < 4; index += 1) {
      await enqueueOutbox(world.adapter, {
        params: { chat_id: CHAT, text: `message ${index}` },
        dedupeKey: `test:${index}`,
        sendAfter: 0,
        now: 0,
      });
    }
    const telegram429 = fakeTelegram({ fail: { ok: false, errorCode: 429, retryAfter: 30 } });
    await drainOutbox(world.adapter, {
      telegram: telegram429, now: 100, budget: 10, sleep: async () => {},
    });
    const after429 = await world.adapter.get("SELECT * FROM outbox WHERE dedupe_key = 'test:0'");
    assert.equal(after429.sent_at, null);
    assert.equal(after429.last_error, '429');
    assert.equal(after429.send_after, 130);
    await world.adapter.run(
      "UPDATE outbox SET send_after = 99999 WHERE dedupe_key IN ('test:1', 'test:2', 'test:3')",
    );

    const telegram403 = fakeTelegram({ fail: { ok: false, errorCode: 403, retryAfter: null } });
    await drainOutbox(world.adapter, {
      telegram: telegram403, now: 200, budget: 1, sleep: async () => {},
    });
    const after403 = await world.adapter.get("SELECT * FROM outbox WHERE dedupe_key = 'test:0'");
    assert.equal(after403.last_error, '403');
    assert.equal(after403.send_after, 3800);

    const network = { async call() { throw new Error('network'); } };
    await drainOutbox(world.adapter, {
      telegram: network, now: 4000, budget: 1, sleep: async () => {},
    });
    const afterNetwork = await world.adapter.get("SELECT * FROM outbox WHERE dedupe_key = 'test:0'");
    assert.equal(afterNetwork.last_error, 'network');
    assert.equal(afterNetwork.send_after, 4060);

    await world.adapter.run(
      "UPDATE outbox SET params_json = 'not json', send_after = 0, last_error = NULL WHERE dedupe_key = 'test:1'",
    );
    await drainOutbox(world.adapter, {
      telegram: fakeTelegram(), now: 5000, budget: 10, sleep: async () => {},
    });
    const bad = await world.adapter.get("SELECT * FROM outbox WHERE dedupe_key = 'test:1'");
    assert.equal(bad.last_error, 'bad_payload');
    assert.ok(await countUnsentOutbox(world.adapter) > 0);
  } finally {
    world.close();
  }
});

test('the drain waits about one second between sends and respects the budget', async () => {
  const world = await makeWorld({ members: [] });
  try {
    for (let index = 0; index < 3; index += 1) {
      await enqueueOutbox(world.adapter, {
        params: { chat_id: CHAT, text: `message ${index}` },
        dedupeKey: `sleep:${index}`,
        sendAfter: 0,
        now: 0,
      });
    }
    const sleeps = [];
    const telegram = fakeTelegram();
    const result = await drainOutbox(world.adapter, {
      telegram, now: 10, budget: 2, sleep: async (ms) => sleeps.push(ms),
    });
    assert.equal(result.sent, 2);
    assert.deepEqual(sleeps, [1000]);
    assert.equal(await countUnsentOutbox(world.adapter), 1);
  } finally {
    world.close();
  }
});

test('the outbox dedupe key prevents duplicate messages', async () => {
  const world = await makeWorld({ members: [] });
  try {
    const first = await enqueueOutbox(world.adapter, {
      params: { chat_id: CHAT, text: 'once' },
      dedupeKey: 'same-key',
      sendAfter: 0,
      now: 0,
    });
    const second = await enqueueOutbox(world.adapter, {
      params: { chat_id: CHAT, text: 'once' },
      dedupeKey: 'same-key',
      sendAfter: 0,
      now: 0,
    });
    assert.equal(first, true);
    assert.equal(second, false);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS count FROM outbox')).count, 1);
  } finally {
    world.close();
  }
});
