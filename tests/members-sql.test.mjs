import test from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/sqlite.mjs';
import { sqliteAdapter } from '../src/db.js';
import { addMember } from '../src/members.js';
import {
  armyCounts,
  buildMemberSql,
  duplicateWarnings,
  parseMemberList,
} from '../tools/members-to-sql.mjs';
import { assertPrivatePath, repoRoot } from '../tools/lib.mjs';

const NOW = Math.floor(Date.parse('2026-06-20T00:00:00Z') / 1000);

function seed(db) {
  return sqliteAdapter(db);
}

async function seedExisting(adapter) {
  await addMember(adapter, {
    username: 'user_a',
    armyId: 1,
    joinDay: '2026-06-01',
    actorUserId: 1,
    now: NOW,
  });
}

function membersSnapshot(db) {
  return db
    .prepare(
      `SELECT m.user_id, m.username, m.x_username, ms.army_id, ms.active_from_day, ms.active_to_day
       FROM members m JOIN memberships ms ON ms.member_id = m.id
       ORDER BY m.username IS NULL, m.username, m.user_id, ms.active_from_day`,
    )
    .all();
}

test('bulk member SQL applies the same membership rules as addMember', async () => {
  const applied = openTestDb();
  const viaBot = openTestDb();
  try {
    const appliedAdapter = seed(applied);
    const botAdapter = seed(viaBot);
    await seedExisting(appliedAdapter);
    await seedExisting(botAdapter);

    const text = `username,x_username,army,join_day
@user_a,,Persian,2026-06-10
1002,,Global,2026-06-01
@user_b,x_b,Russian,2026-06-15`;
    const entries = parseMemberList(text);
    assert.deepEqual(entries.map((entry) => entry.army), ['Persian', 'Global', 'Russian']);
    const generated = buildMemberSql(entries, { now: NOW });
    const statements = generated.replace(/^--.*$/gm, '');
    assert.doesNotMatch(statements, /^\s*BEGIN\b/m);
    assert.doesNotMatch(statements, /^\s*COMMIT\b/m);
    applied.exec(generated);

    for (const entry of entries) {
      await addMember(botAdapter, {
        userId: entry.userId,
        username: entry.username,
        xUsername: entry.xUsername,
        armyId: { Persian: 3, Global: 1, Russian: 5 }[entry.army],
        joinDay: entry.joinDay,
        actorUserId: 1,
        now: NOW,
      });
    }

    assert.deepEqual(membersSnapshot(applied), membersSnapshot(viaBot));
    const open = applied
      .prepare(
        `SELECT m.username, COUNT(*) AS count FROM members m
         JOIN memberships ms ON ms.member_id = m.id
         WHERE ms.active_to_day IS NULL
         GROUP BY m.username ORDER BY m.username`,
      )
      .all();
    assert.deepEqual(open.map((row) => row.count), [1, 1, 1]);
  } finally {
    applied.close();
    viaBot.close();
  }
});

test('bulk member SQL handles spaces, comments and an id-only member', async () => {
  const db = openTestDb();
  try {
    seed(db);
    const entries = parseMemberList(`
      # synthetic list
      1003 Global 2026-06-01
      @user_c Russian 2026-06-02
    `);
    assert.deepEqual(entries.map((entry) => entry.userId), [1003, null]);
    db.exec(buildMemberSql(entries, { now: NOW }));
    const rows = db
      .prepare('SELECT user_id, username FROM members ORDER BY user_id IS NULL, user_id, username')
      .all();
    assert.deepEqual(rows.map((row) => [row.user_id, row.username]), [[1003, null], [null, 'user_c']]);
  } finally {
    db.close();
  }
});

test('bulk SQL refuses an unknown Army loudly with the line number', () => {
  assert.throws(
    () => parseMemberList('@user_a,,Persain,2026-06-01'),
    /line 1: unknown Army "Persain"/,
  );
  assert.throws(
    () => buildMemberSql([{
      userId: 1004, username: null, xUsername: null, army: 'Unknown', joinDay: '2026-06-01',
    }], { now: NOW }),
    /unknown Army "Unknown"/,
  );
});

test('bulk SQL warns on duplicate ids or usernames and counts entries per Army', () => {
  const entries = parseMemberList(`
@user_a,,Persian,2026-06-01
1002,,Global,2026-06-01
@user_a,,Russian,2026-06-02
1002,,Turkish,2026-06-03
`);
  const warnings = duplicateWarnings(entries);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /line 4: duplicate username/);
  assert.match(warnings[1], /line 5: duplicate id/);
  assert.deepEqual(armyCounts(entries), [
    { army: 'Global', count: 1 },
    { army: 'Vietnamese', count: 0 },
    { army: 'Persian', count: 1 },
    { army: 'Turkish', count: 1 },
    { army: 'Russian', count: 1 },
  ]);
});

test('bulk SQL appends a per-Army verification query', () => {
  const sql = buildMemberSql(parseMemberList('@user_a,,Persian,2026-06-01'), { now: NOW });
  assert.match(sql, /Verification: members and open memberships per Army/);
  assert.match(sql, /COUNT\(DISTINCT m\.id\) AS members/);
  assert.match(sql, /COUNT\(ms\.id\) AS open_memberships/);
  assert.match(sql, /GROUP BY a\.name/);
});

test('real data paths inside the repo must be in private/ or local-data/', () => {
  assert.throws(() => assertPrivatePath('result.json', '--export'), /private/);
  assert.throws(() => assertPrivatePath('docs/result.json', '--export'), /private/);
  assert.throws(() => assertPrivatePath(`${repoRoot}/README.md`, '--db'), /private/);
  assert.doesNotThrow(() => assertPrivatePath('private/result.json', '--export'));
  assert.doesNotThrow(() => assertPrivatePath('local-data/old-scores.txt', '--scores'));
  assert.doesNotThrow(() => assertPrivatePath('/tmp/external/result.json', '--export'));
  assert.doesNotThrow(() => assertPrivatePath(':memory:', '--db'));
});
