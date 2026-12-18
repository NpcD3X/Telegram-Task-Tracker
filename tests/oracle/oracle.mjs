// A deliberately small, in-memory reference implementation of docs/SPEC.md
// rules 4-9: completion, duplicates, eligibility and score.
//
// It is written from the SPEC text, not from src/scoring.js or its SQL. The test
// fixture supplies canonical links (kind + key) and times; the oracle decides who
// counts and why. Keep it readable.

function month(seconds) {
  return new Date(seconds * 1000).toISOString().slice(0, 7);
}

function isTaskActive(task) {
  return !task.voided;
}

function isReplyToTask(reply, model) {
  return model.tasks.some((task) => (
    task.chatId === reply.chatId
    && task.messageId === reply.replyTo
    && isTaskActive(task)
  ));
}

function isProofKind(kind, type, settings) {
  if (type === 'X') {
    if (kind === 'x_status') return true;
    if (kind === 'x_profile') return Boolean(settings.profile_only_x_counts);
    if (kind === 'shortened') return Boolean(settings.shortened_links_count);
    return false;
  }
  if (type === 'CHAT') {
    if (kind === 'tg_message' || kind === 'discord_message') return true;
    if (kind === 'tg_chat') return Boolean(settings.bare_chat_link_counts);
    if (kind === 'shortened') return Boolean(settings.shortened_links_count);
    return false;
  }
  return false;
}

function isUniversalKind(kind, settings) {
  if (kind === 'x_status' || kind === 'tg_message' || kind === 'discord_message') return true;
  if (kind === 'x_profile') return Boolean(settings.profile_only_x_counts);
  if (kind === 'tg_chat') return Boolean(settings.bare_chat_link_counts);
  if (kind === 'shortened') return Boolean(settings.shortened_links_count);
  return false;
}

function sameMessage(a, b) {
  return a.chatId === b.chatId && a.messageId === b.messageId;
}

function earlier(a, b) {
  if (a.linkTime !== b.linkTime) return a.linkTime < b.linkTime;
  return a.messageId < b.messageId;
}

/** Every stored link that can be a prior use: active task links and direct replies. */
function uses(model) {
  const list = [];
  for (const task of model.tasks) {
    if (!isTaskActive(task)) continue;
    for (const link of task.links) {
      if (link.active && link.key !== null) {
        list.push({
          ...link, chatId: task.chatId, messageId: task.messageId, origin: 'task', task,
        });
      }
    }
  }
  for (const reply of model.replies) {
    if (!isReplyToTask(reply, model)) continue;
    for (const link of reply.links) {
      if (link.active && link.key !== null) {
        list.push({
          ...link, chatId: reply.chatId, messageId: reply.messageId, origin: 'reply', reply,
        });
      }
    }
  }
  return list;
}

function ownLinkAllowed(link, task, model, settings) {
  if (settings.task_own_link_counts) return true;
  return !task.links.some((own) => own.active && own.key === link.key);
}

function hasEarlierUse(link, task, model, settings, allUses) {
  return allUses.some((prior) => {
    if (prior.key !== link.key) return false;
    if (sameMessage(prior, link)) return false;
    if (!isUniversalKind(prior.kind, settings)) return false;
    if (!earlier(prior, link)) return false;
    if (settings.dedupe_scope === 'month' && month(prior.linkTime) !== month(link.linkTime)) return false;
    if (
      settings.task_own_link_counts
      && prior.origin === 'task'
      && prior.task.chatId === task.chatId
      && prior.task.messageId === task.messageId
    ) return false;
    return true;
  });
}

function replyCounts(reply, task, member, model, settings, allUses) {
  if (reply.replyTo !== task.messageId) return false;
  if (reply.senderUserId !== member.userId) return false;
  if (reply.excluded) return false;
  return reply.links.some((link) => {
    if (!link.active || link.key === null) return false;
    if (!isProofKind(link.kind, task.type, settings)) return false;
    if (!ownLinkAllowed(link, task, model, settings)) return false;
    if (reply.override) return true;
    return !hasEarlierUse(
      { ...link, chatId: reply.chatId, messageId: reply.messageId },
      task,
      model,
      settings,
      allUses,
    );
  });
}

function manualCounts(task, member, model) {
  return model.manual.some((row) => (
    row.active
    && row.taskChatId === task.chatId
    && row.taskMessageId === task.messageId
    && row.memberId === member.id
  ));
}

function eligibleOn(task, member, model) {
  return model.memberships.some((membership) => (
    membership.memberId === member.id
    && membership.armyId === task.armyId
    && membership.from <= task.postedDay
    && (membership.to === null || membership.to > task.postedDay)
  ));
}

function taskCounted(task, member, model, settings, allUses) {
  if (manualCounts(task, member, model)) return true;
  return model.replies.some((reply) => replyCounts(reply, task, member, model, settings, allUses));
}

/** Score rows for one Army and range, matching the SW score-table shape. */
export function oracleArmyRows(model, armyId, startDay, endDayExclusive, settings) {
  const allUses = uses(model);
  const rows = new Map();
  for (const member of model.members) {
    for (const task of model.tasks) {
      if (task.armyId !== armyId || !isTaskActive(task)) continue;
      if (task.postedDay < startDay || task.postedDay >= endDayExclusive) continue;
      if (!eligibleOn(task, member, model)) continue;
      const row = rows.get(member.id) ?? {
        member_id: member.id,
        user_id: member.userId,
        username: member.username,
        eligible: 0,
        counted: 0,
      };
      row.eligible += 1;
      if (taskCounted(task, member, model, settings, allUses)) row.counted += 1;
      rows.set(member.id, row);
    }
  }
  return [...rows.values()].sort((a, b) => a.member_id - b.member_id);
}

function oneDecimalPercent(tenths) {
  return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
}

function meanPercentOfRows(rows) {
  const withTasks = rows.filter((row) => row.eligible > 0);
  if (withTasks.length === 0) return 'no tasks';
  const mean = withTasks.reduce((sum, row) => sum + (row.counted / row.eligible) * 100, 0)
    / withTasks.length;
  return oneDecimalPercent(Math.floor(mean * 10 + 0.5));
}

function armyAverageOfRows(rows, mode) {
  const withTasks = rows.filter((row) => row.eligible > 0);
  if (withTasks.length === 0) return 'no tasks';
  if (mode === 'overall') {
    const counted = withTasks.reduce((sum, row) => sum + row.counted, 0);
    const eligible = withTasks.reduce((sum, row) => sum + row.eligible, 0);
    return oneDecimalPercent(Math.floor((counted * 2000 + eligible) / (2 * eligible)));
  }
  return meanPercentOfRows(withTasks);
}

/** The numbers a /report for these dates should show, per SPEC. */
export function oracleReport(model, startDay, endDayExclusive, settings) {
  const names = ['Global', 'Vietnamese', 'Persian', 'Turkish', 'Russian'];
  const rowsForTotal = [];
  const armies = [];
  let totalTasks = 0;
  for (let index = 0; index < names.length; index += 1) {
    const armyId = index + 1;
    const tasks = model.tasks.filter((task) => (
      task.armyId === armyId
      && isTaskActive(task)
      && task.postedDay >= startDay
      && task.postedDay < endDayExclusive
    ));
    const rows = oracleArmyRows(model, armyId, startDay, endDayExclusive, settings);
    totalTasks += tasks.length;
    rowsForTotal.push(...rows);
    armies.push({
      id: armyId,
      name: names[index],
      tasks: tasks.length,
      x: tasks.filter((task) => task.type === 'X').length,
      chat: tasks.filter((task) => task.type === 'CHAT').length,
      members: rows.length,
      average: armyAverageOfRows(rows, settings.army_average),
    });
  }
  return {
    armies,
    totalTasks,
    totalAverage: meanPercentOfRows(rowsForTotal),
  };
}

/** Overall member score across all Armies, with the X/CHAT split. */
export function oracleMemberScore(model, memberId, startDay, endDayExclusive, settings) {
  const member = model.members.find((item) => item.id === memberId);
  if (!member) throw new Error(`unknown member ${memberId}`);
  const allUses = uses(model);
  const result = {
    member_id: memberId,
    eligible: 0,
    counted: 0,
    x_eligible: 0,
    x_counted: 0,
    chat_eligible: 0,
    chat_counted: 0,
  };
  for (const task of model.tasks) {
    if (!isTaskActive(task)) continue;
    if (task.postedDay < startDay || task.postedDay >= endDayExclusive) continue;
    if (!eligibleOn(task, member, model)) continue;
    result.eligible += 1;
    const counted = taskCounted(task, member, model, settings, allUses);
    if (counted) result.counted += 1;
    if (task.type === 'X') {
      result.x_eligible += 1;
      if (counted) result.x_counted += 1;
    } else if (task.type === 'CHAT') {
      result.chat_eligible += 1;
      if (counted) result.chat_counted += 1;
    }
  }
  return result;
}
