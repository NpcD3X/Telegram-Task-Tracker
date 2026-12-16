import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE, ts } from './helpers/world.mjs';
import { getMemberScore, getScoreRows, parseRange, monthRange, addDays } from '../src/scoring.js';
import {
  addMember,
  backdateMembership,
  moveMember,
  removeMember,
  restoreMember,
} from '../src/members.js';

const CHAT = -1001000000001;
const JULY = { startDay: '2026-07-01', endDayExclusive: '2026-08-01' };

async function score(world, memberId, range = JUNE) {
  return getMemberScore(world.adapter, {
    memberId, ...range, settings: world.settings,
  });
}

test('join day is inclusive and the day before is not eligible', async () => {
  const world = await makeWorld({
    members: [{ username: 'sally', userId: 1002, joinDay: '2026-06-15' }],
    tasks: [
      { messageId: 1, postedAt: ts('2026-06-14', '23:59:59'), links: links('https://x.com/setter/status/1') },
      { messageId: 2, postedAt: ts('2026-06-15', '00:00:00'), links: links('https://x.com/setter/status/2') },
    ],
  });
  try {
    const result = await score(world, world.memberId('sally'));
    assert.equal(result.eligible, 1);
    assert.equal(result.counted, 0);
  } finally {
    world.close();
  }
});

test('removal day is exclusive and history is kept', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, postedAt: ts('2026-06-09', '23:59:59'), links: links('https://x.com/setter/status/1') },
      { messageId: 2, postedAt: ts('2026-06-10', '00:00:00'), links: links('https://x.com/setter/status/2') },
      { messageId: 3, postedAt: ts('2026-06-11', '12:00:00'), links: links('https://x.com/setter/status/3') },
    ],
  });
  try {
    const memberId = world.memberId('bob');
    assert.equal(await removeMember(world.adapter, {
      memberId, day: '2026-06-10', actorUserId: 1, now: ts('2026-06-10'),
    }), true);
    const result = await score(world, memberId);
    assert.equal(result.eligible, 1);
    const rows = await world.adapter.all('SELECT * FROM memberships WHERE member_id = ?', [memberId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].active_to_day, '2026-06-10');
  } finally {
    world.close();
  }
});

test('an Army move keeps past tasks in the old Army', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01', armyId: 1 }],
    tasks: [
      { messageId: 1, armyId: 1, day: '2026-06-10', links: links('https://x.com/setter/status/1') },
      { messageId: 2, armyId: 1, day: '2026-06-15', links: links('https://x.com/setter/status/2') },
      { messageId: 3, armyId: 1, day: '2026-06-20', links: links('https://x.com/setter/status/3') },
      { messageId: 4, armyId: 2, day: '2026-06-15', links: links('https://x.com/setter/status/4') },
      { messageId: 5, armyId: 2, day: '2026-06-20', links: links('https://x.com/setter/status/5') },
      { messageId: 6, armyId: 2, day: '2026-06-14', links: links('https://x.com/setter/status/6') },
    ],
  });
  try {
    const memberId = world.memberId('bob');
    await moveMember(world.adapter, {
      memberId, armyId: 2, day: '2026-06-15', actorUserId: 1, now: ts('2026-06-15'),
    });
    const armyOne = await getScoreRows(world.adapter, { armyId: 1, ...JUNE, settings: world.settings });
    const armyTwo = await getScoreRows(world.adapter, { armyId: 2, ...JUNE, settings: world.settings });
    assert.equal(armyOne[0].eligible, 1);
    assert.equal(armyTwo[0].eligible, 2);
    assert.equal((await score(world, memberId)).eligible, 3);

    const rows = await world.adapter.all(
      'SELECT * FROM memberships WHERE member_id = ? ORDER BY active_from_day',
      [memberId],
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0].active_to_day, '2026-06-15');
    assert.equal(rows[1].active_from_day, '2026-06-15');
    assert.equal(rows[1].army_id, 2);
  } finally {
    world.close();
  }
});

test('a move on the join day still closes one row and opens another', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01', armyId: 1 }],
    tasks: [
      { messageId: 1, armyId: 1, day: '2026-06-01', links: links('https://x.com/setter/status/1') },
      { messageId: 2, armyId: 2, day: '2026-06-01', links: links('https://x.com/setter/status/2') },
    ],
  });
  try {
    const memberId = world.memberId('bob');
    await moveMember(world.adapter, {
      memberId, armyId: 2, day: '2026-06-01', actorUserId: 1, now: ts('2026-06-01', '12:00:00'),
    });
    const rows = await world.adapter.all(
      'SELECT * FROM memberships WHERE member_id = ? ORDER BY active_from_day, id',
      [memberId],
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0].army_id, 1);
    assert.equal(rows[0].active_to_day, '2026-06-01');
    assert.equal(rows[1].army_id, 2);
    assert.equal(rows[1].active_from_day, '2026-06-01');
    assert.equal((await score(world, memberId)).eligible, 1);
    const armyTwo = await getScoreRows(world.adapter, { armyId: 2, ...JUNE, settings: world.settings });
    assert.equal(armyTwo[0].eligible, 1);
  } finally {
    world.close();
  }
});

test('re-adding opens a new membership row after the gap', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, day: '2026-06-05', links: links('https://x.com/setter/status/1') },
      { messageId: 2, day: '2026-06-10', links: links('https://x.com/setter/status/2') },
      { messageId: 3, day: '2026-06-15', links: links('https://x.com/setter/status/3') },
      { messageId: 4, day: '2026-06-20', links: links('https://x.com/setter/status/4') },
    ],
  });
  try {
    const memberId = world.memberId('bob');
    await removeMember(world.adapter, {
      memberId, day: '2026-06-10', actorUserId: 1, now: ts('2026-06-10'),
    });
    await addMember(world.adapter, {
      userId: 1001, username: 'bob', armyId: 1, joinDay: '2026-06-20',
      actorUserId: 1, now: ts('2026-06-20'),
    });
    const result = await score(world, memberId);
    assert.equal(result.eligible, 2);
    const rows = await world.adapter.all(
      'SELECT * FROM memberships WHERE member_id = ? ORDER BY active_from_day',
      [memberId],
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0].active_to_day, '2026-06-10');
    assert.equal(rows[1].active_from_day, '2026-06-20');
  } finally {
    world.close();
  }
});

test('restore clears the removal day and brings tasks back', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [
      { messageId: 1, day: '2026-06-10', time: '12:00:00', links: links('https://x.com/setter/status/1') },
    ],
  });
  try {
    const memberId = world.memberId('bob');
    await removeMember(world.adapter, {
      memberId, day: '2026-06-10', actorUserId: 1, now: ts('2026-06-10'),
    });
    assert.equal((await score(world, memberId)).eligible, 0);
    await restoreMember(world.adapter, {
      memberId, actorUserId: 1, now: ts('2026-06-11'),
    });
    assert.equal((await score(world, memberId)).eligible, 1);
  } finally {
    world.close();
  }
});

test('overlapping membership rows are rejected by the database trigger', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-06-01' }],
  });
  try {
    const memberId = world.memberId('bob');
    await assert.rejects(
      world.adapter.run(
        `INSERT INTO memberships (member_id, army_id, active_from_day, active_to_day)
         VALUES (?, 1, '2026-06-10', '2026-06-20')`,
        [memberId],
      ),
      /overlap/,
    );
    await removeMember(world.adapter, {
      memberId, day: '2026-06-10', actorUserId: 1, now: ts('2026-06-10'),
    });
    const result = await world.adapter.run(
      `INSERT INTO memberships (member_id, army_id, active_from_day, active_to_day)
       VALUES (?, 1, '2026-06-10', '2026-06-20')`,
      [memberId],
    );
    await assert.rejects(
      world.adapter.run(
        `UPDATE memberships SET active_from_day = '2026-06-05' WHERE id = ?`,
        [result.lastInsertRowid],
      ),
      /overlap/,
    );
  } finally {
    world.close();
  }
});

test('backdating a join day is logged and changes eligibility', async () => {
  const world = await makeWorld({
    members: [{ username: 'sally', userId: 1002, joinDay: '2026-06-15' }],
    tasks: [
      { messageId: 1, day: '2026-06-05', links: links('https://x.com/setter/status/1') },
    ],
  });
  try {
    const memberId = world.memberId('sally');
    assert.equal((await score(world, memberId)).eligible, 0);
    const membership = await world.adapter.get(
      'SELECT id FROM memberships WHERE member_id = ?',
      [memberId],
    );
    await backdateMembership(world.adapter, {
      membershipId: membership.id,
      fromDay: '2026-06-01',
      actorUserId: 1,
      now: ts('2026-06-16'),
    });
    assert.equal((await score(world, memberId)).eligible, 1);
    const audit = await world.adapter.get(
      "SELECT * FROM audit_log WHERE action = 'backdate_join' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(audit);
    assert.equal(audit.target_id, String(memberId));
  } finally {
    world.close();
  }
});

test('tasks at 23:59:59 and 00:00:00 UTC fall in the right day and month', async () => {
  const world = await makeWorld({
    members: [{ username: 'bob', userId: 1001, joinDay: '2026-05-01' }],
    tasks: [
      { messageId: 1, postedAt: ts('2026-06-30', '23:59:59'), links: links('https://x.com/setter/status/1') },
      { messageId: 2, postedAt: ts('2026-07-01', '00:00:00'), links: links('https://x.com/setter/status/2') },
      { messageId: 3, postedAt: ts('2026-06-14', '23:59:59'), links: links('https://x.com/setter/status/3') },
      { messageId: 4, postedAt: ts('2026-06-15', '00:00:00'), links: links('https://x.com/setter/status/4') },
    ],
  });
  try {
    const memberId = world.memberId('bob');
    assert.equal((await score(world, memberId, JUNE)).eligible, 3);
    assert.equal((await score(world, memberId, JULY)).eligible, 1);
  } finally {
    world.close();
  }
});

test('range parsing handles months, inclusive date ranges and single days', () => {
  assert.deepEqual(monthRange('2026-12'), {
    startDay: '2026-12-01', endDayExclusive: '2027-01-01', label: '2026-12',
  });
  assert.deepEqual(monthRange('2026-02'), {
    startDay: '2026-02-01', endDayExclusive: '2026-03-01', label: '2026-02',
  });
  assert.equal(monthRange('2026-13'), null);
  assert.deepEqual(parseRange('2026-06-01..2026-06-30'), {
    startDay: '2026-06-01', endDayExclusive: '2026-07-01', label: '2026-06-01..2026-06-30',
  });
  assert.deepEqual(parseRange('2026-06-15'), {
    startDay: '2026-06-15', endDayExclusive: '2026-06-16', label: '2026-06-15',
  });
  assert.equal(parseRange('2026-02-30'), null);
  assert.equal(parseRange('2026-06-10..2026-06-01'), null);
  assert.equal(parseRange('nonsense'), null);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2028-03-01', -1), '2028-02-29');
});
