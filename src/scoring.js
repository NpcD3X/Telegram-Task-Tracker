// Scoring, eligibility, duplicates and audit queries.
//
// All real work is SQL over the stored rows. Scores are never stored counters:
// every screen recomputes from tasks, memberships, replies and links, so an
// out-of-order webhook, an edit, a void or an override is reflected immediately.

import { parseLink } from './links.js';

/* ------------------------------------------------------------------------- */
/* Dates and formatting                                                       */
/* ------------------------------------------------------------------------- */

export function utcDay(timestampSeconds) {
  return new Date(timestampSeconds * 1000).toISOString().slice(0, 10);
}

export function utcMonth(day) {
  return day.slice(0, 7);
}

export function isValidDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [year, month, date] = day.split('-').map(Number);
  if (month < 1 || month > 12 || date < 1 || date > 31) return false;
  const value = new Date(Date.UTC(year, month - 1, date));
  return value.toISOString().slice(0, 10) === day;
}

export function addDays(day, amount) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date + amount)).toISOString().slice(0, 10);
}

export function monthRange(month) {
  if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)) return null;
  const [year, number] = month.split('-').map(Number);
  if (number < 1 || number > 12) return null;
  const start = `${month}-01`;
  const endExclusive = number === 12 ? `${year + 1}-01-01` : `${year}-${String(number + 1).padStart(2, '0')}-01`;
  return { startDay: start, endDayExclusive: endExclusive, label: month };
}

/**
 * Parse "2026-12", "2026-12-01..2026-12-31" or "2026-12-01".
 * Returns { startDay, endDayExclusive, label } or null.
 */
export function parseRange(value, nowTimestamp = Math.floor(Date.now() / 1000)) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '' || text === 'this month') {
    const month = utcMonth(utcDay(nowTimestamp));
    return monthRange(month);
  }
  if (/^\d{4}-\d{2}$/.test(text)) return monthRange(text);
  if (text.includes('..')) {
    const [from, to] = text.split('..');
    if (!isValidDay(from) || !isValidDay(to) || from > to) return null;
    return { startDay: from, endDayExclusive: addDays(to, 1), label: `${from}..${to}` };
  }
  if (isValidDay(text)) {
    return { startDay: text, endDayExclusive: addDays(text, 1), label: text };
  }
  return null;
}

/** Percentage in tenths of a percent, rounded half up. Null when no tasks. */
export function percentageTenths(counted, eligible) {
  if (!Number.isInteger(eligible) || eligible <= 0) return null;
  return Math.floor((counted * 2000 + eligible) / (2 * eligible));
}

/** "38/41 (92.7%)", or "no tasks" when nothing was eligible. */
export function formatScore(counted, eligible) {
  const tenths = percentageTenths(counted, eligible);
  if (tenths === null) return 'no tasks';
  return `${counted}/${eligible} (${Math.floor(tenths / 10)}.${tenths % 10}%)`;
}

export function formatPercent(counted, eligible) {
  const tenths = percentageTenths(counted, eligible);
  if (tenths === null) return 'no tasks';
  return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
}

export function displayName(row) {
  if (row.username) return `@${row.username}`;
  if (row.user_id) return `user ${row.user_id}`;
  return 'pending member';
}

/** Ranking: percent desc, counted desc, username asc. */
export function rankRows(rows) {
  return [...rows].sort((left, right) => {
    const leftTenths = percentageTenths(left.counted, left.eligible) ?? -1;
    const rightTenths = percentageTenths(right.counted, right.eligible) ?? -1;
    if (leftTenths !== rightTenths) return rightTenths - leftTenths;
    if (left.counted !== right.counted) return right.counted - left.counted;
    const leftName = (left.username ?? `user ${left.user_id ?? ''}`).toLowerCase();
    const rightName = (right.username ?? `user ${right.user_id ?? ''}`).toLowerCase();
    if (leftName < rightName) return -1;
    if (leftName > rightName) return 1;
    return (left.member_id ?? 0) - (right.member_id ?? 0);
  });
}

/** Mean of the member percentages in the rows, one decimal, or no tasks. */
export function meanPercentLabel(rows) {
  const withTasks = rows.filter((row) => row.eligible > 0);
  if (withTasks.length === 0) return 'no tasks';
  const mean =
    withTasks.reduce((sum, row) => sum + (row.counted / row.eligible) * 100, 0) /
    withTasks.length;
  const tenths = Math.floor(mean * 10 + 0.5);
  return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
}

/** Army average as a plain percentage, following the army_average setting. */
export function armyAveragePercent(rows, mode = 'mean_of_members') {
  const withTasks = rows.filter((row) => row.eligible > 0);
  if (withTasks.length === 0) return 'no tasks';
  if (mode === 'overall') {
    const counted = withTasks.reduce((sum, row) => sum + row.counted, 0);
    const eligible = withTasks.reduce((sum, row) => sum + row.eligible, 0);
    return formatPercent(counted, eligible);
  }
  return meanPercentLabel(withTasks);
}

/** Army average, one decimal, with the older screen suffix. */
export function armyAverage(rows, mode = 'mean_of_members') {
  const withTasks = rows.filter((row) => row.eligible > 0);
  if (withTasks.length === 0) return 'no tasks';
  if (mode === 'overall') {
    const counted = withTasks.reduce((sum, row) => sum + row.counted, 0);
    const eligible = withTasks.reduce((sum, row) => sum + row.eligible, 0);
    return `${formatScore(counted, eligible)} overall`;
  }
  return `${meanPercentLabel(withTasks)} mean`;
}

/* ------------------------------------------------------------------------- */
/* SQL fragments                                                              */
/* ------------------------------------------------------------------------- */

function boolFlag(value) {
  return value === true ? 1 : 0;
}

/** A link kind that can be a proof for a task type, under the settings. */
export function proofKindSql(alias, typeExpression, settings) {
  const x = [`${alias}.kind = 'x_status'`];
  if (settings.profile_only_x_counts) x.push(`${alias}.kind = 'x_profile'`);
  if (settings.shortened_links_count) x.push(`${alias}.kind = 'shortened'`);
  const chat = [`${alias}.kind IN ('tg_message', 'discord_message')`];
  if (settings.bare_chat_link_counts) chat.push(`${alias}.kind = 'tg_chat'`);
  if (settings.shortened_links_count) chat.push(`${alias}.kind = 'shortened'`);
  return `((${typeExpression} = 'X' AND (${x.join(' OR ')})) OR (${typeExpression} = 'CHAT' AND (${chat.join(' OR ')})))`;
}

/** A keyed link kind that counts as a use in the duplicate universe. */
function universalKindSql(alias, settings) {
  const terms = [`${alias}.kind IN ('x_status', 'tg_message', 'discord_message')`];
  if (settings.profile_only_x_counts) terms.push(`${alias}.kind = 'x_profile'`);
  if (settings.bare_chat_link_counts) terms.push(`${alias}.kind = 'tg_chat'`);
  if (settings.shortened_links_count) terms.push(`${alias}.kind = 'shortened'`);
  return `(${terms.join(' OR ')})`;
}

function overrideSql(linkAlias) {
  return `EXISTS (
    SELECT 1 FROM duplicate_overrides o
    WHERE o.reply_chat_id = ${linkAlias}.chat_id
      AND o.reply_message_id = ${linkAlias}.message_id
  )`;
}

function ownLinkAllowedSql(linkAlias, taskAlias, settings) {
  if (settings.task_own_link_counts) return '1 = 1';
  return `NOT EXISTS (
    SELECT 1 FROM links own
    WHERE own.chat_id = ${taskAlias}.chat_id
      AND own.message_id = ${taskAlias}.message_id
      AND own.origin = 'task'
      AND own.key = ${linkAlias}.key
      AND own.removed_at IS NULL
  )`;
}

/** No earlier effective use of this key, under scope and own-link settings. */
function noEarlierUseSql(linkAlias, taskAlias, settings) {
  const scope = settings.dedupe_scope === 'month'
    ? `AND prior.link_month = ${linkAlias}.link_month`
    : '';
  const ownExclusion = settings.task_own_link_counts
    ? `AND NOT (prior.origin = 'task' AND prior.chat_id = ${taskAlias}.chat_id AND prior.message_id = ${taskAlias}.message_id)`
    : '';
  return `NOT EXISTS (
    SELECT 1 FROM links prior
    WHERE prior.key = ${linkAlias}.key
      AND prior.removed_at IS NULL
      AND (prior.chat_id <> ${linkAlias}.chat_id OR prior.message_id <> ${linkAlias}.message_id)
      AND (
        prior.link_time < ${linkAlias}.link_time
        OR (prior.link_time = ${linkAlias}.link_time AND prior.message_id < ${linkAlias}.message_id)
      )
      ${scope}
      AND ${universalKindSql('prior', settings)}
      AND (
        (prior.origin = 'task' AND EXISTS (
          SELECT 1 FROM tasks pt
          WHERE pt.chat_id = prior.chat_id AND pt.message_id = prior.message_id AND pt.voided_at IS NULL
        ))
        OR (prior.origin = 'reply' AND EXISTS (
          SELECT 1 FROM replies pr
          JOIN tasks pt ON pt.chat_id = pr.chat_id AND pt.message_id = pr.reply_to_message_id
          WHERE pr.chat_id = prior.chat_id AND pr.message_id = prior.message_id AND pt.voided_at IS NULL
        ))
      )
      ${ownExclusion}
  )`;
}

/**
 * True when the task/member pair is counted. `pair` exposes member_id, user_id,
 * chat_id, message_id and type. `senderExpression` is usually pair.user_id; the
 * any-member variant passes a non-null expression.
 */
function countedSql(pair, settings, senderExpression) {
  return `(
    EXISTS (
      SELECT 1 FROM replies r
      WHERE r.chat_id = ${pair}.chat_id
        AND r.reply_to_message_id = ${pair}.message_id
        AND r.sender_user_id = ${senderExpression}
        AND NOT EXISTS (
          SELECT 1 FROM reply_exclusions x
          WHERE x.chat_id = r.chat_id AND x.message_id = r.message_id
        )
        AND EXISTS (
          SELECT 1 FROM links l
          WHERE l.chat_id = r.chat_id
            AND l.message_id = r.message_id
            AND l.origin = 'reply'
            AND l.removed_at IS NULL
            AND l.key IS NOT NULL
            AND ${proofKindSql('l', `${pair}.type`, settings)}
            AND ${ownLinkAllowedSql('l', pair, settings)}
            AND (${overrideSql('l')} OR ${noEarlierUseSql('l', pair, settings)})
        )
    )
    OR EXISTS (
      SELECT 1 FROM manual_completions mc
      WHERE mc.task_chat_id = ${pair}.chat_id
        AND mc.task_message_id = ${pair}.message_id
        AND mc.member_id = ${pair}.member_id
        AND mc.removed_at IS NULL
    )
  )`;
}

/* ------------------------------------------------------------------------- */
/* Reads                                                                      */
/* ------------------------------------------------------------------------- */

export function scoreRowsQuery({ armyId, startDay, endDayExclusive, settings }) {
  const sql = `
    WITH army_tasks AS (
      SELECT chat_id, message_id, type, posted_day
      FROM tasks INDEXED BY idx_tasks_army_day
      WHERE army_id = ? AND posted_day >= ? AND posted_day < ? AND voided_at IS NULL
    ),
    army_members AS (
      SELECT m.id AS member_id, m.user_id, m.username,
             ms.active_from_day, ms.active_to_day
      FROM memberships ms INDEXED BY idx_memberships_army_day
      JOIN members m ON m.id = ms.member_id
      WHERE ms.army_id = ?
        AND ms.active_from_day < ?
        AND (ms.active_to_day IS NULL OR ms.active_to_day > ?)
    ),
    pairs AS (
      SELECT am.member_id, am.user_id, am.username,
             at.chat_id, at.message_id, at.type
      FROM army_members am
      JOIN army_tasks at
        ON at.posted_day >= am.active_from_day
       AND (am.active_to_day IS NULL OR at.posted_day < am.active_to_day)
    )
    SELECT pair.member_id, pair.user_id, pair.username,
           COUNT(*) AS eligible,
           SUM(CASE WHEN ${countedSql('pair', settings, 'pair.user_id')} THEN 1 ELSE 0 END) AS counted
    FROM pairs pair
    GROUP BY pair.member_id, pair.user_id, pair.username
    ORDER BY pair.member_id
  `;
  return { sql, params: [armyId, startDay, endDayExclusive, armyId, endDayExclusive, startDay] };
}

export async function getScoreRows(db, params) {
  const { sql, params: values } = scoreRowsQuery(params);
  return db.all(sql, values);
}

export async function getArmyTaskCounts(db, { armyId, startDay, endDayExclusive }) {
  const row = await db.get(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN type = 'X' THEN 1 ELSE 0 END), 0) AS x,
            COALESCE(SUM(CASE WHEN type = 'CHAT' THEN 1 ELSE 0 END), 0) AS chat
     FROM tasks INDEXED BY idx_tasks_army_day
     WHERE army_id = ? AND posted_day >= ? AND posted_day < ?
       AND voided_at IS NULL`,
    [armyId, startDay, endDayExclusive],
  );
  return {
    total: Number(row?.total ?? 0),
    x: Number(row?.x ?? 0),
    chat: Number(row?.chat ?? 0),
  };
}

export async function getMemberScore(db, { memberId, startDay, endDayExclusive, settings }) {
  const sql = `
    WITH member_tasks AS (
      SELECT m.id AS member_id, m.user_id, m.username,
             t.chat_id, t.message_id, t.type, t.posted_at, t.posted_day, t.army_id
      FROM members m
      JOIN memberships ms ON ms.member_id = m.id
      JOIN tasks t ON t.army_id = ms.army_id
      WHERE m.id = ?
        AND t.voided_at IS NULL
        AND t.posted_day >= ? AND t.posted_day < ?
        AND t.posted_day >= ms.active_from_day
        AND (ms.active_to_day IS NULL OR t.posted_day < ms.active_to_day)
    )
    SELECT
      COALESCE(COUNT(*), 0) AS eligible,
      COALESCE(SUM(CASE WHEN ${countedSql('pair', settings, 'pair.user_id')} THEN 1 ELSE 0 END), 0) AS counted,
      COALESCE(SUM(CASE WHEN pair.type = 'X' THEN 1 ELSE 0 END), 0) AS x_eligible,
      COALESCE(SUM(CASE WHEN pair.type = 'X' AND ${countedSql('pair', settings, 'pair.user_id')} THEN 1 ELSE 0 END), 0) AS x_counted,
      COALESCE(SUM(CASE WHEN pair.type = 'CHAT' THEN 1 ELSE 0 END), 0) AS chat_eligible,
      COALESCE(SUM(CASE WHEN pair.type = 'CHAT' AND ${countedSql('pair', settings, 'pair.user_id')} THEN 1 ELSE 0 END), 0) AS chat_counted
    FROM member_tasks pair
  `;
  const row = await db.get(sql, [memberId, startDay, endDayExclusive]);
  return {
    member_id: memberId,
    eligible: Number(row?.eligible ?? 0),
    counted: Number(row?.counted ?? 0),
    x_eligible: Number(row?.x_eligible ?? 0),
    x_counted: Number(row?.x_counted ?? 0),
    chat_eligible: Number(row?.chat_eligible ?? 0),
    chat_counted: Number(row?.chat_counted ?? 0),
  };
}

export function memberAuditQuery({ memberId, startDay, endDayExclusive, settings }) {
  const counted = countedSql('pair', settings, 'pair.user_id');
  const sql = `
    WITH member_tasks AS (
      SELECT m.id AS member_id, m.user_id, m.username,
             t.chat_id, t.message_id, t.topic_id, t.type, t.posted_at, t.posted_day, t.army_id
      FROM members m
      JOIN memberships ms ON ms.member_id = m.id
      JOIN tasks t ON t.army_id = ms.army_id
      WHERE m.id = ?
        AND t.voided_at IS NULL
        AND t.posted_day >= ? AND t.posted_day < ?
        AND t.posted_day >= ms.active_from_day
        AND (ms.active_to_day IS NULL OR t.posted_day < ms.active_to_day)
    )
    SELECT pair.*,
      CASE WHEN ${counted} THEN 1 ELSE 0 END AS is_counted,
      CASE WHEN EXISTS (
        SELECT 1 FROM manual_completions mc
        WHERE mc.task_chat_id = pair.chat_id AND mc.task_message_id = pair.message_id
          AND mc.member_id = pair.member_id AND mc.removed_at IS NULL
      ) THEN 1 ELSE 0 END AS manual_counted,
      CASE WHEN EXISTS (
        SELECT 1 FROM replies r
        WHERE r.chat_id = pair.chat_id AND r.reply_to_message_id = pair.message_id
          AND r.sender_user_id = pair.user_id
      ) THEN 1 ELSE 0 END AS has_reply,
      CASE WHEN EXISTS (
        SELECT 1 FROM reply_exclusions x
        JOIN replies r ON r.chat_id = x.chat_id AND r.message_id = x.message_id
        WHERE r.chat_id = pair.chat_id AND r.reply_to_message_id = pair.message_id
          AND r.sender_user_id = pair.user_id
      ) THEN 1 ELSE 0 END AS has_excluded_reply,
      CASE WHEN EXISTS (
        SELECT 1 FROM replies r
        JOIN links l ON l.chat_id = r.chat_id AND l.message_id = r.message_id
        WHERE r.chat_id = pair.chat_id AND r.reply_to_message_id = pair.message_id
          AND r.sender_user_id = pair.user_id
          AND l.origin = 'reply' AND l.removed_at IS NULL AND l.key IS NOT NULL
          AND ${proofKindSql('l', 'pair.type', settings)}
          AND ${ownLinkAllowedSql('l', 'pair', settings)}
          AND (${overrideSql('l')} OR ${noEarlierUseSql('l', 'pair', settings)})
      ) THEN 1 ELSE 0 END AS has_new_link,
      CASE WHEN EXISTS (
        SELECT 1 FROM replies r
        JOIN links l ON l.chat_id = r.chat_id AND l.message_id = r.message_id
        WHERE r.chat_id = pair.chat_id AND r.reply_to_message_id = pair.message_id
          AND r.sender_user_id = pair.user_id
          AND l.origin = 'reply' AND l.removed_at IS NULL AND l.key IS NOT NULL
          AND ${proofKindSql('l', 'pair.type', settings)}
          AND ${ownLinkAllowedSql('l', 'pair', settings)}
          AND NOT (${overrideSql('l')})
          AND NOT (${noEarlierUseSql('l', 'pair', settings)})
      ) THEN 1 ELSE 0 END AS has_duplicate_link,
      CASE WHEN EXISTS (
        SELECT 1 FROM replies r
        JOIN links l ON l.chat_id = r.chat_id AND l.message_id = r.message_id
        WHERE r.chat_id = pair.chat_id AND r.reply_to_message_id = pair.message_id
          AND r.sender_user_id = pair.user_id
          AND l.origin = 'reply' AND l.removed_at IS NULL AND l.key IS NOT NULL
          AND NOT (${proofKindSql('l', 'pair.type', settings)})
      ) THEN 1 ELSE 0 END AS has_wrong_kind
    FROM member_tasks pair
    ORDER BY pair.posted_at, pair.message_id
  `;
  return { sql, params: [memberId, startDay, endDayExclusive] };
}

export async function getMemberAudit(db, params) {
  const { sql, params: values } = memberAuditQuery(params);
  const rows = await db.all(sql, values);
  return rows.map((row) => {
    const result = { ...row };
    result.is_counted = Number(row.is_counted) === 1;
    result.manual_counted = Number(row.manual_counted) === 1;
    result.has_reply = Number(row.has_reply) === 1;
    result.has_excluded_reply = Number(row.has_excluded_reply) === 1;
    result.has_new_link = Number(row.has_new_link) === 1;
    result.has_duplicate_link = Number(row.has_duplicate_link) === 1;
    result.has_wrong_kind = Number(row.has_wrong_kind) === 1;
    result.flag_reason = auditReason(result);
    return result;
  });
}

export function auditReason(row) {
  if (row.is_counted && row.manual_counted) return 'manual completion';
  if (row.is_counted) return 'done';
  if (row.type === 'unrecognised') return 'task unrecognised';
  if (row.has_excluded_reply) return 'reply excluded by admin';
  if (row.has_duplicate_link) return 'duplicate link';
  if (row.has_wrong_kind) return 'wrong link type';
  if (row.has_reply) return 'no qualifying link';
  return 'no reply';
}

export async function getArmyRows(db, { armyId, startDay, endDayExclusive, settings }) {
  return rankRows(await getScoreRows(db, { armyId, startDay, endDayExclusive, settings }));
}

export async function getOutstandingTasks(db, params) {
  const rows = await getMemberAudit(db, params);
  return rows.filter((row) => !row.is_counted);
}

/** Full per-reply status used by the duplicate notice and admin override. */
export async function getReplyStatus(db, { chatId, messageId, settings }) {
  const reply = await db.get(
    `SELECT r.*, t.type AS task_type, t.voided_at AS task_voided_at,
            t.chat_id AS task_chat_id, t.message_id AS task_message_id
     FROM replies r
     JOIN tasks t ON t.chat_id = r.chat_id AND t.message_id = r.reply_to_message_id
     WHERE r.chat_id = ? AND r.message_id = ?`,
    [chatId, messageId],
  );
  if (!reply) return { status: 'none', orphan: true, reply: null, links: [] };
  if (Number(reply.task_voided_at ?? 0) > 0 || reply.task_type === 'unrecognised') {
    return { status: 'none', orphan: false, reply, links: [] };
  }

  const type = reply.task_type === 'X' ? 'X' : 'CHAT';
  const sql = `
    SELECT l.id, l.key, l.kind, l.url, l.link_time,
      CASE WHEN ${proofKindSql('l', `'${type}'`, settings)} THEN 1 ELSE 0 END AS is_proof_kind,
      CASE WHEN ${ownLinkAllowedSql('l', 't', settings)} THEN 1 ELSE 0 END AS own_ok,
      CASE WHEN ${overrideSql('l')} THEN 1 ELSE 0 END AS overridden,
      CASE WHEN ${noEarlierUseSql('l', 't', settings)} THEN 1 ELSE 0 END AS is_new
    FROM links l
    JOIN tasks t ON t.chat_id = l.chat_id AND t.message_id = ?
    WHERE l.chat_id = ? AND l.message_id = ?
      AND l.origin = 'reply' AND l.removed_at IS NULL AND l.key IS NOT NULL
    ORDER BY l.id
  `;
  const rows = await db.all(sql, [
    reply.task_message_id,
    chatId,
    messageId,
  ]);
  const links = rows.map((row) => ({
    ...row,
    is_proof_kind: Number(row.is_proof_kind) === 1,
    own_ok: Number(row.own_ok) === 1,
    overridden: Number(row.overridden) === 1,
    is_new: Number(row.is_new) === 1,
  }));
  const proof = links.filter((link) => link.is_proof_kind && link.own_ok);
  let status = 'none';
  if (proof.length > 0) {
    status = proof.some((link) => link.overridden || link.is_new) ? 'counted' : 'duplicate';
  } else if (links.length > 0) {
    status = 'wrong_type';
  }
  return { status, orphan: false, reply, links, taskType: type };
}

/** Was this task already completed by anyone? Used to suppress duplicate notices. */
export async function taskCompletedByAnyone(db, { chatId, messageId, settings }) {
  const row = await db.get(
    `SELECT 1 AS done
     FROM tasks t
     WHERE t.chat_id = ? AND t.message_id = ? AND t.voided_at IS NULL
       AND (
         EXISTS (
           SELECT 1 FROM replies r
           JOIN members m ON m.user_id = r.sender_user_id
           JOIN memberships ms ON ms.member_id = m.id AND ms.army_id = t.army_id
           WHERE r.chat_id = t.chat_id AND r.reply_to_message_id = t.message_id
             AND ms.active_from_day <= t.posted_day
             AND (ms.active_to_day IS NULL OR ms.active_to_day > t.posted_day)
             AND NOT EXISTS (
               SELECT 1 FROM reply_exclusions x
               WHERE x.chat_id = r.chat_id AND x.message_id = r.message_id
             )
             AND EXISTS (
               SELECT 1 FROM links l
               WHERE l.chat_id = r.chat_id AND l.message_id = r.message_id
                 AND l.origin = 'reply' AND l.removed_at IS NULL AND l.key IS NOT NULL
                 AND ${proofKindSql('l', 't.type', settings)}
                 AND ${ownLinkAllowedSql('l', 't', settings)}
                 AND (${overrideSql('l')} OR ${noEarlierUseSql('l', 't', settings)})
             )
         )
         OR EXISTS (
           SELECT 1 FROM manual_completions mc
           JOIN members m ON m.id = mc.member_id
           JOIN memberships ms ON ms.member_id = m.id AND ms.army_id = t.army_id
           WHERE mc.task_chat_id = t.chat_id AND mc.task_message_id = t.message_id
             AND mc.removed_at IS NULL
             AND ms.active_from_day <= t.posted_day
             AND (ms.active_to_day IS NULL OR ms.active_to_day > t.posted_day)
         )
       )
     LIMIT 1`,
    [chatId, messageId],
  );
  return Boolean(row);
}

export function unrecognisedTasksQuery() {
  return {
    sql: `SELECT t.*, a.name AS army_name
          FROM tasks t JOIN armies a ON a.id = t.army_id
          WHERE t.type = 'unrecognised' AND t.voided_at IS NULL
          ORDER BY t.posted_at DESC, t.message_id DESC
          LIMIT 100`,
    params: [],
  };
}

export async function listUnrecognisedTasks(db) {
  const { sql, params } = unrecognisedTasksQuery();
  return db.all(sql, params);
}

export function unclassifiedRepliesQuery() {
  return {
    sql: `SELECT DISTINCT r.* FROM links l
          JOIN replies r ON r.chat_id = l.chat_id AND r.message_id = l.message_id
          WHERE l.origin = 'reply' AND l.removed_at IS NULL AND l.kind = 'other'
            AND NOT EXISTS (
              SELECT 1 FROM links k
              WHERE k.chat_id = l.chat_id AND k.message_id = l.message_id
                AND k.origin = 'reply' AND k.removed_at IS NULL AND k.key IS NOT NULL
            )
          ORDER BY r.posted_at DESC, r.message_id DESC
          LIMIT 100`,
    params: [],
  };
}

export async function listUnclassifiedReplies(db) {
  const { sql, params } = unclassifiedRepliesQuery();
  return db.all(sql, params);
}

export async function findTasksByPastedLink(db, raw) {
  const link = parseLink(raw);
  if (!link) return [];
  if (link.key) {
    return db.all(
      `SELECT DISTINCT t.*, a.name AS army_name
       FROM links l JOIN tasks t ON t.chat_id = l.chat_id AND t.message_id = l.message_id
       JOIN armies a ON a.id = t.army_id
       WHERE l.origin = 'task' AND l.removed_at IS NULL AND l.key = ?
       ORDER BY t.posted_at DESC, t.message_id DESC`,
      [link.key],
    );
  }
  return db.all(
    `SELECT DISTINCT t.*, a.name AS army_name
     FROM links l JOIN tasks t ON t.chat_id = l.chat_id AND t.message_id = l.message_id
     JOIN armies a ON a.id = t.army_id
     WHERE l.origin = 'task' AND l.removed_at IS NULL AND l.url = ?
     ORDER BY t.posted_at DESC, t.message_id DESC`,
    [link.url],
  );
}

export async function listOpenDuplicateNotices(db) {
  return db.all(
    `SELECT n.*, r.sender_user_id, r.reply_to_message_id, r.posted_at
     FROM notices n
     JOIN replies r ON r.chat_id = n.reply_chat_id AND r.message_id = n.reply_message_id
     WHERE n.status IN ('duplicate', 'combined')
     ORDER BY n.updated_at DESC
     LIMIT 100`,
  );
}

export async function countRows(db) {
  const row = await db.get(
    `SELECT
       (SELECT COUNT(*) FROM tasks WHERE voided_at IS NULL) AS tasks,
       (SELECT COUNT(*) FROM replies) AS replies,
       (SELECT COUNT(*) FROM members) AS members,
       (SELECT COUNT(*) FROM memberships) AS memberships,
       (SELECT COUNT(*) FROM notices) AS notices,
       (SELECT COUNT(*) FROM failed_updates WHERE resolved_at IS NULL) AS failed_updates`,
  );
  return row;
}

/* ------------------------------------------------------------------------- */
/* Admin writes with audit                                                    */
/* ------------------------------------------------------------------------- */

export async function appendAudit(db, {
  actorUserId,
  action,
  targetType,
  targetId,
  reason = null,
  details = null,
  at,
}) {
  await db.run(
    `INSERT INTO audit_log (at, actor_user_id, action, target_type, target_id, reason, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [at, actorUserId, action, targetType, String(targetId), reason, details ? JSON.stringify(details) : null],
  );
}

export async function voidTask(db, { chatId, messageId, actorUserId, reason, now }) {
  const result = await db.run(
    `UPDATE tasks
     SET voided_at = ?, voided_by = ?, void_reason = ?
     WHERE chat_id = ? AND message_id = ? AND voided_at IS NULL`,
    [now, actorUserId, reason, chatId, messageId],
  );
  if (result.changes > 0) {
    await appendAudit(db, {
      actorUserId, action: 'void_task', targetType: 'task',
      targetId: `${chatId}:${messageId}`, reason, at: now,
    });
  }
  return result.changes > 0;
}

export async function undoVoidTask(db, { chatId, messageId, actorUserId, reason, now }) {
  const result = await db.run(
    `UPDATE tasks SET voided_at = NULL, voided_by = NULL, void_reason = NULL
     WHERE chat_id = ? AND message_id = ? AND voided_at IS NOT NULL`,
    [chatId, messageId],
  );
  if (result.changes > 0) {
    await appendAudit(db, {
      actorUserId, action: 'undo_void_task', targetType: 'task',
      targetId: `${chatId}:${messageId}`, reason, at: now,
    });
  }
  return result.changes > 0;
}

export async function addDuplicateOverride(db, {
  replyChatId, replyMessageId, actorUserId, reason, now,
}) {
  const existing = await db.get(
    'SELECT * FROM duplicate_overrides WHERE reply_chat_id = ? AND reply_message_id = ?',
    [replyChatId, replyMessageId],
  );
  if (existing && existing.reason === reason && existing.created_by === actorUserId) return false;
  await db.run(
    `INSERT INTO duplicate_overrides (reply_chat_id, reply_message_id, reason, created_by, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(reply_chat_id, reply_message_id)
     DO UPDATE SET reason = excluded.reason, created_by = excluded.created_by, created_at = excluded.created_at`,
    [replyChatId, replyMessageId, reason, actorUserId, now],
  );
  await appendAudit(db, {
    actorUserId, action: 'override_duplicate', targetType: 'reply',
    targetId: `${replyChatId}:${replyMessageId}`, reason, at: now,
  });
  return true;
}

export async function removeDuplicateOverride(db, {
  replyChatId, replyMessageId, actorUserId, reason, now,
}) {
  const result = await db.run(
    'DELETE FROM duplicate_overrides WHERE reply_chat_id = ? AND reply_message_id = ?',
    [replyChatId, replyMessageId],
  );
  if (result.changes > 0) {
    await appendAudit(db, {
      actorUserId, action: 'remove_override', targetType: 'reply',
      targetId: `${replyChatId}:${replyMessageId}`, reason, at: now,
    });
  }
}

export async function excludeReply(db, {
  chatId, messageId, actorUserId, reason, now,
}) {
  await db.run(
    `INSERT INTO reply_exclusions (chat_id, message_id, reason, created_by, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chat_id, message_id)
     DO UPDATE SET reason = excluded.reason, created_by = excluded.created_by, created_at = excluded.created_at`,
    [chatId, messageId, reason, actorUserId, now],
  );
  await appendAudit(db, {
    actorUserId, action: 'exclude_reply', targetType: 'reply',
    targetId: `${chatId}:${messageId}`, reason, at: now,
  });
}

export async function addManualCompletion(db, {
  taskChatId, taskMessageId, memberId, actorUserId, reason, now,
}) {
  const existing = await db.get(
    `SELECT * FROM manual_completions
     WHERE task_chat_id = ? AND task_message_id = ? AND member_id = ? AND removed_at IS NULL`,
    [taskChatId, taskMessageId, memberId],
  );
  if (existing && existing.reason === reason && existing.created_by === actorUserId) {
    return { changes: 0 };
  }
  const result = await db.run(
    `INSERT INTO manual_completions
       (task_chat_id, task_message_id, member_id, reason, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(task_chat_id, task_message_id, member_id) WHERE removed_at IS NULL
     DO UPDATE SET reason = excluded.reason, created_by = excluded.created_by, created_at = excluded.created_at`,
    [taskChatId, taskMessageId, memberId, reason, actorUserId, now],
  );
  await appendAudit(db, {
    actorUserId, action: 'add_manual_completion', targetType: 'task_member',
    targetId: `${taskChatId}:${taskMessageId}:${memberId}`, reason, at: now,
  });
  return result;
}

export async function removeManualCompletion(db, {
  taskChatId, taskMessageId, memberId, actorUserId, reason, now,
}) {
  const result = await db.run(
    `UPDATE manual_completions
     SET removed_at = ?, removed_by = ?
     WHERE task_chat_id = ? AND task_message_id = ? AND member_id = ? AND removed_at IS NULL`,
    [now, actorUserId, taskChatId, taskMessageId, memberId],
  );
  if (result.changes > 0) {
    await appendAudit(db, {
      actorUserId, action: 'remove_manual_completion', targetType: 'task_member',
      targetId: `${taskChatId}:${taskMessageId}:${memberId}`, reason, at: now,
    });
  }
  return result.changes > 0;
}

/* ------------------------------------------------------------------------- */
/* Small helpers used by tests and UI                                          */
/* ------------------------------------------------------------------------- */

export function splitLabel(xCounted, xEligible, chatCounted, chatEligible) {
  return `X ${formatScore(xCounted, xEligible)} · CHAT ${formatScore(chatCounted, chatEligible)}`;
}
