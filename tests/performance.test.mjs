import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE } from './helpers/world.mjs';
import {
  memberAuditQuery,
  scoreRowsQuery,
  unclassifiedRepliesQuery,
  unrecognisedTasksQuery,
} from '../src/scoring.js';

function plan(db, query) {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
    .all(...query.params)
    .map((row) => row.detail);
}

test('score table query uses month and Army indexes, not a history scan', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
  });
  try {
    const query = scoreRowsQuery({ armyId: 1, ...JUNE, settings: world.settings });
    const lines = plan(world.db, query);
    const text = lines.join('\n');
    assert.match(text, /idx_tasks_army_day/);
    assert.match(text, /idx_memberships_army_day/);
    assert.match(text, /idx_replies_target/);
    assert.match(text, /idx_links_key_time/);
    assert.doesNotMatch(text, /SCAN (tasks|memberships|links|replies)\b/);
  } finally {
    world.close();
  }
});

test('unrecognised and unclassified admin lists use their indexes', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://example.com/a') }],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://example.com/b') },
    ],
  });
  try {
    const unrecognised = plan(world.db, unrecognisedTasksQuery());
    assert.match(unrecognised.join('\n'), /idx_tasks_type/);
    assert.doesNotMatch(unrecognised.join('\n'), /SCAN tasks\b/);

    const unclassified = plan(world.db, unclassifiedRepliesQuery());
    const text = unclassified.join('\n');
    assert.match(text, /idx_links_kind/);
    assert.match(text, /idx_links_message/);
    assert.doesNotMatch(text, /SCAN (links|replies)\b/);

    const byUrl = world.db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM links WHERE url = 'https://example.com/a'")
      .all()
      .map((row) => row.detail)
      .join('\n');
    assert.match(byUrl, /idx_links_url/);

    const purge = world.db
      .prepare("EXPLAIN QUERY PLAN SELECT r.chat_id, r.message_id FROM replies r WHERE r.posted_at < 1")
      .all()
      .map((row) => row.detail)
      .join('\n');
    assert.match(purge, /idx_replies_posted/);
  } finally {
    world.close();
  }
});

test('report task-count query uses the Army/day index', async () => {
  const world = await makeWorld({ members: [] });
  try {
    const text = world.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN type = 'X' THEN 1 ELSE 0 END), 0) AS x,
                COALESCE(SUM(CASE WHEN type = 'CHAT' THEN 1 ELSE 0 END), 0) AS chat
         FROM tasks INDEXED BY idx_tasks_army_day
         WHERE army_id = 1 AND posted_day >= '2026-06-01' AND posted_day < '2026-07-01'
           AND voided_at IS NULL`,
      )
      .all()
      .map((row) => row.detail)
      .join('\n');
    assert.match(text, /idx_tasks_army_day/);
    assert.doesNotMatch(text, /SCAN tasks\b/);
  } finally {
    world.close();
  }
});

test('member audit query uses the member and Army indexes, not a history scan', async () => {
  const world = await makeWorld({
    members: [{ username: 'user_a', userId: 1001, joinDay: '2026-06-01' }],
    tasks: [{ messageId: 1, links: links('https://x.com/setter/status/1') }],
    replies: [
      { messageId: 10, replyTo: 1, userId: 1001, time: '10:00:00', links: links('https://x.com/a/status/500') },
    ],
  });
  try {
    const query = memberAuditQuery({ memberId: 1, ...JUNE, settings: world.settings });
    const lines = plan(world.db, query);
    const text = lines.join('\n');
    assert.match(text, /idx_tasks_army_day/);
    assert.match(text, /idx_memberships_member/);
    assert.match(text, /idx_links_key_time/);
    assert.doesNotMatch(text, /SCAN (tasks|memberships|links|replies)\b/);
  } finally {
    world.close();
  }
});
