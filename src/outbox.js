// Outbox: every outgoing message is queued and drained by the cron.
//
// A row is never deleted because of a send error. 429 Retry-After is obeyed, a
// permanent error keeps a backoff and stays visible to /status, and notices are
// only marked sent after Telegram accepted them.

export async function enqueueOutbox(db, {
  method = 'sendMessage',
  params,
  dedupeKey = null,
  noticeReplyChatId = null,
  noticeReplyMessageId = null,
  noticeKind = null,
  sendAfter,
  now,
}) {
  const result = await db.run(
    `INSERT INTO outbox
      (method, params_json, dedupe_key, notice_reply_chat_id, notice_reply_message_id,
       notice_kind, send_after, attempts, last_error, sent_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?)
     ON CONFLICT(dedupe_key) DO NOTHING`,
    [
      method,
      JSON.stringify(params),
      dedupeKey,
      noticeReplyChatId,
      noticeReplyMessageId,
      noticeKind,
      sendAfter ?? now,
      now,
    ],
  );
  return result.changes > 0;
}

/** Queue the same text to every admin, with a per-admin dedupe key. */
export async function enqueueAdminMessages(db, adminIds, text, {
  dedupePrefix, now, parseMode = 'HTML', keyboard = null,
}) {
  let queued = 0;
  for (const adminId of adminIds) {
    const params = { chat_id: adminId, text, parse_mode: parseMode };
    if (keyboard && keyboard.length) params.reply_markup = { inline_keyboard: keyboard };
    const inserted = await enqueueOutbox(db, {
      method: 'sendMessage',
      params,
      dedupeKey: `${dedupePrefix}:${adminId}`,
      sendAfter: now,
      now,
    });
    if (inserted) queued += 1;
  }
  return queued;
}

export async function countUnsentOutbox(db) {
  const row = await db.get('SELECT COUNT(*) AS count FROM outbox WHERE sent_at IS NULL');
  return Number(row?.count ?? 0);
}

function retryAfterSeconds(response, attempts) {
  if (response.errorCode === 429) {
    return Math.max(1, Number(response.retryAfter ?? 60));
  }
  if (response.errorCode === 403 || response.missingToken) return 3600;
  return Math.min(3600, 30 * 2 ** Math.min(attempts, 6));
}

/**
 * Send due outbox rows in order. `sleep` is injectable so tests do not wait.
 * Returns {sent, failed, retried}.
 */
export async function drainOutbox(db, {
  telegram,
  now,
  budget = 10,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  immediateOnly = false,
}) {
  const filter = immediateOnly
    ? "AND notice_kind IS NULL AND method <> 'backup'"
    : '';
  const rows = await db.all(
    `SELECT * FROM outbox
     WHERE sent_at IS NULL AND send_after <= ? ${filter}
     ORDER BY send_after, id
     LIMIT ?`,
    [now, budget],
  );
  let sent = 0;
  let failed = 0;
  let retried = 0;
  let suppressed = 0;
  let processed = 0;

  // Master switch. When it is off, nothing may reach a group or topic. Telegram
  // group and supergroup chat ids are negative; people (admins, setters) are
  // positive, so direct messages and backups still go out.
  const chatSwitch = await db.get(
    "SELECT value FROM settings WHERE key = 'chat_messages_enabled'",
  );
  const chatMessagesOff = chatSwitch?.value === 'false';

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (chatMessagesOff && row.method !== 'backup') {
      let target = null;
      try {
        target = Number(JSON.parse(row.params_json)?.chat_id);
      } catch {
        target = null;
      }
      if (Number.isFinite(target) && target < 0) {
        // Finished without sending, so it is never sent later when the switch
        // is turned back on. The notice row is left alone: no message exists.
        await db.run(
          `UPDATE outbox SET sent_at = ?, last_error = 'chat_messages_off' WHERE id = ?`,
          [now, row.id],
        );
        suppressed += 1;
        continue;
      }
    }
    if (processed > 0) await sleep(1000);
    processed += 1;
    let params;
    try {
      params = JSON.parse(row.params_json);
    } catch {
      await db.run(
        `UPDATE outbox SET attempts = attempts + 1, last_error = 'bad_payload',
                           send_after = ? WHERE id = ?`,
        [now + 3600, row.id],
      );
      failed += 1;
      continue;
    }

    let response;
    try {
      if (row.method === 'backup') {
        const { sendBackup } = await import('./backup.js');
        response = await sendBackup(db, telegram, {
          chatId: Number(params.chat_id),
          now,
        });
      } else if (row.method === 'export_csv') {
        const { sendMembersCsv } = await import('./export.js');
        response = await sendMembersCsv(db, telegram, {
          chatId: Number(params.chat_id),
          now,
        });
      } else {
        response = await telegram.call(row.method, params);
      }
    } catch {
      await db.run(
        `UPDATE outbox SET attempts = attempts + 1, last_error = 'network',
                           send_after = ? WHERE id = ?`,
        [now + 60, row.id],
      );
      retried += 1;
      continue;
    }

    if (response.ok) {
      const statements = [{
        sql: `UPDATE outbox SET attempts = attempts + 1, last_error = NULL, sent_at = ?
              WHERE id = ?`,
        params: [now, row.id],
      }];
      if (row.notice_reply_chat_id !== null && row.notice_reply_message_id !== null) {
        const noticeMessageId = Number(response.result?.message_id ?? 0) || null;
        if (row.method === 'sendMessage') {
          statements.push({
            sql: `UPDATE notices
                  SET notice_chat_id = ?, notice_message_id = ?, status = COALESCE(?, status),
                      updated_at = ?
                  WHERE reply_chat_id = ? AND reply_message_id = ?`,
            params: [
              Number(response.result?.chat?.id ?? params.chat_id ?? 0) || null,
              noticeMessageId,
              row.notice_kind,
              now,
              row.notice_reply_chat_id,
              row.notice_reply_message_id,
            ],
          });
        } else {
          statements.push({
            sql: `UPDATE notices
                  SET status = COALESCE(?, status), updated_at = ?
                  WHERE reply_chat_id = ? AND reply_message_id = ?`,
            params: [row.notice_kind, now, row.notice_reply_chat_id, row.notice_reply_message_id],
          });
        }
      }
      await db.batch(statements);
      sent += 1;
      continue;
    }

    const attempts = Number(row.attempts ?? 0) + 1;
    const wait = retryAfterSeconds(response, attempts);
    await db.run(
      `UPDATE outbox SET attempts = ?, last_error = ?, send_after = ? WHERE id = ?`,
      [attempts, String(response.errorCode ?? 0), now + wait, row.id],
    );
    retried += 1;
    if (response.errorCode === 429) break;
  }
  return { sent, failed, retried, suppressed };
}
