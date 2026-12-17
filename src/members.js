// Members, dated memberships, linking, unlinked list and erase.

import { isValidDay, appendAudit } from './scoring.js';

const USERNAME = /^[A-Za-z0-9_]{1,32}$/;
const X_USERNAME = /^[A-Za-z0-9_]{1,32}$/;

export function cleanUsername(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/^@/, '').toLowerCase();
  return USERNAME.test(name) ? name : null;
}

export function cleanXUsername(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/^@/, '').toLowerCase();
  return X_USERNAME.test(name) ? name : null;
}

/**
 * Parse bulk member lines. One member per line:
 *   @username [xusername]   or   123456789 [xusername]
 * Blank lines and # comments are ignored.
 */
export function parseMemberLines(text) {
  const result = [];
  if (typeof text !== 'string') return result;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [first, second] = line.split(/\s+/);
    if (!first) continue;
    if (!first.startsWith('@') && !/^\d+$/.test(first)) continue;
    const bare = first.replace(/^@/, '');
    if (/^\d+$/.test(bare)) {
      result.push({ userId: Number(bare), username: null, xUsername: cleanXUsername(second) });
    } else {
      const username = cleanUsername(bare);
      if (username) result.push({ userId: null, username, xUsername: cleanXUsername(second) });
    }
  }
  return result;
}

export async function findMemberById(db, memberId) {
  return db.get('SELECT * FROM members WHERE id = ?', [memberId]);
}

export async function findMemberByUserId(db, userId) {
  return db.get('SELECT * FROM members WHERE user_id = ?', [userId]);
}

export async function findPendingByUsername(db, username) {
  return db.get(
    'SELECT * FROM members WHERE user_id IS NULL AND username = ?',
    [username],
  );
}

/**
 * Add a member, or attach an existing pending row to a Telegram id.
 * Returns { memberId, created, linked }.
 */
export async function addMember(db, {
  userId = null,
  username = null,
  xUsername = null,
  armyId,
  joinDay,
  actorUserId,
  now,
}) {
  if (!isValidDay(joinDay)) throw new Error('invalid join day');
  const cleanUser = username ? cleanUsername(username) : null;
  const cleanX = xUsername ? cleanXUsername(xUsername) : null;
  let member = userId ? await findMemberByUserId(db, userId) : null;
  let created = false;
  let linked = false;

  if (!member && cleanUser) {
    const byName = await db.get('SELECT * FROM members WHERE username = ?', [cleanUser]);
    if (byName) {
      member = byName;
      if (userId !== null && byName.user_id === null) {
        await db.run(
          'UPDATE members SET user_id = ?, x_username = COALESCE(?, x_username) WHERE id = ?',
          [userId, cleanX, byName.id],
        );
        linked = true;
      } else if (userId !== null && byName.user_id !== userId) {
        throw new Error('username is already linked to another member');
      }
    }
  }

  if (!member && userId) {
    member = await findMemberByUserId(db, userId);
  }

  if (!member) {
    const result = await db.run(
      'INSERT INTO members (user_id, username, x_username, created_at) VALUES (?, ?, ?, ?)',
      [userId, cleanUser, cleanX, now],
    );
    member = { id: result.lastInsertRowid };
    created = true;
  } else {
    await db.run(
      `UPDATE members
       SET username = COALESCE(?, username), x_username = COALESCE(?, x_username)
       WHERE id = ?`,
      [cleanUser, cleanX, member.id],
    );
  }

  await ensureMembership(db, {
    memberId: member.id,
    armyId,
    joinDay,
    actorUserId,
    now,
    reason: created ? 'member added' : 'member updated',
  });

  if (created) {
    await appendAudit(db, {
      actorUserId, action: 'add_member', targetType: 'member', targetId: member.id,
      reason: null, details: { army_id: armyId, join_day: joinDay }, at: now,
    });
  }
  if (linked) {
    await appendAudit(db, {
      actorUserId, action: 'link_member', targetType: 'member', targetId: member.id,
      reason: null, at: now,
    });
  }
  return { memberId: member.id, created, linked };
}

/** Ensure the member has a membership covering `joinDay`; add or move. */
export async function ensureMembership(db, {
  memberId, armyId, joinDay, actorUserId, now, reason,
}) {
  const covering = await db.get(
    `SELECT * FROM memberships
     WHERE member_id = ?
       AND active_from_day <= ?
       AND (active_to_day IS NULL OR active_to_day > ?)
     ORDER BY active_from_day DESC LIMIT 1`,
    [memberId, joinDay, joinDay],
  );
  if (covering && covering.army_id === armyId) return covering;
  if (covering) {
    return moveMember(db, { memberId, armyId, day: joinDay, actorUserId, now, reason });
  }
  const result = await db.run(
    `INSERT INTO memberships (member_id, army_id, active_from_day, active_to_day)
     VALUES (?, ?, ?, NULL)`,
    [memberId, armyId, joinDay],
  );
  await appendAudit(db, {
    actorUserId, action: 'add_membership', targetType: 'member', targetId: memberId,
    reason, details: { army_id: armyId, from_day: joinDay }, at: now,
  });
  return { id: result.lastInsertRowid, member_id: memberId, army_id: armyId, active_from_day: joinDay, active_to_day: null };
}

/** Move an Army. Closes the open row and opens a new one on the move day. */
export async function moveMember(db, {
  memberId, armyId, day, actorUserId, now, reason = null,
}) {
  if (!isValidDay(day)) throw new Error('invalid move day');
  const row = await db.get(
    `SELECT * FROM memberships
     WHERE member_id = ?
       AND active_from_day <= ?
       AND (active_to_day IS NULL OR active_to_day > ?)
     ORDER BY active_from_day DESC LIMIT 1`,
    [memberId, day, day],
  );
  if (row && row.army_id === armyId) return row;
  if (row) {
    await db.run('UPDATE memberships SET active_to_day = ? WHERE id = ?', [day, row.id]);
    const result = await db.run(
      `INSERT INTO memberships (member_id, army_id, active_from_day, active_to_day)
       VALUES (?, ?, ?, NULL)`,
      [memberId, armyId, day],
    );
    await appendAudit(db, {
      actorUserId, action: 'move_member', targetType: 'member', targetId: memberId,
      reason, details: { from_army: row.army_id, to_army: armyId, day }, at: now,
    });
    return { id: result.lastInsertRowid, member_id: memberId, army_id: armyId, active_from_day: day, active_to_day: null };
  }
  const result = await db.run(
    `INSERT INTO memberships (member_id, army_id, active_from_day, active_to_day)
     VALUES (?, ?, ?, NULL)`,
    [memberId, armyId, day],
  );
  await appendAudit(db, {
    actorUserId, action: 'move_member', targetType: 'member', targetId: memberId,
    reason, details: { to_army: armyId, day }, at: now,
  });
  return { id: result.lastInsertRowid, member_id: memberId, army_id: armyId, active_from_day: day, active_to_day: null };
}

/** Remove from tracking. The removal day is exclusive; history is kept. */
export async function removeMember(db, {
  memberId, day, actorUserId, now, reason = null,
}) {
  if (!isValidDay(day)) throw new Error('invalid removal day');
  const row = await db.get(
    `SELECT * FROM memberships
     WHERE member_id = ?
       AND active_from_day <= ?
       AND (active_to_day IS NULL OR active_to_day > ?)
     ORDER BY active_from_day DESC LIMIT 1`,
    [memberId, day, day],
  );
  if (!row) return false;
  await db.run('UPDATE memberships SET active_to_day = ? WHERE id = ?', [day, row.id]);
  await appendAudit(db, {
    actorUserId, action: 'remove_member', targetType: 'member', targetId: memberId,
    reason, details: { day }, at: now,
  });
  return true;
}

/** Restore tracking by clearing the latest row's end day. */
export async function restoreMember(db, {
  memberId, actorUserId, now, reason = null,
}) {
  const row = await db.get(
    `SELECT * FROM memberships WHERE member_id = ? ORDER BY active_from_day DESC, id DESC LIMIT 1`,
    [memberId],
  );
  if (!row) return false;
  if (row.active_to_day === null) return true;
  await db.run('UPDATE memberships SET active_to_day = NULL WHERE id = ?', [row.id]);
  await appendAudit(db, {
    actorUserId, action: 'restore_member', targetType: 'member', targetId: memberId,
    reason, at: now,
  });
  return true;
}

export async function editMember(db, {
  memberId, username = undefined, xUsername = undefined, actorUserId, now, reason = null,
}) {
  const before = await db.get('SELECT username, x_username FROM members WHERE id = ?', [memberId]);
  if (!before) return false;
  const changes = [];
  const params = [];
  let different = false;
  if (username !== undefined) {
    const clean = username === null ? null : cleanUsername(username);
    changes.push('username = ?');
    params.push(clean);
    if (before.username !== clean) different = true;
  }
  if (xUsername !== undefined) {
    const clean = xUsername === null ? null : cleanXUsername(xUsername);
    changes.push('x_username = ?');
    params.push(clean);
    if (before.x_username !== clean) different = true;
  }
  if (changes.length === 0 || !different) return false;
  params.push(memberId);
  await db.run(`UPDATE members SET ${changes.join(', ')} WHERE id = ?`, params);
  await appendAudit(db, {
    actorUserId, action: 'edit_member', targetType: 'member', targetId: memberId,
    reason, details: { fields: changes.length }, at: now,
  });
  return true;
}

export async function relinkMember(db, {
  memberId, userId, actorUserId, now, reason = null,
}) {
  const current = await db.get('SELECT user_id FROM members WHERE id = ?', [memberId]);
  if (current?.user_id === userId) return false;
  await db.run('UPDATE members SET user_id = ? WHERE id = ?', [userId, memberId]);
  await appendAudit(db, {
    actorUserId, action: 'relink_member', targetType: 'member', targetId: memberId,
    reason, at: now,
  });
  return true;
}

/** Backdate a membership row's start. The overlap trigger stays in charge. */
export async function backdateMembership(db, {
  membershipId, fromDay, actorUserId, now, reason = null,
}) {
  if (!isValidDay(fromDay)) throw new Error('invalid join day');
  const row = await db.get('SELECT * FROM memberships WHERE id = ?', [membershipId]);
  if (!row) throw new Error('membership not found');
  if (row.active_from_day === fromDay) return false;
  await db.run('UPDATE memberships SET active_from_day = ? WHERE id = ?', [fromDay, membershipId]);
  await appendAudit(db, {
    actorUserId, action: 'backdate_join', targetType: 'member', targetId: row.member_id,
    reason, details: { from_day: fromDay }, at: now,
  });
  return true;
}

/**
 * Link on sight: a linked member gets a changed username; a pending member is
 * linked to the id. Returns the member row or null.
 */
export async function linkOnSight(db, { userId, username }) {
  if (!userId || !username) return null;
  const clean = cleanUsername(username);
  if (!clean) return null;
  const linked = await findMemberByUserId(db, userId);
  if (linked) {
    if (linked.username !== clean) {
      await db.run('UPDATE members SET username = ? WHERE id = ?', [clean, linked.id]);
    }
    return { ...linked, username: clean };
  }
  const pending = await findPendingByUsername(db, clean);
  if (!pending) return null;
  await db.run('UPDATE members SET user_id = ? WHERE id = ?', [userId, pending.id]);
  return { ...pending, user_id: userId };
}

export async function listMembers(db) {
  return db.all(
    `SELECT m.*, ms.army_id, a.name AS army_name, ms.active_from_day, ms.active_to_day
     FROM members m
     LEFT JOIN memberships ms ON ms.id = (
       SELECT id FROM memberships WHERE member_id = m.id
       ORDER BY active_from_day DESC, id DESC LIMIT 1
     )
     LEFT JOIN armies a ON a.id = ms.army_id
     ORDER BY m.username IS NULL, m.username, m.id`,
  );
}

export async function listUnlinkedMembers(db) {
  return db.all('SELECT * FROM members WHERE user_id IS NULL ORDER BY username, id');
}

export async function listArmies(db) {
  return db.all('SELECT * FROM armies ORDER BY name');
}

export async function listArmyTopics(db) {
  return db.all(
    `SELECT at.chat_id, at.topic_id, at.army_id, a.name AS army_name
     FROM army_topics at JOIN armies a ON a.id = at.army_id
     ORDER BY a.name, at.topic_id`,
  );
}

export async function mapArmyTopic(db, { chatId, topicId, armyId, actorUserId, now }) {
  const current = await db.get(
    'SELECT army_id FROM army_topics WHERE chat_id = ? AND topic_id = ?',
    [chatId, topicId],
  );
  if (current?.army_id === armyId) return false;
  await db.run(
    `INSERT INTO army_topics (chat_id, topic_id, army_id) VALUES (?, ?, ?)
     ON CONFLICT(chat_id, topic_id) DO UPDATE SET army_id = excluded.army_id`,
    [chatId, topicId, armyId],
  );
  await appendAudit(db, {
    actorUserId, action: 'map_topic', targetType: 'topic', targetId: `${chatId}:${topicId}`,
    reason: null, details: { army_id: armyId }, at: now,
  });
  return true;
}

export async function armyForTopic(db, chatId, topicId) {
  return db.get(
    'SELECT army_id FROM army_topics WHERE chat_id = ? AND topic_id = ?',
    [chatId, topicId],
  );
}

/**
 * Permanently erase a member's personal data. Tasks and the audit entry stay;
 * the audit names only the internal member id, which no longer exists.
 */
export async function eraseMember(db, { memberId, actorUserId, now, reason = null }) {
  const member = await db.get('SELECT id, user_id FROM members WHERE id = ?', [memberId]);
  if (!member) return false;

  if (member.user_id !== null) {
    const replies = await db.all(
      'SELECT chat_id, message_id FROM replies WHERE sender_user_id = ?',
      [member.user_id],
    );
    for (const reply of replies) {
      await db.run(
        `DELETE FROM outbox
         WHERE notice_reply_chat_id = ? AND notice_reply_message_id = ? AND sent_at IS NULL`,
        [reply.chat_id, reply.message_id],
      );
      await db.run('DELETE FROM notices WHERE reply_chat_id = ? AND reply_message_id = ?', [
        reply.chat_id, reply.message_id,
      ]);
      await db.run('DELETE FROM duplicate_overrides WHERE reply_chat_id = ? AND reply_message_id = ?', [
        reply.chat_id, reply.message_id,
      ]);
      await db.run('DELETE FROM reply_exclusions WHERE chat_id = ? AND message_id = ?', [
        reply.chat_id, reply.message_id,
      ]);
      await db.run('DELETE FROM links WHERE chat_id = ? AND message_id = ? AND origin = ?', [
        reply.chat_id, reply.message_id, 'reply',
      ]);
      await db.run('DELETE FROM replies WHERE chat_id = ? AND message_id = ?', [
        reply.chat_id, reply.message_id,
      ]);
    }
  }

  if (member.user_id !== null) {
    const outboxRows = await db.all('SELECT id, params_json FROM outbox');
    for (const row of outboxRows) {
      try {
        const params = JSON.parse(row.params_json);
        if (Number(params.chat_id) === Number(member.user_id)) {
          await db.run('DELETE FROM outbox WHERE id = ?', [row.id]);
        }
      } catch {
        // A malformed outbox row is not personal data.
      }
    }
    const failedRows = await db.all('SELECT id, update_json FROM failed_updates');
    for (const row of failedRows) {
      try {
        const update = JSON.parse(row.update_json);
        const ids = [
          update.message?.from?.id,
          update.edited_message?.from?.id,
          update.callback_query?.from?.id,
          update.message?.left_chat_member?.id,
          update.edited_message?.left_chat_member?.id,
        ];
        if (ids.some((id) => Number(id) === Number(member.user_id))) {
          await db.run('DELETE FROM failed_updates WHERE id = ?', [row.id]);
        }
      } catch {
        // Raw invalid JSON cannot be attributed to this member.
      }
    }
  }

  if (member.user_id !== null) {
    await db.run('DELETE FROM command_usage WHERE user_id = ?', [member.user_id]);
  }
  await db.run('DELETE FROM manual_completions WHERE member_id = ?', [memberId]);
  await db.run('DELETE FROM memberships WHERE member_id = ?', [memberId]);
  await db.run('DELETE FROM members WHERE id = ?', [memberId]);
  await appendAudit(db, {
    actorUserId, action: 'erase_member', targetType: 'member', targetId: memberId,
    reason, at: now,
  });
  return true;
}
