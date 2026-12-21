// Roles, the single silent-mode gate and the activity log.
//
// One explicit policy object is built by the webhook entry point and threaded
// through processUpdate to every direct-reply entry point. Nothing here reads a
// global switch: a caller either passes its ctx.policy or gets the documented
// fail-safe (members silent, admins on).
//
// Everything tolerates a database where migration 0004 has not run yet: the
// bootstrap env admins and the super admin still work, admin screens say the
// schema update is pending and logging is skipped.

export const SCHEMA_PENDING = 'schema update pending';

/** A positive integer Telegram user id, or null. */
export function parseSuperAdminId(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** super_admin, admin, member or other. Never throws on a missing 0004 table. */
export async function resolveRole(db, userId, { superAdminId = null, adminIds = [] } = {}) {
  const id = Number(userId);
  if (superAdminId && id === Number(superAdminId)) return 'super_admin';
  if ((adminIds ?? []).map(Number).includes(id)) return 'admin';
  try {
    const row = await db.get('SELECT role FROM admins WHERE user_id = ?', [id]);
    if (row && row.role === 'admin') return 'admin';
  } catch {
    // No admins table yet: bootstrap admins above are enough.
  }
  try {
    const row = await db.get('SELECT 1 AS ok FROM members WHERE user_id = ?', [id]);
    if (row) return 'member';
  } catch {
    // No members table: "other" still follows the members switch.
  }
  return 'other';
}

/**
 * The three silent-mode switches. `settings === null` means the read failed:
 * members stay silent and admins keep replies, which is the safer failure.
 */
export function readSwitches(settings) {
  if (!settings) {
    return {
      members: true, admins: false, everyone: false, failed: true,
    };
  }
  return {
    members: settings.silent_members !== false,
    admins: settings.silent_admins === true,
    everyone: settings.silent_everyone === true,
    failed: false,
  };
}

/**
 * The single decision for one direct response.
 *
 * - FORCE_REPLIES always wins.
 * - The super admin is never silenced.
 * - With SUPER_ADMIN_ID missing or invalid admins are never silenced.
 * - An unreadable settings row keeps members silent and admins on.
 */
export function decideReply({
  role, switches = {}, force = false, superAdminId = null,
}) {
  if (force) return { reply: true, reason: 'force_replies' };
  if (role === 'super_admin') return { reply: true, reason: 'super_admin_always' };
  const isAdminRole = role === 'admin';
  if (parseSuperAdminId(superAdminId) === null && isAdminRole) {
    return { reply: true, reason: 'super_admin_missing_admin_on' };
  }
  if (switches.failed) {
    return isAdminRole
      ? { reply: true, reason: 'settings_unreadable_admin_on' }
      : { reply: false, reason: 'settings_unreadable_member_silent' };
  }
  if (switches.everyone) return { reply: false, reason: 'everyone_switch_on' };
  if (isAdminRole) {
    return switches.admins
      ? { reply: false, reason: 'admins_switch_on' }
      : { reply: true, reason: 'admins_default_on' };
  }
  return switches.members
    ? { reply: false, reason: 'members_switch_on' }
    : { reply: true, reason: 'members_default_on' };
}

/** The env half of the policy. The webhook adds the switch half. */
export function policyFromEnv(env = {}) {
  return {
    superAdminId: parseSuperAdminId(env.SUPER_ADMIN_ID),
    forceReplies: String(env.FORCE_REPLIES ?? '').trim() === '1',
  };
}

/** Build the one policy object once, at the webhook boundary. */
export function buildPolicy({
  superAdminId = null, forceReplies = false, settings = null, settingsFailed = false,
} = {}) {
  return {
    superAdminId: parseSuperAdminId(superAdminId),
    forceReplies: forceReplies === true,
    switches: settingsFailed || !settings ? readSwitches(null) : readSwitches(settings),
  };
}

/**
 * Resolve a user's role and the reply decision. A missing policy is treated as
 * an unreadable settings row, never as "everyone is allowed".
 */
export async function gateFor(db, {
  userId, adminIds = [], policy = null,
}) {
  const effective = policy ?? buildPolicy({ settingsFailed: true });
  const role = await resolveRole(db, userId, {
    superAdminId: effective.superAdminId,
    adminIds,
  });
  const decision = decideReply({
    role,
    switches: effective.switches,
    force: effective.forceReplies,
    superAdminId: effective.superAdminId,
  });
  return {
    role,
    switches: effective.switches,
    ...decision,
  };
}

const KINDS = new Set([
  'member_command', 'member_button', 'admin_command', 'admin_button',
  'admin_change', 'denied', 'system',
]);
const OUTCOMES = new Set(['replied', 'silent', 'throttled', 'denied', 'error']);

/**
 * One activity_log insert per event. Never throws, never stores message text.
 * Returns false when the table is missing or the insert failed.
 */
export async function logActivity(db, entry = {}) {
  try {
    const kind = KINDS.has(entry.kind) ? entry.kind : 'system';
    const outcome = OUTCOMES.has(entry.outcome) ? entry.outcome : 'error';
    await db.run(
      `INSERT INTO activity_log
         (ts, actor_id, actor_role, kind, action, target, outcome, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(entry.ts ?? Math.floor(Date.now() / 1000)),
        entry.actorId ?? null,
        entry.actorRole ?? null,
        kind,
        String(entry.action ?? '').slice(0, 80),
        String(entry.target ?? '').slice(0, 80),
        outcome,
        String(entry.reason ?? '').slice(0, 80),
      ],
    );
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Admin list, permissions, confirm tokens, sync status and diagnostics.
// ---------------------------------------------------------------------------

export const PERMISSIONS = ['scores', 'members', 'tasks', 'data', 'settings'];
export const ALL_PERMISSIONS = PERMISSIONS.join(',');
const PERMISSION_SET = new Set(PERMISSIONS);

/** Positive Telegram user id or null. Channels and negative ids are rejected. */
export function parseAdminId(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function normalizePermissions(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[,\s]+/);
  const wanted = new Set(raw.map((item) => String(item).trim().toLowerCase()).filter(Boolean));
  if (wanted.has('all') || wanted.has('*')) return ALL_PERMISSIONS;
  return PERMISSIONS.filter((permission) => wanted.has(permission)).join(',');
}

export function hasPermission(record, permission) {
  if (!record) return false;
  if (record.role === 'super_admin') return true;
  return normalizePermissions(record.permissions).split(',').includes(permission);
}

/** The admin record for one user: env super admin, env bootstrap or bot-added. */
export async function adminRecord(db, userId, {
  superAdminId = null, adminIds = [],
} = {}) {
  const id = parseAdminId(userId);
  if (!id) return null;
  if (superAdminId && id === Number(superAdminId)) {
    return {
      userId: id, role: 'super_admin', source: 'env', permissions: ALL_PERMISSIONS, locked: true,
    };
  }
  if ((adminIds ?? []).map(Number).includes(id)) {
    return {
      userId: id, role: 'admin', source: 'env bootstrap', permissions: ALL_PERMISSIONS, locked: true,
    };
  }
  try {
    const row = await db.get(
      'SELECT user_id, role, permissions, added_by, added_at FROM admins WHERE user_id = ?',
      [id],
    );
    if (!row || row.role !== 'admin') return null;
    return {
      userId: Number(row.user_id),
      role: 'admin',
      source: 'bot-added',
      permissions: normalizePermissions(row.permissions),
      locked: false,
      addedBy: row.added_by ?? null,
      addedAt: row.added_at ?? null,
    };
  } catch {
    return null;
  }
}

/** Every admin, env first. `schemaPending` is true when the admins table is absent. */
export async function listAdmins(db, { superAdminId = null, adminIds = [] } = {}) {
  const rows = [];
  const seen = new Set();
  if (superAdminId) {
    const record = await adminRecord(db, superAdminId, { superAdminId, adminIds });
    if (record) {
      rows.push(record);
      seen.add(record.userId);
    }
  }
  for (const id of adminIds ?? []) {
    const number = Number(id);
    if (!Number.isSafeInteger(number) || seen.has(number)) continue;
    const record = await adminRecord(db, number, { superAdminId, adminIds });
    if (record) {
      rows.push(record);
      seen.add(number);
    }
  }
  let schemaPending = false;
  try {
    const dbRows = await db.all(
      'SELECT user_id, role, permissions, added_by, added_at FROM admins ORDER BY added_at, user_id',
    );
    for (const row of dbRows) {
      const number = Number(row.user_id);
      if (seen.has(number) || row.role !== 'admin') continue;
      rows.push({
        userId: number,
        role: 'admin',
        source: 'bot-added',
        permissions: normalizePermissions(row.permissions),
        locked: false,
        addedBy: row.added_by ?? null,
        addedAt: row.added_at ?? null,
      });
      seen.add(number);
    }
  } catch {
    schemaPending = true;
  }
  return { rows, schemaPending };
}

export async function addAdmin(db, {
  userId, permissions = ALL_PERMISSIONS, addedBy = null, now,
  superAdminId = null, adminIds = [],
}) {
  const id = parseAdminId(userId);
  if (!id) return { ok: false, reason: 'invalid_id' };
  if (superAdminId && id === Number(superAdminId)) return { ok: false, reason: 'locked' };
  if ((adminIds ?? []).map(Number).includes(id)) return { ok: false, reason: 'locked' };
  const perms = permissions === undefined ? ALL_PERMISSIONS : normalizePermissions(permissions);
  try {
    const existing = await db.get('SELECT 1 AS ok FROM admins WHERE user_id = ?', [id]);
    if (existing) return { ok: false, reason: 'already_admin' };
    await db.run(
      `INSERT INTO admins (user_id, role, permissions, added_by, added_at)
       VALUES (?, 'admin', ?, ?, ?)`,
      [id, perms, addedBy, Number(now ?? Math.floor(Date.now() / 1000))],
    );
    return { ok: true, userId: id, permissions: perms };
  } catch {
    return { ok: false, reason: SCHEMA_PENDING };
  }
}

export async function removeAdmin(db, {
  userId, superAdminId = null, adminIds = [],
}) {
  const id = parseAdminId(userId);
  if (!id) return { ok: false, reason: 'invalid_id' };
  if (superAdminId && id === Number(superAdminId)) return { ok: false, reason: 'locked' };
  if ((adminIds ?? []).map(Number).includes(id)) return { ok: false, reason: 'locked' };
  try {
    const result = await db.run('DELETE FROM admins WHERE user_id = ?', [id]);
    if (Number(result?.changes ?? 0) === 0) return { ok: false, reason: 'not_found' };
    return { ok: true, userId: id };
  } catch {
    return { ok: false, reason: SCHEMA_PENDING };
  }
}

export async function setAdminPermissions(db, {
  userId, permissions, superAdminId = null, adminIds = [],
}) {
  const id = parseAdminId(userId);
  if (!id) return { ok: false, reason: 'invalid_id' };
  if (superAdminId && id === Number(superAdminId)) return { ok: false, reason: 'locked' };
  if ((adminIds ?? []).map(Number).includes(id)) return { ok: false, reason: 'locked' };
  const perms = normalizePermissions(permissions);
  try {
    const result = await db.run(
      'UPDATE admins SET permissions = ? WHERE user_id = ?',
      [perms, id],
    );
    if (Number(result?.changes ?? 0) === 0) return { ok: false, reason: 'not_found' };
    return { ok: true, userId: id, permissions: perms };
  } catch {
    return { ok: false, reason: SCHEMA_PENDING };
  }
}

/** Users who already have a known Telegram id, for the add-admin picker. */
export async function recentUsers(db, { limit = 8 } = {}) {
  const rows = [];
  const seen = new Set();
  try {
    const members = await db.all(
      'SELECT user_id, username FROM members WHERE user_id IS NOT NULL ORDER BY id DESC LIMIT ?',
      [Math.max(1, Math.min(20, Number(limit) || 8))],
    );
    for (const row of members) {
      const id = Number(row.user_id);
      if (!seen.has(id)) {
        seen.add(id);
        rows.push({ id, label: row.username ? `@${row.username}` : String(id) });
      }
    }
  } catch {
    // No members table: no picker entries.
  }
  try {
    const setters = await db.all(
      'SELECT user_id FROM setters ORDER BY added_at DESC LIMIT ?',
      [Math.max(1, Math.min(20, Number(limit) || 8))],
    );
    for (const row of setters) {
      const id = Number(row.user_id);
      if (!seen.has(id)) {
        seen.add(id);
        rows.push({ id, label: String(id) });
      }
    }
  } catch {
    // No setters table: no picker entries.
  }
  return rows.slice(0, Math.max(1, Math.min(20, Number(limit) || 8)));
}

export function newConfirmId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid.replace(/-/g, '').slice(0, 24);
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export async function newConfirm(db, {
  userId, action, target = null, now, ttlSeconds = 300, id = null,
}) {
  const token = id ?? newConfirmId();
  const at = Number(now ?? Math.floor(Date.now() / 1000));
  try {
    await db.run(
      `INSERT INTO admin_confirms
         (id, user_id, action, target, created_at, expires_at, used)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      [token, parseAdminId(userId), String(action), target ?? null, at, at + ttlSeconds],
    );
    return { ok: true, id: token, expiresAt: at + ttlSeconds };
  } catch {
    return { ok: false, reason: SCHEMA_PENDING };
  }
}

export async function takeConfirm(db, { id, userId, now }) {
  const at = Number(now ?? Math.floor(Date.now() / 1000));
  try {
    const row = await db.get('SELECT * FROM admin_confirms WHERE id = ?', [String(id)]);
    if (!row) return { ok: false, reason: 'not_found' };
    if (Number(row.user_id) !== Number(userId)) return { ok: false, reason: 'not_yours' };
    if (Number(row.used) === 1) return { ok: false, reason: 'used' };
    if (Number(row.expires_at) < at) return { ok: false, reason: 'expired' };
    const result = await db.run(
      'UPDATE admin_confirms SET used = 1 WHERE id = ? AND used = 0',
      [String(id)],
    );
    if (Number(result?.changes ?? 0) !== 1) return { ok: false, reason: 'used' };
    return { ok: true, action: row.action, target: row.target };
  } catch {
    return { ok: false, reason: SCHEMA_PENDING };
  }
}

function shortTime(seconds) {
  const value = Number(seconds ?? 0);
  if (!value) return 'never';
  return new Date(value * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * Read-only sync status. It never assumes a newer column exists: failed_updates
 * is read through received_at, and missing 0004 tables are reported as pending.
 */
export async function syncStatus(db, {
  now = Math.floor(Date.now() / 1000), telegram = null,
} = {}) {
  const safeGet = async (sql, params = []) => {
    try {
      return await db.get(sql, params);
    } catch {
      return null;
    }
  };
  const safeAll = async (sql, params = []) => {
    try {
      return await db.all(sql, params);
    } catch {
      return null;
    }
  };

  const failedRow = await safeGet(
    'SELECT COUNT(*) AS n FROM failed_updates WHERE resolved_at IS NULL',
  );
  const failed = failedRow ? Number(failedRow.n ?? 0) : null;
  const failedLast = await safeGet(
    `SELECT last_error, received_at FROM failed_updates
     WHERE resolved_at IS NULL ORDER BY id DESC LIMIT 1`,
  );
  const outboxRow = await safeGet(
    'SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL',
  );
  const outbox = outboxRow ? Number(outboxRow.n ?? 0) : null;
  const digestRow = await safeGet(
    "SELECT value FROM bot_state WHERE key = 'last_digest_at'",
  );
  const lastUpdateRow = await safeGet(
    "SELECT value FROM bot_state WHERE key = 'last_update_at'",
  );
  const audit = await safeAll(
    'SELECT at, actor_user_id, action FROM audit_log ORDER BY id DESC LIMIT 3',
  );
  const tableExists = async (name) => Boolean(await safeGet(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [name],
  ));
  const importTable = await tableExists('import_batches');
  const importRow = importTable
    ? await safeGet(
      `SELECT created_at, status, source FROM import_batches
       ORDER BY created_at DESC LIMIT 1`,
    )
    : null;
  const schemaPending = [];
  if (!importTable) schemaPending.push('import_batches');
  if (audit === null) schemaPending.push('audit_log');
  if (!(await tableExists('admins'))) schemaPending.push('admins');
  if (!(await tableExists('activity_log'))) schemaPending.push('activity_log');

  let webhook = {
    known: false, pending: null, error: false, text: 'not checked',
  };
  if (telegram?.call) {
    try {
      const info = await telegram.call('getWebhookInfo', {});
      if (info.ok) {
        const pending = Number(info.result?.pending_update_count ?? 0);
        const lastErrorAt = Number(info.result?.last_error_date ?? 0);
        const error = lastErrorAt > 0 && lastErrorAt > Number(now) - 3600;
        webhook = {
          known: true,
          pending,
          error,
          text: `pending ${pending}, last error ${error ? 'set' : 'none'} in the last hour`,
        };
      } else {
        webhook = {
          known: false, pending: null, error: false, text: `unavailable (${info.errorCode ?? 0})`,
        };
      }
    } catch {
      webhook = {
        known: false, pending: null, error: false, text: 'unavailable',
      };
    }
  } else {
    webhook.text = `not checked (last update ${shortTime(lastUpdateRow?.value)})`;
  }

  const ok = failed === 0
    && outbox === 0
    && !(webhook.known && webhook.error)
    && schemaPending.length === 0;
  let recent;
  if (audit === null) {
    recent = 'schema update pending';
  } else if (audit.length === 0) {
    recent = 'none';
  } else {
    recent = audit.map((row) => `${shortTime(row.at)} ${row.action} by ${row.actor_user_id ?? '?'}`).join('\n  ');
  }
  const lines = [
    `<b>Sync status</b> — ${ok ? 'up to date' : 'NOT up to date'}`,
    `<pre>Failed updates: ${failed ?? '?'}${failedLast?.last_error ? ` (last: ${escapeText(failedLast.last_error)})` : ''}
Outbox pending: ${outbox ?? '?'}
Webhook: ${escapeText(webhook.text)}
Last digest: ${shortTime(digestRow?.value)}
Last update: ${shortTime(lastUpdateRow?.value)}
Last import: ${importRow ? `${escapeText(importRow.status ?? '?')} ${shortTime(importRow.created_at)} (${escapeText(importRow.source ?? '?')})` : (schemaPending.includes('import_batches') ? 'schema update pending' : 'none yet')}
Schema: ${schemaPending.length === 0 ? '0004 present' : `schema update pending: ${schemaPending.join(', ')}`}

Rule: 0 failed updates, 0 unsent outbox rows,
no webhook error, 0004 schema present.

Recent changes: ${recent}</pre>`,
  ];
  return {
    ok, text: lines.join('\n'), failed, outbox, webhook, schemaPending,
  };
}

function escapeText(value) {
  return String(value ?? '').replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]));
}

/** "Why am I silent?" for the current user, with the rule that decided it. */
export function diagnosticsText({ gate, policy = null, settings = null } = {}) {
  const switches = policy?.switches ?? readSwitches(settings);
  const lines = [
    '<b>Why am I silent?</b>',
    `<pre>Role: ${escapeText(gate?.role ?? 'unknown')}
Reply now: ${gate?.reply ? 'yes' : 'no'}
Reason: ${escapeText(gate?.reason ?? 'unknown')}
SUPER_ADMIN_ID: ${policy?.superAdminId ? 'configured' : 'not set or invalid'}
FORCE_REPLIES: ${policy?.forceReplies ? 'on' : 'off'}
Settings read: ${switches.failed ? 'FAILED (members silent, admins on)' : 'ok'}
silent_members: ${switches.members ? 'on' : 'off'}
silent_admins: ${switches.admins ? 'on' : 'off'}
silent_everyone: ${switches.everyone ? 'on' : 'off'}
trial_mode: ${settings?.trial_mode ? 'on' : 'off'}

Rule order:
1 FORCE_REPLIES
2 super admin
3 missing SUPER_ADMIN_ID (admins reply)
4 unreadable settings (members silent)
5 everyone, then admins, then members

The super admin is never silenced.
Env values are never printed.</pre>`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Activity log views (super admin only; the UI enforces that).
// ---------------------------------------------------------------------------

const LOG_FILTERS = {
  all: '',
  members: "WHERE kind LIKE 'member%'",
  admins: "WHERE kind LIKE 'admin%'",
  denied: "WHERE outcome = 'denied'",
  silenced: "WHERE outcome = 'silent'",
};

export function logFilterLabel(filter) {
  return Object.prototype.hasOwnProperty.call(LOG_FILTERS, filter) ? filter : 'all';
}

function logTime(value) {
  const seconds = Number(value ?? 0);
  if (!seconds) return 'never';
  return new Date(seconds * 1000).toISOString().slice(5, 16).replace('T', ' ');
}

/** One page of activity. Ids, role, action, outcome and reason only. */
export async function activityView(db, {
  filter = 'all', page = 1, pageSize = 10,
} = {}) {
  const selected = logFilterLabel(filter);
  const where = LOG_FILTERS[selected];
  const size = Math.max(1, Math.min(12, Number(pageSize) || 10));
  try {
    const count = await db.get(`SELECT COUNT(*) AS n FROM activity_log ${where}`);
    const total = Number(count?.n ?? 0);
    const pages = Math.max(1, Math.ceil(total / size));
    const current = Math.min(Math.max(1, Number(page) || 1), pages);
    const rows = await db.all(
      `SELECT ts, actor_id, actor_role, kind, action, outcome, reason
       FROM activity_log ${where}
       ORDER BY id DESC LIMIT ? OFFSET ?`,
      [size, (current - 1) * size],
    );
    const body = [];
    if (rows.length === 0) {
      body.push('No entries.');
    } else {
      for (const row of rows) {
        body.push(`${logTime(row.ts)}  ${row.actor_role ?? '?'} ${row.actor_id ?? '?'}`);
        body.push(`  ${[row.kind, row.action, row.outcome, row.reason].filter(Boolean).join(' · ')}`);
      }
    }
    body.push('', `Page ${current}/${pages} · ${total} entries`, 'Per-user first/last seen:', '/admin logs user <id>');
    const lines = [
      `<b>Activity log — ${escapeText(selected)}</b>`,
      `<pre>${escapeText(body.join('\n'))}</pre>`,
    ];
    return {
      ok: true, filter: selected, page: current, pages, total, text: lines.join('\n'),
    };
  } catch {
    return {
      ok: false, filter: selected, page: 1, pages: 1, total: 0, text: SCHEMA_PENDING,
    };
  }
}

/** First seen, last seen and outcome counts for one actor. */
export async function activityUserView(db, { userId } = {}) {
  const id = parseAdminId(userId);
  if (!id) return { ok: false, text: 'Use a positive Telegram user id.' };
  try {
    const totals = await db.get(
      `SELECT MIN(ts) AS first_ts, MAX(ts) AS last_ts, COUNT(*) AS total,
              SUM(CASE WHEN outcome = 'silent' THEN 1 ELSE 0 END) AS silent,
              SUM(CASE WHEN outcome = 'replied' THEN 1 ELSE 0 END) AS replied,
              SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END) AS denied,
              SUM(CASE WHEN outcome = 'throttled' THEN 1 ELSE 0 END) AS throttled
       FROM activity_log WHERE actor_id = ?`,
      [id],
    );
    if (!totals || Number(totals.total ?? 0) === 0) {
      return { ok: true, text: `No activity for user ${id}.` };
    }
    const last = await db.get(
      `SELECT ts, actor_role, action, outcome, reason FROM activity_log
       WHERE actor_id = ? ORDER BY id DESC LIMIT 1`,
      [id],
    );
    return {
      ok: true,
      text: `<b>Activity for user ${id}</b>
<pre>First seen: ${logTime(totals.first_ts)}
Last seen: ${logTime(totals.last_ts)}
Entries: ${Number(totals.total ?? 0)}
Replied: ${Number(totals.replied ?? 0)}
Silent: ${Number(totals.silent ?? 0)}
Denied: ${Number(totals.denied ?? 0)}
Throttled: ${Number(totals.throttled ?? 0)}
Last: ${escapeText(last?.actor_role ?? '?')} ${escapeText(last?.action ?? '')} ${escapeText(last?.outcome ?? '')} ${escapeText(last?.reason ?? '')}</pre>`,
    };
  } catch {
    return { ok: false, text: SCHEMA_PENDING };
  }
}

/** Last seven days: commands per day, unique users, silenced vs replied. */
export async function activitySummary(db, {
  now = Math.floor(Date.now() / 1000), days = 7,
} = {}) {
  const span = Math.max(1, Math.min(30, Number(days) || 7));
  const since = Number(now) - span * 86400;
  try {
    const rows = await db.all(
      `SELECT date(ts, 'unixepoch') AS day,
              COUNT(*) AS total,
              COUNT(DISTINCT actor_id) AS users,
              SUM(CASE WHEN outcome = 'silent' THEN 1 ELSE 0 END) AS silent,
              SUM(CASE WHEN outcome = 'replied' THEN 1 ELSE 0 END) AS replied,
              SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END) AS denied,
              SUM(CASE WHEN outcome = 'throttled' THEN 1 ELSE 0 END) AS throttled
       FROM activity_log WHERE ts >= ?
       GROUP BY day ORDER BY day DESC`,
      [since],
    );
    if (!rows.length) return { ok: true, text: 'No activity in the last 7 days.' };
    const lines = rows.map((row) => {
      const total = Number(row.total ?? 0);
      return `${row.day}: ${total} events, ${Number(row.users ?? 0)} users, replied ${Number(row.replied ?? 0)}, silent ${Number(row.silent ?? 0)}, denied ${Number(row.denied ?? 0)}, throttled ${Number(row.throttled ?? 0)}`;
    });
    return { ok: true, text: `<b>Activity, last ${span} days</b>\n<pre>${escapeText(lines.join('\n'))}</pre>` };
  } catch {
    return { ok: false, text: SCHEMA_PENDING };
  }
}

// ---------------------------------------------------------------------------
// Silence purge: drop queued direct replies for roles that just became silent.
// ---------------------------------------------------------------------------

const ALERT_PREFIXES = [
  'digest:', 'digest-missing:', 'health:', 'anon-warning:',
  'left-member:', 'failed-update:',
];

/**
 * Delete queued-but-unsent direct replies for newly silenced roles.
 *
 * Direct replies are private sendMessage rows to those users and callback
 * answers. Group posts (negative chat ids) and admin alerts (known enqueueAdmin
 * prefixes) are never touched. The super admin is never in the role id set.
 */
export async function purgeSilencedOutbox(db, {
  members = false, admins = false, superAdminId = null, adminIds = [],
} = {}) {
  if (!members && !admins) return 0;
  const ids = new Set();
  if (members) {
    try {
      const rows = await db.all('SELECT user_id FROM members WHERE user_id IS NOT NULL');
      for (const row of rows) ids.add(Number(row.user_id));
    } catch {
      // No members table: nothing to target.
    }
    try {
      const rows = await db.all('SELECT user_id FROM setters');
      for (const row of rows) ids.add(Number(row.user_id));
    } catch {
      // No setters table: nothing to target.
    }
  }
  if (admins) {
    for (const id of adminIds ?? []) ids.add(Number(id));
    try {
      const rows = await db.all('SELECT user_id FROM admins');
      for (const row of rows) ids.add(Number(row.user_id));
    } catch {
      // No admins table: env admins above are enough.
    }
  }
  if (superAdminId) ids.delete(Number(superAdminId));
  const targets = new Set(
    [...ids].filter((id) => Number.isSafeInteger(id) && id > 0),
  );
  try {
    const candidates = await db.all(
      `SELECT id, method, params_json, dedupe_key FROM outbox
       WHERE sent_at IS NULL AND method IN ('sendMessage', 'answerCallbackQuery')`,
    );
    const remove = [];
    for (const row of candidates) {
      if (row.method === 'answerCallbackQuery') {
        remove.push(row.id);
        continue;
      }
      const key = String(row.dedupe_key ?? '');
      if (ALERT_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
      let chatId = null;
      try {
        chatId = Number(JSON.parse(row.params_json)?.chat_id);
      } catch {
        chatId = null;
      }
      if (Number.isSafeInteger(chatId) && chatId > 0 && targets.has(chatId)) {
        remove.push(row.id);
      }
    }
    if (remove.length === 0) return 0;
    const marks = remove.map(() => '?').join(',');
    const result = await db.run(
      `DELETE FROM outbox WHERE id IN (${marks})`,
      remove,
    );
    return Number(result?.changes ?? 0);
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Data checks, failed updates/outbox and the audit viewer.
// ---------------------------------------------------------------------------

export async function dataChecks(db) {
  const count = async (sql, params = []) => {
    try {
      const row = await db.get(sql, params);
      return Number(row?.n ?? 0);
    } catch {
      return null;
    }
  };
  const blankX = await count(
    "SELECT COUNT(*) AS n FROM members WHERE x_username IS NULL OR TRIM(x_username) = ''",
  );
  const noTelegram = await count(
    'SELECT COUNT(*) AS n FROM members WHERE user_id IS NULL',
  );
  const noUsername = await count(
    "SELECT COUNT(*) AS n FROM members WHERE username IS NULL OR TRIM(username) = ''",
  );
  const orphanReplies = await count(
    `SELECT COUNT(*) AS n FROM replies r
     WHERE NOT EXISTS (
       SELECT 1 FROM tasks t WHERE t.chat_id = r.chat_id AND t.message_id = r.reply_to_message_id
     )`,
  );
  const orphanReplyLinks = await count(
    `SELECT COUNT(*) AS n FROM links l
     WHERE l.origin = 'reply' AND NOT EXISTS (
       SELECT 1 FROM replies r WHERE r.chat_id = l.chat_id AND r.message_id = l.message_id
     )`,
  );
  const orphanTaskLinks = await count(
    `SELECT COUNT(*) AS n FROM links l
     WHERE l.origin = 'task' AND NOT EXISTS (
       SELECT 1 FROM tasks t WHERE t.chat_id = l.chat_id AND t.message_id = l.message_id
     )`,
  );
  if ([blankX, noTelegram, noUsername, orphanReplies, orphanReplyLinks, orphanTaskLinks]
    .some((value) => value === null)) {
    return { ok: false, text: SCHEMA_PENDING };
  }
  let samples = [];
  try {
    samples = await db.all(
      `SELECT username, user_id, x_username FROM members
       WHERE user_id IS NULL OR username IS NULL OR TRIM(username) = ''
          OR x_username IS NULL OR TRIM(x_username) = ''
       ORDER BY id LIMIT 5`,
    );
  } catch {
    samples = [];
  }
  const lines = [
    '<b>Data checks</b>',
    `<pre>Blank X handles: ${blankX}
Members with no Telegram id: ${noTelegram}
Members with no username: ${noUsername}
Orphaned replies: ${orphanReplies}
Orphaned reply links: ${orphanReplyLinks}
Orphaned task links: ${orphanTaskLinks}</pre>`,
  ];
  if (samples.length > 0) {
    lines.push(`<pre>${escapeText(samples.map((row) => `${row.username ?? '(no username)'} · id ${row.user_id ?? 'none'} · X ${row.x_username ?? 'blank'}`).join('\n'))}</pre>`);
  }
  lines.push('Nothing was changed. Old orphan replies are purged by the daily job.');
  return {
    ok: blankX + noTelegram + noUsername + orphanReplies + orphanReplyLinks + orphanTaskLinks === 0,
    text: lines.join('\n'),
    counts: {
      blankX, noTelegram, noUsername, orphanReplies, orphanReplyLinks, orphanTaskLinks,
    },
  };
}

export async function failedOutboxView(db) {
  try {
    const failed = await db.get(
      'SELECT COUNT(*) AS n FROM failed_updates WHERE resolved_at IS NULL',
    );
    const outbox = await db.get(
      'SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL',
    );
    const failedRows = await db.all(
      `SELECT id, received_at, last_error FROM failed_updates
       WHERE resolved_at IS NULL ORDER BY id LIMIT 5`,
    );
    const outboxRows = await db.all(
      `SELECT id, method, attempts, last_error, send_after FROM outbox
       WHERE sent_at IS NULL ORDER BY id LIMIT 5`,
    );
    const lines = [
      '<b>Failed updates and outbox</b>',
      `<pre>Open failed updates: ${Number(failed?.n ?? 0)}
Unsent outbox: ${Number(outbox?.n ?? 0)}</pre>`,
    ];
    if (failedRows.length > 0) {
      lines.push(`<pre>${escapeText(failedRows.map((row) => `failed ${row.id} ${logTime(row.received_at)} ${row.last_error ?? ''}`).join('\n'))}</pre>`);
    }
    if (outboxRows.length > 0) {
      lines.push(`<pre>${escapeText(outboxRows.map((row) => `outbox ${row.id} ${row.method} attempts ${row.attempts} ${row.last_error ?? ''}`).join('\n'))}</pre>`);
    }
    lines.push('The outbox retries on the next cron run. Retry failed updates with the button below.');
    return { ok: true, text: lines.join('\n') };
  } catch {
    return { ok: false, text: SCHEMA_PENDING };
  }
}

export async function auditView(db, { page = 1, pageSize = 10 } = {}) {
  const size = Math.max(1, Math.min(12, Number(pageSize) || 10));
  try {
    const count = await db.get('SELECT COUNT(*) AS n FROM audit_log');
    const total = Number(count?.n ?? 0);
    const pages = Math.max(1, Math.ceil(total / size));
    const current = Math.min(Math.max(1, Number(page) || 1), pages);
    const rows = await db.all(
      `SELECT at, actor_user_id, action, target_type, target_id, reason
       FROM audit_log ORDER BY id DESC LIMIT ? OFFSET ?`,
      [size, (current - 1) * size],
    );
    const lines = ['<b>Audit log</b>'];
    if (rows.length === 0) {
      lines.push('No entries.');
    } else {
      const table = rows.map((row) => [
        logTime(row.at),
        `actor ${row.actor_user_id}`,
        row.action,
        `${row.target_type}:${row.target_id}`,
        row.reason ?? '',
      ].join(' · '));
      lines.push(`<pre>${escapeText(table.join('\n'))}</pre>`);
    }
    lines.push(`Page ${current}/${pages} · ${total} entries`);
    return { ok: true, page: current, pages, total, text: lines.join('\n') };
  } catch {
    return { ok: false, page: 1, pages: 1, total: 0, text: SCHEMA_PENDING };
  }
}

/** Bounded prune: at most `limit` rows per daily job, never an unbounded delete. */
export async function pruneActivity(db, { now, days = 30, limit = 200 } = {}) {
  const cutoff = Number(now ?? Math.floor(Date.now() / 1000))
    - Math.max(1, Number(days) || 30) * 86400;
  try {
    const rows = await db.all(
      'SELECT id FROM activity_log WHERE ts < ? ORDER BY id LIMIT ?',
      [cutoff, Math.max(1, Math.min(500, Number(limit) || 200))],
    );
    if (!rows.length) return 0;
    const marks = rows.map(() => '?').join(',');
    const result = await db.run(
      `DELETE FROM activity_log WHERE id IN (${marks})`,
      rows.map((row) => row.id),
    );
    return Number(result?.changes ?? 0);
  } catch {
    return 0;
  }
}
