import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE } from './helpers/world.mjs';
import {
  ADMIN_ID, CHAT, prepareSupergroup, privateUpdate, telegramDate,
} from './helpers/updates.mjs';
import { processUpdate } from '../src/webhook.js';
import { normaliseSettings, readSettings } from '../src/settings.js';
import { getArmyTaskCounts, getScoreRows, armyAveragePercent } from '../src/scoring.js';
import { buildReport } from '../src/report.js';
import { moveMember, removeMember } from '../src/members.js';
import { voidTask } from '../src/scoring.js';

const NOW = telegramDate('2026-06-30', '12:00:00');

async function makeReportWorld() {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, armyId: 1, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, armyId: 1, joinDay: '2026-06-15' },
      { username: 'user_c', userId: 1003, armyId: 2, joinDay: '2026-06-01' },
      { username: 'user_d', userId: 1004, armyId: 3, joinDay: '2026-06-01' },
      { username: 'user_e', userId: 1005, armyId: 4, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, armyId: 1, day: '2026-06-01', links: links('https://x.com/setter/status/1') },
      { messageId: 2, armyId: 1, day: '2026-06-15', links: links('https://t.me/setter/2') },
      { messageId: 3, armyId: 1, day: '2026-06-20', links: links('https://example.com/unrecognised') },
      { messageId: 4, armyId: 1, day: '2026-06-25', links: links('https://x.com/setter/status/4') },
      { messageId: 5, armyId: 2, day: '2026-06-02', links: links('https://x.com/setter/status/5') },
      { messageId: 6, armyId: 3, day: '2026-06-05', links: links('https://x.com/setter/status/6') },
      { messageId: 7, armyId: 3, day: '2026-06-15', links: links('https://x.com/setter/status/7') },
    ],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
      { messageId: 11, replyTo: 2, userId: 1002, time: '11:00:00', links: links('https://t.me/c/1/600') },
      { messageId: 12, replyTo: 5, userId: 1003, time: '10:00:00', links: links('https://x.com/c/status/700') },
      { messageId: 13, replyTo: 6, userId: 1004, time: '10:00:00', links: links('https://x.com/d/status/800') },
    ],
  });
  await prepareSupergroup(world);
  await removeMember(world.adapter, {
    memberId: world.memberId('user_d'), day: '2026-06-10',
    actorUserId: ADMIN_ID, now: NOW, reason: 'test',
  });
  await voidTask(world.adapter, {
    chatId: CHAT, messageId: 4, actorUserId: ADMIN_ID, reason: 'voided', now: NOW,
  });
  return world;
}

async function command(world, text, { fromId = ADMIN_ID, messageId = 900, now = NOW } = {}) {
  const settings = await readSettings(world.adapter);
  await processUpdate(world.adapter, privateUpdate({ fromId, username: fromId === ADMIN_ID ? 'admin' : 'user_a', text, messageId }), {
    settings, supergroupChatId: CHAT, adminIds: [ADMIN_ID], now,
  });
  const row = await world.adapter.get('SELECT * FROM outbox ORDER BY id DESC LIMIT 1');
  return row ? JSON.parse(row.params_json).text : null;
}

function scoreNumbers(text) {
  const pre = /<pre>([\s\S]*?)<\/pre>/.exec(text);
  const members = pre && pre[1].trim() !== '' ? pre[1].trim().split('\n').length : 0;
  const average = /Average: (no tasks|[0-9.]+%)/.exec(text)?.[1] ?? null;
  return { members, average };
}

test('/report summarises all five Armies from the same score rows as /score', async () => {
  const world = await makeReportWorld();
  try {
    const report = await command(world, '/report');
    assert.match(report, /^Report: 2026-06\nArmy: Global\nTasks: 3 \(X: 1, Chat: 1\)/);
    assert.match(report, /Army: Vietnamese\nTasks: 1 \(X: 1, Chat: 0\)/);
    assert.match(report, /Army: Persian\nTasks: 2 \(X: 2, Chat: 0\)/);
    assert.match(report, /Army: Turkish\nTasks: 0 \(X: 0, Chat: 0\)\nMembers tracked: 0\nAverage score: no tasks/);
    assert.match(report, /Army: Russian\nTasks: 0/);
    assert.match(report, /Total tasks: 6/);
    assert.ok(report.length < 4096);

    const settings = await readSettings(world.adapter);
    for (const [armyId, name] of [[1, 'Global'], [2, 'Vietnamese'], [3, 'Persian'], [4, 'Turkish'], [5, 'Russian']]) {
      const rows = await getScoreRows(world.adapter, { armyId, ...JUNE, settings });
      const tasks = await getArmyTaskCounts(world.adapter, { armyId, ...JUNE });
      const score = await command(world, `/score ${name} 2026-06`, { messageId: 920 + armyId });
      const numbers = scoreNumbers(score);
      assert.equal(numbers.members, rows.length, `${name} members`);
      const reportAverage = new RegExp(`Army: ${name}\\nTasks: ${tasks.total}[^\\n]*\\nMembers tracked: ${rows.length}\\nAverage score: ([^\\n]+)`)
        .exec(report)?.[1];
      assert.equal(reportAverage, numbers.average, `${name} average`);
      assert.equal(reportAverage, armyAveragePercent(rows, settings.army_average), `${name} rows`);
    }
    assert.match(report, /Total score average: 70\.8%/);
  } finally {
    world.close();
  }
});

test('/report uses the same range parser, labels and refuses an invalid argument', async () => {
  const world = await makeReportWorld();
  try {
    const range = await command(world, '/report 2026-06-01..2026-06-15', { messageId: 950 });
    assert.match(range, /^Report: 2026-06-01 to 2026-06-15\n/);
    assert.match(range, /Total tasks: 5/);

    const day = await command(world, '/report 2026-06-15', { messageId: 951 });
    assert.match(day, /^Report: 2026-06-15\n/);
    assert.match(day, /Army: Global\nTasks: 1 \(X: 0, Chat: 1\)/);
    assert.match(day, /Army: Turkish\nTasks: 0/);
    assert.match(day, /Total tasks: 2/);

    const invalid = await command(world, '/report 2026-13', { messageId: 952 });
    assert.match(invalid, /Use \/report/);
    assert.doesNotMatch(invalid, /^Report:/);
  } finally {
    world.close();
  }
});

test('the default report goes up to today, and army_average=overall is followed', async () => {
  const world = await makeReportWorld();
  try {
    const early = await command(world, '/report', {
      messageId: 960, now: telegramDate('2026-06-15', '12:00:00'),
    });
    assert.match(early, /^Report: 2026-06\nArmy: Global\nTasks: 2 \(X: 1, Chat: 1\)/);
    assert.match(early, /Total tasks: 5/);

    const settings = normaliseSettings({ army_average: 'overall' });
    const report = await buildReport(world.adapter, {
      startDay: '2026-06-01', endDayExclusive: '2026-07-01', rangeLabel: '2026-06', settings,
    });
    const rows = await getScoreRows(world.adapter, {
      armyId: 1, ...JUNE, settings,
    });
    assert.equal(report.armies[0].average, armyAveragePercent(rows, 'overall'));
  } finally {
    world.close();
  }
});

test('a member tracked in two Armies counts once per Army in the total average', async () => {
  const world = await makeWorld({
    members: [
      { username: 'user_a', userId: 1001, armyId: 1, joinDay: '2026-06-01' },
      { username: 'user_b', userId: 1002, armyId: 1, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, armyId: 1, day: '2026-06-05', links: links('https://x.com/setter/status/1') },
      { messageId: 2, armyId: 2, day: '2026-06-20', links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    await prepareSupergroup(world);
    await moveMember(world.adapter, {
      memberId: world.memberId('user_a'), armyId: 2, day: '2026-06-15',
      actorUserId: ADMIN_ID, now: NOW,
    });
    const settings = await readSettings(world.adapter);
    const report = await buildReport(world.adapter, {
      startDay: '2026-06-01', endDayExclusive: '2026-07-01', rangeLabel: '2026-06', settings,
    });
    assert.equal(report.armies[0].members, 2);
    assert.equal(report.armies[0].average, '50.0%');
    assert.equal(report.armies[1].members, 1);
    assert.equal(report.armies[1].average, '0.0%');
    assert.equal(report.totalAverage, '33.3%');
  } finally {
    world.close();
  }
});

test('/report is admin-only and a non-admin is ignored', async () => {
  const world = await makeReportWorld();
  try {
    const count = async () => (await world.adapter.get('SELECT COUNT(*) AS count FROM outbox')).count;
    const before = await count();
    const response = await command(world, '/report', {
      fromId: 1001, messageId: 970,
    });
    assert.equal(response, null);
    assert.equal(await count(), before);
  } finally {
    world.close();
  }
});

test('buildReport returns the numbers and can detect an overlong message', async () => {
  const world = await makeReportWorld();
  try {
    const settings = await readSettings(world.adapter);
    const report = await buildReport(world.adapter, {
      startDay: '2026-06-01', endDayExclusive: '2026-07-01', rangeLabel: '2026-06', settings,
    });
    assert.equal(report.armies.length, 5);
    assert.equal(report.armies[0].tasks, 3);
    assert.equal(report.armies[3].average, 'no tasks');
    assert.equal(report.totalTasks, 6);
    assert.notEqual(report.tooLong, true);

    const empty = await buildReport(world.adapter, {
      startDay: '2025-01-01', endDayExclusive: '2025-02-01', rangeLabel: '2025-01', settings,
    });
    assert.equal(empty.totalTasks, 0);
    assert.equal(empty.totalAverage, 'no tasks');
    assert.ok(empty.armies.every((army) => (
      army.tasks === 0 && army.members === 0 && army.average === 'no tasks'
    )));
    assert.match(empty.text, /Total tasks: 0\nTotal score average: no tasks/);
  } finally {
    world.close();
  }
});
