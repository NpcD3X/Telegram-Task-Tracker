// Deleted-task check.
//
// Telegram never tells a bot that a message was deleted, so a deleted task keeps counting until an
// admin voids it by hand. This module asks Telegram, task by task, whether the message still exists.
//
// The probe is editMessageReplyMarkup with only chat_id and message_id. Task messages are written by
// setters, not by the bot, so for a message that exists Telegram refuses the edit ("can't be edited"),
// and for a message that is gone it says "message to edit not found". Nothing visible is sent or
// changed. telegram.js turns those two answers into the reasons 'message_present' and 'message_missing'.
//
// Nothing here ever voids a task. It only reports, and the admin taps Void.

import { enqueueAdminMessages } from './outbox.js';
import { addDays, utcDay } from './scoring.js';
import { escapeHtml, messageLink } from './telegram.js';

export const PROBE_CAP = 30; // one cron run has 50 subrequests; the outbox drain uses up to 10
export const PROBE_PAUSE_MS = 1100; // stay under Telegram's per-group rate limit
const MAX_BUTTONS = 10;

/**
 * Probe the non-voided tasks posted on the given UTC days.
 * Returns { missing, checked, unknown, unchecked, aborted }.
 *  - missing:   tasks whose message no longer exists
 *  - checked:   tasks Telegram gave a clear answer for
 *  - unknown:   tasks Telegram answered in a way we cannot read (never flagged)
 *  - unchecked: tasks not probed (over the cap, or after an abort)
 *  - aborted:   null, or a short plain reason why probing stopped early
 */
export async function probeTasks(db, telegram, { days, sleep, cap = PROBE_CAP }) {
  const list = (Array.isArray(days) ? days : [days]).filter(Boolean);
  const result = { missing: [], checked: 0, unknown: 0, unchecked: 0, aborted: null };
  if (list.length === 0) return result;
  const marks = list.map(() => '?').join(', ');
  const total = Number((await db.get(
    `SELECT COUNT(*) AS n FROM tasks WHERE posted_day IN (${marks}) AND voided_at IS NULL`, list,
  ))?.n ?? 0);
  const rows = await db.all(
    `SELECT t.chat_id, t.message_id, t.topic_id, a.name AS army
     FROM tasks t JOIN armies a ON a.id = t.army_id
     WHERE t.posted_day IN (${marks}) AND t.voided_at IS NULL
     ORDER BY t.posted_at, t.message_id
     LIMIT ?`,
    [...list, cap],
  );
  if (!telegram?.call) {
    result.unchecked = total;
    result.aborted = 'Telegram is not available right now';
    return result;
  }
  let probed = 0;
  for (const row of rows) {
    if (probed > 0 && sleep) await sleep(PROBE_PAUSE_MS);
    let answer;
    try {
      answer = await telegram.call('editMessageReplyMarkup', { chat_id: row.chat_id, message_id: row.message_id });
    } catch {
      result.aborted = 'Telegram could not be reached';
      break;
    }
    probed += 1;
    if (answer?.ok === true) { result.checked += 1; continue; } // it exists and could be edited
    if (answer?.missingToken) { result.aborted = 'the bot token is not set'; probed -= 1; break; }
    if (answer?.errorCode === 429) { result.aborted = 'Telegram asked the bot to slow down'; break; }
    if (answer?.errorCode === 401 || answer?.errorCode === 403 || answer?.reason === 'chat_unavailable') {
      result.aborted = 'the bot cannot see the group (removed, or missing rights)';
      break;
    }
    if (answer?.reason === 'message_missing') {
      result.missing.push({ chat_id: row.chat_id, message_id: row.message_id, topic_id: row.topic_id, army: row.army });
      result.checked += 1;
    } else if (answer?.reason === 'message_present') {
      result.checked += 1;
    } else {
      result.unknown += 1;
    }
  }
  result.unchecked = Math.max(0, total - result.checked - result.unknown);
  return result;
}

const dayText = (days) => (days.length > 1 ? `${days[0]} to ${days[days.length - 1]}` : days[0]);

/**
 * The warning message for a probe result, or null when there is nothing to say.
 * Returns { text, keyboard }. Counts never change here: the tasks are still counted until voided.
 */
export function buildDeletedNotice(result, days) {
  const couldNot = result.unknown + result.unchecked;
  if (result.missing.length === 0 && couldNot === 0 && !result.aborted) return null;
  const lines = [];
  const keyboard = [];
  if (result.missing.length > 0) {
    lines.push(`<b>Warning: ${result.missing.length} task${result.missing.length === 1 ? '' : 's'} from ${escapeHtml(dayText(days))} look deleted in Telegram</b>`);
    lines.push('They are still counted. Tap Void to remove one from the counts.');
    const shown = result.missing.slice(0, MAX_BUTTONS);
    lines.push(`<pre>${shown.map((task) => {
      const link = messageLink(task.chat_id, task.message_id, task.topic_id);
      return `#${task.message_id} ${escapeHtml(task.army)}${link ? ` ${escapeHtml(link)}` : ''}`;
    }).join('\n')}</pre>`);
    for (const task of shown) {
      keyboard.push([{ text: `Void #${task.message_id}`, callback_data: `v:${task.chat_id}:${task.message_id}` }]);
    }
    if (result.missing.length > shown.length) {
      lines.push(`and ${result.missing.length - shown.length} more: send /tasks to void them.`);
    }
  } else {
    lines.push(`<b>Deleted-task check, ${escapeHtml(dayText(days))}</b>`);
  }
  if (couldNot > 0 || result.aborted) {
    const why = result.aborted ? ` Stopped early: ${escapeHtml(result.aborted)}.` : '';
    lines.push(`${couldNot} task${couldNot === 1 ? '' : 's'} could not be checked.${why}`);
  }
  return { text: lines.join('\n'), keyboard };
}

/** The nightly run: probe yesterday's tasks and queue a warning for the admins when needed. */
export async function runDeletedCheck(db, telegram, { adminIds, now, sleep }) {
  const day = addDays(utcDay(now), -1);
  const result = await probeTasks(db, telegram, { days: [day], sleep });
  const notice = buildDeletedNotice(result, [day]);
  if (!notice) return result;
  await enqueueAdminMessages(db, adminIds, notice.text, {
    dedupePrefix: `digest-missing:${day}:${adminIds.join('-')}`,
    now,
    keyboard: notice.keyboard,
  });
  return result;
}
