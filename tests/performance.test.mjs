import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, links, JUNE } from './helpers/world.mjs';
import { memberAuditQuery, scoreRowsQuery } from '../src/scoring.js';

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
