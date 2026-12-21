// Member and admin interface: private commands, inline buttons, tables, audit
// views, settings, status, backup, and the manual task tool.
//
// All dynamic text is HTML-escaped. Button data stays under 64 bytes. Long lists
// are paginated by a page argument and a fixed page size.

import {
  SETTING_DEFINITIONS,
  readSettings,
  settingsText,
  writeSetting,
} from './settings.js';
import {
  addDuplicateOverride,
  addManualCompletion,
  addDays,
  appendAudit,
  armyAverage,
  countRows,
  displayName,
  findTasksByPastedLink,
  formatPercent,
  formatScore,
  getMemberAudit,
  getMemberScore,
  getScoreRows,
  isValidDay,
  listOpenDuplicateNotices,
  listUnclassifiedReplies,
  listUnrecognisedTasks,
  parseRange,
  percentageTenths,
  rankRows,
  removeManualCompletion,
  splitLabel,
  undoVoidTask,
  utcDay,
  voidTask,
} from './scoring.js';
import { buildReport, reportLabel } from './report.js';
import {
  addMember,
  backdateMembership,
  editMember,
  eraseMember,
  findMemberById,
  findMemberByUserId,
  listArmies,
  listArmyTopics,
  listMembers,
  listUnlinkedMembers,
  mapArmyTopic,
  moveMember,
  parseMemberLines,
  relinkMember,
  removeMember,
  restoreMember,
} from './members.js';
import { escapeHtml, messageLink, utcTimeLabel } from './telegram.js';
import { enqueueOutbox } from './outbox.js';
import { extractLinks, parseLink } from './links.js';
import { reconcileNoticesForTask, reconcileReplyNotice, NOTICE_STATUS_LABELS } from './notices.js';
import { storeReply, storeTask } from './store.js';
import { probeTasks, buildDeletedNotice } from './probe.js';
import { taskTypeLabel } from './receipts.js';
import {
  IMPORT_ITEM_CAP,
  IMPORT_MAX_BYTES,
  cancelImportBatch,
  createImportBatch,
  decodeImportText,
  getImportBatch,
  importStateCounts,
  listImportBatches,
  parseRows,
  parseTelegramJson,
  pauseImportBatch,
  planImport,
  retryImportFailed,
  runImportChunk,
  startImportBatch,
  startImportUndo,
} from './import.js';
import {
  ALL_PERMISSIONS,
  PERMISSIONS,
  SCHEMA_PENDING,
  activitySummary,
  activityUserView,
  activityView,
  addAdmin,
  adminRecord,
  auditView,
  dataChecks,
  failedOutboxView,
  diagnosticsText,
  gateFor,
  hasPermission,
  listAdmins,
  logActivity,
  newConfirm,
  normalizePermissions,
  purgeSilencedOutbox,
  readSwitches,
  recentUsers,
  removeAdmin,
  setAdminPermissions,
  syncStatus,
  takeConfirm,
} from './admin.js';

const PAGE = 12;
const MEMBER_COMMAND_LIMIT = 10;
const MEMBER_RANGE_MAX_DAYS = 366;

export const SETTING_SHORT = {
  chat_messages_enabled: 'cm',
  duplicate_notice_enabled: 'dn',
  notify_wrong_type: 'nw',
  profile_only_x_counts: 'px',
  bare_chat_link_counts: 'bc',
  shortened_links_count: 'sl',
  dedupe_scope: 'ds',
  army_average: 'aa',
  task_own_link_counts: 'ol',
  trial_mode: 'tm',
  silent_members: 'sm',
  silent_admins: 'sa',
  silent_everyone: 'se',
  log_retention_days: 'lr',
};

const SHORT_TO_SETTING = Object.fromEntries(
  Object.entries(SETTING_SHORT).map(([key, value]) => [value, key]),
);

function fit(value, width) {
  const text = String(value);
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}

function pad(value, width) {
  return fit(value, width).padEnd(width);
}

function utcLabel(timestampSeconds) {
  return new Date(timestampSeconds * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

function escapeLink(url) {
  return escapeHtml(url);
}

function taskAnchor(chatId, messageId, topicId, label = 'open task') {
  const href = messageLink(chatId, messageId, topicId);
  if (!href) return `message ${messageId}`;
  return `<a href="${escapeLink(href)}">${label}</a>`;
}

function commandOf(text) {
  const firstLine = String(text).split('\n')[0].trim();
  const match = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/.exec(firstLine);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    args: (match[2] ?? '').split(/\s+/).filter(Boolean),
    firstLine,
    body: String(text).split('\n').slice(1).join('\n'),
  };
}

async function send(db, {
  chatId, threadId = 0, replyTo = null, text, keyboard = null, dedupeKey, now,
}) {
  const clipped = text.length > 3900
    ? `${text.slice(0, 3860)}\n… (shortened)`
    : text;
  const params = { chat_id: chatId, text: clipped, parse_mode: 'HTML' };
  if (threadId && threadId > 0) params.message_thread_id = threadId;
  if (replyTo !== null) {
    params.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  }
  if (keyboard && keyboard.length) params.reply_markup = { inline_keyboard: keyboard };
  return enqueueOutbox(db, {
    method: 'sendMessage',
    params,
    dedupeKey,
    sendAfter: now,
    now,
  });
}

function keyboard(rows) {
  return rows.length ? rows : null;
}

async function answerCallback(db, callbackId, text, now) {
  await enqueueOutbox(db, {
    method: 'answerCallbackQuery',
    params: { callback_query_id: callbackId, text },
    dedupeKey: `callback-answer:${callbackId}`,
    sendAfter: now,
    now,
  });
}

async function resolveArmy(db, token) {
  if (!token) return null;
  const armies = await listArmies(db);
  const lower = String(token).toLowerCase();
  return armies.find((army) => army.name.toLowerCase() === lower || String(army.id) === lower) ?? null;
}

async function resolveMember(db, token) {
  if (!token) return null;
  const value = String(token);
  if (value.startsWith('@')) {
    const username = value.slice(1).toLowerCase();
    return db.get('SELECT * FROM members WHERE username = ?', [username]);
  }
  if (/^\d+$/.test(value)) {
    const byUser = await db.get('SELECT * FROM members WHERE user_id = ?', [value]);
    if (byUser) return byUser;
    return db.get('SELECT * FROM members WHERE id = ?', [value]);
  }
  return db.get('SELECT * FROM members WHERE username = ?', [value.toLowerCase()]);
}

async function memberThrottleOk(db, userId, now) {
  const minute = Math.floor(now / 60);
  const row = await db.get(
    'SELECT count FROM command_usage WHERE user_id = ? AND window_minute = ?',
    [userId, minute],
  );
  if (Number(row?.count ?? 0) >= MEMBER_COMMAND_LIMIT) return false;
  await db.run(
    `INSERT INTO command_usage (user_id, window_minute, count) VALUES (?, ?, 1)
     ON CONFLICT(user_id, window_minute) DO UPDATE SET count = count + 1`,
    [userId, minute],
  );
  return true;
}

function rangeSpanDays(range) {
  return (Date.parse(`${range.endDayExclusive}T00:00:00Z`) - Date.parse(`${range.startDay}T00:00:00Z`)) / 86400000;
}

/** Member ranges are capped at 12 months (366 days), to bound D1 reads. */
function memberRange(value, now) {
  const range = parseRange(value || 'this month', now);
  if (!range) return { error: 'invalid', range: null };
  if (rangeSpanDays(range) > MEMBER_RANGE_MAX_DAYS) return { error: 'long', range: null };
  return { error: null, range };
}

async function supergroupChatId(db) {
  const row = await db.get("SELECT value FROM settings WHERE key = 'supergroup_chat_id'");
  const value = Number(row?.value ?? '');
  return Number.isSafeInteger(value) && value < 0 ? value : null;
}

async function currentSettings(db) {
  return readSettings(db);
}

function settingNext(key, value) {
  if (key === 'dedupe_scope') return value === 'all' ? 'month' : 'all';
  if (key === 'army_average') return value === 'mean_of_members' ? 'overall' : 'mean_of_members';
  if (key === 'log_retention_days') {
    const values = ['7', '14', '30', '60', '90'];
    const index = values.indexOf(String(value));
    return values[(index + 1) % values.length];
  }
  if (typeof value === 'boolean') return value ? 'false' : 'true';
  return value === 'true' ? 'false' : 'true';
}

function settingsScreen(settings) {
  const rows = SETTING_DEFINITIONS.map((definition) => [{
    text: `${SETTING_SHORT[definition.key]} = ${settings[definition.key]}`,
    callback_data: `s:${SETTING_SHORT[definition.key]}:${settingNext(definition.key, settings[definition.key])}`,
  }]);
  return {
    text: `<b>Settings</b>\n<pre>${escapeHtml(settingsText(settings))}</pre>`,
    keyboard: rows,
  };
}

async function memberHome(db, message, { settings, now }) {
  const from = message.from;
  const member = await findMemberByUserId(db, from.id);
  const chatId = message.chat.id;
  const dedupeBase = `cmd:${chatId}:${message.message_id}`;
  if (!member) {
    await send(db, {
      chatId,
      text: 'You are not linked to a member yet. Send /myid and give that number to an admin, or ask an admin to add your @username.',
      dedupeKey: `${dedupeBase}:not-linked`,
      now,
    });
    return;
  }

  const range = parseRange('this month', now);
  const score = await getMemberScore(db, {
    memberId: member.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  });
  const outstanding = (await getMemberAudit(db, {
    memberId: member.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  })).filter((row) => !row.is_counted);

  const lines = [
    `<b>Your score — ${escapeHtml(range.label)}</b>`,
    `<pre>${formatScore(score.counted, score.eligible)}</pre>`,
    `<pre>${splitLabel(score.x_counted, score.x_eligible, score.chat_counted, score.chat_eligible)}</pre>`,
  ];
  if (outstanding.length === 0) {
    lines.push('No outstanding tasks in this range.');
  } else {
    lines.push(`<b>Outstanding (${outstanding.length})</b>`);
    for (const row of outstanding.slice(0, 20)) {
      lines.push(
        `• ${escapeHtml(row.posted_day)} ${escapeHtml(row.type)} — ${taskAnchor(row.chat_id, row.message_id, row.topic_id)}`,
      );
    }
    if (outstanding.length > 20) {
      lines.push(`… and ${outstanding.length - 20} more. Use /outstanding ${escapeHtml(range.label)} 2.`);
    }
  }
  lines.push('Use /score 2026-06 or /score 2026-06-01..2026-06-30 for a month or range.');
  await send(db, {
    chatId,
    text: lines.join('\n'),
    dedupeKey: `${dedupeBase}:home`,
    now,
  });
}

async function memberScoreRange(db, message, rangeText, { settings, now }) {
  const member = await findMemberByUserId(db, message.from.id);
  if (!member) return memberHome(db, message, { settings, now });
  const { range, error } = memberRange(rangeText, now);
  if (!range) {
    await send(db, {
      chatId: message.chat.id,
      text: error === 'long'
        ? 'Member ranges are limited to 12 months. Use a shorter range.'
        : 'Use a month like 2026-06, a single day, or a range like 2026-06-01..2026-06-30.',
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:bad-range`,
      now,
    });
    return;
  }
  const score = await getMemberScore(db, {
    memberId: member.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  });
  const outstanding = (await getMemberAudit(db, {
    memberId: member.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  })).filter((row) => !row.is_counted);
  const lines = [
    `<b>Your score — ${escapeHtml(range.label)}</b>`,
    `<pre>${formatScore(score.counted, score.eligible)}</pre>`,
    `<pre>${splitLabel(score.x_counted, score.x_eligible, score.chat_counted, score.chat_eligible)}</pre>`,
  ];
  if (outstanding.length) {
    lines.push(`<b>Outstanding (${outstanding.length})</b>`);
    for (const row of outstanding.slice(0, 20)) {
      lines.push(`• ${escapeHtml(row.posted_day)} — ${taskAnchor(row.chat_id, row.message_id, row.topic_id)}`);
    }
    if (outstanding.length > 20) {
      lines.push(`… and ${outstanding.length - 20} more. Use /outstanding ${escapeHtml(range.label)} 2.`);
    }
  } else {
    lines.push('No outstanding tasks in this range.');
  }
  await send(db, {
    chatId: message.chat.id,
    text: lines.join('\n'),
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:score`,
    now,
  });
}

async function memberOutstanding(db, message, args, { settings, now }) {
  const member = await findMemberByUserId(db, message.from.id);
  if (!member) {
    await send(db, {
      chatId: message.chat.id,
      text: 'You are not linked to a member yet. Send /myid for your id.',
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:outstanding-unlinked`,
      now,
    });
    return;
  }
  const { range, error } = memberRange(args[0], now);
  const page = Math.max(1, Number(args[1] ?? 1) || 1);
  if (!range) {
    await send(db, {
      chatId: message.chat.id,
      text: error === 'long'
        ? 'Member ranges are limited to 12 months. Use /outstanding with a shorter range.'
        : 'Use /outstanding [range] [page].',
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:outstanding-bad`, now,
    });
    return;
  }
  const rows = (await getMemberAudit(db, {
    memberId: member.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  })).filter((row) => !row.is_counted);
  const size = 10;
  const totalPages = Math.max(1, Math.ceil(rows.length / size));
  const lines = [`<b>Outstanding — ${escapeHtml(range.label)}</b>`, `Page ${page}/${totalPages}`];
  if (rows.length === 0) lines.push('No outstanding tasks.');
  for (const row of rows.slice((page - 1) * size, page * size)) {
    lines.push(
      `• ${escapeHtml(row.posted_day)} ${escapeHtml(row.type)} — ${taskAnchor(row.chat_id, row.message_id, row.topic_id)} — ${escapeHtml(row.flag_reason)}`,
    );
  }
  await send(db, {
    chatId: message.chat.id, text: lines.join('\n'),
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:outstanding:${page}`, now,
  });
}

// Figure space: the same width as a digit in most fonts, so columns of numbers
// line up even when the app shows the code block in a proportional font.
const FIGURE_SPACE = '\u2007';

function padLeftFigure(value, width) {
  const text = String(value);
  return FIGURE_SPACE.repeat(Math.max(0, width - text.length)) + text;
}

function scoreTable(rows, rangeLabel, average) {
  const cells = rows.map((row) => ({
    name: escapeHtml(displayName(row)),
    percent: row.eligible > 0 ? formatPercent(row.counted, row.eligible) : '-',
    fraction: `${row.counted}/${row.eligible}`,
  }));
  const percentWidth = Math.max(0, ...cells.map((cell) => cell.percent.length));
  const fractionWidth = Math.max(0, ...cells.map((cell) => cell.fraction.length));
  const lines = cells.map((cell) => (
    `${padLeftFigure(cell.percent, percentWidth)}  ${padLeftFigure(cell.fraction, fractionWidth)}  ${cell.name}`
  ));
  return `<b>${escapeHtml(rangeLabel)}</b>\n<pre>${lines.join('\n')}</pre>\nAverage: ${escapeHtml(average)}`;
}

async function adminScore(db, message, args, { settings, now, adminIds }) {
  const chatId = message.chat.id;
  const army = await resolveArmy(db, args[0]);
  if (!army) {
    await send(db, {
      chatId, text: 'Use /score <Army> [YYYY-MM or range] [page].', dedupeKey: `cmd:${chatId}:${message.message_id}:bad-army`, now,
    });
    return;
  }
  const range = parseRange(args[1] || 'this month', now);
  if (!range) {
    await send(db, {
      chatId, text: 'Invalid range. Use 2026-06 or 2026-06-01..2026-06-30.', dedupeKey: `cmd:${chatId}:${message.message_id}:bad-range2`, now,
    });
    return;
  }
  const page = Math.max(1, Number(args[2] ?? 1) || 1);
  const rows = rankRows(await getScoreRows(db, {
    armyId: army.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  }));
  const slice = rows.slice((page - 1) * PAGE, page * PAGE);
  const average = armyAverage(rows, settings.army_average);
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE));
  const text = `${scoreTable(slice, `${army.name} Army — ${range.label}`, average)}\nPage ${page}/${totalPages}`;
  await send(db, {
    chatId, text, dedupeKey: `cmd:${chatId}:${message.message_id}:score:${page}`, now,
  });
}

/** Parse Telegram message links. Returns unique { chatInternal, topicId, messageId }. */
export function parseTaskLinks(text) {
  const found = [];
  const seen = new Set();
  const pattern = /https?:\/\/t\.me\/(?:c\/(\d+)|([A-Za-z][A-Za-z0-9_]{3,}))\/(\d+)(?:\/(\d+))?/g;
  for (const match of String(text ?? '').matchAll(pattern)) {
    const hasTopic = match[4] !== undefined;
    const entry = {
      chatInternal: match[1] ?? null,
      topicId: hasTopic ? Number(match[3]) : 0,
      messageId: Number(hasTopic ? match[4] : match[3]),
      raw: match[0],
    };
    const key = `${entry.chatInternal ?? match[2]}:${entry.messageId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(entry);
  }
  return found;
}

function forwardInfo(forwarded) {
  const origin = forwarded?.forward_origin;
  if (origin?.type === 'user') {
    return { senderId: origin.sender_user?.id ?? null, date: origin.date ?? null };
  }
  if (origin) return { senderId: null, date: origin.date ?? null };
  if (forwarded?.forward_from) {
    return { senderId: forwarded.forward_from.id ?? null, date: forwarded.forward_date ?? null };
  }
  return { senderId: null, date: forwarded?.forward_date ?? null };
}

/**
 * "/addtasks" plus message links. For each link the bot forwards the message to
 * the admin's private chat, reads it (the forward keeps the original sender, time
 * and links), deletes the copy, and records the task the same way a live task is
 * recorded. Tasks that already exist are skipped and listed.
 */
async function adminAddTasks(db, message, ctx) {
  const chatId = message.chat.id;
  const key = (suffix) => `cmd:${chatId}:${message.message_id}:addtasks${suffix}`;
  const reply = (text) => send(db, { chatId, text, dedupeKey: key(''), now: ctx.now });

  if (!ctx.supergroupChatId) {
    await reply('The group is not set yet. Use /setchat first.');
    return;
  }
  const parsedLinks = parseTaskLinks(message.text);
  if (parsedLinks.length === 0) {
    await reply('Send /addtasks followed by message links, one per line. Open the task in the group, tap Copy link, and paste it.');
    return;
  }
  const links = parsedLinks.slice(0, MANUAL_LINKS_MAX);
  const lines = [];
  if (parsedLinks.length > MANUAL_LINKS_MAX) {
    lines.push(`Only the first ${MANUAL_LINKS_MAX} links are read. Send the rest in another message.`);
  }

  const groupInternal = String(ctx.supergroupChatId).replace(/^-100/, '');
  const todo = [];
  for (const link of links) {
    if (link.chatInternal !== null && link.chatInternal !== groupInternal) {
      lines.push(`Skipped ${link.messageId}: the link is from a different group.`);
      continue;
    }
    todo.push(link);
  }

  const placeholders = todo.map(() => '?').join(',');
  const existing = todo.length === 0 ? [] : await db.all(
    `SELECT message_id FROM tasks WHERE chat_id = ? AND message_id IN (${placeholders})`,
    [ctx.supergroupChatId, ...todo.map((link) => link.messageId)],
  );
  const have = new Set(existing.map((row) => Number(row.message_id)));

  const already = [];
  const recorded = [];
  const failed = [];
  const waiting = [];
  const setterCache = new Map();
  let processed = 0;

  for (const link of todo) {
    if (have.has(link.messageId)) {
      already.push(link.messageId);
      continue;
    }
    if (processed >= MANUAL_TASKS_PER_RUN) {
      waiting.push(link.messageId);
      continue;
    }
    processed += 1;

    if (!link.topicId) {
      failed.push(`${link.messageId}: the link has no topic number. Copy it from inside the Army topic.`);
      continue;
    }
    const mapping = await db.get(
      'SELECT army_id FROM army_topics WHERE chat_id = ? AND topic_id = ?',
      [ctx.supergroupChatId, link.topicId],
    );
    if (!mapping) {
      failed.push(`${link.messageId}: topic ${link.topicId} is not a tracked Army topic.`);
      continue;
    }
    if (!ctx.telegram?.call) {
      failed.push(`${link.messageId}: Telegram is not available right now.`);
      continue;
    }

    let forwarded;
    try {
      const response = await ctx.telegram.call('forwardMessage', {
        chat_id: chatId,
        from_chat_id: ctx.supergroupChatId,
        message_id: link.messageId,
      });
      forwarded = response.ok ? response.result : null;
    } catch {
      forwarded = null;
    }
    if (!forwarded) {
      failed.push(`${link.messageId}: could not read the message (deleted, or it cannot be forwarded).`);
      continue;
    }
    try {
      await ctx.telegram.call('deleteMessage', { chat_id: chatId, message_id: forwarded.message_id });
    } catch {
      // The copy is only in the admin's own chat. Leave it if it cannot be deleted.
    }

    const info = forwardInfo(forwarded);
    if (!info.senderId || !info.date) {
      failed.push(`${link.messageId}: the sender is hidden or anonymous, so it cannot be recorded this way. Reply to it in the group with /task instead.`);
      continue;
    }
    if (!setterCache.has(info.senderId)) {
      const row = await db.get('SELECT 1 AS ok FROM setters WHERE user_id = ?', [info.senderId]);
      setterCache.set(info.senderId, Boolean(row));
    }
    if (!setterCache.get(info.senderId)) {
      failed.push(`${link.messageId}: the sender is not a setter.`);
      continue;
    }
    const taskLinks = extractLinks(forwarded);
    if (taskLinks.length === 0) {
      failed.push(`${link.messageId}: the message has no link, so it is not a task.`);
      continue;
    }

    const result = await storeTask(db, {
      chatId: ctx.supergroupChatId,
      messageId: link.messageId,
      topicId: link.topicId,
      armyId: mapping.army_id,
      setterId: info.senderId,
      postedAt: info.date,
      links: taskLinks,
      editedAt: null,
      now: ctx.now,
    });
    await appendAudit(db, {
      actorUserId: message.from.id,
      action: 'add_task',
      targetType: 'task',
      targetId: `${ctx.supergroupChatId}:${link.messageId}`,
      reason: 'manual /addtasks',
      details: { army_id: mapping.army_id, type: result.type },
      at: ctx.now,
    });
    const army = await db.get('SELECT name FROM armies WHERE id = ?', [mapping.army_id]);
    recorded.push(`${link.messageId}: ${army?.name ?? 'unknown'} Army, ${taskTypeLabel(result.type)} task, ${utcLabel(info.date)} UTC`);
  }

  lines.push(`<b>Add tasks</b>: ${recorded.length} recorded, ${already.length} already recorded, ${failed.length} failed${waiting.length ? `, ${waiting.length} waiting` : ''}.`);
  if (recorded.length) lines.push('<b>Recorded</b>', ...recorded.map((line) => escapeHtml(line)));
  if (already.length) lines.push(`<b>Already recorded (not added)</b>: ${already.join(', ')}`);
  if (failed.length) lines.push('<b>Failed</b>', ...failed.map((line) => escapeHtml(line)));
  if (waiting.length) {
    lines.push(`<b>Not read yet</b>: ${waiting.join(', ')}. Send the same message again; tasks already recorded are skipped.`);
  }
  await reply(lines.join('\n'));
}

async function adminMissed(db, message, args, { settings, now }) {
  const army = await resolveArmy(db, args[0]);
  if (!army) {
    await send(db, { chatId: message.chat.id, text: 'Use /missed <Army> [70|85|90|custom] [range].', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:missed-army`, now });
    return;
  }
  let threshold = 85;
  let rangeText = 'this month';
  if (args[1] && /^\d+(\.\d+)?$/.test(args[1])) {
    threshold = Number(args[1]);
    rangeText = args[2] || 'this month';
  } else if (args[1]) {
    rangeText = args[1];
  }
  const range = parseRange(rangeText, now);
  if (!range || threshold < 0 || threshold > 100) {
    await send(db, { chatId: message.chat.id, text: 'Invalid threshold or range.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:missed-bad`, now });
    return;
  }
  const rows = rankRows(await getScoreRows(db, {
    armyId: army.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  })).filter((row) => {
    const tenths = percentageTenths(row.counted, row.eligible);
    return tenths !== null && tenths < threshold * 10;
  });
  const lines = [`<b>${escapeHtml(army.name)} below ${threshold}% — ${escapeHtml(range.label)}</b>`];
  if (rows.length === 0) lines.push('Nobody.');
  for (const row of rows.slice(0, 30)) {
    lines.push(`• ${escapeHtml(displayName(row))} — ${formatScore(row.counted, row.eligible)} — /audit ${escapeHtml(displayName(row))}`);
  }
  await send(db, {
    chatId: message.chat.id, text: lines.join('\n'), dedupeKey: `cmd:${message.chat.id}:${message.message_id}:missed`, now,
  });
}

function auditText(member, rows, range, page) {
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE));
  const lines = [`<b>${escapeHtml(displayName(member))} — ${escapeHtml(range.label)}</b>`];
  for (const row of rows.slice((page - 1) * PAGE, page * PAGE)) {
    const mark = row.is_counted ? 'Counted' : 'Not counted';
    lines.push(
      `${mark} ${escapeHtml(row.posted_day)} ${escapeHtml(utcTimeLabel(row.posted_at))} ${escapeHtml(row.type)} — ${taskAnchor(row.chat_id, row.message_id, row.topic_id)} — ${escapeHtml(row.flag_reason)}`,
    );
  }
  lines.push(`Page ${page}/${totalPages}`);
  return lines.join('\n');
}

async function adminAudit(db, message, args, { settings, now }) {
  const member = await resolveMember(db, args[0]);
  if (!member) {
    await send(db, { chatId: message.chat.id, text: 'Use /audit @username|id [range] [page].', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:audit-member`, now });
    return;
  }
  const range = parseRange(args[1] || 'this month', now);
  const page = Math.max(1, Number(args[2] ?? 1) || 1);
  if (!range) {
    await send(db, { chatId: message.chat.id, text: 'Invalid range.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:audit-range`, now });
    return;
  }
  const rows = await getMemberAudit(db, {
    memberId: member.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  });
  const score = await getMemberScore(db, {
    memberId: member.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  });
  const split = splitLabel(score.x_counted, score.x_eligible, score.chat_counted, score.chat_eligible);
  await send(db, {
    chatId: message.chat.id,
    text: `${auditText(member, rows, range, page)}\n${escapeHtml(split)}`,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:audit:${page}`,
    now,
  });
}

function weekStart(day) {
  const date = new Date(`${day}T00:00:00Z`);
  const offset = (date.getUTCDay() + 6) % 7;
  return addDays(day, -offset);
}

async function armyTasks(db, armyId, startDay, endDayExclusive) {
  const rows = await db.all(
    `SELECT t.chat_id, t.message_id, t.topic_id, t.type, t.posted_at, t.voided_at,
            l.url
     FROM tasks t
     LEFT JOIN links l ON l.chat_id = t.chat_id AND l.message_id = t.message_id
                       AND l.origin = 'task' AND l.removed_at IS NULL
     WHERE t.army_id = ? AND t.posted_day >= ? AND t.posted_day < ?
       AND t.voided_at IS NULL
     ORDER BY t.posted_at DESC, t.message_id DESC
     LIMIT 100`,
    [armyId, startDay, endDayExclusive],
  );
  const map = new Map();
  for (const row of rows) {
    const key = `${row.chat_id}:${row.message_id}`;
    if (!map.has(key)) map.set(key, { ...row, links: [] });
    if (row.url) map.get(key).links.push(row.url);
  }
  return [...map.values()];
}

async function adminTasks(db, message, args, { now }) {
  const army = await resolveArmy(db, args[0]);
  if (!army) {
    await send(db, { chatId: message.chat.id, text: 'Use /tasks <Army> [today|week] [page].', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:tasks-army`, now });
    return;
  }
  const period = (args[1] ?? 'today').toLowerCase();
  const today = utcDay(now);
  const startDay = period === 'week' ? weekStart(today) : today;
  const endDayExclusive = addDays(today, 1);
  const rows = await armyTasks(db, army.id, startDay, endDayExclusive);
  const page = Math.max(1, Number(args[2] ?? 1) || 1);
  const slice = rows.slice((page - 1) * 8, page * 8);
  const lines = [`<b>${escapeHtml(army.name)} tasks — ${period === 'week' ? 'this week' : 'today'}</b>`];
  if (slice.length === 0) lines.push('No tasks.');
  const buttons = [];
  for (const row of slice) {
    const link = row.links[0] ? `<a href="${escapeLink(row.links[0])}">setter link</a>` : 'no link';
    lines.push(`${escapeHtml(utcLabel(row.posted_at))} ${escapeHtml(row.type)} — ${taskAnchor(row.chat_id, row.message_id, row.topic_id)} — ${link}`);
    buttons.push([{
      text: `Remove ${utcTimeLabel(row.posted_at)} #${row.message_id}`,
      callback_data: `v:${row.chat_id}:${row.message_id}`,
    }]);
  }
  lines.push(`Page ${page}/${Math.max(1, Math.ceil(rows.length / 8))}`);
  await send(db, {
    chatId: message.chat.id,
    text: lines.join('\n'),
    keyboard: keyboard(buttons),
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:tasks:${page}`,
    now,
  });
}

async function taskChoices(db, tasks, chooseVoid, chatId, dedupeKey, now) {
  const lines = ['<b>Matching tasks</b>'];
  const buttons = [];
  for (const task of tasks.slice(0, 10)) {
    lines.push(`${escapeHtml(task.army_name ?? '')} ${escapeHtml(utcLabel(task.posted_at))} — ${taskAnchor(task.chat_id, task.message_id, task.topic_id)}`);
    if (task.voided_at === null) {
      buttons.push([{ text: `Void #${task.message_id}`, callback_data: `v:${task.chat_id}:${task.message_id}` }]);
    } else {
      buttons.push([{ text: `Undo #${task.message_id}`, callback_data: `u:${task.chat_id}:${task.message_id}` }]);
    }
  }
  await send(db, { chatId, text: lines.join('\n'), keyboard: keyboard(buttons), dedupeKey, now });
  return chooseVoid;
}

async function adminVoid(db, message, args, { now, settings }) {
  const link = parseLink(args[0] ?? '');
  if (!link) {
    await send(db, { chatId: message.chat.id, text: 'Use /void <link>.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:void-bad`, now });
    return;
  }
  const tasks = await findTasksByPastedLink(db, args[0]);
  if (tasks.length === 0) {
    await send(db, { chatId: message.chat.id, text: 'No task uses that link.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:void-none`, now });
    return;
  }
  if (tasks.length > 1) {
    await taskChoices(db, tasks, true, message.chat.id, `cmd:${message.chat.id}:${message.message_id}:void-choice`, now);
    return;
  }
  const task = tasks[0];
  if (task.voided_at !== null) {
    await taskChoices(db, tasks, true, message.chat.id, `cmd:${message.chat.id}:${message.message_id}:void-already`, now);
    return;
  }
  await voidTask(db, {
    chatId: task.chat_id, messageId: task.message_id, actorUserId: message.from.id,
    reason: 'admin void', now,
  });
  await reconcileNoticesForTask(db, {
    task: { chat_id: task.chat_id, message_id: task.message_id }, settings, now,
  });
  await send(db, {
    chatId: message.chat.id,
    text: `Voided task #${task.message_id}.`,
    keyboard: [[{ text: 'Undo', callback_data: `u:${task.chat_id}:${task.message_id}` }]],
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:voided`,
    now,
  });
}

async function adminUndo(db, message, args, { now, settings }) {
  const tasks = await findTasksByPastedLink(db, args[0] ?? '');
  if (tasks.length === 0) {
    await send(db, { chatId: message.chat.id, text: 'No task uses that link.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:undo-none`, now });
    return;
  }
  if (tasks.length > 1) {
    await taskChoices(db, tasks, false, message.chat.id, `cmd:${message.chat.id}:${message.message_id}:undo-choice`, now);
    return;
  }
  const task = tasks[0];
  if (task.voided_at === null) {
    await send(db, { chatId: message.chat.id, text: 'That task is not voided.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:undo-active`, now });
    return;
  }
  await undoVoidTask(db, {
    chatId: task.chat_id, messageId: task.message_id, actorUserId: message.from.id,
    reason: 'admin undo', now,
  });
  await reconcileNoticesForTask(db, {
    task: { chat_id: task.chat_id, message_id: task.message_id }, settings, now,
  });
  await send(db, {
    chatId: message.chat.id, text: `Undone task #${task.message_id}.`,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:undone`, now,
  });
}

async function findActiveTaskByLink(db, raw) {
  return (await findTasksByPastedLink(db, raw)).filter((task) => task.voided_at === null);
}

async function manualCompletion(db, message, args, { now, settings, remove = false }) {
  const member = await resolveMember(db, args[0]);
  const tasks = await findActiveTaskByLink(db, args[1]);
  const reason = args.slice(2).join(' ') || (remove ? 'manual remove' : 'manual completion');
  if (!member || tasks.length !== 1) {
    if (member && tasks.length > 1) {
      const buttons = tasks.slice(0, 10).map((task) => [{
        text: `${remove ? 'Remove' : 'Add'} #${task.message_id}`,
        callback_data: `${remove ? 'n' : 'c'}:${task.chat_id}:${task.message_id}:${member.id}`,
      }]);
      await send(db, {
        chatId: message.chat.id,
        text: 'Which task?',
        keyboard: keyboard(buttons),
        dedupeKey: `cmd:${message.chat.id}:${message.message_id}:manual-choice`,
        now,
      });
      return;
    }
    await send(db, {
      chatId: message.chat.id,
      text: `Use /${remove ? 'uncomplete' : 'complete'} @username|id <task-link> [reason].`,
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:manual-bad`,
      now,
    });
    return;
  }
  if (remove) {
    await removeManualCompletion(db, {
      taskChatId: tasks[0].chat_id, taskMessageId: tasks[0].message_id,
      memberId: member.id, actorUserId: message.from.id, reason, now,
    });
  } else {
    await addManualCompletion(db, {
      taskChatId: tasks[0].chat_id, taskMessageId: tasks[0].message_id,
      memberId: member.id, actorUserId: message.from.id, reason, now,
    });
  }
  await send(db, {
    chatId: message.chat.id,
    text: `${remove ? 'Removed' : 'Added'} manual completion for ${escapeHtml(displayName(member))} on task #${tasks[0].message_id}.`,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:manual-done`,
    now,
  });
}

async function findRepliesByLink(db, raw) {
  const link = parseLink(raw);
  if (!link) return [];
  const exact = await db.all(
    `SELECT DISTINCT r.* FROM links l
     JOIN replies r ON r.chat_id = l.chat_id AND r.message_id = l.message_id
     WHERE l.origin = 'reply' AND l.url = ? AND l.removed_at IS NULL`,
    [link.url],
  );
  if (exact.length > 0) return exact;
  if (!link.key) return [];
  return db.all(
    `SELECT DISTINCT r.* FROM links l
     JOIN replies r ON r.chat_id = l.chat_id AND r.message_id = l.message_id
     WHERE l.origin = 'reply' AND l.key = ? AND l.removed_at IS NULL`,
    [link.key],
  );
}

async function adminOverride(db, message, args, { now, settings }) {
  const rows = await findRepliesByLink(db, args[0] ?? '');
  const reason = args.slice(1).join(' ') || 'admin override';
  if (rows.length === 0) {
    await send(db, { chatId: message.chat.id, text: 'No reply uses that link.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:override-none`, now });
    return;
  }
  if (rows.length > 1) {
    const buttons = rows.slice(0, 10).map((row) => [{
      text: `Override #${row.message_id}`,
      callback_data: `o:${row.chat_id}:${row.message_id}`,
    }]);
    await send(db, {
      chatId: message.chat.id, text: 'Which reply?', keyboard: keyboard(buttons),
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:override-choice`, now,
    });
    return;
  }
  const reply = rows[0];
  await addDuplicateOverride(db, {
    replyChatId: reply.chat_id, replyMessageId: reply.message_id,
    actorUserId: message.from.id, reason, now,
  });
  await reconcileReplyNotice(db, {
    chatId: reply.chat_id, messageId: reply.message_id, settings, now,
  });
  await send(db, {
    chatId: message.chat.id,
    text: `Override saved for reply #${reply.message_id}.`,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:override-done`, now,
  });
}

async function adminDuplicates(db, message, { now }) {
  const rows = await listOpenDuplicateNotices(db);
  const lines = ['<b>Duplicate notices</b>'];
  const buttons = [];
  if (rows.length === 0) lines.push('None.');
  for (const row of rows.slice(0, 10)) {
    lines.push(
      `#${row.reply_message_id} ${escapeHtml(NOTICE_STATUS_LABELS[row.status] ?? row.status)} — ${taskAnchor(row.reply_chat_id, row.reply_message_id, 0, 'reply')} — ${taskAnchor(row.reply_chat_id, row.reply_to_message_id, 0, 'task')}`,
    );
    buttons.push([{
      text: `Override #${row.reply_message_id}`,
      callback_data: `o:${row.reply_chat_id}:${row.reply_message_id}`,
    }]);
  }
  await send(db, {
    chatId: message.chat.id, text: lines.join('\n'), keyboard: keyboard(buttons),
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:duplicates`, now,
  });
}

async function adminUnrecognised(db, message, { now }) {
  const rows = await listUnrecognisedTasks(db);
  const lines = ['<b>Unrecognised tasks</b>'];
  const buttons = [];
  if (rows.length === 0) lines.push('None.');
  for (const row of rows.slice(0, 10)) {
    lines.push(`${escapeHtml(row.army_name)} ${escapeHtml(utcLabel(row.posted_at))} — ${taskAnchor(row.chat_id, row.message_id, row.topic_id)}`);
    buttons.push([{ text: `Void #${row.message_id}`, callback_data: `v:${row.chat_id}:${row.message_id}` }]);
  }
  await send(db, {
    chatId: message.chat.id, text: lines.join('\n'), keyboard: keyboard(buttons),
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:unrecognised`, now,
  });
}

async function adminUnclassified(db, message, { now }) {
  const rows = await listUnclassifiedReplies(db);
  const lines = ['<b>Replies with links we could not classify</b>'];
  if (rows.length === 0) lines.push('None.');
  for (const row of rows.slice(0, 20)) {
    lines.push(`#${row.message_id} ${escapeHtml(utcLabel(row.posted_at))} — ${taskAnchor(row.chat_id, row.message_id, 0, 'reply')}`);
  }
  await send(db, {
    chatId: message.chat.id, text: lines.join('\n'),
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:unclassified`, now,
  });
}

async function adminSettings(db, message, { settings, now }) {
  const screen = settingsScreen(settings);
  await send(db, {
    chatId: message.chat.id,
    text: screen.text,
    keyboard: screen.keyboard,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:settings`,
    now,
  });
}

async function adminReport(db, message, args, { settings, now }) {
  let range;
  let label;
  if (!args[0]) {
    const today = utcDay(now);
    const month = today.slice(0, 7);
    range = { startDay: `${month}-01`, endDayExclusive: addDays(today, 1) };
    label = month;
  } else {
    range = parseRange(args[0], now);
    if (!range) {
      await send(db, {
        chatId: message.chat.id,
        text: 'Use /report with no argument, YYYY-MM, YYYY-MM-DD, or YYYY-MM-DD..YYYY-MM-DD.',
        dedupeKey: `cmd:${message.chat.id}:${message.message_id}:report-bad`,
        now,
      });
      return;
    }
    label = reportLabel(range);
  }
  const report = await buildReport(db, {
    startDay: range.startDay,
    endDayExclusive: range.endDayExclusive,
    rangeLabel: label,
    settings,
  });
  if (report.tooLong) {
    await send(db, {
      chatId: message.chat.id,
      text: 'Report is too long for one Telegram message. Narrow the range.',
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:report-long`,
      now,
    });
    return;
  }
  await send(db, {
    chatId: message.chat.id,
    text: report.text,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:report`,
    now,
  });
}

async function adminStatus(db, message, { now, telegram }) {
  const stateRows = await db.all('SELECT key, value FROM bot_state');
  const state = Object.fromEntries(stateRows.map((row) => [row.key, row.value]));
  const counts = await countRows(db);
  const outbox = await db.get('SELECT COUNT(*) AS count FROM outbox WHERE sent_at IS NULL');
  let size = 0;
  try {
    size = await db.sizeBytes();
    await db.run(
      `INSERT INTO bot_state (key, value) VALUES ('db_size_bytes', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [String(size)],
    );
  } catch {
    size = Number(state.db_size_bytes ?? 0);
  }
  let webhook = 'not checked';
  if (telegram?.call) {
    try {
      const info = await telegram.call('getWebhookInfo', {});
      if (info.ok) {
        const pending = Number(info.result?.pending_update_count ?? 0);
        const lastError = Boolean(info.result?.last_error_date);
        webhook = lastError ? `last error set, pending ${pending}` : `ok, pending ${pending}`;
      } else {
        webhook = `unavailable (${info.errorCode ?? 0})`;
      }
    } catch {
      webhook = 'unavailable';
    }
  }
  const groupRow = await db.get("SELECT value FROM settings WHERE key = 'supergroup_chat_id'");
  const settings = await currentSettings(db);
  const topicCount = Number((await db.get('SELECT COUNT(*) AS n FROM army_topics'))?.n ?? 0);
  const armyCount = Number((await db.get('SELECT COUNT(*) AS n FROM armies'))?.n ?? 0);
  const setterCount = Number((await db.get('SELECT COUNT(*) AS n FROM setters'))?.n ?? 0);
  const hasGroup = Boolean(groupRow?.value);
  const todo = [];
  if (!hasGroup) todo.push('group not set (/setchat)');
  if (hasGroup && topicCount === 0) todo.push('no topics mapped (/maptopic)');
  if (setterCount === 0) todo.push('no setters (/setters add)');
  if (Number(counts.members) === 0) todo.push('no members loaded');
  if (Number(counts.failed_updates) > 0) todo.push(`${counts.failed_updates} failed update(s)`);
  if (Number(outbox.count) > 20) todo.push(`${outbox.count} unsent messages`);
  if (webhook.startsWith('last error')) todo.push('webhook reported an error');
  if (webhook.startsWith('unavailable')) todo.push('webhook not readable');
  const verdict = todo.length === 0 ? 'OK' : `needs attention: ${todo.join('; ')}`;
  const mb = size / (1024 * 1024);
  const percent = size / (500 * 1024 * 1024) * 100;
  const warning = size >= 350 * 1024 * 1024;
  if (warning) {
    await db.run(
      `INSERT INTO bot_state (key, value) VALUES ('storage_warned', 'true')
       ON CONFLICT(key) DO UPDATE SET value = 'true'`,
    );
  } else {
    await db.run(
      `INSERT INTO bot_state (key, value) VALUES ('storage_warned', 'false')
       ON CONFLICT(key) DO UPDATE SET value = 'false'`,
    );
  }
  const lines = [
    '<b>Status</b>',
    `<pre>Last update: ${escapeHtml(state.last_update_at && state.last_update_at !== '0' ? utcLabel(Number(state.last_update_at)) : 'never')}
Last cron: ${escapeHtml(state.last_cron_at && state.last_cron_at !== '0' ? utcLabel(Number(state.last_cron_at)) : 'never')}
Last digest: ${escapeHtml(state.last_digest_at && state.last_digest_at !== '0' ? utcLabel(Number(state.last_digest_at)) : 'never')}
Last health: ${escapeHtml(state.last_health_at && state.last_health_at !== '0' ? utcLabel(Number(state.last_health_at)) : 'never')}
Last backup: ${escapeHtml(state.last_backup_at && state.last_backup_at !== '0' ? utcLabel(Number(state.last_backup_at)) : 'never')}
Tasks: ${counts.tasks}
Replies: ${counts.replies}
Members: ${counts.members}
Memberships: ${counts.memberships}
Open failed updates: ${counts.failed_updates}
Unsent outbox: ${outbox.count}
Messages in group chat: ${settings.chat_messages_enabled ? 'on' : 'OFF (nothing is sent to groups)'}
Trial mode: ${settings.trial_mode ? 'TRIAL' : 'off'}
Group: ${hasGroup ? 'set' : 'NOT set'} · topics ${topicCount}/${armyCount} · setters ${setterCount}
Webhook: ${escapeHtml(webhook)}
Database: ${mb.toFixed(1)} MB of 500 MB (${percent.toFixed(1)}%)
Check: ${escapeHtml(verdict)}</pre>`,
  ];
  if (warning) lines.push('Warning: the database is at or above 70% of the free 500 MB limit.');
  await send(db, {
    chatId: message.chat.id,
    text: lines.join('\n'),
    keyboard: [[{ text: 'Retry failed updates', callback_data: 'r:retry' }]],
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:status`,
    now,
  });
}

async function adminBackup(db, message, { now }) {
  await enqueueOutbox(db, {
    method: 'backup',
    params: { chat_id: message.chat.id },
    dedupeKey: `backup:cmd:${message.chat.id}:${message.message_id}`,
    sendAfter: now,
    now,
  });
  await send(db, {
    chatId: message.chat.id,
    text: 'Backup queued. It is sent by the next cron run, within a minute.',
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:backup`,
    now,
  });
}

async function adminRetry(db, message, { now, retryFailed }) {
  let result;
  try {
    result = await retryFailed({ limit: 5 });
  } catch {
    result = { tried: 0, succeeded: 0, failed: 0 };
  }
  await send(db, {
    chatId: message.chat.id,
    text: `Retry: ${result.tried} tried, ${result.succeeded} recovered, ${result.failed} still failing.`,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:retry`,
    now,
  });
}

async function adminMemberList(db, message, args, { now }) {
  const page = Math.max(1, Number(args[0] ?? 1) || 1);
  const members = await listMembers(db);
  const slice = members.slice((page - 1) * 10, page * 10);
  const lines = ['<b>Members</b>'];
  const buttons = [];
  if (slice.length === 0) lines.push('None.');
  for (const member of slice) {
    const linked = member.user_id === null ? 'unlinked' : `id ${member.user_id}`;
    lines.push(
      `${escapeHtml(displayName(member))} — ${escapeHtml(linked)} — ${escapeHtml(member.army_name ?? 'no Army')} — ${escapeHtml(member.active_from_day ?? '')}${member.active_to_day ? `..${escapeHtml(member.active_to_day)}` : ''}`,
    );
    buttons.push([{ text: `${displayName(member)}`.slice(0, 40), callback_data: `m:${member.id}` }]);
  }
  lines.push(`Page ${page}/${Math.max(1, Math.ceil(members.length / 10))}`);
  await send(db, {
    chatId: message.chat.id, text: lines.join('\n'), keyboard: keyboard(buttons),
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:members:${page}`, now,
  });
}

async function adminMemberView(db, chatId, member, { now, settings }) {
  const lines = [
    `<b>${escapeHtml(displayName(member))}</b>`,
    `<pre>id: ${member.user_id ?? 'unlinked'}
Telegram: ${escapeHtml(member.username ?? '-')}
X: ${escapeHtml(member.x_username ?? '-')}
created: ${escapeHtml(utcLabel(member.created_at))}</pre>`,
  ];
  await send(db, {
    chatId, text: lines.join('\n'),
    keyboard: [
      [{ text: 'Audit this month', callback_data: `a:${member.id}` }],
      [{ text: 'Remove today', callback_data: `x:${member.id}` }, { text: 'Restore', callback_data: `z:${member.id}` }],
    ],
    dedupeKey: `member-view:${chatId}:${member.id}:${Math.floor(now / 60)}`,
    now,
  });
}

async function adminAddMember(db, message, parsed, { now }) {
  const army = await resolveArmy(db, parsed.args[0]);
  if (!army) {
    await send(db, { chatId: message.chat.id, text: 'Use /addmember <Army> [join-day] on the first line, then one @username or id per line.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:add-bad`, now });
    return;
  }
  const dateToken = parsed.args[1];
  if (dateToken && !isValidDay(dateToken)) {
    await send(db, { chatId: message.chat.id, text: 'Invalid join day. Use YYYY-MM-DD.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:add-day`, now });
    return;
  }
  const joinDay = dateToken || utcDay(now);
  const lines = parseMemberLines(parsed.body);
  if (lines.length === 0) {
    await send(db, { chatId: message.chat.id, text: 'No member lines after the first line.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:add-lines`, now });
    return;
  }
  const capped = lines.slice(0, 8);
  let added = 0;
  for (const entry of capped) {
    await addMember(db, {
      userId: entry.userId,
      username: entry.username,
      xUsername: entry.xUsername,
      armyId: army.id,
      joinDay,
      actorUserId: message.from.id,
      now,
    });
    added += 1;
  }
  const rest = lines.length - capped.length;
  await send(db, {
    chatId: message.chat.id,
    text: `Added or updated ${added} members in ${escapeHtml(army.name)} from ${escapeHtml(joinDay)}.${rest > 0 ? ` ${rest} more lines were not processed; send them in another command (max 8 per message).` : ''}`,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:add-done`,
    now,
  });
}

async function adminRemove(db, message, args, { now, remove = false }) {
  const member = await resolveMember(db, args[0]);
  if (!member) {
    await send(db, { chatId: message.chat.id, text: `Use /${remove ? 'remove' : 'restore'} @username|id [day].`, dedupeKey: `cmd:${message.chat.id}:${message.message_id}:member-bad`, now });
    return;
  }
  if (remove) {
    const day = args[1] || utcDay(now);
    if (!isValidDay(day)) {
      await send(db, { chatId: message.chat.id, text: 'Invalid day. Use YYYY-MM-DD.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:remove-day`, now });
      return;
    }
    await removeMember(db, { memberId: member.id, day, actorUserId: message.from.id, now, reason: 'admin remove' });
    await send(db, { chatId: message.chat.id, text: `Removed ${escapeHtml(displayName(member))} from ${escapeHtml(day)}.`, dedupeKey: `cmd:${message.chat.id}:${message.message_id}:removed`, now });
  } else {
    await restoreMember(db, { memberId: member.id, actorUserId: message.from.id, now, reason: 'admin restore' });
    await send(db, { chatId: message.chat.id, text: `Restored ${escapeHtml(displayName(member))}.`, dedupeKey: `cmd:${message.chat.id}:${message.message_id}:restored`, now });
  }
}

async function adminRelink(db, message, args, { now }) {
  const member = await resolveMember(db, args[0]);
  if (!member || !/^\d+$/.test(args[1] ?? '')) {
    await send(db, { chatId: message.chat.id, text: 'Use /relink @username|id <new-telegram-id>.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:relink-bad`, now });
    return;
  }
  try {
    await relinkMember(db, {
      memberId: member.id, userId: Number(args[1]), actorUserId: message.from.id,
      now, reason: 'admin relink',
    });
    await send(db, { chatId: message.chat.id, text: `Relinked ${escapeHtml(displayName(member))}.`, dedupeKey: `cmd:${message.chat.id}:${message.message_id}:relinked`, now });
  } catch {
    await send(db, { chatId: message.chat.id, text: 'That id is already linked to another member.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:relink-taken`, now });
  }
}

async function adminEdit(db, message, args, { now }) {
  const member = await resolveMember(db, args[0]);
  if (!member) {
    await send(db, { chatId: message.chat.id, text: 'Use /editmember @username|id x <x-name> | army <Army> | join <day>.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:edit-bad`, now });
    return;
  }
  const changed = [];
  for (let index = 1; index < args.length; index += 2) {
    const field = args[index]?.toLowerCase();
    const value = args[index + 1];
    if (!value) continue;
    if (field === 'x') {
      const did = await editMember(db, { memberId: member.id, xUsername: value, actorUserId: message.from.id, now, reason: 'admin edit' });
      if (did) changed.push('X username');
    } else if (field === 'army') {
      const army = await resolveArmy(db, value);
      if (army) {
        const row = await moveMember(db, { memberId: member.id, armyId: army.id, day: utcDay(now), actorUserId: message.from.id, now, reason: 'admin edit' });
        if (row?.army_id === army.id) changed.push('Army');
      }
    } else if (field === 'join') {
      if (isValidDay(value)) {
        const row = await db.get(
          'SELECT * FROM memberships WHERE member_id = ? ORDER BY active_from_day DESC, id DESC LIMIT 1',
          [member.id],
        );
        if (row) {
          const did = await backdateMembership(db, { membershipId: row.id, fromDay: value, actorUserId: message.from.id, now, reason: 'admin edit' });
          if (did) changed.push('join day');
        }
      }
    }
  }
  await send(db, {
    chatId: message.chat.id,
    text: changed.length ? `Updated ${changed.join(', ')} for ${escapeHtml(displayName(member))}.` : 'Nothing changed.',
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:edited`,
    now,
  });
}

async function adminErase(db, message, args, { now }) {
  const member = await resolveMember(db, args[0]);
  if (!member || args[1] !== 'confirm') {
    await send(db, { chatId: message.chat.id, text: 'Use /erase @username|id confirm. It permanently deletes their member row, memberships, replies, links and notices.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:erase-bad`, now });
    return;
  }
  await eraseMember(db, {
    memberId: member.id, actorUserId: message.from.id, now, reason: 'admin erase request',
  });
  await send(db, {
    chatId: message.chat.id, text: `Erased member ${member.id}. The audit entry has no username.`,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:erased`, now,
  });
}

async function adminTopics(db, message, { now }) {
  const rows = await listArmyTopics(db);
  const lines = ['<b>Topic mapping</b>'];
  if (rows.length === 0) lines.push('None. Use /maptopic <topic-id> <Army>.');
  for (const row of rows) lines.push(`${row.chat_id} topic ${row.topic_id} -> ${escapeHtml(row.army_name)}`);
  await send(db, { chatId: message.chat.id, text: lines.join('\n'), dedupeKey: `cmd:${message.chat.id}:${message.message_id}:topics`, now });
}

async function adminSetChat(db, message, args, { now }) {
  const chatId = Number(args[0]);
  if (!Number.isSafeInteger(chatId) || chatId >= 0) {
    await send(db, { chatId: message.chat.id, text: 'Use /setchat <negative-supergroup-id>.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:setchat-bad`, now });
    return;
  }
  const current = await db.get("SELECT value FROM settings WHERE key = 'supergroup_chat_id'");
  if (String(current?.value ?? '') === String(chatId)) {
    await send(db, {
      chatId: message.chat.id, text: `Supergroup id is already <code>${chatId}</code>.`,
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:setchat-same`, now,
    });
    return;
  }
  await db.run(
    `INSERT INTO settings (key, value) VALUES ('supergroup_chat_id', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [String(chatId)],
  );
  await appendAudit(db, {
    actorUserId: message.from.id, action: 'set_supergroup', targetType: 'setting',
    targetId: 'supergroup_chat_id', reason: null, details: { chat_id: chatId }, at: now,
  });
  await send(db, {
    chatId: message.chat.id, text: `Supergroup id set to <code>${chatId}</code>.`,
    dedupeKey: `cmd:${message.chat.id}:${message.message_id}:setchat`, now,
  });
}

async function adminMapTopic(db, message, args, { now }) {
  const topicId = Number(args[0]);
  const army = await resolveArmy(db, args[1]);
  const chatId = await supergroupChatId(db);
  if (!Number.isSafeInteger(topicId) || !army || !chatId) {
    await send(db, { chatId: message.chat.id, text: 'Use /maptopic <topic-id> <Army>. Set the supergroup id first.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:map-bad`, now });
    return;
  }
  await mapArmyTopic(db, { chatId, topicId, armyId: army.id, actorUserId: message.from.id, now });
  await send(db, { chatId: message.chat.id, text: `Topic ${topicId} is now ${escapeHtml(army.name)}.`, dedupeKey: `cmd:${message.chat.id}:${message.message_id}:mapped`, now });
}

async function adminSetters(db, message, args, { now }) {
  const action = args[0]?.toLowerCase();
  if (action === 'add' && /^\d+$/.test(args[1] ?? '')) {
    const result = await db.run(
      'INSERT OR IGNORE INTO setters (user_id, added_by, added_at) VALUES (?, ?, ?)',
      [Number(args[1]), message.from.id, now],
    );
    if (result.changes > 0) {
      await appendAudit(db, { actorUserId: message.from.id, action: 'add_setter', targetType: 'setter', targetId: args[1], reason: null, at: now });
    }
    await send(db, { chatId: message.chat.id, text: result.changes > 0 ? 'Setter added.' : 'That setter was already present.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:setter-add`, now });
    return;
  }
  if (action === 'remove' && /^\d+$/.test(args[1] ?? '')) {
    const result = await db.run('DELETE FROM setters WHERE user_id = ?', [Number(args[1])]);
    if (result.changes > 0) {
      await appendAudit(db, { actorUserId: message.from.id, action: 'remove_setter', targetType: 'setter', targetId: args[1], reason: null, at: now });
    }
    await send(db, { chatId: message.chat.id, text: result.changes > 0 ? 'Setter removed.' : 'That id was not a setter.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:setter-rm`, now });
    return;
  }
  const rows = await db.all('SELECT user_id FROM setters ORDER BY user_id');
  const lines = ['<b>Setters</b>', ...rows.map((row) => String(row.user_id)), 'Use /setters add <id> or /setters remove <id>.'];
  await send(db, { chatId: message.chat.id, text: lines.join('\n'), dedupeKey: `cmd:${message.chat.id}:${message.message_id}:setters`, now });
}

function adminHelp() {
  return `<b>Admin</b>
<pre>/start or /menu   button menu: scores and members
/members [page]
/unlinked
/addmember &lt;Army&gt; [join-day] + lines
/member @user|id
/remove @user|id [day]
/restore @user|id
/relink @user|id &lt;new id&gt;
/editmember @user|id x &lt;x&gt; | army &lt;Army&gt; | join &lt;day&gt;
/erase @user|id confirm
/score &lt;Army&gt; [range] [page]
/missed &lt;Army&gt; [70|85|90|custom] [range]
/audit @user|id [range] [page]
/tasks &lt;Army&gt; [today|week] [page]
/void &lt;link&gt;   /undo &lt;link&gt;
/complete @user|id &lt;task-link&gt; [reason]
/uncomplete @user|id &lt;task-link&gt; [reason]
/duplicates   /override &lt;reply-link&gt; [reason]
/unrecognised   /unclassified
/admin   admin management menu (sync, diagnostics, switches, panic, admins, logs)
/admin logs [all|members|admins|denied|silenced] [page]
/admin logs user &lt;id&gt;   /admin usage
/admin checks   /admin failed   /admin retry   /admin impact [page]
/admin export   /admin audit [page]
/admin import   (JSON, CSV or pasted rows; dry run, then confirm)
/report [range]   /settings   /status   /backup   /retryfailed
/setchat &lt;supergroup-id&gt;
/topics   /maptopic &lt;topic&gt; &lt;Army&gt;   /setters
/addtasks + message links, one per line (add missed tasks)
/checkdeleted [YYYY-MM-DD]   (find tasks deleted in Telegram)</pre>`;
}

/**
 * "/checkdeleted [YYYY-MM-DD]": ask Telegram now whether the tasks of one UTC day (default: yesterday and
 * today) still exist, and list the ones that look deleted with a Void button each. Nothing is voided here.
 */
const CHECK_NOW_CAP = 20; // the admin waits for this one, so it is smaller than the nightly run

async function adminCheckDeleted(db, message, args, ctx) {
  const chatId = message.chat.id;
  const key = (suffix) => `cmd:${chatId}:${message.message_id}:checkdeleted${suffix}`;
  const asked = String(args[0] ?? '');
  const today = utcDay(ctx.now);
  if (asked && !/^\d{4}-\d{2}-\d{2}$/.test(asked)) {
    await send(db, { chatId, text: 'Use /checkdeleted or /checkdeleted YYYY-MM-DD (a UTC day).', dedupeKey: key('-usage'), now: ctx.now });
    return;
  }
  const days = asked ? [asked] : [addDays(today, -1), today];
  const sleep = ctx.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const result = await probeTasks(db, ctx.telegram, { days, sleep, cap: CHECK_NOW_CAP });
  const notice = buildDeletedNotice(result, days);
  const summary = `Checked ${result.checked} task${result.checked === 1 ? '' : 's'} from ${escapeHtml(days.length > 1 ? `${days[0]} and ${days[1]}` : days[0])}: ${result.missing.length === 0 ? 'none look deleted' : `${result.missing.length} look deleted`}.`;
  await send(db, {
    chatId,
    text: notice ? `${summary}\n${notice.text}` : summary,
    keyboard: notice?.keyboard?.length ? notice.keyboard : undefined,
    dedupeKey: key(''),
    now: ctx.now,
  });
}

// ---------------- Admin management menu (super admin and permitted admins) ----------------

function onOff(value) {
  return value ? 'on' : 'off';
}

/** Lay buttons out two per row; a trailing odd button gets a row to itself. */
function pairRows(buttons) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
}

function adminHomeScreen(record, ctx, settings) {
  const switches = ctx.policy?.switches ?? readSwitches(settings);
  const buttons = [];
  if (hasPermission(record, 'data')) {
    buttons.push(
      { text: 'Sync status', callback_data: 'ad:sync' },
      { text: 'Data checks', callback_data: 'ad:checks' },
      { text: 'Failed & outbox', callback_data: 'ad:failed' },
      { text: 'Impact', callback_data: 'ad:impact:1' },
      { text: 'Import', callback_data: 'ad:import' },
    );
  }
  if (record.role === 'super_admin') {
    buttons.push({ text: 'Export CSV', callback_data: 'ad:export' });
  }
  if (hasPermission(record, 'settings')) {
    buttons.push(
      { text: 'Diagnostics', callback_data: 'ad:diag' },
      { text: 'Switches', callback_data: 'ad:switches' },
      { text: 'Silence everyone', callback_data: 'ad:panic' },
      { text: 'Restore replies', callback_data: 'ad:restore' },
    );
  }
  if (record.role === 'super_admin') {
    buttons.push(
      { text: 'Audit log', callback_data: 'ad:audit:1' },
      { text: 'Logs', callback_data: 'ad:logs' },
      { text: 'Admins', callback_data: 'ad:admins' },
    );
  }
  const rows = pairRows(buttons);
  rows.push([{ text: 'Main menu', callback_data: 'k:h' }]);
  const lines = [
    '<b>Admin management</b>',
    `<pre>Role: ${escapeHtml(record.role)}
Source: ${escapeHtml(record.source)}
Permissions: ${escapeHtml(record.permissions || 'none')}
silent_members: ${onOff(switches.members)}
silent_admins: ${onOff(switches.admins)}
silent_everyone: ${onOff(switches.everyone)}
trial_mode: ${onOff(settings.trial_mode)}
chat_messages_enabled: ${onOff(settings.chat_messages_enabled)}</pre>`,
  ];
  if (rows.length === 1) lines.push('No sections are available for your permissions.');
  lines.push('Only the super admin can add, remove or change admins.');
  return { text: lines.join('\n'), keyboard: rows };
}

async function adminRecordFor(db, userId, ctx) {
  return adminRecord(db, userId, {
    superAdminId: ctx.policy?.superAdminId ?? null,
    adminIds: ctx.adminIds ?? [],
  });
}

async function sendAdminHome(db, chatId, record, ctx, dedupeKey, settings = null) {
  const current = settings ?? await currentSettings(db);
  const screen = adminHomeScreen(record, ctx, current);
  await send(db, {
    chatId, text: screen.text, keyboard: screen.keyboard, dedupeKey, now: ctx.now,
  });
}

function confirmPrompt(text, token) {
  return {
    text,
    keyboard: [[
      { text: 'Yes, do it', callback_data: `ad:yes:${token}` },
      { text: 'Cancel', callback_data: 'ad:no' },
    ]],
  };
}

async function sendConfirm(db, chatId, text, action, record, ctx, dedupeKey) {
  const made = await newConfirm(db, {
    userId: record.userId, action, now: ctx.now,
  });
  if (!made.ok) {
    await send(db, {
      chatId,
      text: `Could not create a confirm step: ${escapeHtml(made.reason)}.`,
      dedupeKey: `${dedupeKey}:schema`,
      now: ctx.now,
    });
    return false;
  }
  const prompt = confirmPrompt(`${text}\nThis expires in 5 minutes and works once.`, made.id);
  await send(db, {
    chatId, text: prompt.text, keyboard: prompt.keyboard, dedupeKey, now: ctx.now,
  });
  return true;
}

async function sendAdminList(db, chatId, record, ctx, dedupeKey) {
  if (record.role !== 'super_admin') {
    await send(db, {
      chatId, text: 'Only the super admin can manage admins.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const listed = await listAdmins(db, {
    superAdminId: ctx.policy?.superAdminId ?? null,
    adminIds: ctx.adminIds ?? [],
  });
  const lines = ['<b>Admins</b>'];
  if (listed.rows.length === 0) lines.push('No admins found.');
  for (const row of listed.rows) {
    lines.push(`${escapeHtml(row.role)} ${row.userId} — ${escapeHtml(row.source)} — ${escapeHtml(row.permissions || 'none')}${row.locked ? ' — locked' : ''}`);
  }
  if (listed.schemaPending) lines.push(SCHEMA_PENDING);
  const rows = listed.rows.map((row) => [{
    text: `${row.userId}${row.locked ? ' (locked)' : ''}`,
    callback_data: `ad:card:${row.userId}`,
  }]);
  rows.push([{ text: 'Add admin', callback_data: 'ad:add' }]);
  rows.push([{ text: 'Back', callback_data: 'ad:home' }]);
  await send(db, {
    chatId, text: lines.join('\n'), keyboard: rows, dedupeKey, now: ctx.now,
  });
}

async function sendAdminCard(db, chatId, record, ctx, targetId, dedupeKey) {
  if (record.role !== 'super_admin') {
    await send(db, {
      chatId, text: 'Only the super admin can manage admins.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const target = await adminRecordFor(db, targetId, ctx);
  if (!target) {
    await send(db, {
      chatId, text: 'That user is not an admin.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const lines = [
    `<b>Admin ${target.userId}</b>`,
    `<pre>Role: ${escapeHtml(target.role)}
Source: ${escapeHtml(target.source)}
Permissions: ${escapeHtml(target.permissions || 'none')}
Locked: ${target.locked ? 'yes' : 'no'}</pre>`,
  ];
  if (target.locked) lines.push('Environment admins cannot be removed or demoted through the bot.');
  const rows = [];
  if (!target.locked) {
    rows.push([{ text: 'Remove admin', callback_data: `ad:rm:${target.userId}` }]);
  }
  for (const permission of PERMISSIONS) {
    const on = normalizePermissions(target.permissions).split(',').includes(permission);
    rows.push([{
      text: `${permission}: ${on ? 'on' : 'off'}`,
      callback_data: `ad:perm:${target.userId}:${permission}`,
    }]);
  }
  rows.push([{ text: 'Back to admins', callback_data: 'ad:admins' }]);
  await send(db, {
    chatId, text: lines.join('\n'), keyboard: rows, dedupeKey, now: ctx.now,
  });
}

async function sendSwitches(db, chatId, record, ctx, dedupeKey) {
  if (!hasPermission(record, 'settings')) {
    await send(db, {
      chatId, text: 'You do not have the settings permission.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const settings = await currentSettings(db);
  const switches = readSwitches(settings);
  await send(db, {
    chatId,
    text: `<b>Switches</b>
<pre>trial_mode = ${onOff(settings.trial_mode)}
chat_messages_enabled = ${onOff(settings.chat_messages_enabled)}
silent_members = ${onOff(switches.members)}
silent_admins = ${onOff(switches.admins)}
silent_everyone = ${onOff(switches.everyone)}

Each change asks for confirmation.</pre>`,
    keyboard: [
      [{ text: `Trial mode: ${onOff(settings.trial_mode)}`, callback_data: 'ad:sw:trial_mode' }],
      [{ text: `Group messages: ${onOff(settings.chat_messages_enabled)}`, callback_data: 'ad:sw:chat_messages_enabled' }],
      [{ text: 'Back', callback_data: 'ad:home' }],
    ],
    dedupeKey,
    now: ctx.now,
  });
}

async function sendLogs(db, chatId, record, ctx, filter, page, dedupeKey) {
  if (record.role !== 'super_admin') {
    await send(db, {
      chatId, text: 'Only the super admin can read the activity log.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const view = await activityView(db, { filter, page, pageSize: 10 });
  const rows = [
    [
      { text: 'Members', callback_data: 'ad:logs:members:1' },
      { text: 'Admins', callback_data: 'ad:logs:admins:1' },
    ],
    [
      { text: 'Denied', callback_data: 'ad:logs:denied:1' },
      { text: 'Silenced', callback_data: 'ad:logs:silenced:1' },
    ],
    [
      { text: 'All', callback_data: 'ad:logs:all:1' },
      { text: 'Usage, 7 days', callback_data: 'ad:usage' },
    ],
  ];
  const nav = [];
  if (view.pages > 1) {
    if (view.page > 1) nav.push({ text: 'Prev', callback_data: `ad:logs:${view.filter}:${view.page - 1}` });
    if (view.page < view.pages) nav.push({ text: 'Next', callback_data: `ad:logs:${view.filter}:${view.page + 1}` });
  }
  if (nav.length) rows.push(nav);
  rows.push([{ text: 'Back', callback_data: 'ad:home' }]);
  await send(db, {
    chatId,
    text: view.text,
    keyboard: rows,
    dedupeKey,
    now: ctx.now,
  });
}

async function sendUsage(db, chatId, record, ctx, dedupeKey) {
  if (record.role !== 'super_admin') {
    await send(db, {
      chatId, text: 'Only the super admin can read the activity log.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const summary = await activitySummary(db, { now: ctx.now });
  await send(db, {
    chatId,
    text: summary.text,
    keyboard: [[{ text: 'Back to logs', callback_data: 'ad:logs' }]],
    dedupeKey,
    now: ctx.now,
  });
}

async function sendChecks(db, chatId, record, ctx, dedupeKey) {
  if (!hasPermission(record, 'data')) {
    await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey, now: ctx.now });
    return;
  }
  const checks = await dataChecks(db);
  await send(db, {
    chatId,
    text: `${checks.text}\nRun the deleted-task check for yesterday and today?`,
    keyboard: [
      [{ text: 'Run deleted-task check', callback_data: 'ad:deleted' }],
      [{ text: 'Back', callback_data: 'ad:home' }],
    ],
    dedupeKey,
    now: ctx.now,
  });
}

async function sendFailedOutbox(db, chatId, record, ctx, dedupeKey) {
  if (!hasPermission(record, 'data')) {
    await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey, now: ctx.now });
    return;
  }
  const view = await failedOutboxView(db);
  await send(db, {
    chatId,
    text: view.text,
    keyboard: [
      [{ text: 'Retry failed updates', callback_data: 'ad:retry' }],
      [{ text: 'Back', callback_data: 'ad:home' }],
    ],
    dedupeKey,
    now: ctx.now,
  });
}

async function sendImpact(db, chatId, record, ctx, page, dedupeKey) {
  if (!hasPermission(record, 'data')) {
    await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey, now: ctx.now });
    return;
  }
  const range = parseRange('this month', ctx.now);
  const armies = await listArmies(db);
  const members = [];
  const armyTotals = [];
  for (const army of armies) {
    const rows = await getScoreRows(db, {
      armyId: army.id,
      startDay: range.startDay,
      endDayExclusive: range.endDayExclusive,
      settings: ctx.settings,
    });
    const counted = rows.reduce((sum, row) => sum + Number(row.counted ?? 0), 0);
    const eligible = rows.reduce((sum, row) => sum + Number(row.eligible ?? 0), 0);
    armyTotals.push({ name: army.name, counted, eligible });
    for (const row of rows) {
      members.push({
        name: displayName(row),
        army: army.name,
        counted: Number(row.counted ?? 0),
        eligible: Number(row.eligible ?? 0),
      });
    }
  }
  members.sort((left, right) => (
    right.counted - left.counted
    || left.name.localeCompare(right.name)
    || left.army.localeCompare(right.army)
  ));
  const pageSize = 10;
  const pages = Math.max(1, Math.ceil(members.length / pageSize));
  const current = Math.min(Math.max(1, Number(page) || 1), pages);
  const slice = members.slice((current - 1) * pageSize, current * pageSize);
  const lines = [
    `<b>Impact — ${escapeHtml(range.label)}</b>`,
    `<pre>${escapeHtml(armyTotals.map((army) => `${army.name}: ${formatScore(army.counted, army.eligible)}`).join('\n'))}</pre>`,
  ];
  if (slice.length === 0) {
    lines.push('No member contributions in this range.');
  } else {
    lines.push(`<pre>${escapeHtml(slice.map((row) => `${row.name} · ${row.army} · ${formatScore(row.counted, row.eligible)}`).join('\n'))}</pre>`);
  }
  lines.push(`Members: ${members.length} · Page ${current}/${pages}`);
  const keyboardRows = [];
  if (pages > 1) {
    const nav = [];
    if (current > 1) nav.push({ text: 'Prev', callback_data: `ad:impact:${current - 1}` });
    if (current < pages) nav.push({ text: 'Next', callback_data: `ad:impact:${current + 1}` });
    keyboardRows.push(nav);
  }
  keyboardRows.push([{ text: 'Back', callback_data: 'ad:home' }]);
  await send(db, {
    chatId, text: lines.join('\n'), keyboard: keyboardRows, dedupeKey, now: ctx.now,
  });
}

async function sendAudit(db, chatId, record, ctx, page, dedupeKey) {
  if (record.role !== 'super_admin') {
    await send(db, { chatId, text: 'Only the super admin can read the audit log.', dedupeKey, now: ctx.now });
    return;
  }
  const view = await auditView(db, { page });
  const keyboardRows = [];
  if (view.pages > 1) {
    const nav = [];
    if (view.page > 1) nav.push({ text: 'Prev', callback_data: `ad:audit:${view.page - 1}` });
    if (view.page < view.pages) nav.push({ text: 'Next', callback_data: `ad:audit:${view.page + 1}` });
    keyboardRows.push(nav);
  }
  keyboardRows.push([{ text: 'Back', callback_data: 'ad:home' }]);
  await send(db, {
    chatId, text: view.text, keyboard: keyboardRows, dedupeKey, now: ctx.now,
  });
}

async function sendExportPrompt(db, chatId, record, ctx, dedupeKey) {
  if (record.role !== 'super_admin') {
    await send(db, { chatId, text: 'Only the super admin can export data.', dedupeKey, now: ctx.now });
    return;
  }
  await sendConfirm(
    db, record.userId,
    'Export members as a CSV to your private chat? It contains personal data (usernames, Telegram ids, X handles).',
    'export_csv', record, ctx, dedupeKey,
  );
}


// ---------------- Import pipeline (Admin management > Import) ----------------

function importKey(userId) {
  return `import_awaiting:${Number(userId)}`;
}

async function setImportAwaiting(db, userId, now) {
  await db.run(
    `INSERT INTO bot_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [importKey(userId), String(now)],
  );
}

async function clearImportAwaiting(db, userId) {
  try {
    await db.run('DELETE FROM bot_state WHERE key = ?', [importKey(userId)]);
  } catch {
    // No state table: nothing to clear.
  }
}

async function importAwaiting(db, userId) {
  try {
    return await db.get('SELECT value FROM bot_state WHERE key = ?', [importKey(userId)]);
  } catch {
    return null;
  }
}

function importCounts(text) {
  try {
    return JSON.parse(text ?? '{}');
  } catch {
    return {};
  }
}

function importSummary(counts = {}) {
  return [
    `New: ${Number(counts.new ?? 0)}`,
    `Duplicate: ${Number(counts.duplicate ?? 0)}`,
    `Invalid: ${Number(counts.invalid ?? 0)}`,
    `Skipped: service ${Number(counts.service ?? 0)}, edited ${Number(counts.edited ?? 0)}, deleted ${Number(counts.deleted ?? 0)}, no link ${Number(counts.no_link ?? 0)}, topic missing ${Number(counts.topic_missing ?? 0)}`,
  ].join('\n');
}

async function sendImportHome(db, chatId, record, ctx, dedupeKey) {
  if (!hasPermission(record, 'data')) {
    await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey, now: ctx.now });
    return;
  }
  const listed = await listImportBatches(db, { limit: 5 });
  const lines = [
    '<b>Import</b>',
    'Send a Telegram Desktop JSON export, a CSV file, or paste rows. Files must be 1 MB or smaller; split a large export by date range in Telegram Desktop. Nothing is written until you confirm the dry run.',
    'CSV/pasted header: chat_id,message_id,posted_at,topic_id,sender_id,kind,reply_to,links. Time zone: values without a zone are UTC.',
  ];
  if (!listed.ok) lines.push(SCHEMA_PENDING);
  else if (listed.rows.length === 0) lines.push('No imports yet.');
  const rows = [[{ text: 'Start import', callback_data: 'ad:import:new' }]];
  for (const batch of listed.rows ?? []) {
    const counts = importCounts(batch.counts);
    rows.push([{
      text: `${batch.id} · ${batch.status} · new ${Number(counts.new ?? 0)}`,
      callback_data: `ad:import:view:${batch.id}`,
    }]);
  }
  rows.push([{ text: 'Back', callback_data: 'ad:home' }]);
  await send(db, {
    chatId, text: lines.join('\n'), keyboard: rows, dedupeKey, now: ctx.now,
  });
}

async function sendImportAwaiting(db, chatId, record, ctx, dedupeKey) {
  if (!hasPermission(record, 'data')) {
    await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey, now: ctx.now });
    return;
  }
  await setImportAwaiting(db, record.userId, ctx.now);
  await send(db, {
    chatId,
    text: 'Send the JSON or CSV file now, or paste rows. Files over 1 MB are refused; split the export by date range. Use Cancel to stop.',
    keyboard: [[{ text: 'Cancel', callback_data: 'ad:import:cancel' }]],
    dedupeKey,
    now: ctx.now,
  });
}

async function sendImportStarted(db, chatId, record, ctx, batchId, kind, dedupeKey) {
  const running = kind === 'undo' ? 'Undo is running' : 'Import is running';
  const text = `${running} for ${escapeHtml(batchId)}. The every-minute cron continues it in small chunks. Use Continue now for one more chunk, Pause to stop, or View for counts.`;
  const rows = [[{
    text: kind === 'undo' ? 'Continue undo now' : 'Continue now',
    callback_data: kind === 'undo' ? `ad:import:undo-now:${batchId}` : `ad:import:apply:${batchId}`,
  }]];
  rows.push([{ text: 'Pause', callback_data: `ad:import:pause:${batchId}` }]);
  rows.push([{ text: 'View', callback_data: `ad:import:view:${batchId}` }]);
  await send(db, {
    chatId, text, keyboard: rows, dedupeKey, now: ctx.now,
  });
}

async function sendImportBatchView(db, chatId, record, ctx, batchId, dedupeKey) {
  if (!hasPermission(record, 'data')) {
    await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey, now: ctx.now });
    return;
  }
  const batch = await getImportBatch(db, batchId);
  if (!batch) {
    await send(db, { chatId, text: 'Import not found.', dedupeKey, now: ctx.now });
    return;
  }
  const states = await importStateCounts(db, batch.id) ?? {};
  const counts = importCounts(batch.counts);
  const lines = [
    `<b>Import ${escapeHtml(batch.id)}</b>`,
    `<pre>Source: ${escapeHtml(batch.source)}
Status: ${escapeHtml(batch.status)}
${importSummary(counts)}
Applied: ${Number(states.applied ?? 0)}
Failed: ${Number(states.failed ?? 0)}
Pending: ${Number(states.pending ?? 0)}
Duplicate: ${Number(states.duplicate ?? 0)}
Invalid: ${Number(states.invalid ?? 0)}
Skipped: ${Number(states.skipped ?? 0)}</pre>`,
  ];
  const rows = [];
  if (['running', 'paused', 'undoing'].includes(batch.status) && Number(states.pending ?? 0) > 0) {
    rows.push([{
      text: batch.status === 'undoing' ? 'Continue undo now' : 'Continue now',
      callback_data: batch.status === 'undoing'
        ? `ad:import:undo-now:${batch.id}`
        : `ad:import:apply:${batch.id}`,
    }]);
    rows.push([{ text: 'Pause', callback_data: `ad:import:pause:${batch.id}` }]);
    rows.push([{ text: 'Cancel import', callback_data: `ad:import:cancel:${batch.id}` }]);
  }
  if (Number(states.failed ?? 0) > 0) {
    rows.push([{ text: 'Retry failed rows', callback_data: `ad:import:retry:${batch.id}` }]);
  }
  if (Number(states.applied ?? 0) > 0 && batch.status !== 'undoing') {
    rows.push([{ text: 'Undo this import', callback_data: `ad:import:undo:${batch.id}` }]);
  }
  rows.push([{ text: 'Back', callback_data: 'ad:import' }]);
  await send(db, {
    chatId, text: lines.join('\n'), keyboard: rows, dedupeKey, now: ctx.now,
  });
}

async function sendImportResult(db, chatId, record, ctx, batchId, result, dedupeKey) {
  const states = result.states ?? await importStateCounts(db, batchId) ?? {};
  const lines = [
    `<b>Import ${escapeHtml(batchId)}</b>`,
    `<pre>Applied: ${Number(states.applied ?? 0)}
Failed: ${Number(states.failed ?? 0)}
Pending: ${Number(states.pending ?? 0)}
Duplicate: ${Number(states.duplicate ?? 0)}
Invalid: ${Number(states.invalid ?? 0)}
Skipped: ${Number(states.skipped ?? 0)}</pre>`,
    result.remaining > 0
      ? 'More rows are waiting. The cron continues automatically; Continue now applies one more chunk.'
      : 'The import is finished. The finish message is sent once by the cron.',
  ];
  const current = result.batch ?? await getImportBatch(db, batchId);
  const rows = [];
  if (Number(states.pending ?? 0) > 0) {
    rows.push([{ text: 'Continue now', callback_data: `ad:import:apply:${batchId}` }]);
    rows.push([{ text: 'Pause', callback_data: `ad:import:pause:${batchId}` }]);
    rows.push([{ text: 'Cancel import', callback_data: `ad:import:cancel:${batchId}` }]);
  }
  if (Number(states.failed ?? 0) > 0) {
    rows.push([{ text: 'Retry failed rows', callback_data: `ad:import:retry:${batchId}` }]);
  }
  if (Number(states.applied ?? 0) > 0 && current?.status !== 'undone' && current?.status !== 'undoing') {
    rows.push([{ text: 'Undo this import', callback_data: `ad:import:undo:${batchId}` }]);
  }
  rows.push([{ text: 'View', callback_data: `ad:import:view:${batchId}` }]);
  rows.push([{ text: 'Import menu', callback_data: 'ad:import' }]);
  await send(db, {
    chatId, text: lines.join('\n'), keyboard: rows, dedupeKey, now: ctx.now,
  });
}

async function sendImportUndoResult(db, chatId, record, ctx, batchId, result, dedupeKey) {
  const states = result.states ?? await importStateCounts(db, batchId) ?? {};
  const lines = [
    `<b>Undo import ${escapeHtml(batchId)}</b>`,
    `<pre>Removed: ${Number(result.removed ?? 0)}
Still applied: ${Number(states.applied ?? 0)}
Undone rows: ${Number(states.undone ?? 0)}</pre>`,
    Number(states.applied ?? 0) > 0
      ? 'More applied rows remain. Continue undo when ready.'
      : 'The import is fully undone.',
  ];
  const rows = [];
  if (Number(states.applied ?? 0) > 0) {
    rows.push([{ text: 'Continue undo', callback_data: `ad:import:undo:${batchId}` }]);
  }
  rows.push([{ text: 'Import menu', callback_data: 'ad:import' }]);
  await send(db, {
    chatId, text: lines.join('\n'), keyboard: rows, dedupeKey, now: ctx.now,
  });
}

/** Accept the file or pasted rows after /admin import has armed the next message. */
export async function handleImportInput(db, message, ctx) {
  const from = message?.from;
  if (!from) return false;
  const waiting = await importAwaiting(db, from.id);
  if (!waiting) return false;
  const text = typeof message.text === 'string' ? message.text : '';
  if (text.trim().startsWith('/')) {
    await clearImportAwaiting(db, from.id);
    return false;
  }
  const gate = await gateFor(db, {
    userId: from.id, adminIds: ctx.adminIds, policy: ctx.policy,
  });
  const record = await adminRecordFor(db, from.id, ctx);
  if (!gate.reply) {
    await clearImportAwaiting(db, from.id);
    return true;
  }
  if (!record || !hasPermission(record, 'data')) {
    await clearImportAwaiting(db, from.id);
    await send(db, {
      chatId: message.chat.id,
      text: 'Import is for admins with the data permission.',
      dedupeKey: `import:denied:${message.chat.id}:${message.message_id}`,
      now: ctx.now,
    });
    return true;
  }

  let source = 'pasted';
  let raw = text;
  if (message.document) {
    const document = message.document;
    if (Number(document.file_size ?? 0) > IMPORT_MAX_BYTES) {
      await clearImportAwaiting(db, from.id);
      await send(db, {
        chatId: message.chat.id,
        text: 'That file is over the 1 MB import limit. Split the export by date range in Telegram Desktop and try again.',
        dedupeKey: `import:large:${message.chat.id}:${message.message_id}`,
        now: ctx.now,
      });
      return true;
    }
    if (typeof ctx.telegram?.download !== 'function') {
      await clearImportAwaiting(db, from.id);
      await send(db, {
        chatId: message.chat.id,
        text: 'I cannot download files in this environment.',
        dedupeKey: `import:download:${message.chat.id}:${message.message_id}`,
        now: ctx.now,
      });
      return true;
    }
    const downloaded = await ctx.telegram.download(document.file_id);
    if (!downloaded.ok) {
      await clearImportAwaiting(db, from.id);
      await send(db, {
        chatId: message.chat.id,
        text: 'I could not download that file. Try again.',
        dedupeKey: `import:download:${message.chat.id}:${message.message_id}`,
        now: ctx.now,
      });
      return true;
    }
    if (downloaded.bytes.length > IMPORT_MAX_BYTES) {
      await clearImportAwaiting(db, from.id);
      await send(db, {
        chatId: message.chat.id,
        text: 'That file is over the 1 MB import limit. Split the export by date range in Telegram Desktop and try again.',
        dedupeKey: `import:large-bytes:${message.chat.id}:${message.message_id}`,
        now: ctx.now,
      });
      return true;
    }
    raw = decodeImportText(downloaded.bytes);
    const name = String(document.file_name ?? '').toLowerCase();
    source = name.endsWith('.json') || raw.trim().startsWith('{') ? 'telegram_json' : 'csv';
  }
  await clearImportAwaiting(db, from.id);

  const defaultChatId = await supergroupChatId(db);
  const parsed = source === 'telegram_json'
    ? parseTelegramJson(raw, { defaultChatId })
    : parseRows(raw, { defaultChatId });
  if (!parsed.ok) {
    await send(db, {
      chatId: message.chat.id,
      text: `Import dry run failed: ${escapeHtml(parsed.error)}.`,
      dedupeKey: `import:error:${message.chat.id}:${message.message_id}`,
      now: ctx.now,
    });
    return true;
  }
  if (parsed.items.length > IMPORT_ITEM_CAP) {
    await send(db, {
      chatId: message.chat.id,
      text: `That import has ${parsed.items.length} rows; the limit is ${IMPORT_ITEM_CAP}. Split it.`,
      dedupeKey: `import:cap:${message.chat.id}:${message.message_id}`,
      now: ctx.now,
    });
    return true;
  }
  const plan = await planImport(db, { items: parsed.items, defaultChatId });
  for (const key of ['service', 'edited', 'deleted', 'invalid', 'no_link']) {
    plan.counts[key] = Number(plan.counts[key] ?? 0) + Number(parsed.counts?.[key] ?? 0);
  }
  const made = await createImportBatch(db, {
    source,
    createdBy: from.id,
    now: ctx.now,
    items: plan.items,
    counts: plan.counts,
  });
  if (!made.ok) {
    await send(db, {
      chatId: message.chat.id,
      text: 'Import needs the 0005 schema update before it can store a dry run.',
      dedupeKey: `import:schema:${message.chat.id}:${message.message_id}`,
      now: ctx.now,
    });
    return true;
  }
  await appendAudit(db, {
    actorUserId: from.id,
    action: 'import_preview',
    targetType: 'import',
    targetId: made.id,
    reason: null,
    details: made.counts,
    at: ctx.now,
  });
  await logActivity(db, {
    ts: ctx.now,
    actorId: from.id,
    actorRole: gate.role,
    kind: 'system',
    action: 'import_preview',
    outcome: 'replied',
    reason: `${made.id} new ${Number(made.counts.new ?? 0)}`,
  });
  const preview = `<b>Import dry run ${escapeHtml(made.id)}</b>
<pre>Source: ${escapeHtml(source)}
${importSummary(made.counts)}
Total stored items: ${plan.items.length}
Time zone: UTC (values without a zone are treated as UTC)</pre>
Nothing is written yet. Confirm to apply in small resumable chunks.`;
  await sendConfirm(
    db, message.chat.id, preview, `import_apply:${made.id}`, record, ctx,
    `import:preview:${message.chat.id}:${message.message_id}`,
  );
  return true;
}

async function toggleAdminPermission(db, chatId, record, ctx, targetId, permission, dedupeKey) {
  if (record.role !== 'super_admin') {
    await send(db, {
      chatId, text: 'Only the super admin can change permissions.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const allowed = PERMISSIONS;
  if (!allowed.includes(permission)) {
    await send(db, {
      chatId, text: 'Unknown permission group.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const target = await adminRecordFor(db, targetId, ctx);
  if (!target) {
    await send(db, {
      chatId, text: 'That user is not an admin.', dedupeKey, now: ctx.now,
    });
    return;
  }
  if (target.locked) {
    await send(db, {
      chatId, text: 'Environment admins are locked.', dedupeKey, now: ctx.now,
    });
    return;
  }
  const before = normalizePermissions(target.permissions);
  const set = new Set(before.split(',').filter(Boolean));
  if (set.has(permission)) set.delete(permission);
  else set.add(permission);
  const after = normalizePermissions([...set]);
  const result = await setAdminPermissions(db, {
    userId: targetId,
    permissions: after,
    superAdminId: ctx.policy?.superAdminId ?? null,
    adminIds: ctx.adminIds ?? [],
  });
  if (!result.ok) {
    await send(db, {
      chatId,
      text: `Could not change permissions: ${escapeHtml(result.reason)}.`,
      dedupeKey,
      now: ctx.now,
    });
    return;
  }
  await appendAudit(db, {
    actorUserId: record.userId,
    action: 'change_admin_permissions',
    targetType: 'admin',
    targetId: String(targetId),
    reason: null,
    details: { before, after },
    at: ctx.now,
  });
  await sendAdminCard(db, chatId, record, ctx, targetId, dedupeKey);
}

async function adminManagementCommand(db, message, args, ctx, gate) {
  const chatId = message.chat.id;
  const record = await adminRecordFor(db, message.from.id, ctx);
  const dedupe = (suffix = '') => `cmd:${chatId}:${message.message_id}:admin${suffix}`;
  if (!ctx.policy?.superAdminId) {
    await send(db, {
      chatId,
      text: 'Admin management is disabled: SUPER_ADMIN_ID is not set (or invalid). Set it, then redeploy.',
      dedupeKey: dedupe(':disabled'),
      now: ctx.now,
    });
    return;
  }
  if (!record) {
    await send(db, {
      chatId, text: 'Admin management is available to admins only.', dedupeKey: dedupe(':denied'), now: ctx.now,
    });
    return;
  }
  const action = String(args[0] ?? '').toLowerCase();
  if (!action || action === 'home' || action === 'menu') {
    await sendAdminHome(db, chatId, record, ctx, dedupe(':home'));
    return;
  }
  if (action === 'sync') {
    if (!hasPermission(record, 'data')) {
      await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    const status = await syncStatus(db, { now: ctx.now, telegram: ctx.telegram });
    await send(db, {
      chatId,
      text: status.text,
      keyboard: [[{ text: 'Back', callback_data: 'ad:home' }]],
      dedupeKey: dedupe(':sync'),
      now: ctx.now,
    });
    return;
  }
  if (action === 'diagnostics' || action === 'diag') {
    if (!hasPermission(record, 'settings')) {
      await send(db, { chatId, text: 'You do not have the settings permission.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    const settings = await currentSettings(db);
    await send(db, {
      chatId,
      text: diagnosticsText({ gate, policy: ctx.policy, settings }),
      keyboard: [[{ text: 'Back', callback_data: 'ad:home' }]],
      dedupeKey: dedupe(':diag'),
      now: ctx.now,
    });
    return;
  }
  if (action === 'switches') {
    await sendSwitches(db, chatId, record, ctx, dedupe(':switches'));
    return;
  }
  if (action === 'panic' || action === 'restore') {
    if (!hasPermission(record, 'settings')) {
      await send(db, { chatId, text: 'You do not have the settings permission.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    await sendConfirm(
      db, chatId,
      action === 'panic'
        ? 'Silence everyone? Members and admins will get no reply; the super admin still does.'
        : 'Restore replies? The member and admin switches will be turned off.',
      action, record, ctx, dedupe(`:${action}`),
    );
    return;
  }
  if (action === 'import') {
    if (record.role !== 'super_admin' && !hasPermission(record, 'data')) {
      await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    if (String(args[1] ?? '').toLowerCase() === 'undo' && args[2]) {
      await sendConfirm(
        db, chatId, `Undo import ${escapeHtml(args[2])}?`,
        `import_undo:${args[2]}`, record, ctx, dedupe(':import:undo'),
      );
      return;
    }
    await sendImportHome(db, chatId, record, ctx, dedupe(':import'));
    return;
  }
  if (action === 'logs') {
    if (record.role !== 'super_admin') {
      await send(db, { chatId, text: 'Only the super admin can read the activity log.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    if (String(args[1] ?? '').toLowerCase() === 'user') {
      const view = await activityUserView(db, { userId: args[2] });
      await send(db, {
        chatId,
        text: view.text,
        keyboard: [[{ text: 'Back to logs', callback_data: 'ad:logs' }]],
        dedupeKey: dedupe(':logs:user'),
        now: ctx.now,
      });
      return;
    }
    await sendLogs(
      db, chatId, record, ctx, args[1] ?? 'all', Number(args[2]) || 1, dedupe(':logs'),
    );
    return;
  }
  if (action === 'usage') {
    await sendUsage(db, chatId, record, ctx, dedupe(':usage'));
    return;
  }
  if (action === 'checks') {
    await sendChecks(db, chatId, record, ctx, dedupe(':checks'));
    return;
  }
  if (action === 'failed') {
    await sendFailedOutbox(db, chatId, record, ctx, dedupe(':failed'));
    return;
  }
  if (action === 'retry') {
    if (!hasPermission(record, 'data')) {
      await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    let result;
    try {
      result = await ctx.retryFailed({ limit: 5 });
    } catch {
      result = { tried: 0, succeeded: 0, failed: 0 };
    }
    await send(db, {
      chatId,
      text: `Retry: ${result.tried} tried, ${result.succeeded} recovered, ${result.failed} still failing.`,
      keyboard: [[{ text: 'Back', callback_data: 'ad:failed' }]],
      dedupeKey: dedupe(':retry'),
      now: ctx.now,
    });
    return;
  }
  if (action === 'impact') {
    await sendImpact(db, chatId, record, ctx, Number(args[1]) || 1, dedupe(':impact'));
    return;
  }
  if (action === 'export') {
    await sendExportPrompt(db, chatId, record, ctx, dedupe(':export'));
    return;
  }
  if (action === 'audit') {
    await sendAudit(db, chatId, record, ctx, Number(args[1]) || 1, dedupe(':audit'));
    return;
  }
  if (action === 'deleted') {
    if (!hasPermission(record, 'data')) {
      await send(db, { chatId, text: 'You do not have the data permission.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    await adminCheckDeleted(db, { chat: { id: chatId }, message_id: message.message_id }, [], ctx);
    return;
  }
  if (action === 'admins' || action === 'list') {
    await sendAdminList(db, chatId, record, ctx, dedupe(':admins'));
    return;
  }
  if (action === 'add') {
    if (record.role !== 'super_admin') {
      await send(db, { chatId, text: 'Only the super admin can add admins.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    const id = args[1];
    if (id) {
      const result = await addAdmin(db, {
        userId: id,
        permissions: args.slice(2).join(',') || ALL_PERMISSIONS,
        addedBy: record.userId,
        now: ctx.now,
        superAdminId: ctx.policy?.superAdminId ?? null,
        adminIds: ctx.adminIds ?? [],
      });
      if (result.ok) {
        await appendAudit(db, {
          actorUserId: record.userId,
          action: 'add_admin',
          targetType: 'admin',
          targetId: String(result.userId),
          reason: null,
          details: { before: null, after: { permissions: result.permissions } },
          at: ctx.now,
        });
      }
      await send(db, {
        chatId,
        text: result.ok
          ? `Added admin ${result.userId} with permissions: ${escapeHtml(result.permissions)}.`
          : `Could not add admin: ${escapeHtml(result.reason)}.`,
        dedupeKey: dedupe(':add:result'),
        now: ctx.now,
      });
      if (result.ok) await sendAdminList(db, chatId, record, ctx, dedupe(':add:list'));
      return;
    }
    const users = await recentUsers(db, { limit: 6 });
    const rows = users.map((user) => [{
      text: `${user.label} (${user.id})`,
      callback_data: `ad:add:${user.id}`,
    }]);
    rows.push([{ text: 'Back', callback_data: 'ad:admins' }]);
    await send(db, {
      chatId,
      text: `<b>Add admin</b>
Use <code>/admin add &lt;id&gt; [permissions]</code> or tap a known user.
Permissions: ${PERMISSIONS.join(', ')}. The default is all of them.`,
      keyboard: rows,
      dedupeKey: dedupe(':add'),
      now: ctx.now,
    });
    return;
  }
  if (action === 'permissions' || action === 'perm') {
    if (record.role !== 'super_admin') {
      await send(db, { chatId, text: 'Only the super admin can change permissions.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    const targetId = args[1];
    const permissions = args.slice(2).join(',');
    const before = await adminRecordFor(db, targetId, ctx);
    const result = await setAdminPermissions(db, {
      userId: targetId,
      permissions,
      superAdminId: ctx.policy?.superAdminId ?? null,
      adminIds: ctx.adminIds ?? [],
    });
    if (result.ok) {
      await appendAudit(db, {
        actorUserId: record.userId,
        action: 'change_admin_permissions',
        targetType: 'admin',
        targetId: String(result.userId),
        reason: null,
        details: { before: before?.permissions ?? null, after: result.permissions },
        at: ctx.now,
      });
    }
    await send(db, {
      chatId,
      text: result.ok
        ? `Admin ${result.userId} permissions: ${escapeHtml(result.permissions || 'none')}.`
        : `Could not change permissions: ${escapeHtml(result.reason)}.`,
      dedupeKey: dedupe(':perm'),
      now: ctx.now,
    });
    return;
  }
  if (action === 'remove' || action === 'rm') {
    if (record.role !== 'super_admin') {
      await send(db, { chatId, text: 'Only the super admin can remove admins.', dedupeKey: dedupe(':denied'), now: ctx.now });
      return;
    }
    const targetId = Number(args[1]);
    const target = await adminRecordFor(db, targetId, ctx);
    if (!target || target.locked) {
      await send(db, {
        chatId,
        text: !target ? 'That user is not an admin.' : 'Environment admins are locked.',
        dedupeKey: dedupe(':rm:locked'),
        now: ctx.now,
      });
      return;
    }
    await sendConfirm(
      db, chatId, `Remove admin ${target.userId}?`,
      `remove_admin:${target.userId}`, record, ctx, dedupe(':rm'),
    );
    return;
  }
  await send(db, {
    chatId,
    text: 'Use /admin, /admin sync, /admin diagnostics, /admin switches, /admin panic, /admin restore, /admin admins, /admin add <id> [permissions], /admin permissions <id> <groups>, /admin remove <id>.',
    dedupeKey: dedupe(':usage'),
    now: ctx.now,
  });
}

async function applyAdminConfirm(db, record, action, ctx, chatId, dedupeKey) {
  if (action === 'panic' || action === 'restore') {
    if (!hasPermission(record, 'settings')) return 'You do not have the settings permission.';
    const before = await currentSettings(db);
    const next = action === 'panic'
      ? { silent_members: 'true', silent_admins: 'true', silent_everyone: 'true' }
      : { silent_members: 'false', silent_admins: 'false', silent_everyone: 'false' };
    const beforeSwitches = readSwitches(before);
    for (const [key, value] of Object.entries(next)) await writeSetting(db, key, value);
    const afterSwitches = {
      ...beforeSwitches,
      members: action === 'panic',
      admins: action === 'panic',
      everyone: action === 'panic',
    };
    // Panic means "everyone now": purge both roles, even one already silent.
    const newlyMembers = action === 'panic'
      || ((afterSwitches.members || afterSwitches.everyone)
        && !(beforeSwitches.members || beforeSwitches.everyone));
    const newlyAdmins = action === 'panic'
      || ((afterSwitches.admins || afterSwitches.everyone)
        && !(beforeSwitches.admins || beforeSwitches.everyone));
    if (newlyMembers || newlyAdmins) {
      await purgeSilencedOutbox(db, {
        members: newlyMembers,
        admins: newlyAdmins,
        superAdminId: ctx.policy?.superAdminId ?? null,
        adminIds: ctx.adminIds ?? [],
      });
    }
    await appendAudit(db, {
      actorUserId: record.userId,
      action: action === 'panic' ? 'panic_silence' : 'restore_replies',
      targetType: 'setting',
      targetId: 'silent_*',
      reason: null,
      details: {
        before: {
          silent_members: before.silent_members,
          silent_admins: before.silent_admins,
          silent_everyone: before.silent_everyone,
        },
        after: next,
      },
      at: ctx.now,
    });
    return action === 'panic'
      ? 'Everyone except the super admin is now silent. Use Restore replies to undo.'
      : 'Replies are restored.';
  }
  if (action.startsWith('switch:')) {
    if (!hasPermission(record, 'settings')) return 'You do not have the settings permission.';
    const [, key, value] = action.split(':');
    if (!['trial_mode', 'chat_messages_enabled'].includes(key)
      || !['true', 'false'].includes(value)) return 'Unknown switch.';
    const before = await currentSettings(db);
    await writeSetting(db, key, value);
    await appendAudit(db, {
      actorUserId: record.userId,
      action: 'change_setting',
      targetType: 'setting',
      targetId: key,
      reason: null,
      details: { before: before[key], after: value },
      at: ctx.now,
    });
    return `${key} = ${value}.`;
  }
  if (action === 'export_csv') {
    if (record.role !== 'super_admin') return 'Only the super admin can export data.';
    await enqueueOutbox(db, {
      method: 'export_csv',
      params: { chat_id: record.userId },
      dedupeKey: `export_csv:${record.userId}:${ctx.now}`,
      sendAfter: ctx.now,
      now: ctx.now,
    });
    return 'Export queued to your private chat. The file contains personal data; keep it private.';
  }
  if (action.startsWith('remove_admin:')) {
    if (record.role !== 'super_admin') return 'Only the super admin can remove admins.';
    const targetId = Number(action.split(':')[1]);
    const before = await adminRecordFor(db, targetId, ctx);
    if (!before) return 'That user is not an admin.';
    if (before.locked) return 'Environment admins are locked.';
    const result = await removeAdmin(db, {
      userId: targetId,
      superAdminId: ctx.policy?.superAdminId ?? null,
      adminIds: ctx.adminIds ?? [],
    });
    if (!result.ok) return `Could not remove admin: ${result.reason}.`;
    await appendAudit(db, {
      actorUserId: record.userId,
      action: 'remove_admin',
      targetType: 'admin',
      targetId: String(targetId),
      reason: null,
      details: { before: { permissions: before.permissions, source: before.source } },
      at: ctx.now,
    });
    return `Removed admin ${targetId}.`;
  }
  return 'Unknown confirm action.';
}

async function handleAdminCallback(db, callback, parts, ctx, gate) {
  const userId = callback.from?.id;
  const chatId = callback.message?.chat?.id ?? userId;
  const record = await adminRecordFor(db, userId, ctx);
  const answer = (text) => answerCallback(db, callback.id, text, ctx.now);
  if (!ctx.policy?.superAdminId) {
    await answer('Admin management is disabled: SUPER_ADMIN_ID is not set.');
    return;
  }
  if (!record) {
    await answer('Not available.');
    return;
  }
  const [section, a, b] = parts;
  const dedupe = (suffix) => `ad:${callback.id}:${suffix}`;
  if (!section || section === 'home') {
    await sendAdminHome(db, chatId, record, ctx, dedupe('home'));
    await answer(undefined);
    return;
  }
  if (section === 'sync') {
    if (!hasPermission(record, 'data')) {
      await answer('Not allowed.');
      return;
    }
    const status = await syncStatus(db, { now: ctx.now, telegram: ctx.telegram });
    await send(db, {
      chatId,
      text: status.text,
      keyboard: [[{ text: 'Back', callback_data: 'ad:home' }]],
      dedupeKey: dedupe('sync'),
      now: ctx.now,
    });
    await answer(status.ok ? 'Up to date' : 'Needs attention');
    return;
  }
  if (section === 'diag') {
    if (!hasPermission(record, 'settings')) {
      await answer('Not allowed.');
      return;
    }
    const settings = await currentSettings(db);
    await send(db, {
      chatId,
      text: diagnosticsText({ gate, policy: ctx.policy, settings }),
      keyboard: [[{ text: 'Back', callback_data: 'ad:home' }]],
      dedupeKey: dedupe('diag'),
      now: ctx.now,
    });
    await answer(undefined);
    return;
  }
  if (section === 'switches') {
    await sendSwitches(db, chatId, record, ctx, dedupe('switches'));
    await answer(undefined);
    return;
  }
  if (section === 'sw') {
    if (!hasPermission(record, 'settings')) {
      await answer('Not allowed.');
      return;
    }
    const key = a;
    if (!['trial_mode', 'chat_messages_enabled'].includes(key)) {
      await answer('Unknown switch.');
      return;
    }
    const settings = await currentSettings(db);
    const next = settings[key] ? 'false' : 'true';
    await sendConfirm(
      db, chatId,
      `Set ${key} to ${next}?`,
      `switch:${key}:${next}`, record, ctx, dedupe(`sw:${key}`),
    );
    await answer(undefined);
    return;
  }
  if (section === 'panic' || section === 'restore') {
    if (!hasPermission(record, 'settings')) {
      await answer('Not allowed.');
      return;
    }
    await sendConfirm(
      db, chatId,
      section === 'panic'
        ? 'Silence everyone? Members and admins will get no reply; the super admin still does.'
        : 'Restore replies? The member and admin switches will be turned off.',
      section, record, ctx, dedupe(section),
    );
    await answer(undefined);
    return;
  }
  if (section === 'yes') {
    const token = a;
    const taken = await takeConfirm(db, { id: token, userId: record.userId, now: ctx.now });
    if (!taken.ok) {
      const say = taken.reason === 'expired'
        ? 'This confirm step expired.'
        : taken.reason === 'used'
          ? 'Already applied.'
          : taken.reason === 'not_yours'
            ? 'That confirm step belongs to someone else.'
            : `Could not confirm: ${taken.reason}.`;
      await answer(say);
      return;
    }
    if (taken.action.startsWith('import_apply:')) {
      const batchId = taken.action.slice('import_apply:'.length);
      const started = await startImportBatch(db, { id: batchId });
      if (!started.ok) {
        await answer(`Import could not start: ${started.error}`);
        return;
      }
      await appendAudit(db, {
        actorUserId: record.userId,
        action: 'import_start',
        targetType: 'import',
        targetId: batchId,
        reason: null,
        details: { status: 'running' },
        at: ctx.now,
      });
      await logActivity(db, {
        ts: ctx.now, actorId: record.userId, actorRole: record.role,
        kind: 'system', action: 'import_start', outcome: 'replied',
        reason: `${batchId} running`,
      });
      await sendImportStarted(db, chatId, record, ctx, batchId, 'apply', dedupe('yes:import'));
      await answer('Started.');
      return;
    }
    if (taken.action.startsWith('import_undo:')) {
      const batchId = taken.action.slice('import_undo:'.length);
      const started = await startImportUndo(db, { id: batchId });
      if (!started.ok) {
        await answer(`Undo could not start: ${started.error}`);
        return;
      }
      await appendAudit(db, {
        actorUserId: record.userId,
        action: 'import_undo_start',
        targetType: 'import',
        targetId: batchId,
        reason: null,
        details: { status: 'undoing' },
        at: ctx.now,
      });
      await logActivity(db, {
        ts: ctx.now, actorId: record.userId, actorRole: record.role,
        kind: 'system', action: 'import_undo_start', outcome: 'replied',
        reason: `${batchId} undoing`,
      });
      await sendImportStarted(db, chatId, record, ctx, batchId, 'undo', dedupe('yes:import:undo'));
      await answer('Undo started.');
      return;
    }
    const result = await applyAdminConfirm(db, record, taken.action, ctx, chatId, dedupe('yes'));
    await send(db, {
      chatId: taken.action === 'export_csv' ? record.userId : chatId,
      text: escapeHtml(result),
      keyboard: [[{ text: 'Admin management', callback_data: 'ad:home' }]],
      dedupeKey: dedupe('yes:result'),
      now: ctx.now,
    });
    await answer('Done.');
    return;
  }
  if (section === 'no') {
    await answer('Cancelled.');
    return;
  }
  if (section === 'checks') {
    await sendChecks(db, chatId, record, ctx, dedupe('checks'));
    await answer(undefined);
    return;
  }
  if (section === 'failed') {
    await sendFailedOutbox(db, chatId, record, ctx, dedupe('failed'));
    await answer(undefined);
    return;
  }
  if (section === 'retry') {
    if (!hasPermission(record, 'data')) {
      await answer('Not allowed.');
      return;
    }
    let result;
    try {
      result = await ctx.retryFailed({ limit: 5 });
    } catch {
      result = { tried: 0, succeeded: 0, failed: 0 };
    }
    await send(db, {
      chatId,
      text: `Retry: ${result.tried} tried, ${result.succeeded} recovered, ${result.failed} still failing.`,
      keyboard: [[{ text: 'Back', callback_data: 'ad:failed' }]],
      dedupeKey: dedupe('retry'),
      now: ctx.now,
    });
    await answer('Retry finished.');
    return;
  }
  if (section === 'impact') {
    await sendImpact(db, chatId, record, ctx, Number(a) || 1, dedupe(`impact:${a}`));
    await answer(undefined);
    return;
  }
  if (section === 'export') {
    await sendExportPrompt(db, chatId, record, ctx, dedupe('export'));
    await answer(undefined);
    return;
  }
  if (section === 'audit') {
    await sendAudit(db, chatId, record, ctx, Number(a) || 1, dedupe(`audit:${a}`));
    await answer(undefined);
    return;
  }
  if (section === 'deleted') {
    if (!hasPermission(record, 'data')) {
      await answer('Not allowed.');
      return;
    }
    await adminCheckDeleted(db, {
      chat: { id: chatId }, message_id: callback.message?.message_id ?? 0,
    }, [], ctx);
    await answer('Checked.');
    return;
  }
  if (section === 'import') {
    if (!hasPermission(record, 'data')) {
      await answer('Not allowed.');
      return;
    }
    const sub = a;
    if (!sub) {
      await sendImportHome(db, chatId, record, ctx, dedupe('import'));
    } else if (sub === 'new') {
      await sendImportAwaiting(db, chatId, record, ctx, dedupe('import:new'));
    } else if (sub === 'cancel' && b) {
      await cancelImportBatch(db, { id: b });
      await sendImportBatchView(db, chatId, record, ctx, b, dedupe(`import:cancel:${b}`));
      await answer('Cancelled.');
      return;
    } else if (sub === 'cancel') {
      await clearImportAwaiting(db, record.userId);
      await send(db, {
        chatId, text: 'Import cancelled.', dedupeKey: dedupe('import:cancel'), now: ctx.now,
      });
      await answer('Cancelled.');
      return;
    } else if (sub === 'view' && b) {
      await sendImportBatchView(db, chatId, record, ctx, b, dedupe(`import:view:${b}`));
    } else if (sub === 'apply' && b) {
      const result = await runImportChunk(db, {
        id: b, now: ctx.now, kind: 'apply', superAdminId: ctx.policy?.superAdminId ?? null,
      });
      if (!result.ok) {
        await send(db, {
          chatId,
          text: `Import could not continue: ${escapeHtml(result.error)}.`,
          dedupeKey: dedupe(`import:apply:${b}:error`),
          now: ctx.now,
        });
      } else if (result.busy) {
        await answer('Another tick is running. Try again shortly.');
      } else {
        await appendAudit(db, {
          actorUserId: record.userId,
          action: 'import_apply',
          targetType: 'import',
          targetId: b,
          reason: null,
          details: { applied: result.applied, failed: result.failed, remaining: result.remaining },
          at: ctx.now,
        });
        await logActivity(db, {
          ts: ctx.now, actorId: record.userId, actorRole: record.role,
          kind: 'system', action: 'import_apply', outcome: 'replied',
          reason: `${b} applied ${result.applied} remaining ${result.remaining}`,
        });
        await sendImportResult(db, chatId, record, ctx, b, result, dedupe(`import:apply:${b}`));
        await answer('Applied one chunk.');
      }
    } else if (sub === 'undo-now' && b) {
      const result = await runImportChunk(db, {
        id: b, now: ctx.now, kind: 'undo', superAdminId: ctx.policy?.superAdminId ?? null,
      });
      if (!result.ok) {
        await answer(`Undo could not continue: ${result.error}.`);
      } else if (result.busy) {
        await answer('Another tick is running. Try again shortly.');
      } else {
        await appendAudit(db, {
          actorUserId: record.userId,
          action: 'import_undo',
          targetType: 'import',
          targetId: b,
          reason: null,
          details: { removed: result.removed, remaining: result.remaining },
          at: ctx.now,
        });
        await logActivity(db, {
          ts: ctx.now, actorId: record.userId, actorRole: record.role,
          kind: 'system', action: 'import_undo', outcome: 'replied',
          reason: `${b} removed ${result.removed} remaining ${result.remaining}`,
        });
        await sendImportUndoResult(db, chatId, record, ctx, b, result, dedupe(`import:undo-now:${b}`));
        await answer('Undid one chunk.');
      }
    } else if (sub === 'pause' && b) {
      await pauseImportBatch(db, { id: b });
      await sendImportBatchView(db, chatId, record, ctx, b, dedupe(`import:pause:${b}`));
      await answer('Paused.');
    } else if (sub === 'cancel' && b) {
      await cancelImportBatch(db, { id: b });
      await sendImportBatchView(db, chatId, record, ctx, b, dedupe(`import:cancel:${b}`));
      await answer('Cancelled.');
    } else if (sub === 'retry' && b) {
      const retried = await retryImportFailed(db, { id: b });
      if (!retried.ok) {
        await answer('Retry failed: schema update pending.');
      } else {
        await sendImportBatchView(db, chatId, record, ctx, b, dedupe(`import:retry:${b}`));
        await answer(`Retried ${retried.retried} rows.`);
      }
    } else if (sub === 'undo' && b) {
      await sendConfirm(
        db, chatId, `Undo import ${escapeHtml(b)}? This removes rows created by it.`,
        `import_undo:${b}`, record, ctx, dedupe(`import:undo:${b}`),
      );
    } else {
      await sendImportHome(db, chatId, record, ctx, dedupe('import:home'));
    }
    await answer(undefined);
    return;
  }
  if (section === 'logs') {
    if (record.role !== 'super_admin') {
      await answer('Not allowed.');
      return;
    }
    await sendLogs(db, chatId, record, ctx, a ?? 'all', Number(b) || 1, dedupe(`logs:${a}:${b}`));
    await answer(undefined);
    return;
  }
  if (section === 'usage') {
    if (record.role !== 'super_admin') {
      await answer('Not allowed.');
      return;
    }
    await sendUsage(db, chatId, record, ctx, dedupe('usage'));
    await answer(undefined);
    return;
  }
  if (section === 'lu') {
    if (record.role !== 'super_admin') {
      await answer('Not allowed.');
      return;
    }
    const view = await activityUserView(db, { userId: a });
    await send(db, {
      chatId,
      text: view.text,
      keyboard: [[{ text: 'Back to logs', callback_data: 'ad:logs' }]],
      dedupeKey: dedupe(`lu:${a}`),
      now: ctx.now,
    });
    await answer(undefined);
    return;
  }
  if (section === 'admins') {
    await sendAdminList(db, chatId, record, ctx, dedupe('admins'));
    await answer(undefined);
    return;
  }
  if (section === 'card') {
    await sendAdminCard(db, chatId, record, ctx, Number(a), dedupe(`card:${a}`));
    await answer(undefined);
    return;
  }
  if (section === 'add') {
    if (record.role !== 'super_admin') {
      await answer('Not allowed.');
      return;
    }
    if (a) {
      const result = await addAdmin(db, {
        userId: a,
        permissions: ALL_PERMISSIONS,
        addedBy: record.userId,
        now: ctx.now,
        superAdminId: ctx.policy?.superAdminId ?? null,
        adminIds: ctx.adminIds ?? [],
      });
      if (result.ok) {
        await appendAudit(db, {
          actorUserId: record.userId,
          action: 'add_admin',
          targetType: 'admin',
          targetId: String(result.userId),
          reason: null,
          details: { before: null, after: { permissions: result.permissions } },
          at: ctx.now,
        });
        await answer('Added.');
      } else {
        await answer(result.reason === 'already_admin' ? 'Already an admin.' : `Failed: ${result.reason}`);
      }
      await sendAdminCard(db, chatId, record, ctx, Number(a), dedupe(`add:${a}`));
      return;
    }
    const users = await recentUsers(db, { limit: 6 });
    const rows = users.map((user) => [{
      text: `${user.label} (${user.id})`,
      callback_data: `ad:add:${user.id}`,
    }]);
    rows.push([{ text: 'Back', callback_data: 'ad:admins' }]);
    await send(db, {
      chatId,
      text: `<b>Add admin</b>
Use <code>/admin add &lt;id&gt; [permissions]</code> or tap a known user.
Permissions: ${PERMISSIONS.join(', ')}. The default is all of them.`,
      keyboard: rows,
      dedupeKey: dedupe('add'),
      now: ctx.now,
    });
    await answer(undefined);
    return;
  }
  if (section === 'rm') {
    if (record.role !== 'super_admin') {
      await answer('Not allowed.');
      return;
    }
    const target = await adminRecordFor(db, Number(a), ctx);
    if (!target || target.locked) {
      await answer(!target ? 'Not an admin.' : 'Locked.');
      return;
    }
    await sendConfirm(
      db, chatId, `Remove admin ${target.userId}?`,
      `remove_admin:${target.userId}`, record, ctx, dedupe(`rm:${a}`),
    );
    await answer(undefined);
    return;
  }
  if (section === 'perm') {
    await toggleAdminPermission(db, chatId, record, ctx, Number(a), b, dedupe(`perm:${a}:${b}`));
    await answer('Changed.');
    return;
  }
  await answer('Not available.');
}

async function handleAdminCommand(db, message, parsed, ctx, gate) {
  const { args } = parsed;
  switch (parsed.command) {
    case 'admin':
      await adminManagementCommand(db, message, args, ctx, gate);
      return true;
    case 'help':
      await send(db, {
        chatId: message.chat.id, text: adminHelp(),
        dedupeKey: `cmd:${message.chat.id}:${message.message_id}:help`, now: ctx.now,
      });
      return true;
    case 'members':
      await adminMemberList(db, message, args, ctx);
      return true;
    case 'unlinked': {
      const rows = await listUnlinkedMembers(db);
      const lines = ['<b>Unlinked members</b>', ...(rows.length ? rows.map((row) => `@${escapeHtml(row.username ?? '')} — internal ${row.id}`) : ['None.'])];
      await send(db, { chatId: message.chat.id, text: lines.join('\n'), dedupeKey: `cmd:${message.chat.id}:${message.message_id}:unlinked`, now: ctx.now });
      return true;
    }
    case 'member': {
      const member = await resolveMember(db, args[0]);
      if (!member) {
        await send(db, { chatId: message.chat.id, text: 'Use /member @username|id.', dedupeKey: `cmd:${message.chat.id}:${message.message_id}:member-missing`, now: ctx.now });
      } else {
        await adminMemberView(db, message.chat.id, member, ctx);
      }
      return true;
    }
    case 'addmember':
      await adminAddMember(db, message, parsed, ctx);
      return true;
    case 'remove':
    case 'restore':
      await adminRemove(db, message, args, { ...ctx, remove: parsed.command === 'remove' });
      return true;
    case 'relink':
      await adminRelink(db, message, args, ctx);
      return true;
    case 'editmember':
      await adminEdit(db, message, args, ctx);
      return true;
    case 'erase':
      await adminErase(db, message, args, ctx);
      return true;
    case 'score':
      await adminScore(db, message, args, ctx);
      return true;
    case 'missed':
      await adminMissed(db, message, args, ctx);
      return true;
    case 'addtasks':
      await adminAddTasks(db, message, ctx);
      return true;
    case 'checkdeleted':
      await adminCheckDeleted(db, message, args, ctx);
      return true;
    case 'audit':
      await adminAudit(db, message, args, ctx);
      return true;
    case 'tasks':
      await adminTasks(db, message, args, ctx);
      return true;
    case 'void':
      await adminVoid(db, message, args, ctx);
      return true;
    case 'undo':
      await adminUndo(db, message, args, ctx);
      return true;
    case 'complete':
      await manualCompletion(db, message, args, { ...ctx, remove: false });
      return true;
    case 'uncomplete':
      await manualCompletion(db, message, args, { ...ctx, remove: true });
      return true;
    case 'duplicates':
      await adminDuplicates(db, message, ctx);
      return true;
    case 'override':
      await adminOverride(db, message, args, ctx);
      return true;
    case 'unrecognised':
      await adminUnrecognised(db, message, ctx);
      return true;
    case 'unclassified':
      await adminUnclassified(db, message, ctx);
      return true;
    case 'settings':
      await adminSettings(db, message, ctx);
      return true;
    case 'report':
      await adminReport(db, message, args, ctx);
      return true;
    case 'status':
      await adminStatus(db, message, ctx);
      return true;
    case 'backup':
      await adminBackup(db, message, ctx);
      return true;
    case 'retryfailed':
      await adminRetry(db, message, ctx);
      return true;
    case 'setchat':
      await adminSetChat(db, message, args, ctx);
      return true;
    case 'topics':
      await adminTopics(db, message, ctx);
      return true;
    case 'maptopic':
      await adminMapTopic(db, message, args, ctx);
      return true;
    case 'setters':
      await adminSetters(db, message, args, ctx);
      return true;
    default:
      return false;
  }
}

/** Private-chat commands. Returns true when the message was handled. */
export async function handlePrivateCommand(db, message, ctx) {
  const from = message.from;
  if (!from || typeof message.text !== 'string') return false;
  const parsed = commandOf(message.text);
  if (!parsed) return false;
  // The single gate for every private reply, including the throttle reply.
  const gate = await gateFor(db, {
    userId: from.id, adminIds: ctx.adminIds, policy: ctx.policy,
  });
  const admin = gate.role === 'admin' || gate.role === 'super_admin';
  const memberCommands = new Set(['start', 'score', 'month', 'myid', 'help', 'outstanding']);
  const adminCommands = new Set([
    'admin', 'members', 'unlinked', 'member', 'addmember', 'remove', 'restore',
    'relink', 'editmember', 'erase', 'missed', 'audit', 'tasks', 'void', 'undo',
    'complete', 'uncomplete', 'duplicates', 'override', 'unrecognised', 'unclassified',
    'report', 'settings', 'status', 'backup', 'retryfailed', 'setchat', 'topics', 'maptopic', 'setters',
    'addtasks', 'checkdeleted',
  ]);
  const action = `/${parsed.command}`;
  const baseLog = {
    ts: ctx.now,
    actorId: from.id,
    actorRole: gate.role,
    action,
  };

  if (!admin && adminCommands.has(parsed.command)) {
    // A forged or stale admin command is recorded even when replies are off.
    await logActivity(db, {
      ...baseLog, kind: 'denied', outcome: 'denied', reason: 'no_permission',
    });
    if (!gate.reply) return true;
  } else {
    if (!gate.reply) {
      await logActivity(db, {
        ...baseLog,
        kind: admin ? 'admin_command' : 'member_command',
        outcome: 'silent',
        reason: gate.reason,
      });
      return true;
    }
    if (!admin && memberCommands.has(parsed.command)) {
      if (!(await memberThrottleOk(db, from.id, ctx.now))) {
        await logActivity(db, {
          ...baseLog, kind: 'member_command', outcome: 'throttled', reason: 'throttle',
        });
        await send(db, {
          chatId: message.chat.id,
          text: 'Too many commands. Please wait a minute and try again.',
          dedupeKey: `throttle:${from.id}:${Math.floor(ctx.now / 60)}`,
          now: ctx.now,
        });
        return true;
      }
    }
    await logActivity(db, {
      ...baseLog,
      kind: admin ? 'admin_command' : 'member_command',
      outcome: 'replied',
      reason: gate.reason,
    });
  }

  if (admin && (parsed.command === 'start' || parsed.command === 'menu')) {
    const screen = menuHome(Boolean(ctx.policy?.superAdminId));
    await send(db, {
      chatId: message.chat.id, text: screen.text, keyboard: screen.keyboard,
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:menu`, now: ctx.now,
    });
    return true;
  }
  if (parsed.command === 'start' || parsed.command === 'month') {
    await memberHome(db, message, ctx);
    return true;
  }
  if (parsed.command === 'myid') {
    await send(db, {
      chatId: message.chat.id,
      text: `Your Telegram id is <code>${from.id}</code>.`,
      dedupeKey: `cmd:${message.chat.id}:${message.message_id}:myid`,
      now: ctx.now,
    });
    return true;
  }
  if (parsed.command === 'outstanding') {
    await memberOutstanding(db, message, parsed.args, ctx);
    return true;
  }
  if (parsed.command === 'score') {
    if (admin) {
      const army = await resolveArmy(db, parsed.args[0]);
      if (army) {
        await adminScore(db, message, parsed.args, ctx);
        return true;
      }
    }
    await memberScoreRange(db, message, parsed.args[0], ctx);
    return true;
  }
  if (parsed.command === 'help') {
    if (admin) {
      await send(db, {
        chatId: message.chat.id, text: adminHelp(),
        dedupeKey: `cmd:${message.chat.id}:${message.message_id}:help`, now: ctx.now,
      });
    } else {
      await send(db, {
        chatId: message.chat.id,
        text: 'Commands: /start, /score [range], /outstanding [range] [page], /myid.',
        dedupeKey: `cmd:${message.chat.id}:${message.message_id}:mhelp`,
        now: ctx.now,
      });
    }
    return true;
  }
  if (!admin) {
    if (memberCommands.has(parsed.command)) {
      await memberHome(db, message, ctx);
      return true;
    }
    return false;
  }
  if (!adminCommands.has(parsed.command) && parsed.command !== 'score') return false;
  return handleAdminCommand(db, message, parsed, ctx, gate);
}

/**
 * "/task" in a tracked topic, replying to a setter's message. Adds a missed task.
 * Setters and admins only.
 */
export async function handleGroupTaskCommand(db, message, ctx) {
  if (typeof message.text !== 'string' || !/^\/task(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(message.text.trim())) {
    return false;
  }
  const from = message.from;
  if (!from) return false;
  // A silenced setter still gets no group-command reply. Tracking is separate.
  const gate = await gateFor(db, {
    userId: from.id, adminIds: ctx.adminIds, policy: ctx.policy,
  });
  const baseLog = {
    ts: ctx.now, actorId: from.id, actorRole: gate.role, action: '/task',
  };
  if (!gate.reply) {
    await logActivity(db, {
      ...baseLog, kind: gate.role === 'admin' || gate.role === 'super_admin' ? 'admin_command' : 'member_command',
      outcome: 'silent', reason: gate.reason,
    });
    return true;
  }
  const admin = gate.role === 'admin' || gate.role === 'super_admin';
  if (message.chat.id !== ctx.supergroupChatId) return false;
  if (!admin) {
    const setter = await db.get('SELECT 1 AS ok FROM setters WHERE user_id = ?', [from.id]);
    if (!setter) {
      await logActivity(db, {
        ...baseLog, kind: 'denied', outcome: 'denied', reason: 'not_setter',
      });
      return true;
    }
  }
  await logActivity(db, {
    ...baseLog, kind: admin ? 'admin_command' : 'member_command',
    outcome: 'replied', reason: gate.reason,
  });

  const reply = (text) => send(db, {
    chatId: message.chat.id,
    threadId: message.message_thread_id ?? 0,
    replyTo: message.message_id,
    text,
    dedupeKey: `taskcmd:${message.chat.id}:${message.message_id}:${text.slice(0, 20).replace(/[^a-z0-9]/gi, '')}`,
    now: ctx.now,
  });

  const target = message.reply_to_message;
  if (!target) {
    await reply('Reply to the setter message that was missed.');
    return true;
  }
  if (target.sender_chat) {
    await reply('That message has an anonymous sender, so it cannot be recorded.');
    return true;
  }
  const targetFrom = target.from;
  if (!targetFrom) {
    await reply('That message has no identifiable sender.');
    return true;
  }
  const setter = await db.get('SELECT 1 AS ok FROM setters WHERE user_id = ?', [targetFrom.id]);
  if (!setter) {
    await reply('That message is not from a setter.');
    return true;
  }
  const topicId = target.message_thread_id ?? message.message_thread_id ?? 0;
  const mapping = await db.get(
    'SELECT army_id FROM army_topics WHERE chat_id = ? AND topic_id = ?',
    [ctx.supergroupChatId, topicId],
  );
  if (!mapping) {
    await reply('That message is not in a tracked Army topic.');
    return true;
  }
  const existing = await db.get(
    'SELECT * FROM tasks WHERE chat_id = ? AND message_id = ?',
    [message.chat.id, target.message_id],
  );
  if (existing) {
    await reply(`Already recorded as task #${target.message_id}.`);
    return true;
  }
  const links = extractLinks(target);
  if (links.length === 0) {
    await reply('That message has no link, so it cannot be a task.');
    return true;
  }
  const result = await storeTask(db, {
    chatId: message.chat.id,
    messageId: target.message_id,
    topicId,
    armyId: mapping.army_id,
    setterId: targetFrom.id,
    postedAt: target.date,
    links,
    editedAt: target.edit_date ?? null,
    now: ctx.now,
  });
  await appendAudit(db, {
    actorUserId: from.id,
    action: 'add_task',
    targetType: 'task',
    targetId: `${message.chat.id}:${target.message_id}`,
    reason: 'manual /task',
    details: { army_id: mapping.army_id, type: result.type },
    at: ctx.now,
  });
  const army = await db.get('SELECT name FROM armies WHERE id = ?', [mapping.army_id]);
  await reply(`Recorded task #${target.message_id} for ${escapeHtml(army?.name ?? 'unknown')} Army.`);
  return true;
}

async function editSettingsMessage(db, callback, key, value, ctx) {
  const settings = await currentSettings(db);
  const screen = settingsScreen(settings);
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  if (!chatId || !messageId) return;
  await enqueueOutbox(db, {
    method: 'editMessageText',
    params: {
      chat_id: chatId,
      message_id: messageId,
      text: screen.text,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: screen.keyboard },
    },
    dedupeKey: `settings-edit:${callback.id}`,
    sendAfter: ctx.now,
    now: ctx.now,
  });
}

// ---------------------------------------------------------------------------
// Admin button menu: /start (or /menu) in a private chat with an admin.
//
// Every screen edits the same message in place. Callback data is `k:<screen>`
// and stays well under 64 bytes. The menu only reads data or shows how to type
// a command; the actual changes still go through the existing commands and
// buttons, so their checks and audit entries are unchanged.
//   k:h                      main menu
//   k:s                      scores: choose an Army
//   k:t:<army>               scores: choose a timeframe
//   k:r:<army>:<code>:<page> scores: the table (code m = this month,
//                            p = last month, w = last 7 days)
//   k:g                      member management
//   k:l                      list members: choose an Army
//   k:n:<army>:<page>        list that Army's members
//   k:q                      task management
//   k:u                      how to add a task manually
//   k:a / k:d / k:e          how to add / remove / edit a member

// Free plan: 50 D1 queries and 50 subrequests per invocation. Each new task costs
// about 10 queries and 2 Telegram calls, so only a few are read per message.
const MANUAL_TASKS_PER_RUN = 4;
const MANUAL_LINKS_MAX = 30;

const MENU_SCORE_PAGE = 40;
const MENU_MEMBER_PAGE = 10;

const MENU_MAIN = { text: 'Main menu', callback_data: 'k:h' };

function menuNav(backData) {
  const row = [];
  if (backData) row.push({ text: 'Back', callback_data: backData });
  row.push({ text: 'Main menu', callback_data: 'k:h' });
  return row;
}

function menuHome(adminManagement = true) {
  const rows = [
    [{ text: 'Member scores', callback_data: 'k:s' }],
    [{ text: 'Member management', callback_data: 'k:g' }],
    [{ text: 'Task management', callback_data: 'k:q' }],
  ];
  if (adminManagement) rows.push([{ text: 'Admin management', callback_data: 'ad:home' }]);
  return {
    text: '<b>Admin menu</b>\nChoose what you want to do.',
    keyboard: rows,
  };
}

async function menuArmyScreen(db) {
  const armies = await listArmies(db);
  const rows = armies.map((army) => [{ text: army.name, callback_data: `k:t:${army.id}` }]);
  rows.push([MENU_MAIN]);
  return { text: '<b>Member scores</b>\nChoose an Army.', keyboard: rows };
}

async function menuTimeframeScreen(db, armyId) {
  const army = await db.get('SELECT * FROM armies WHERE id = ?', [armyId]);
  if (!army) return null;
  return {
    text: `<b>${escapeHtml(army.name)} Army</b>\nChoose a timeframe.`,
    keyboard: [
      [{ text: 'This month', callback_data: `k:r:${army.id}:m:1` }],
      [{ text: 'Last month', callback_data: `k:r:${army.id}:p:1` }],
      [{ text: 'Last 7 days', callback_data: `k:r:${army.id}:w:1` }],
      menuNav('k:s'),
    ],
  };
}

function menuRange(code, now) {
  const today = utcDay(now);
  if (code === 'm') return parseRange('this month', now);
  if (code === 'p') {
    const lastDayOfPreviousMonth = addDays(`${today.slice(0, 7)}-01`, -1);
    return parseRange(lastDayOfPreviousMonth.slice(0, 7), now);
  }
  if (code === 'w') {
    const start = addDays(today, -6);
    return { startDay: start, endDayExclusive: addDays(today, 1), label: `last 7 days (${start}..${today})` };
  }
  return null;
}

async function menuScoreScreen(db, armyId, code, page, { settings, now }) {
  const army = await db.get('SELECT * FROM armies WHERE id = ?', [armyId]);
  const range = menuRange(code, now);
  if (!army || !range) return null;
  const rows = rankRows(await getScoreRows(db, {
    armyId: army.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive, settings,
  }));
  const totalPages = Math.max(1, Math.ceil(rows.length / MENU_SCORE_PAGE));
  const current = Math.min(Math.max(1, page), totalPages);
  const slice = rows.slice((current - 1) * MENU_SCORE_PAGE, current * MENU_SCORE_PAGE);
  const title = `${army.name} Army — ${range.label}`;
  const text = rows.length === 0
    ? `<b>${escapeHtml(title)}</b>\nNo members are tracked in this range.`
    : `${scoreTable(slice, title, armyAverage(rows, settings.army_average))}\nMembers: ${rows.length} · Page ${current}/${totalPages}`;
  const keyboardRows = [];
  if (totalPages > 1) {
    const nav = [];
    if (current > 1) nav.push({ text: 'Prev', callback_data: `k:r:${army.id}:${code}:${current - 1}` });
    if (current < totalPages) nav.push({ text: 'Next', callback_data: `k:r:${army.id}:${code}:${current + 1}` });
    keyboardRows.push(nav);
  }
  keyboardRows.push(menuNav(`k:t:${army.id}`));
  return { text, keyboard: keyboardRows };
}

function menuManagementScreen() {
  return {
    text: '<b>Member management</b>',
    keyboard: [
      [{ text: 'List members', callback_data: 'k:l' }],
      [{ text: 'Add member', callback_data: 'k:a' }],
      [{ text: 'Remove member', callback_data: 'k:d' }],
      [{ text: 'Edit member', callback_data: 'k:e' }],
      [MENU_MAIN],
    ],
  };
}

async function menuListArmyScreen(db) {
  const armies = await listArmies(db);
  const rows = armies.map((army) => [{ text: army.name, callback_data: `k:n:${army.id}:1` }]);
  rows.push(menuNav('k:g'));
  return { text: '<b>List members</b>\nChoose an Army.', keyboard: rows };
}

async function menuMemberListScreen(db, armyId, page) {
  const army = await db.get('SELECT * FROM armies WHERE id = ?', [armyId]);
  if (!army) return null;
  const members = (await listMembers(db)).filter((member) => member.army_id === army.id);
  const totalPages = Math.max(1, Math.ceil(members.length / MENU_MEMBER_PAGE));
  const current = Math.min(Math.max(1, page), totalPages);
  const slice = members.slice((current - 1) * MENU_MEMBER_PAGE, current * MENU_MEMBER_PAGE);
  const lines = [`<b>${escapeHtml(army.name)} Army members</b> (${members.length})`];
  const rows = [];
  if (slice.length === 0) lines.push('None yet.');
  for (const member of slice) {
    const linked = member.user_id === null ? 'unlinked' : `id ${member.user_id}`;
    lines.push(
      `${escapeHtml(displayName(member))} — ${escapeHtml(linked)} — ${escapeHtml(member.active_from_day ?? '')}${member.active_to_day ? `..${escapeHtml(member.active_to_day)}` : ''}`,
    );
    rows.push([{ text: displayName(member).slice(0, 40), callback_data: `m:${member.id}` }]);
  }
  lines.push(`Page ${current}/${totalPages}. Tap a name for its card (audit, remove, restore).`);
  lines.push('Unlinked: the Telegram id is not known yet. It links by itself when the person posts in the group or presses Start on the bot.');
  if (totalPages > 1) {
    const nav = [];
    if (current > 1) nav.push({ text: 'Prev', callback_data: `k:n:${army.id}:${current - 1}` });
    if (current < totalPages) nav.push({ text: 'Next', callback_data: `k:n:${army.id}:${current + 1}` });
    rows.push(nav);
  }
  rows.push(menuNav('k:l'));
  return { text: lines.join('\n'), keyboard: rows };
}

function menuTaskScreen() {
  return {
    text: '<b>Task management</b>',
    keyboard: [
      [{ text: 'Add task manually', callback_data: 'k:u' }],
      [MENU_MAIN],
    ],
  };
}

function menuAddTaskScreen() {
  return {
    text: `<b>Add task manually</b>
Use this for a task the bot missed. In the group, open the task message, tap Copy link, and send all the links to me in one message, one per line:
<pre>/addtasks
https://t.me/c/1234567890/12/345
https://t.me/c/1234567890/12/346</pre>
For each link I read the message, work out its Army, setter, time and type, and record it. Tasks already recorded are skipped and listed. I read up to ${MANUAL_TASKS_PER_RUN} new tasks per message: if you sent more, send the same message again for the rest.`,
    keyboard: [menuNav('k:q')],
  };
}

async function menuHowToScreen(db, kind) {
  const armies = (await listArmies(db)).map((army) => army.name).join(', ');
  let text;
  let extra = [];
  if (kind === 'a') {
    text = `<b>Add member</b>
Send one message like this (first line: Army and join day; then one person per line, optional X name after it, up to 8 lines):
<pre>/addmember Persian 2026-12-01
@username1
@username2 theirXname
123456789</pre>
Armies: ${escapeHtml(armies)}.
For a long list, ask for the bulk loader instead.`;
  } else if (kind === 'd') {
    text = `<b>Remove member</b>
Open <b>List members</b>, tap the person, then <b>Remove today</b> (or <b>Restore</b> to undo). Or send:
<pre>/remove @username 2026-12-17</pre>
The day is optional; the default is today. Their past scores stay.`;
    extra = [[{ text: 'List members', callback_data: 'k:l' }]];
  } else {
    text = `<b>Edit member</b>
Send one of these:
<pre>/editmember @username x theirXname
/editmember @username army Turkish
/editmember @username join 2026-12-01</pre>
To link a member to a new Telegram id use /relink @username newId.`;
  }
  return { text, keyboard: [...extra, menuNav('k:g')] };
}

async function menuScreen(db, parts, ctx) {
  const [screen, a, b, c] = parts;
  switch (screen) {
    case 'h': return menuHome(Boolean(ctx.policy?.superAdminId));
    case 's': return menuArmyScreen(db);
    case 't': return menuTimeframeScreen(db, Number(a));
    case 'r': return menuScoreScreen(db, Number(a), b, Number(c) || 1, ctx);
    case 'g': return menuManagementScreen();
    case 'l': return menuListArmyScreen(db);
    case 'n': return menuMemberListScreen(db, Number(a), Number(b) || 1);
    case 'q': return menuTaskScreen();
    case 'u': return menuAddTaskScreen();
    case 'a':
    case 'd':
    case 'e': return menuHowToScreen(db, screen);
    default: return null;
  }
}

async function editMenu(db, callback, screen, ctx) {
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  if (!chatId || !messageId) return;
  const text = screen.text.length > 3900 ? `${screen.text.slice(0, 3860)}\n… (shortened)` : screen.text;
  await enqueueOutbox(db, {
    method: 'editMessageText',
    params: {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: screen.keyboard },
    },
    dedupeKey: `menu-edit:${callback.id}`,
    sendAfter: ctx.now,
    now: ctx.now,
  });
}

/** Handle one callback_query. Every admin action re-checks the clicker. */
export async function handleCallback(db, callback, ctx) {
  const userId = callback.from?.id;
  const data = String(callback.data ?? '');
  // Every callback answer and edit goes through the same gate.
  const gate = await gateFor(db, {
    userId, adminIds: ctx.adminIds, policy: ctx.policy,
  });
  const [action, ...parts] = data.split(':');
  const admin = gate.role === 'admin' || gate.role === 'super_admin';
  const adminActions = new Set(['ad', 'k', 's', 'v', 'u', 'o', 'm', 'a', 'x', 'z', 'c', 'n', 'r']);
  const baseLog = {
    ts: ctx.now,
    actorId: userId ?? null,
    actorRole: gate.role,
    // A button name, never its argument text.
    action: data.split(':').slice(0, 2).join(':'),
  };
  if (!admin && adminActions.has(action)) {
    await logActivity(db, {
      ...baseLog, kind: 'denied', outcome: 'denied', reason: 'no_permission',
    });
  } else {
    await logActivity(db, {
      ...baseLog,
      kind: admin ? 'admin_button' : 'member_button',
      outcome: gate.reply ? 'replied' : 'silent',
      reason: gate.reason,
    });
  }
  if (!gate.reply) return;
  if (!admin) {
    await answerCallback(db, callback.id, 'Not available.', ctx.now);
    return;
  }
  const chatId = callback.message?.chat?.id;

  if (action === 'ad') {
    await handleAdminCallback(db, callback, parts, ctx, gate);
    return;
  }

  if (action === 'k') {
    const screen = await menuScreen(db, parts, ctx);
    if (!screen) {
      await answerCallback(db, callback.id, 'Not available.', ctx.now);
      return;
    }
    await editMenu(db, callback, screen, ctx);
    await answerCallback(db, callback.id, undefined, ctx.now);
    return;
  }

  if (action === 's') {
    const key = SHORT_TO_SETTING[parts[0]];
    const value = parts[1];
    if (!key) {
      await answerCallback(db, callback.id, 'Unknown setting.', ctx.now);
      return;
    }
    let previous = null;
    let beforeSwitches = null;
    try {
      const settings = await currentSettings(db);
      previous = settings[key];
      if (String(settings[key]) === String(value)) {
        await answerCallback(db, callback.id, 'No change.', ctx.now);
        return;
      }
      beforeSwitches = readSwitches(settings);
      await writeSetting(db, key, value);
    } catch {
      await answerCallback(db, callback.id, 'Invalid value.', ctx.now);
      return;
    }
    if (beforeSwitches && key.startsWith('silent_')) {
      const afterSwitches = { ...beforeSwitches };
      if (key === 'silent_members') afterSwitches.members = value === 'true';
      if (key === 'silent_admins') afterSwitches.admins = value === 'true';
      if (key === 'silent_everyone') afterSwitches.everyone = value === 'true';
      const newlyMembers = (afterSwitches.members || afterSwitches.everyone)
        && !(beforeSwitches.members || beforeSwitches.everyone);
      const newlyAdmins = (afterSwitches.admins || afterSwitches.everyone)
        && !(beforeSwitches.admins || beforeSwitches.everyone);
      if (newlyMembers || newlyAdmins) {
        await purgeSilencedOutbox(db, {
          members: newlyMembers,
          admins: newlyAdmins,
          superAdminId: ctx.policy?.superAdminId ?? null,
          adminIds: ctx.adminIds ?? [],
        });
      }
    }
    await appendAudit(db, {
      actorUserId: userId, action: 'change_setting', targetType: 'setting',
      targetId: key, reason: null,
      details: { before: previous, after: value }, at: ctx.now,
    });
    await editSettingsMessage(db, callback, key, value, ctx);
    await answerCallback(db, callback.id, `${key} = ${value}`, ctx.now);
    return;
  }

  if (action === 'v' || action === 'u') {
    const taskChat = Number(parts[0]);
    const taskMessage = Number(parts[1]);
    const task = await db.get('SELECT * FROM tasks WHERE chat_id = ? AND message_id = ?', [taskChat, taskMessage]);
    if (!task) {
      await answerCallback(db, callback.id, 'Task not found.', ctx.now);
      return;
    }
    if (action === 'v' && task.voided_at === null) {
      await voidTask(db, {
        chatId: taskChat, messageId: taskMessage, actorUserId: userId,
        reason: 'button void', now: ctx.now,
      });
      await answerCallback(db, callback.id, 'Voided.', ctx.now);
    } else if (action === 'u' && task.voided_at !== null) {
      await undoVoidTask(db, {
        chatId: taskChat, messageId: taskMessage, actorUserId: userId,
        reason: 'button undo', now: ctx.now,
      });
      await answerCallback(db, callback.id, 'Undone.', ctx.now);
    } else {
      await answerCallback(db, callback.id, 'No change.', ctx.now);
    }
    await reconcileNoticesForTask(db, {
      task: { chat_id: taskChat, message_id: taskMessage }, settings: ctx.settings, now: ctx.now,
    });
    return;
  }

  if (action === 'o') {
    const replyChat = Number(parts[0]);
    const replyMessage = Number(parts[1]);
    await addDuplicateOverride(db, {
      replyChatId: replyChat, replyMessageId: replyMessage, actorUserId: userId,
      reason: 'button override', now: ctx.now,
    });
    await reconcileReplyNotice(db, {
      chatId: replyChat, messageId: replyMessage, settings: ctx.settings, now: ctx.now,
    });
    await answerCallback(db, callback.id, 'Override saved.', ctx.now);
    return;
  }

  if (action === 'm') {
    const member = await findMemberById(db, Number(parts[0]));
    if (member && chatId) await adminMemberView(db, chatId, member, ctx);
    await answerCallback(db, callback.id, member ? 'Member.' : 'Not found.', ctx.now);
    return;
  }

  if (action === 'a') {
    const member = await findMemberById(db, Number(parts[0]));
    if (member && chatId) {
      const range = parseRange('this month', ctx.now);
      const rows = await getMemberAudit(db, {
        memberId: member.id, startDay: range.startDay, endDayExclusive: range.endDayExclusive,
        settings: ctx.settings,
      });
      await send(db, {
        chatId, text: auditText(member, rows, range, 1),
        dedupeKey: `audit-cb:${chatId}:${member.id}:${range.label}`, now: ctx.now,
      });
    }
    await answerCallback(db, callback.id, 'Audit.', ctx.now);
    return;
  }

  if (action === 'x' || action === 'z') {
    const member = await findMemberById(db, Number(parts[0]));
    if (member) {
      if (action === 'x') {
        await removeMember(db, {
          memberId: member.id, day: utcDay(ctx.now), actorUserId: userId,
          now: ctx.now, reason: 'button remove',
        });
        await answerCallback(db, callback.id, 'Removed today.', ctx.now);
      } else {
        await restoreMember(db, {
          memberId: member.id, actorUserId: userId, now: ctx.now, reason: 'button restore',
        });
        await answerCallback(db, callback.id, 'Restored.', ctx.now);
      }
    } else {
      await answerCallback(db, callback.id, 'Not found.', ctx.now);
    }
    return;
  }

  if (action === 'c' || action === 'n') {
    const taskChat = Number(parts[0]);
    const taskMessage = Number(parts[1]);
    const member = await findMemberById(db, Number(parts[2]));
    if (!member) {
      await answerCallback(db, callback.id, 'Member not found.', ctx.now);
      return;
    }
    if (action === 'c') {
      await addManualCompletion(db, {
        taskChatId: taskChat, taskMessageId: taskMessage, memberId: member.id,
        actorUserId: userId, reason: 'button manual completion', now: ctx.now,
      });
      await answerCallback(db, callback.id, 'Completion added.', ctx.now);
    } else {
      await removeManualCompletion(db, {
        taskChatId: taskChat, taskMessageId: taskMessage, memberId: member.id,
        actorUserId: userId, reason: 'button manual remove', now: ctx.now,
      });
      await answerCallback(db, callback.id, 'Completion removed.', ctx.now);
    }
    return;
  }

  if (action === 'r' && parts[0] === 'retry') {
    let result;
    try {
      result = await ctx.retryFailed({ limit: 5 });
    } catch {
      result = { tried: 0, succeeded: 0, failed: 0 };
    }
    await answerCallback(db, callback.id, `${result.succeeded}/${result.tried} recovered.`, ctx.now);
    return;
  }

  await answerCallback(db, callback.id, 'Unknown action.', ctx.now);
}

export { memberHome, adminStatus, settingsScreen };
