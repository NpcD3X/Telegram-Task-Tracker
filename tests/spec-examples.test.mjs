import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE } from './helpers/world.mjs';
import {
  armyAverage,
  formatScore,
  getMemberScore,
  getScoreRows,
  percentageTenths,
  rankRows,
} from '../src/scoring.js';

test('worked example: Bob, in the Army all month, 2 eligible, 1 done = 50.0%', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, day: '2026-06-01', links: links('https://x.com/setter/status/1') },
      { messageId: 2, day: '2026-06-02', links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, day: '2026-06-01', links: links('https://x.com/bob/status/10') },
    ],
  });
  try {
    const score = await getMemberScore(world.adapter, {
      memberId: world.memberId('bob'), ...JUNE, settings: world.settings,
    });
    assert.equal(score.eligible, 2);
    assert.equal(score.counted, 1);
    assert.equal(formatScore(score.counted, score.eligible), '1/2 (50.0%)');
  } finally {
    world.close();
  }
});

test('worked example: Sally joined on the 15th, 10 tasks, 1 posted then, 100.0%', async () => {
  const tasks = [];
  for (let day = 1; day <= 9; day += 1) {
    tasks.push({
      messageId: day,
      day: `2026-06-0${day}`,
      links: links(`https://x.com/setter/status/${day}`),
    });
  }
  tasks.push({ messageId: 10, day: '2026-06-15', links: links('https://x.com/setter/status/10') });
  const world = await makeWorld({
    members: [{ username: 'sally', userId: 1002, joinDay: '2026-06-15' }],
    tasks,
    replies: [
      { messageId: 20, replyTo: 10, userId: 1002, day: '2026-06-15', links: links('https://x.com/sally/status/20') },
    ],
  });
  try {
    const score = await getMemberScore(world.adapter, {
      memberId: world.memberId('sally'), ...JUNE, settings: world.settings,
    });
    assert.equal(score.eligible, 1);
    assert.equal(score.counted, 1);
    assert.equal(formatScore(score.counted, score.eligible), '1/1 (100.0%)');
  } finally {
    world.close();
  }
});

test('rounding fixture: 41 eligible, counts 41 down to 33', () => {
  const expected = {
    41: '100.0', 40: '97.6', 39: '95.1', 38: '92.7', 37: '90.2',
    36: '87.8', 35: '85.4', 34: '82.9', 33: '80.5',
  };
  for (const [count, percent] of Object.entries(expected)) {
    const label = formatScore(Number(count), 41);
    assert.equal(label, `${count}/41 (${percent}%)`, `${count}/41`);
    assert.equal(percentageTenths(Number(count), 41), Math.round(Number(percent) * 10));
  }
});

test('round half up edges use integer arithmetic', () => {
  assert.equal(formatScore(1, 16), '1/16 (6.3%)');
  assert.equal(formatScore(1, 80), '1/80 (1.3%)');
  assert.equal(formatScore(2, 3), '2/3 (66.7%)');
  assert.equal(formatScore(1, 6), '1/6 (16.7%)');
  assert.equal(formatScore(0, 0), 'no tasks');
  assert.equal(formatScore(0, 3), '0/3 (0.0%)');
  assert.equal(percentageTenths(0, 0), null);
});

test('score table ranks by percent, then counted, then username', async () => {
  const world = await makeWorld({
    members: [
      { username: 'zoe', userId: 1001, joinDay: '2026-06-01' },
      { username: 'amy', userId: 1002, joinDay: '2026-06-01' },
      { username: 'bob', userId: 1003, joinDay: '2026-06-01' },
    ],
    tasks: [
      { messageId: 1, links: links('https://x.com/setter/status/1') },
      { messageId: 2, links: links('https://x.com/setter/status/2') },
    ],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, links: links('https://x.com/a/status/10') },
      { messageId: 11, replyTo: 1, userId: 1002, links: links('https://x.com/a/status/11') },
      { messageId: 12, replyTo: 2, userId: 1002, links: links('https://x.com/a/status/12') },
    ],
  });
  try {
    const rows = await getScoreRows(world.adapter, { armyId: 1, ...JUNE, settings: world.settings });
    const ranked = rankRows(rows);
    assert.deepEqual(ranked.map((row) => row.username), ['amy', 'zoe', 'bob']);
    assert.equal(formatScore(ranked[2].counted, ranked[2].eligible), '0/2 (0.0%)');
  } finally {
    world.close();
  }
});

test('Army average supports mean of members and overall', async () => {
  const rows = [
    { username: 'a', eligible: 2, counted: 1 },
    { username: 'b', eligible: 1, counted: 1 },
    { username: 'c', eligible: 0, counted: 0 },
  ];
  assert.equal(armyAverage(rows, 'mean_of_members'), '75.0% mean');
  assert.equal(armyAverage(rows, 'overall'), '2/3 (66.7%) overall');
  assert.equal(armyAverage([{ eligible: 0, counted: 0 }], 'mean_of_members'), 'no tasks');
});
