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
import {
  createImportBatch, decodeImportText, parseCsv, parseRows, planImport,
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
    assert.match(applied.text, new RegExp(`Import ${batchId}`));
    assert.match(applied.text, /Applied: 2/);
    assert.match(applied.text, /Pending: 0/);
    const tasks = await world.adapter.all('SELECT message_id FROM tasks ORDER BY message_id');
    assert.deepEqual(tasks.map((row) => row.message_id), [1, 5]);
    const replies = await world.adapter.all('SELECT message_id, reply_to_message_id FROM replies ORDER BY message_id');
    assert.deepEqual(replies.map((row) => [row.message_id, row.reply_to_message_id]), [[10, 1]]);

    const undoPrompt = await press(world, `ad:import:undo:${batchId}`);
    assert.match(undoPrompt.text, new RegExp(`Undo import ${batchId}`));
    const undone = await press(world, `ad:yes:${tokenFrom(undoPrompt.params)}`);
    assert.match(undone.text, /Removed: 2/);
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
    const first = await press(world, `ad:yes:${tokenFrom(dry.params)}`);
    assert.match(first.text, /Applied: 4/);
    assert.match(first.text, /Failed: 1/);
    assert.match(first.text, /Pending: 2/);
    assert.ok(buttons(first.params).some((button) => button.callback_data === `ad:import:apply:${batchId}`));

    await world.adapter.run('DROP TRIGGER fail_import_task');
    const retried = await press(world, `ad:import:retry:${batchId}`);
    assert.equal(retried.answer, 'Retried 1 rows.');
    const second = await press(world, `ad:import:apply:${batchId}`);
    assert.match(second.text, /Applied: 7/);
    assert.match(second.text, /Pending: 0/);
    const stored = await world.adapter.all(
      'SELECT message_id FROM tasks WHERE message_id >= 20 AND message_id <= 26 ORDER BY message_id',
    );
    assert.equal(stored.length, 7);
  } finally {
    world.close();
  }
});

test('a file over 20 MB is refused before download', async () => {
  const world = await importWorld();
  try {
    await press(world, 'ad:import:new');
    const telegram = fakeTelegram();
    const result = await sendImportDocument(world, 'ignored', {
      fileSize: 21 * 1024 * 1024,
      telegram,
    });
    assert.match(result.text, /over the 20 MB import limit/);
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
