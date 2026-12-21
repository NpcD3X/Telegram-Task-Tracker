// Import pipeline: dry run, dedupe, chunks, retry, undo, encodings, size limits
// and schema-missing behaviour. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links } from './helpers/world.mjs';
import { makeCtx } from './helpers/context.mjs';
import {
  ADMIN_ID, CHAT, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { fakeTelegram } from '../src/telegram.js';
import { runCron } from '../src/cron.js';
import {
  claimImportBatch, continueImportWork, createImportBatch, decodeImportText,
  parseCsv, parseRows, planImport, startImportBatch,
} from '../src/import.js';

const SUPER_ID = 900;
const MEMBER_ID = 1001;
const NOW = telegramDate('2026-06-20', '12:00:00');
const HEADER = 'chat_id,message_id,posted_at,topic_id,sender_id,kind,reply_to,links';

let counter = 0;

async function importWorld() {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: MEMBER_ID, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 5, day: '2026-06-01', links: links('https://x.com/setter/status/5') }],
  });
  await prepareSupergroup(world);
  return world;
}

async function press(world, data, { fromId = SUPER_ID, telegram = fakeTelegram() } = {}) {
  counter += 1;
  const ctx = await makeCtx(world, { now: NOW, superAdminId: SUPER_ID, telegram });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, {
    update_id: 15000 + counter,
    callback_query: {
      id: `import-cb-${counter}`,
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

async function sendImportDocument(world, text, {
  fromId = SUPER_ID,
  fileId = 'file-1',
  fileName = 'synthetic.csv',
  fileSize = text.length,
  telegram = null,
} = {}) {
  counter += 1;
  const fake = telegram ?? fakeTelegram({ files: { [fileId]: text } });
  const ctx = await makeCtx(world, { now: NOW, superAdminId: SUPER_ID, telegram: fake });
  const before = Number((await world.adapter.get('SELECT COALESCE(MAX(id), 0) AS id FROM outbox')).id);
  await processUpdate(world.adapter, {
    update_id: 16000 + counter,
    message: {
      message_id: 8000 + counter,
      date: NOW,
      chat: { id: fromId, type: 'private' },
      from: { id: fromId, is_bot: false, first_name: 'Synthetic', username: 'synthetic' },
      document: {
        file_id: fileId,
        file_name: fileName,
        file_size: fileSize,
        mime_type: 'text/csv',
      },
    },
  }, ctx);
  const rows = await world.adapter.all('SELECT * FROM outbox WHERE id > ? ORDER BY id', [before]);
  const sent = rows.filter((row) => row.method === 'sendMessage').at(-1);
  return {
    text: sent ? JSON.parse(sent.params_json).text : null,
    params: sent ? JSON.parse(sent.params_json) : null,
    rows,
  };
}

const buttons = (params) => params?.reply_markup?.inline_keyboard?.flat() ?? [];
const tokenFrom = (params) => {
  const yes = buttons(params).find((button) => button.callback_data.startsWith('ad:yes:'));
  assert.ok(yes, 'a Yes button with a confirm token');
  return yes.callback_data.slice('ad:yes:'.length);
};
const batchFrom = (text) => {
  const match = /Import dry run (imp_[a-z0-9]+)/.exec(text ?? '');
  assert.ok(match, 'batch id in the dry-run text');
  return match[1];
};

test('CSV dry run shows counts, then confirm applies new rows and skips duplicates', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const csv = [
      HEADER,
      `,1,2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/1`,
      `,10,2026-06-01T10:00:00,101,1001,reply,1,https://x.com/a/status/10`,
      `,5,2026-06-01T11:00:00,101,900,task,,https://x.com/setter/status/5`,
      `,bad,2026-06-01T12:00:00,101,900,task,,https://x.com/setter/status/bad`,
      `,7,2026-06-01T13:00:00,101,900,service,,https://x.com/setter/status/7`,
    ].join('\n');
    const dry = await sendImportDocument(world, csv);
    assert.match(dry.text, /Import dry run/);
    assert.match(dry.text, /New: 2/);
    assert.match(dry.text, /Duplicate: 1/);
    assert.match(dry.text, /Invalid: 1/);
    assert.match(dry.text, /service 1/);
    assert.match(dry.text, /Time zone: UTC/);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks')).n, 1, 'dry run writes nothing');

    const batchId = batchFrom(dry.text);
    const applied = await press(world, `ad:yes:${tokenFrom(dry.params)}`);
    assert.match(applied.text, /Import is running/);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks')).n, 1, 'apply only starts the batch');
    await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
      now: telegramDate('2026-06-20', '12:01:00'), sleep: async () => {}, deletedCheck: false,
    });
    const tasks = await world.adapter.all('SELECT message_id FROM tasks ORDER BY message_id');
    assert.deepEqual(tasks.map((row) => row.message_id), [1, 5]);
    const replies = await world.adapter.all('SELECT message_id, reply_to_message_id FROM replies ORDER BY message_id');
    assert.deepEqual(replies.map((row) => [row.message_id, row.reply_to_message_id]), [[10, 1]]);
    const finished = await world.adapter.get(
      'SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key = ?', [`import-finished:${batchId}`],
    );
    assert.equal(Number(finished.n), 1);

    const undoPrompt = await press(world, `ad:import:undo:${batchId}`);
    assert.match(undoPrompt.text, new RegExp(`Undo import ${batchId}`));
    const undone = await press(world, `ad:yes:${tokenFrom(undoPrompt.params)}`);
    assert.match(undone.text, /Undo is running/);
    await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
      now: telegramDate('2026-06-20', '12:02:00'), sleep: async () => {}, deletedCheck: false,
    });
    const after = await world.adapter.all('SELECT message_id FROM tasks ORDER BY message_id');
    assert.deepEqual(after.map((row) => row.message_id), [5], 'undo keeps the pre-existing duplicate');
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM replies')).n, 0);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM links WHERE origin = ?', ['task'])).n, 1);
  } finally {
    world.close();
  }
});

test('a half-finished import resumes in chunks and retries failed rows', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const rows = [HEADER];
    for (let id = 20; id < 27; id += 1) {
      rows.push(`,${id},2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/${id}`);
    }
    const dry = await sendImportDocument(world, rows.join('\n'));
    assert.match(dry.text, /New: 7/);
    const batchId = batchFrom(dry.text);
    await world.adapter.run(
      `CREATE TRIGGER fail_import_task BEFORE INSERT ON tasks
       WHEN NEW.message_id = 23 BEGIN SELECT RAISE(ABORT, 'synthetic'); END`,
    );
    await press(world, `ad:yes:${tokenFrom(dry.params)}`);
    const tick = (minute) => runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
      now: telegramDate('2026-06-20', `12:${String(minute).padStart(2, '0')}:00`),
      sleep: async () => {}, deletedCheck: false,
    });
    await tick(1);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 20 AND message_id <= 26')).n, 2);
    await tick(2);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 20 AND message_id <= 26')).n, 3);
    assert.equal((await world.adapter.get("SELECT COUNT(*) AS n FROM import_items WHERE state = 'failed'")).n, 1);

    await world.adapter.run('DROP TRIGGER fail_import_task');
    const retried = await press(world, `ad:import:retry:${batchId}`);
    assert.equal(retried.answer, 'Retried 1 rows.');
    await tick(3);
    await tick(4);
    await tick(5);
    const stored = await world.adapter.all(
      'SELECT message_id FROM tasks WHERE message_id >= 20 AND message_id <= 26 ORDER BY message_id',
    );
    assert.equal(stored.length, 7);
  } finally {
    world.close();
  }
});

test('a file over 1 MB is refused before download', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const telegram = fakeTelegram();
    const result = await sendImportDocument(world, 'ignored', {
      fileSize: 2 * 1024 * 1024,
      telegram,
    });
    assert.match(result.text, /over the 1 MB import limit/);
    assert.match(result.text, /split the export by date range/i);
    assert.equal(telegram.calls.some((call) => call.method === 'download'), false);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM import_batches')).n, 0);
  } finally {
    world.close();
  }
});

test('Telegram JSON exports import the same logical rows', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const data = {
      id: 1000000001,
      type: 'supergroup',
      messages: [
        {
          id: 30,
          type: 'message',
          date_unixtime: String(telegramDate('2026-06-02', '09:00:00')),
          from_id: 'user900',
          forum_topic_id: 101,
          text: 'https://x.com/setter/status/30',
        },
        {
          id: 31,
          type: 'service',
          date_unixtime: String(telegramDate('2026-06-02', '09:05:00')),
        },
        {
          id: 32,
          type: 'message',
          date_unixtime: String(telegramDate('2026-06-02', '09:10:00')),
          from_id: 'user900',
          forum_topic_id: 101,
          edit_date: '2026-06-02T09:11:00',
          text: 'https://x.com/setter/status/32',
        },
      ],
    };
    const dry = await sendImportDocument(world, JSON.stringify(data), { fileName: 'result.json' });
    assert.match(dry.text, /New: 1/);
    assert.match(dry.text, /service 1/);
    assert.match(dry.text, /edited 1/);
    await press(world, `ad:yes:${tokenFrom(dry.params)}`);
    await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
      now: telegramDate('2026-06-20', '12:01:00'), sleep: async () => {}, deletedCheck: false,
    });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id = 30')).n, 1);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id = 32')).n, 0);
  } finally {
    world.close();
  }
});

test('a 100-row dry run stays well inside the 50-query budget', async () => {
  const world = await importWorld();
  try {
    const rows = [HEADER];
    for (let id = 100; id < 200; id += 1) {
      rows.push(`,${id},2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/${id}`);
    }
    const parsed = parseRows(rows.join('\n'), { defaultChatId: CHAT });
    assert.equal(parsed.ok, true);
    const base = world.adapter;
    let calls = 0;
    const counting = {
      all: async (...args) => { calls += 1; return base.all(...args); },
      get: async (...args) => { calls += 1; return base.get(...args); },
      run: async (...args) => { calls += 1; return base.run(...args); },
    };
    const plan = await planImport(counting, { items: parsed.items, defaultChatId: CHAT });
    assert.equal(plan.counts.new, 100);
    const made = await createImportBatch(counting, {
      source: 'csv', createdBy: SUPER_ID, now: NOW, items: plan.items, counts: plan.counts,
    });
    assert.equal(made.ok, true);
    assert.ok(calls <= 50, `used ${calls} DB calls`);
  } finally {
    world.close();
  }
});

test('encodings and malformed CSV rows are handled without crashing', async () => {
  const utf8 = new TextEncoder().encode(`${HEADER}\n,40,2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/40`);
  const utf8bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]);
  assert.match(decodeImportText(utf8bom), /^chat_id,message_id/);
  const encoded = new TextEncoder().encode('abc');
  // UTF-16LE bytes for "abc" with a BOM.
  const utf16 = new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00, 0x63, 0x00]);
  assert.equal(decodeImportText(utf16), 'abc');
  assert.equal(decodeImportText(encoded), 'abc');

  const rows = parseCsv(`${HEADER}\n,41,"2026-06-01T09:00:00","101","900","task","","https://x.com/setter/status/41"\n,42,bad,101,900,task,,not-a-link`);
  assert.equal(rows.length, 3);
  assert.equal(rows[1][2], '2026-06-01T09:00:00');
});

test('import screens say schema update pending when the tables are absent', async () => {
  const world = await importWorld();
  try {
    await world.adapter.run('DROP TABLE IF EXISTS import_items');
    await world.adapter.run('DROP TABLE IF EXISTS import_batches');
    const home = await press(world, 'ad:import');
    assert.match(home.text, /schema update pending/);
    await press(world, 'ad:import:new');
    const result = await sendImportDocument(world, `${HEADER}\n,50,2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/50`);
    assert.match(result.text, /needs the 0005 schema update/);
  } finally {
    world.close();
  }
});

test('auto-continue finishes over several cron ticks and sends one finish message', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const rows = [HEADER];
    for (let id = 200; id < 207; id += 1) {
      rows.push(`,${id},2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/${id}`);
    }
    const dry = await sendImportDocument(world, rows.join('\n'));
    const batchId = batchFrom(dry.text);
    await press(world, `ad:yes:${tokenFrom(dry.params)}`);

    const tick = (minute) => runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
      now: telegramDate('2026-06-20', `12:${String(minute).padStart(2, '0')}:00`),
      sleep: async () => {}, deletedCheck: false,
    });
    await tick(1);
    await tick(2);
    await tick(3);
    await tick(4);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 200 AND message_id <= 206')).n, 7);
    assert.equal((await world.adapter.get('SELECT status FROM import_batches WHERE id = ?', [batchId])).status, 'applied');
    const finished = await world.adapter.get(
      'SELECT params_json FROM outbox WHERE dedupe_key = ?', [`import-finished:${batchId}`],
    );
    assert.ok(finished);
    assert.match(JSON.parse(finished.params_json).text, /Import .* finished. Applied 7/);

    await tick(5);
    assert.equal((await world.adapter.get(
      'SELECT COUNT(*) AS n FROM outbox WHERE dedupe_key = ?', [`import-finished:${batchId}`],
    )).n, 1, 'finished message is queued once');
  } finally {
    world.close();
  }
});

test('overlapping ticks cannot apply the same batch at once', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const rows = [HEADER];
    for (let id = 210; id < 216; id += 1) {
      rows.push(`,${id},2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/${id}`);
    }
    const dry = await sendImportDocument(world, rows.join('\n'));
    const batchId = batchFrom(dry.text);
    await press(world, `ad:yes:${tokenFrom(dry.params)}`);

    const first = await claimImportBatch(world.adapter, { id: batchId, now: NOW, leaseSeconds: 90 });
    const second = await claimImportBatch(world.adapter, { id: batchId, now: NOW, leaseSeconds: 90 });
    assert.ok(first);
    assert.equal(second, null);
    const busy = await continueImportWork(world.adapter, { now: NOW + 10, superAdminId: SUPER_ID });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 210 AND message_id <= 215')).n, 0);
    assert.equal(busy.processed, null);
    const afterLease = await continueImportWork(world.adapter, { now: NOW + 100, superAdminId: SUPER_ID });
    assert.ok(afterLease.processed);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 210 AND message_id <= 215')).n, 2);
  } finally {
    world.close();
  }
});

test('a crash leaves a lease and the next tick resumes after it expires', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const rows = [HEADER];
    for (let id = 220; id < 226; id += 1) {
      rows.push(`,${id},2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/${id}`);
    }
    const dry = await sendImportDocument(world, rows.join('\n'));
    const batchId = batchFrom(dry.text);
    await press(world, `ad:yes:${tokenFrom(dry.params)}`);

    await claimImportBatch(world.adapter, { id: batchId, now: NOW, leaseSeconds: 90 });
    const beforeExpiry = await continueImportWork(world.adapter, { now: NOW + 20, superAdminId: SUPER_ID });
    assert.equal(beforeExpiry.processed, null);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 220 AND message_id <= 225')).n, 0);
    const afterExpiry = await continueImportWork(world.adapter, { now: NOW + 100, superAdminId: SUPER_ID });
    assert.ok(afterExpiry.processed);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 220 AND message_id <= 225')).n, 2);
  } finally {
    world.close();
  }
});

test('undo runs automatically over ticks and removes the imported rows', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const rows = [HEADER];
    for (let id = 230; id < 234; id += 1) {
      rows.push(`,${id},2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/${id}`);
    }
    const dry = await sendImportDocument(world, rows.join('\n'));
    const batchId = batchFrom(dry.text);
    await press(world, `ad:yes:${tokenFrom(dry.params)}`);
    for (const minute of [1, 2]) {
      await runCron(null, world.adapter, {
        telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
        now: telegramDate('2026-06-20', `12:0${minute}:00`), sleep: async () => {}, deletedCheck: false,
      });
    }
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 230 AND message_id <= 233')).n, 4);

    const prompt = await press(world, `ad:import:undo:${batchId}`);
    const started = await press(world, `ad:yes:${tokenFrom(prompt.params)}`);
    assert.match(started.text, /Undo is running/);
    await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
      now: telegramDate('2026-06-20', '12:03:00'), sleep: async () => {}, deletedCheck: false,
    });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 230 AND message_id <= 233')).n, 0);
    assert.equal((await world.adapter.get('SELECT status FROM import_batches WHERE id = ?', [batchId])).status, 'undone');
  } finally {
    world.close();
  }
});

test('one auto-apply tick stays inside the D1 query budget', async () => {
  const world = await importWorld();
  try {
    const rows = [HEADER];
    for (let id = 300; id < 306; id += 1) {
      rows.push(`,${id},2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/${id}`);
    }
    const parsed = parseRows(rows.join('\n'), { defaultChatId: CHAT });
    const plan = await planImport(world.adapter, { items: parsed.items, defaultChatId: CHAT });
    const made = await createImportBatch(world.adapter, {
      source: 'csv', createdBy: SUPER_ID, now: NOW, items: plan.items, counts: plan.counts,
    });
    await startImportBatch(world.adapter, { id: made.id });
    const base = world.adapter;
    let calls = 0;
    const counting = {
      all: async (...args) => { calls += 1; return base.all(...args); },
      get: async (...args) => { calls += 1; return base.get(...args); },
      run: async (...args) => { calls += 1; return base.run(...args); },
    };
    const result = await continueImportWork(counting, { now: NOW, superAdminId: null });
    assert.ok(result.processed);
    assert.equal(result.processed.applied, 2);
    assert.ok(calls <= 45, `one tick used ${calls} DB calls`);
  } finally {
    world.close();
  }
});

test('manual Continue, pause and cancel stop automatic work', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const rows = [HEADER];
    for (let id = 310; id < 316; id += 1) {
      rows.push(`,${id},2026-06-01T09:00:00,101,900,task,,https://x.com/setter/status/${id}`);
    }
    const dry = await sendImportDocument(world, rows.join('\n'));
    const batchId = batchFrom(dry.text);
    await press(world, `ad:yes:${tokenFrom(dry.params)}`);

    const manual = await press(world, `ad:import:apply:${batchId}`);
    assert.match(manual.text, /Applied: 2/);
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 310 AND message_id <= 315')).n, 2);

    const paused = await press(world, `ad:import:pause:${batchId}`);
    assert.equal(paused.answer, 'Paused.');
    assert.equal((await world.adapter.get('SELECT status FROM import_batches WHERE id = ?', [batchId])).status, 'paused');
    await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
      now: telegramDate('2026-06-20', '12:01:00'), sleep: async () => {}, deletedCheck: false,
    });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 310 AND message_id <= 315')).n, 2);

    const cancelled = await press(world, `ad:import:cancel:${batchId}`);
    assert.equal(cancelled.answer, 'Cancelled.');
    assert.equal((await world.adapter.get('SELECT status FROM import_batches WHERE id = ?', [batchId])).status, 'cancelled');
    await runCron(null, world.adapter, {
      telegram: fakeTelegram(), adminIds: [ADMIN_ID], superAdminId: SUPER_ID,
      now: telegramDate('2026-06-20', '12:02:00'), sleep: async () => {}, deletedCheck: false,
    });
    assert.equal((await world.adapter.get('SELECT COUNT(*) AS n FROM tasks WHERE message_id >= 310 AND message_id <= 315')).n, 2);
  } finally {
    world.close();
  }
});
